import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSqliteD1, readMigration } from "@/test/sqlite-d1";
import { createSigner, NOW, PROJECT_ID, SAM_USER_ID, type TestSigner } from "@/lib/sam-oidc/test-tokens";
import { authenticateSamAgentGrant, GRANTS_PER_HOUR, handleSamAgentGrant, hasSamAgentGrantAuthorization, type SamAgentGrant, type SamAgentWorkerEnv } from "./grant";
import { IMPLEMENTER_PROFILE_ID, PRODUCTION_ORIGIN, productionEnv, TRIAGE_AUDIENCE, TRIAGE_PROFILE_ID, triageClaims } from "./test-support";

const GRANT_URL = `${PRODUCTION_ORIGIN}/api/sam-agent/grant`;
let signer: TestSigner;
let database: ReturnType<typeof createSqliteD1>["database"];
let env: SamAgentWorkerEnv;

beforeAll(async () => {
  signer = await createSigner();
});

beforeEach(() => {
  const created = createSqliteD1();
  database = created.database;
  database.exec(`CREATE TABLE "feedback" ("id" text PRIMARY KEY NOT NULL)`);
  database.exec(readMigration("0044_sam_agent_grant.sql"));
  env = { DB: created.db, ...productionEnv };
});

const rows = (sql: string, ...params: (string | number)[]) => database.prepare(sql).all(...params).map((row) => ({ ...row }));

async function exchange({ token, claims, url = GRANT_URL, now = NOW, method = "POST" }: {
  token?: string; claims?: Record<string, unknown>; url?: string; now?: number; method?: string;
} = {}) {
  const bearer = token ?? (await signer.sign(claims ?? triageClaims()));
  const response = await handleSamAgentGrant(env, new Request(url, { method, headers: { Authorization: `Bearer ${bearer}` } }), null, { keys: signer.keys, now });
  return { response, body: (await response.json()) as Record<string, unknown> };
}

async function grantFor(claims = triageClaims(), now = NOW): Promise<string> {
  const { response, body } = await exchange({ claims, now });
  expect({ status: response.status, error: body.error }).toEqual({ status: 201, error: undefined });
  return body.grant as string;
}

const withGrant = (grant: string, url = `${PRODUCTION_ORIGIN}/api/admin/feedback`) =>
  new Request(url, { headers: { Authorization: `Bearer ${grant}` } });

