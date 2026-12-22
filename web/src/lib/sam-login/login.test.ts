import { readdirSync } from "node:fs";
import { drizzle } from "drizzle-orm/d1";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "@/lib/auth";
import { CONDUCT_VERSION } from "@/lib/channels/conduct";
import * as schema from "@/lib/db/schema";
import { meetingAccessFor } from "@/lib/meetings/access";
import { capabilitiesFor, type ChannelAccessTarget } from "@/lib/platform/server/capabilities";
import { createSqliteD1, readMigration } from "@/test/sqlite-d1";
import { handleSamLogin, resolveSamLogin, SAM_SESSION_MARKER, SamLoginAccessError, type SamLoginWorkerEnv } from "./login";
import { SAM_PERSONA_KEYS, SAM_PERSONAS, type SamPersona } from "./personas";
import { createSigner, NOW, ORIGIN, PROJECT_ID, SAM_USER_ID, samClaims, type TestSigner } from "@/lib/sam-oidc/test-tokens";

const SECRET = "test-better-auth-secret-at-least-32-characters";
let signer: TestSigner;
let database: ReturnType<typeof createSqliteD1>["database"];
let env: SamLoginWorkerEnv;

beforeAll(async () => {
  signer = await createSigner();
});

beforeEach(() => {
  const created = createSqliteD1();
  database = created.database;
  const migrations = readdirSync(new URL("../db/migrations/", import.meta.url)).filter((name) => name.endsWith(".sql")).toSorted();
  for (const name of migrations) database.exec(readMigration(name));
  env = {
    DB: created.db,
    BETTER_AUTH_SECRET: SECRET,
    DEPLOYMENT_ENVIRONMENT: "staging",
    BETTER_AUTH_URL: ORIGIN,
    SAM_LOGIN_PROJECT_ID: PROJECT_ID,
    SAM_LOGIN_USER_IDS: SAM_USER_ID,
  };
});

interface LoginBody {
  persona: SamPersona;
  userId: string;
  loginId: string;
  expiresAt: string;
  cookies: { name: string; value: string; domain: string; expires: number; httpOnly: boolean; secure: boolean; sameSite: string }[];
}

async function request(body: unknown, { token, method = "POST", url = `${ORIGIN}/api/staging/sam-login`, now = NOW } = {} as {
  token?: string; method?: string; url?: string; now?: number;
}) {
  const bearer = token ?? (await signer.sign());
  return handleSamLogin(env, new Request(url, {
    method,
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  }), { keys: signer.keys, now });
}

async function login(persona: SamPersona, extra: Record<string, unknown> = {}) {
  const response = await request({ persona, ...extra });
  const body = (await response.json()) as LoginBody & { error?: string };
  expect({ status: response.status, error: body.error }).toEqual({ status: 200, error: undefined });
  return body;
}

const rows = (sql: string, ...params: (string | number)[]) => database.prepare(sql).all(...params).map((row) => ({ ...row }));
const roles = (userId: string) => rows(`SELECT r.name FROM UserRoles ur JOIN Roles r ON r.id = ur.roleId WHERE ur.userId = ?`, userId).map((row) => row.name);
const cookieHeader = (body: LoginBody) => body.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");

describe("handleSamLogin: signing in", () => {
  it("signs in as a persona with a session Better Auth itself accepts", async () => {
    const body = await login("student");
    expect(body).toMatchObject({ persona: "student", userId: "ttv-sam-persona-student", expiresAt: new Date((NOW + 3600) * 1000).toISOString() });
    expect(body.cookies.map((cookie) => cookie.name)).toEqual(["__Secure-better-auth.session_token", "__Secure-better-auth.dont_remember"]);
    expect(body.cookies.every((cookie) => cookie.httpOnly && cookie.secure && cookie.domain === "staging.tembotechventures.com" && cookie.sameSite === "Lax")).toBe(true);

    const auth = createAuth({ ...env, GITHUB_CLIENT_ID: "x", GITHUB_CLIENT_SECRET: "x" } as Parameters<typeof createAuth>[0]);
    // Better Auth checks expiry against the real clock, so read the session as of now.
    database.prepare(`UPDATE session SET expiresAt = unixepoch() + 3600`).run();
    const session = await auth.api.getSession({ headers: new Headers({ cookie: cookieHeader(body) }) });
    expect(session?.user.id).toBe("ttv-sam-persona-student");
    expect(session?.session.userAgent).toBe(`${SAM_SESSION_MARKER}${body.loginId}`);
  });

  it("records who signed in, from which SAM task, and spends the token", async () => {
    const body = await login("mentor", { ttlMinutes: 30 });
    expect(rows(`SELECT samProjectId, samUserId, samTaskId, samWorkspaceId, samAgentSessionId, persona, userId, createdAt, expiresAt, revokedAt FROM staging_sam_login`)).toEqual([{
      samProjectId: PROJECT_ID, samUserId: SAM_USER_ID, samTaskId: "task-1", samWorkspaceId: "workspace-1", samAgentSessionId: "agent-session-1",
      persona: "mentor", userId: body.userId, createdAt: NOW, expiresAt: NOW + 1800, revokedAt: null,
    }]);
  });

  it("refuses to reuse a token", async () => {
    const token = await signer.sign(samClaims({ jti: "once" }));
    expect((await request({ persona: "student" }, { token })).status).toBe(200);
    const replay = await request({ persona: "admin" }, { token });
    expect(replay.status).toBe(401);
    expect(rows(`SELECT persona FROM staging_sam_login`)).toEqual([{ persona: "student" }]);
  });

  it.each(SAM_PERSONA_KEYS)("seeds the %s persona as described", async (persona) => {
    const { userId } = await login(persona);
    const user = rows(`SELECT email FROM "user" WHERE id = ?`, userId)[0];
    expect(user?.email).toBe(`${userId}@invalid.ttv`);
    const expected: Partial<Record<SamPersona, string[]>> = { mentor: ["MENTOR"], institution: ["INSTITUTION"], admin: ["ADMIN"] };
    expect(roles(userId)).toEqual(expected[persona] ?? []);
    const stage = rows(`SELECT stage FROM member_onboarding WHERE userId = ?`, userId)[0]?.stage;
    expect(stage).toBe(persona === "newcomer" ? "NEW" : "DONE");
  });

  it("puts cohort personas in fictional cohorts around today", async () => {
    for (const persona of ["applicant", "student", "alumna"] as const) await login(persona);
    expect(rows(`SELECT a.userId, a.status, p.applicationsOpen, p.startDate <= ? AS started, p.endDate < ? AS ended
      FROM programApplication a JOIN program p ON p.id = a.programId ORDER BY a.userId`, NOW, NOW)).toEqual([
      { userId: "ttv-sam-persona-alumna", status: "COMPLETED", applicationsOpen: 0, started: 1, ended: 1 },
      { userId: "ttv-sam-persona-applicant", status: "PENDING", applicationsOpen: 1, started: 0, ended: 0 },
      { userId: "ttv-sam-persona-student", status: "APPROVED", applicationsOpen: 0, started: 1, ended: 0 },
    ]);
    // Each fictional cohort gets its channels from the program trigger, as a real one does.
    expect(rows(`SELECT count(DISTINCT programId) AS n FROM channel WHERE programId LIKE 'ttv-sam-persona-%'`)[0]?.n).toBe(3);
  });

  it("defines sixteen fictional people with distinct names, each profile saying it is fictional", () => {
    expect(SAM_PERSONA_KEYS).toHaveLength(16);
    const names = SAM_PERSONA_KEYS.map((persona) => SAM_PERSONAS[persona].name);
    expect(new Set(names).size).toBe(16);
    for (const persona of SAM_PERSONA_KEYS) {
      const profile: { bio: string } | undefined = (SAM_PERSONAS[persona] as { profile?: { bio: string } }).profile;
      if (profile) expect(`${persona}: ${profile.bio}`).toMatch(/^\w+: Fictional SAM persona\. /);
    }
  });

  it("fills one current-cohort call: ten readers of its channel, two who host it, the call personas agreed to the code of conduct", async () => {
    for (const persona of SAM_PERSONA_KEYS) await login(persona);
    const capabilities = async (userId: string) => capabilitiesFor(drizzle(env.DB, { schema }), { id: userId });
    const current = "ttv-sam-persona-cohort-current";
    const channel = rows(`SELECT id, kind, programId, postingPolicy, archivedAt FROM channel WHERE seedKey = ?`, `cohort:${current}:main`)[0] as unknown as ChannelAccessTarget;
    expect(channel).toBeTruthy();
    const readers: string[] = [];
    const hosts: string[] = [];
    for (const persona of SAM_PERSONA_KEYS.filter((key) => key !== "newcomer")) {
      const access = meetingAccessFor(await capabilities(`ttv-sam-persona-${persona}`), channel, "SESSION");
      if (access.canJoin) readers.push(persona);
      if (access.canHost) hosts.push(persona);
    }
    expect(readers.toSorted()).toEqual(["admin", "classmate1", "classmate2", "classmate3", "classmate4", "classmate5", "classmate6", "classmate7", "student", "ta"]);
    expect(hosts.toSorted()).toEqual(["admin", "ta"]);
    expect(rows(`SELECT userId FROM channel_conduct WHERE userId LIKE 'ttv-sam-persona-%' ORDER BY userId`).map((row) => row.userId)).toEqual(
      ["classmate1", "classmate2", "classmate3", "classmate4", "classmate5", "classmate6", "classmate7", "ta"].map((key) => `ttv-sam-persona-${key}`),
    );
    expect(rows(`SELECT version FROM channel_conduct WHERE userId = 'ttv-sam-persona-ta'`)).toEqual([{ version: CONDUCT_VERSION }]);
    expect(rows(`SELECT programId, name FROM programRole WHERE userId = 'ttv-sam-persona-ta'`)).toEqual([{ programId: current, name: "TA" }]);
  });

  it("keeps a call persona's later agreement and profile edits, and puts its cohort role back", async () => {
    await login("ta");
    database.prepare(`UPDATE channel_conduct SET version = 2, acknowledgedAt = 5 WHERE userId = 'ttv-sam-persona-ta'`).run();
    database.prepare(`UPDATE studentProfile SET headline = 'Edited in the app' WHERE userId = 'ttv-sam-persona-ta'`).run();
    database.prepare(`INSERT INTO programRole (id, programId, userId, name) VALUES ('extra', 'ttv-sam-persona-cohort-past', 'ttv-sam-persona-ta', 'INSTRUCTOR')`).run();
    database.prepare(`DELETE FROM programRole WHERE id = 'ttv-sam-persona-ta-cohort-role'`).run();
    await login("ta");
    expect(rows(`SELECT version, acknowledgedAt FROM channel_conduct WHERE userId = 'ttv-sam-persona-ta'`)).toEqual([{ version: 2, acknowledgedAt: 5 }]);
    expect(rows(`SELECT headline FROM studentProfile WHERE userId = 'ttv-sam-persona-ta'`)).toEqual([{ headline: "Edited in the app" }]);
    expect(rows(`SELECT programId, name FROM programRole WHERE userId = 'ttv-sam-persona-ta'`)).toEqual([{ programId: "ttv-sam-persona-cohort-current", name: "TA" }]);
  });

  it("gives a newcomer a fresh account every time", async () => {
    const first = await login("newcomer");
    const second = await login("newcomer");
    expect(first.userId).not.toBe(second.userId);
    expect(first.userId).toMatch(/^ttv-sam-persona-newcomer-[a-f0-9]{24}$/);
  });

  it("restores a persona's roles and cohort status on the next login, keeping what it did", async () => {
    const { userId } = await login("student");
    database.prepare(`UPDATE programApplication SET status = 'REJECTED' WHERE userId = ?`).run(userId);
    database.prepare(`INSERT INTO UserRoles (id, userId, roleId) SELECT 'granted', ?, id FROM Roles WHERE name = 'ADMIN'`).run(userId);
    database.prepare(`UPDATE "user" SET name = 'Renamed in the app' WHERE id = ?`).run(userId);
    await login("student");
    expect(roles(userId)).toEqual([]);
    expect(rows(`SELECT status FROM programApplication WHERE userId = ?`, userId)).toEqual([{ status: "APPROVED" }]);
    expect(rows(`SELECT name FROM "user" WHERE id = ?`, userId)).toEqual([{ name: "Renamed in the app" }]);
  });

  it("never seeds or signs in as an account it does not own", async () => {
    database.prepare(`INSERT INTO "user" (id, name, email) VALUES ('ttv-sam-persona-admin', 'Real person', 'real@example.com')`).run();
    const response = await request({ persona: "admin" });
    expect(response.status).toBe(409);
    expect(roles("ttv-sam-persona-admin")).toEqual([]);
    expect(rows(`SELECT count(*) AS n FROM session`)[0]?.n).toBe(0);
  });

  it("limits each SAM user to 60 logins an hour", async () => {
    const insert = database.prepare(`INSERT INTO staging_sam_login (id, jti, samProjectId, samUserId, samSubject, persona, userId, sessionId, createdAt, expiresAt)
      VALUES (?, ?, ?, ?, 's', 'student', 'u', ?, ?, ?)`);
    for (let index = 0; index < 60; index++) insert.run(`l${index}`, `j${index}`, PROJECT_ID, SAM_USER_ID, `s${index}`, NOW - 60, NOW + 60);
    expect((await request({ persona: "student" })).status).toBe(429);
  });
});