describe("exchanging a SAM token for a grant", () => {
  it("in production, gives a feedback-triage grant that ends with the SAM token", async () => {
    const { response, body } = await exchange({ claims: triageClaims({ jti: "jti-1" }) });
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(body).toEqual({
      grant: expect.stringMatching(/^ttv_sag_[a-f0-9]{64}$/),
      grantId: expect.any(String),
      purpose: "feedback-triage",
      scopes: ["admin:read", "admin:write"],
      expiresAt: new Date((NOW + 300) * 1000).toISOString(),
    });
  });

  it("records who asked, from which SAM task and session, and never stores the grant itself", async () => {
    const { body } = await exchange({ claims: triageClaims({ jti: "jti-audit" }) });
    expect(rows(`SELECT * FROM sam_agent_grant`)).toEqual([{
      id: body.grantId,
      purpose: "feedback-triage",
      jti: "jti-audit",
      tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      samProjectId: PROJECT_ID,
      samUserId: SAM_USER_ID,
      samProfileId: TRIAGE_PROFILE_ID,
      samSubject: `project:${PROJECT_ID}:user:${SAM_USER_ID}:profile:${TRIAGE_PROFILE_ID}`,
      samTaskId: "triage-task-1",
      samWorkspaceId: "workspace-1",
      samAgentSessionId: "agent-session-1",
      samChatSessionId: "chat-1",
      samTriggeredBy: "user",
      scopes: JSON.stringify(["admin:read", "admin:write"]),
      tokenIssuedAt: NOW,
      createdAt: NOW,
      expiresAt: NOW + 300,
      revokedAt: null,
      lastUsedAt: null,
      useCount: 0,
    }]);
    expect(JSON.stringify(rows(`SELECT * FROM sam_agent_grant`))).not.toContain(body.grant as string);
  });

  it("never lasts longer than ten minutes, whatever the token says", async () => {
    const { body } = await exchange({ claims: triageClaims({ iat: NOW - 60, exp: NOW + 540 }) });
    expect(body.expiresAt).toBe(new Date((NOW + 540) * 1000).toISOString());
    // A token issued a while ago leaves only its own remaining time.
    const late = await exchange({ claims: triageClaims({ iat: NOW - 290, exp: NOW + 10 }) });
    expect(late.body.expiresAt).toBe(new Date((NOW + 10) * 1000).toISOString());
  });

  it("refuses a reused token, and the replay makes nothing", async () => {
    const token = await signer.sign(triageClaims({ jti: "once" }));
    expect((await exchange({ token })).response.status).toBe(201);
    const replay = await exchange({ token });
    expect(replay.response.status).toBe(401);
    expect(replay.body.error).toMatch(/already been used/);
    expect(rows(`SELECT jti FROM sam_agent_grant`)).toEqual([{ jti: "once" }]);
  });

  it("refuses the same token id under a fresh signature", async () => {
    await grantFor(triageClaims({ jti: "same-id" }));
    expect((await exchange({ claims: triageClaims({ jti: "same-id", iat: NOW + 1 }) })).response.status).toBe(401);
  });

  it.each([
    ["the staging persona login's audience (the bare origin)", { aud: PRODUCTION_ORIGIN }],
    ["another purpose on this site", { aud: `${PRODUCTION_ORIGIN}/other-purpose` }],
    ["a look-alike audience", { aud: `${TRIAGE_AUDIENCE}/` }],
    ["staging's feedback-triage audience", { aud: "https://staging.tembotechventures.com/feedback-triage" }],
    ["two audiences", { aud: [TRIAGE_AUDIENCE, PRODUCTION_ORIGIN] }],
    ["another issuer", { iss: "https://evil.example/oidc" }],
    ["another token type", { type: "id-token" }],
    ["an expired token", { iat: NOW - 400, exp: NOW - 100 }],
    ["a token meant to live too long", { exp: NOW + 3600 }],
    ["a token issued in the future", { iat: NOW + 600, exp: NOW + 900 }],
    ["a token with no id", { jti: undefined }],
    ["a subject naming another user than the claims", { sub: `project:${PROJECT_ID}:user:someone-else:profile:${TRIAGE_PROFILE_ID}` }],
  ])("refuses %s with a 401", async (_, overrides) => {
    const { response } = await exchange({ claims: triageClaims(overrides) });
    expect(response.status).toBe(401);
    expect(rows(`SELECT id FROM sam_agent_grant`)).toEqual([]);
  });

  it("refuses a token signed by any other key with a 401", async () => {
    const impostor = await createSigner(signer.kid);
    expect((await exchange({ token: await impostor.sign(triageClaims()) })).response.status).toBe(401);
  });

  it.each([
    ["no bearer", ""],
    ["a personal access token", `ttv_pat_${"a".repeat(64)}`],
    ["a grant", `ttv_sag_${"a".repeat(64)}`],
    ["junk", "not.a.jwt!"],
  ])("refuses %s as the credential with a 401", async (_, token) => {
    const response = await handleSamAgentGrant(env, new Request(GRANT_URL, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {} }), null, { keys: signer.keys, now: NOW });
    expect(response.status).toBe(401);
  });

  it.each([
    ["another TTV agent profile running as the same SAM user", triageClaims({}, IMPLEMENTER_PROFILE_ID)],
    ["another SAM user", triageClaims({ user_id: "someone-else", sub: `project:${PROJECT_ID}:user:someone-else:profile:${TRIAGE_PROFILE_ID}` })],
    ["another SAM project", triageClaims({ project_id: "another-project", sub: `project:another-project:user:${SAM_USER_ID}:profile:${TRIAGE_PROFILE_ID}` })],
    ["a token naming no agent profile", triageClaims({ agent_profile_id: undefined, sub: `project:${PROJECT_ID}:user:${SAM_USER_ID}` })],
    ["a profile claim the subject contradicts", triageClaims({ agent_profile_id: TRIAGE_PROFILE_ID, sub: `project:${PROJECT_ID}:user:${SAM_USER_ID}:profile:${IMPLEMENTER_PROFILE_ID}` })],
  ])("refuses %s with a 403", async (_, claims) => {
    const { response, body } = await exchange({ claims });
    expect(response.status).toBe(403);
    expect(body.error).toMatch(/may not use feedback-triage/);
    expect(rows(`SELECT id FROM sam_agent_grant`)).toEqual([]);
  });

  it(`allows ${GRANTS_PER_HOUR} grants an hour per SAM user, then refuses with a 429`, async () => {
    const insert = database.prepare(`INSERT INTO sam_agent_grant (id,purpose,jti,tokenHash,samProjectId,samUserId,samProfileId,samSubject,scopes,tokenIssuedAt,createdAt,expiresAt)
      VALUES (?,'feedback-triage',?,?,?,?,?,'s','[]',?,?,?)`);
    for (let n = 0; n < GRANTS_PER_HOUR - 1; n++) insert.run(`old-${n}`, `jti-${n}`, `hash-${n}`, PROJECT_ID, SAM_USER_ID, TRIAGE_PROFILE_ID, NOW - 60, NOW - 60, NOW + 240);
    expect((await exchange()).response.status).toBe(201);
    const { response } = await exchange();
    expect(response.status).toBe(429);
    // An hour later the window has moved on.
    database.prepare(`UPDATE sam_agent_grant SET createdAt = createdAt - 3600, expiresAt = expiresAt - 3600`).run();
    expect((await exchange()).response.status).toBe(201);
  });

  it.each([
    ["the project", { SAM_FEEDBACK_TRIAGE_PROJECT_ID: undefined }],
    ["the users", { SAM_FEEDBACK_TRIAGE_USER_IDS: undefined }],
    ["the profiles", { SAM_FEEDBACK_TRIAGE_PROFILE_IDS: undefined }],
  ])("is a 404 without %s configured", async (_, overrides) => {
    env = { ...env, ...overrides };
    expect((await exchange()).response.status).toBe(404);
  });

  it("is a 404 on any other origin, and for GET", async () => {
    expect((await exchange({ url: "https://www.tembotechventures.com/api/sam-agent/grant" })).response.status).toBe(404);
    expect((await exchange({ method: "GET" })).response.status).toBe(404);
    expect((await exchange({ method: "DELETE" })).response.status).toBe(404);
  });
});