describe("handleSamLogin: refusals", () => {
  it.each([
    ["production", { DEPLOYMENT_ENVIRONMENT: "production" }],
    ["staging without users configured", { SAM_LOGIN_USER_IDS: undefined }],
  ])("is not found on %s", async (_, overrides) => {
    env = { ...env, ...overrides };
    expect((await request({ persona: "admin" })).status).toBe(404);
  });

  it("is not found on any other host", async () => {
    expect((await request({ persona: "admin" }, { url: "https://ttv-website-staging.workers.dev/api/staging/sam-login" })).status).toBe(404);
  });

  it("is not found for other methods", async () => {
    expect((await request(undefined, { method: "GET" })).status).toBe(404);
  });

  it("needs a SAM token", async () => {
    const response = await handleSamLogin(env, new Request(`${ORIGIN}/api/staging/sam-login`, { method: "POST", body: "{}" }), { keys: signer.keys, now: NOW });
    expect(response.status).toBe(401);
  });

  it.each([
    ["a token for production", { aud: "https://tembotechventures.com" }, 401],
    ["an expired token", { iat: NOW - 600, exp: NOW - 300 }, 401],
    ["another SAM user", { user_id: "someone-else", sub: `project:${PROJECT_ID}:user:someone-else:profile:p` }, 403],
    ["another SAM project", { project_id: "another-project", sub: `project:another-project:user:${SAM_USER_ID}:profile:p` }, 403],
  ])("refuses %s", async (_, overrides, status) => {
    const response = await request({ persona: "admin" }, { token: await signer.sign(samClaims(overrides)) });
    expect(response.status).toBe(status);
    expect(rows(`SELECT count(*) AS n FROM "user"`)[0]?.n).toBe(0);
  });

  it.each([
    ["an unknown persona", { persona: "root" }],
    ["a real user's id", { persona: "ttv-staging-demo-v1-mentor" }],
    ["an extra field", { persona: "admin", userId: "someone" }],
    ["a long session", { persona: "admin", ttlMinutes: 600 }],
    ["a fractional session", { persona: "admin", ttlMinutes: 7.5 }],
  ])("refuses %s", async (_, body) => {
    expect((await request(body)).status).toBe(400);
  });
});

describe("handleSamLogin: revoking", () => {
  const revoke = async (body?: unknown, claims: Record<string, unknown> = {}) => {
    const response = await handleSamLogin(env, new Request(`${ORIGIN}/api/staging/sam-login`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${await signer.sign(samClaims(claims))}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), { keys: signer.keys, now: NOW });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const asTask = async (taskId: string, persona: SamPersona) => {
    const response = await request({ persona }, { token: await signer.sign(samClaims({ task_id: taskId })) });
    return (await response.json()) as LoginBody;
  };

  it("ends the calling task's live logins and deletes their sessions", async () => {
    await login("student");
    await login("admin");
    expect(await revoke()).toEqual({ status: 200, body: { revoked: 2, newcomersRemoved: 0, newcomersKept: 0 } });
    expect(rows(`SELECT count(*) AS n FROM staging_sam_login WHERE revokedAt = ?`, NOW)[0]?.n).toBe(2);
    expect(rows(`SELECT count(*) AS n FROM session`)[0]?.n).toBe(0);
  });

  it("leaves another task of the same SAM user alone, unless asked for all", async () => {
    const mine = await asTask("task-a", "newcomer");
    const theirs = await asTask("task-b", "newcomer");
    await asTask("task-b", "student");
    expect((await revoke(undefined, { task_id: "task-a" })).body).toEqual({ revoked: 1, newcomersRemoved: 1, newcomersKept: 0 });
    expect(rows(`SELECT id FROM "user" WHERE id IN (?, ?)`, mine.userId, theirs.userId)).toEqual([{ id: theirs.userId }]);
    expect(rows(`SELECT count(*) AS n FROM staging_sam_login WHERE samTaskId = 'task-b' AND revokedAt IS NULL`)[0]?.n).toBe(2);
    expect((await revoke({ all: true }, { task_id: "task-a" })).body).toEqual({ revoked: 2, newcomersRemoved: 1, newcomersKept: 0 });
  });

  it("falls back to the agent session, and needs all when the token names neither", async () => {
    await login("student");
    expect((await revoke(undefined, { task_id: undefined, agent_session_id: "agent-session-1" })).body.revoked).toBe(1);
    expect((await revoke(undefined, { task_id: undefined, agent_session_id: undefined })).status).toBe(400);
    expect((await revoke({ all: "yes" })).status).toBe(400);
  });

  it("removes newcomers it made, keeps fixed personas, and keeps one something still points at", async () => {
    const first = await login("newcomer");
    const second = await login("newcomer");
    await login("student");
    // A cohort role is kept when its person is deleted, so it holds the account in place.
    database.prepare(`INSERT INTO programRole (id, programId, userId, name) VALUES ('role', 'ttv-sam-persona-cohort-current', ?, 'TA')`).run(second.userId);
    expect((await revoke()).body).toEqual({ revoked: 3, newcomersRemoved: 1, newcomersKept: 1 });
    expect(rows(`SELECT id FROM "user" ORDER BY id`).map((row) => row.id)).toEqual([second.userId, "ttv-sam-persona-student"].toSorted());
    expect(rows(`SELECT count(*) AS n FROM member_onboarding WHERE userId = ?`, first.userId)[0]?.n).toBe(0);
  });

  it("tries only newcomers that still exist, at most 50 a call", async () => {
    const insertUser = database.prepare(`INSERT INTO "user" (id, name, email) VALUES (?, 'n', ?)`);
    const insertLogin = database.prepare(`INSERT INTO staging_sam_login (id, jti, samProjectId, samUserId, samSubject, samTaskId, persona, userId, sessionId, createdAt, expiresAt)
      VALUES (?, ?, ?, ?, 's', 'task-1', 'newcomer', ?, ?, ?, ?)`);
    for (let index = 0; index < 52; index++) {
      const userId = `ttv-sam-persona-newcomer-old${index}`;
      if (index < 51) insertUser.run(userId, `${userId}@invalid.ttv`);
      insertLogin.run(`l${index}`, `j${index}`, PROJECT_ID, SAM_USER_ID, userId, `s${index}`, NOW - 7200, NOW - 3600);
    }
    expect((await revoke()).body).toEqual({ revoked: 0, newcomersRemoved: 50, newcomersKept: 0 });
    expect((await revoke()).body).toEqual({ revoked: 0, newcomersRemoved: 1, newcomersKept: 0 });
  });

  it("gets past kept newcomers to the ones it can remove", async () => {
    const insertUser = database.prepare(`INSERT INTO "user" (id, name, email) VALUES (?, 'n', ?)`);
    const insertLogin = database.prepare(`INSERT INTO staging_sam_login (id, jti, samProjectId, samUserId, samSubject, samTaskId, persona, userId, sessionId, createdAt, expiresAt)
      VALUES (?, ?, ?, ?, 's', 'task-1', 'newcomer', ?, ?, ?, ?)`);
    const insertRole = database.prepare(`INSERT INTO programRole (id, programId, userId, name) VALUES (?, 'ttv-sam-persona-cohort-current', ?, 'TA')`);
    await login("student");
    for (let index = 0; index < 53; index++) {
      const userId = `ttv-sam-persona-newcomer-${String(index).padStart(3, "0")}`;
      insertUser.run(userId, `${userId}@invalid.ttv`);
      insertLogin.run(`k${index}`, `jk${index}`, PROJECT_ID, SAM_USER_ID, userId, `sk${index}`, NOW - 7200, NOW - 3600);
      // The first 50 are held by a cohort role; the last three can go.
      if (index < 50) insertRole.run(`role-${index}`, userId);
    }
    expect((await revoke()).body).toEqual({ revoked: 1, newcomersRemoved: 3, newcomersKept: 50 });
  });

  it("reports a database failure instead of counting the account as kept", async () => {
    await login("newcomer");
    const real = env.DB;
    const failing = { ...real, prepare: (sql: string) => {
      if (sql.startsWith('DELETE FROM "user"')) throw new Error("D1_ERROR: Too many API requests by single worker invocation.");
      return real.prepare(sql);
    } } as D1Database;
    env = { ...env, DB: failing };
    await expect(revoke()).rejects.toThrow(/Too many API requests/);
  });

  it("never removes another SAM user's newcomers", async () => {
    const { userId } = await login("newcomer");
    database.prepare(`UPDATE staging_sam_login SET samUserId = 'someone-else'`).run();
    await revoke({ all: true });
    expect(rows(`SELECT id FROM "user"`)).toEqual([{ id: userId }]);
  });
});

describe("resolveSamLogin", () => {
  async function signedIn(persona: SamPersona = "admin") {
    const body = await login(persona);
    const session = rows(`SELECT id, userAgent FROM session WHERE userId = ?`, body.userId)[0] as { id: string; userAgent: string };
    return { body, user: { id: body.userId, email: `${body.userId}@invalid.ttv` }, session };
  }
  const resolve = (input: Awaited<ReturnType<typeof signedIn>>, overrides: Partial<Parameters<typeof resolveSamLogin>[0]> = {}) =>
    resolveSamLogin({ env, user: input.user, session: input.session, viaPersonalAccessToken: false, now: NOW + 60, ...overrides });

  it("leaves every other account alone, without reading the database", async () => {
    const throwing = { ...env, DB: undefined as unknown as D1Database };
    expect(await resolveSamLogin({ env: throwing, user: { id: "real-user", email: "r@example.com" }, session: { id: "s", userAgent: "Mozilla/5.0" }, viaPersonalAccessToken: false })).toBeNull();
  });

  it("accepts a persona session while its login is live", async () => {
    const input = await signedIn();
    expect(await resolve(input)).toMatchObject({ loginId: input.body.loginId, persona: "admin", samUserId: SAM_USER_ID, samTaskId: "task-1", expiresAt: NOW + 3600 });
  });

  it.each([
    ["after the login expires", (input: Awaited<ReturnType<typeof signedIn>>) => resolve(input, { now: NOW + 3600 })],
    ["after a revoke", async (input: Awaited<ReturnType<typeof signedIn>>) => {
      database.prepare(`UPDATE staging_sam_login SET revokedAt = ?`).run(NOW);
      return resolve(input);
    }],
    ["through a personal access token", (input: Awaited<ReturnType<typeof signedIn>>) => resolve(input, { viaPersonalAccessToken: true })],
    ["once SAM login is switched off", (input: Awaited<ReturnType<typeof signedIn>>) => resolve(input, { env: { ...env, SAM_LOGIN_USER_IDS: undefined } })],
    ["once the SAM user is no longer allowed", (input: Awaited<ReturnType<typeof signedIn>>) => resolve(input, { env: { ...env, SAM_LOGIN_USER_IDS: "someone-else" } })],
    ["in production", (input: Awaited<ReturnType<typeof signedIn>>) => resolve(input, { env: { ...env, DEPLOYMENT_ENVIRONMENT: "production" } })],
    ["for any other session of the persona", (input: Awaited<ReturnType<typeof signedIn>>) => {
      database.prepare(`INSERT INTO session (id, expiresAt, token, userAgent, userId) VALUES ('other', ?, 'other-token', 'Mozilla/5.0', ?)`).run(NOW + 9999, input.user.id);
      return resolve(input, { session: { id: "other", userAgent: "Mozilla/5.0" } });
    }],
    ["for a real account whose browser claims the SAM marker", (input: Awaited<ReturnType<typeof signedIn>>) =>
      resolve(input, { user: { id: "real-user", email: "real@example.com" }, session: { id: "real-session", userAgent: `${SAM_SESSION_MARKER}${input.body.loginId}` } })],
  ])("refuses a persona session %s", async (_, attempt) => {
    await expect(attempt(await signedIn())).rejects.toBeInstanceOf(SamLoginAccessError);
  });
});