describe("authenticating a grant", () => {
  it("recognises a grant header, valid or not, and nothing else", () => {
    expect(hasSamAgentGrantAuthorization(withGrant("ttv_sag_whatever"))).toBe(true);
    expect(hasSamAgentGrantAuthorization(withGrant(`ttv_pat_${"a".repeat(64)}`))).toBe(false);
    expect(hasSamAgentGrantAuthorization(new Request(GRANT_URL))).toBe(false);
  });

  it("returns the grant with its purpose, scopes and SAM task, and counts each use", async () => {
    const grant = await grantFor();
    const first = await authenticateSamAgentGrant(env, withGrant(grant), { now: NOW + 5 });
    expect(first).toEqual({
      id: expect.any(String),
      purpose: "feedback-triage",
      scopes: ["admin:read", "admin:write"],
      samUserId: SAM_USER_ID,
      samProfileId: TRIAGE_PROFILE_ID,
      samTaskId: "triage-task-1",
      expiresAt: NOW + 300,
    } satisfies SamAgentGrant);
    await authenticateSamAgentGrant(env, withGrant(grant), { now: NOW + 9 });
    expect(rows(`SELECT useCount, lastUsedAt FROM sam_agent_grant`)).toEqual([{ useCount: 2, lastUsedAt: NOW + 9 }]);
  });

  it("refuses a grant once it expires", async () => {
    const grant = await grantFor();
    expect(await authenticateSamAgentGrant(env, withGrant(grant), { now: NOW + 299 })).not.toBeNull();
    expect(await authenticateSamAgentGrant(env, withGrant(grant), { now: NOW + 300 })).toBeNull();
  });

  it("refuses a revoked grant, and revoking takes the grant itself", async () => {
    const grant = await grantFor();
    const live = await authenticateSamAgentGrant(env, withGrant(grant), { now: NOW + 1 });
    const response = await handleSamAgentGrant(env, new Request(GRANT_URL, { method: "DELETE", headers: { Authorization: `Bearer ${grant}` } }), live, { now: NOW + 2 });
    expect(response.status).toBe(200);
    expect(rows(`SELECT revokedAt FROM sam_agent_grant`)).toEqual([{ revokedAt: NOW + 2 }]);
    expect(await authenticateSamAgentGrant(env, withGrant(grant), { now: NOW + 3 })).toBeNull();
  });

  it("ends live grants as soon as their SAM user or profile leaves the configuration", async () => {
    const grant = await grantFor();
    expect(await authenticateSamAgentGrant({ ...env, SAM_FEEDBACK_TRIAGE_PROFILE_IDS: IMPLEMENTER_PROFILE_ID }, withGrant(grant), { now: NOW + 1 })).toBeNull();
    expect(await authenticateSamAgentGrant({ ...env, SAM_FEEDBACK_TRIAGE_USER_IDS: "someone-else" }, withGrant(grant), { now: NOW + 1 })).toBeNull();
    expect(await authenticateSamAgentGrant({ ...env, SAM_FEEDBACK_TRIAGE_PROJECT_ID: undefined }, withGrant(grant), { now: NOW + 1 })).toBeNull();
    expect(await authenticateSamAgentGrant(env, withGrant(grant), { now: NOW + 1 })).not.toBeNull();
  });

  it("works only on the site that issued it", async () => {
    const grant = await grantFor();
    expect(await authenticateSamAgentGrant(env, withGrant(grant, "https://staging.tembotechventures.com/api/admin/feedback"), { now: NOW + 1 })).toBeNull();
  });

  it("narrows a live grant to what its purpose grants today", async () => {
    const grant = await grantFor();
    database.prepare(`UPDATE sam_agent_grant SET scopes = ?`).run(JSON.stringify(["admin:read", "community:write", "channels:write"]));
    expect((await authenticateSamAgentGrant(env, withGrant(grant), { now: NOW + 1 }))?.scopes).toEqual(["admin:read"]);
    database.prepare(`UPDATE sam_agent_grant SET scopes = 'not json'`).run();
    expect((await authenticateSamAgentGrant(env, withGrant(grant), { now: NOW + 1 }))?.scopes).toEqual([]);
  });

  it.each([
    ["an unknown grant", `ttv_sag_${"0".repeat(64)}`],
    ["a malformed grant", "ttv_sag_short"],
    ["a personal access token", `ttv_pat_${"a".repeat(64)}`],
  ])("refuses %s", async (_, token) => {
    await grantFor();
    expect(await authenticateSamAgentGrant(env, withGrant(token), { now: NOW + 1 })).toBeNull();
  });
});
