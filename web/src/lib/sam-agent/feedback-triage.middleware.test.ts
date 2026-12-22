/**
 * The feedback-triage grant end to end, in production: a SAM token is exchanged, and the grant goes
 * through the real middleware to the real feedback routes. Nobody is signed in on the way, and the
 * grant reaches nothing else.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN, PNG_BYTES, STUDENT, createFeedbackTestDb, createMemoryBucket, imageFile } from "@/test/feedback-db";
import { createSigner, type TestSigner } from "@/lib/sam-oidc/test-tokens";
import { submitFeedback } from "@/lib/feedback/submit";
import { handleSamAgentGrant } from "./grant";
import { PRODUCTION_ORIGIN, productionEnv, TRIAGE_PROFILE_ID, triageClaims } from "./test-support";

const mocks = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  createAuth: vi.fn(() => {
    throw new Error("A SAM agent grant must never read a browser session.");
  }),
  authenticatePersonalAccessToken: vi.fn(),
}));
vi.mock("cloudflare:workers", () => ({ env: mocks.env }));
vi.mock("astro:middleware", () => ({ defineMiddleware: (handler: unknown) => handler }));
vi.mock("@/lib/auth", () => ({ createAuth: mocks.createAuth }));
vi.mock("@/lib/personal-access-tokens", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/personal-access-tokens")>()),
  authenticatePersonalAccessToken: mocks.authenticatePersonalAccessToken,
}));

import { onRequest } from "@/middleware";
import { GET as listFeedback } from "@/pages/api/admin/feedback/index";
import { GET as showFeedback, PATCH as patchFeedback } from "@/pages/api/admin/feedback/[id]";
import { GET as listThemes, POST as createTheme } from "@/pages/api/admin/feedback/themes/index";
import { PATCH as patchTheme } from "@/pages/api/admin/feedback/themes/[id]";
import { GET as attachment } from "@/pages/api/feedback/attachments/[id]";
import { ALL as grantRoute } from "@/pages/api/sam-agent/grant";

let signer: TestSigner;
let setup: ReturnType<typeof createFeedbackTestDb>;

beforeAll(async () => {
  signer = await createSigner();
});

beforeEach(async () => {
  vi.clearAllMocks();
  setup = createFeedbackTestDb();
  const bucket = createMemoryBucket();
  for (const key of Object.keys(mocks.env)) delete mocks.env[key];
  Object.assign(mocks.env, { DB: setup.db, BUCKET: bucket, ...productionEnv });
  let next = 0;
  const formData = new FormData();
  formData.set("kind", "BUG");
  formData.set("message", "Apply button does nothing");
  formData.set("pageUrl", `${PRODUCTION_ORIGIN}/dashboard/apply`);
  formData.append("attachments", imageFile(PNG_BYTES));
  await submitFeedback(
    { formData, userId: STUDENT.id, requestUrl: `${PRODUCTION_ORIGIN}/api/feedback` },
    { db: setup.db, bucket, newId: () => `id-${(next += 1)}`, now: new Date() },
  );
});

const nowSeconds = () => Math.floor(Date.now() / 1000);
const rows = (sql: string) => setup.database.prepare(sql).all().map((row) => ({ ...row }));

/** What SAM's exec_with_secrets hands the CLI, exchanged as the CLI does. */
async function exchange(claims = triageClaims()): Promise<string> {
  const now = nowSeconds();
  const token = await signer.sign({ ...claims, iat: now, exp: now + 300 });
  const response = await handleSamAgentGrant(mocks.env as never, new Request(`${PRODUCTION_ORIGIN}/api/sam-agent/grant`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` },
  }), null, { keys: signer.keys, now });
  expect(response.status).toBe(201);
  return ((await response.json()) as { grant: string }).grant;
}

type Handler = (context: never) => Response | Promise<Response>;
interface Sent { response: Response; reached: boolean; locals: App.Locals }

async function send(method: string, path: string, handler: Handler, { grant, body, id, headers = {} }: {
  grant: string; body?: unknown; id?: string; headers?: Record<string, string>;
}): Promise<Sent> {
  const url = new URL(path, PRODUCTION_ORIGIN);
  const request = new Request(url, {
    method,
    headers: { Authorization: `Bearer ${grant}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const locals = { cfContext: { waitUntil: vi.fn() } } as unknown as App.Locals;
  const context = {
    url, request, locals, params: { id },
    redirect: (location: string, status = 302) => new Response(null, { status, headers: { location } }),
  };
  let reached = false;
  const response = await onRequest(context as never, async () => {
    reached = true;
    return handler(context as never);
  });
  if (!(response instanceof Response)) throw new Error("Expected a response");
  return { response, reached, locals };
}

describe("a feedback-triage grant in production", () => {
  it("works the queue: list, show, screenshot, claim, theme, attach and ship, then revokes itself", async () => {
    const grant = await exchange();

    const listed = await send("GET", "/api/admin/feedback", listFeedback as Handler, { grant });
    expect(listed.response.status).toBe(200);
    const queue = (await listed.response.json()) as { items: { id: string; attachments: { id: string }[] }[] };
    expect(queue.items.map((item) => item.id)).toEqual(["id-1"]);

    expect((await send("GET", "/api/admin/feedback/id-1", showFeedback as Handler, { grant, id: "id-1" })).response.status).toBe(200);
    const image = await send("GET", `/api/feedback/attachments/${queue.items[0].attachments[0].id}`, attachment as Handler, {
      grant, id: queue.items[0].attachments[0].id,
    });
    expect(image.response.status).toBe(200);
    expect(new Uint8Array(await image.response.arrayBuffer())).toEqual(PNG_BYTES);

    const claimed = await send("PATCH", "/api/admin/feedback/id-1", patchFeedback as Handler, {
      grant, id: "id-1", body: { status: "IN_PROGRESS", expectedStatus: "NEW", adminNote: "Triage run" },
    });
    expect(claimed.response.status).toBe(200);
    const [{ id: grantId }] = rows(`SELECT id FROM sam_agent_grant`) as { id: string }[];
    expect(await claimed.response.json()).toMatchObject({
      status: "IN_PROGRESS",
      handledBy: null,
      handledByAgent: { grantId, purpose: "feedback-triage", samTaskId: "triage-task-1" },
    });

    const created = await send("POST", "/api/admin/feedback/themes", createTheme as Handler, {
      grant, body: { title: "The apply button does nothing", kind: "BUG", change: "FIX" },
    });
    expect(created.response.status).toBe(201);
    const themeId = ((await created.response.json()) as { id: string }).id;
    expect((await send("PATCH", "/api/admin/feedback/id-1", patchFeedback as Handler, { grant, id: "id-1", body: { themeId } })).response.status).toBe(200);
    expect((await send("GET", "/api/admin/feedback/themes", listThemes as Handler, { grant })).response.status).toBe(200);
    const shipped = await send("PATCH", `/api/admin/feedback/themes/${themeId}`, patchTheme as Handler, {
      grant, id: themeId, body: { status: "SHIPPED", prUrl: "https://github.com/example/pull/1", studentMessage: "Fixed." },
    });
    expect(shipped.response.status).toBe(200);
    // Shipping closed the note in the agent's name, never a person's.
    expect(rows(`SELECT status, response, handledById, handledByAgentGrantId FROM feedback`)).toEqual([
      { status: "RESOLVED", response: "Fixed.", handledById: null, handledByAgentGrantId: grantId },
    ]);
    expect(rows(`SELECT useCount FROM sam_agent_grant`)).toEqual([{ useCount: 8 }]);

    const revoked = await send("DELETE", "/api/sam-agent/grant", grantRoute as Handler, { grant });
    expect(revoked.response.status).toBe(200);
    expect((rows(`SELECT revokedAt FROM sam_agent_grant`)[0] as { revokedAt: number | null }).revokedAt).not.toBeNull();
    expect((await send("GET", "/api/admin/feedback", listFeedback as Handler, { grant })).response.status).toBe(401);
  });

  it("signs nobody in: no user, no session, no admin flag, and no browser session is read even with a cookie", async () => {
    const grant = await exchange();
    const sent = await send("GET", "/api/admin/feedback", listFeedback as Handler, { grant, headers: { cookie: "__Secure-better-auth.session_token=x" } });
    expect(sent.response.status).toBe(200);
    expect(sent.locals).toMatchObject({ user: null, session: null, personalAccessToken: null, isAdmin: false });
    expect(sent.locals.samAgent).toMatchObject({ purpose: "feedback-triage", samProfileId: TRIAGE_PROFILE_ID, scopes: ["admin:read", "admin:write"] });
    expect(mocks.createAuth).not.toHaveBeenCalled();
    expect(mocks.authenticatePersonalAccessToken).not.toHaveBeenCalled();
    expect(rows(`SELECT id FROM "user" ORDER BY id`)).toEqual([{ id: ADMIN.id }, { id: "student-1" }, { id: "student-2" }]);
  });

  it.each([
    ["GET", "/api/admin/users"],
    ["GET", "/api/admin/platform-flags"],
    ["POST", "/api/mcp"],
    ["GET", "/admin/feedback"],
    ["GET", "/admin"],
    ["POST", "/admin/personal-access-tokens"],
    ["GET", "/dashboard"],
    ["GET", "/dashboard/feedback"],
    ["DELETE", "/api/admin/feedback/id-1"],
    ["POST", "/api/sam-agent/grant"],
  ])("refuses %s %s with a 403 before any handler runs", async (method, path) => {
    const grant = await exchange();
    const sent = await send(method, path, (() => new Response("handler ran")) as Handler, { grant, body: method === "GET" ? undefined : {} });
    expect(sent.response.status).toBe(403);
    expect(sent.reached).toBe(false);
    expect(await sent.response.json()).toEqual({ error: "A feedback-triage grant cannot make this request." });
  });

  it.each([
    ["an unknown grant", `ttv_sag_${"0".repeat(64)}`],
    ["a malformed grant", "ttv_sag_nope"],
  ])("answers %s with a 401, never a redirect to sign-in or a cookie fallback", async (_, grant) => {
    const sent = await send("GET", "/api/admin/feedback", listFeedback as Handler, { grant, headers: { cookie: "__Secure-better-auth.session_token=x" } });
    expect(sent.response.status).toBe(401);
    expect(sent.response.headers.get("location")).toBeNull();
    expect(sent.response.headers.get("WWW-Authenticate")).toBe('Bearer error="invalid_token"');
    expect(sent.reached).toBe(false);
    expect(mocks.createAuth).not.toHaveBeenCalled();
  });

  it("stops working when the triage profile leaves the configuration", async () => {
    const grant = await exchange();
    mocks.env.SAM_FEEDBACK_TRIAGE_PROFILE_IDS = "01KXH77MRY5EWN4HHA23YZ62PZ";
    expect((await send("GET", "/api/admin/feedback", listFeedback as Handler, { grant })).response.status).toBe(401);
  });

  it("keeps the admin same-origin rule for writes", async () => {
    const grant = await exchange();
    const foreign = await send("PATCH", "/api/admin/feedback/id-1", patchFeedback as Handler, {
      grant, id: "id-1", body: { status: "IN_PROGRESS" }, headers: { Origin: "https://evil.example" },
    });
    expect(foreign.response.status).toBe(403);
    expect(foreign.reached).toBe(false);
    const same = await send("PATCH", "/api/admin/feedback/id-1", patchFeedback as Handler, {
      grant, id: "id-1", body: { status: "IN_PROGRESS" }, headers: { Origin: PRODUCTION_ORIGIN },
    });
    expect(same.response.status).toBe(200);
  });

  it("lets the routes refuse a write the grant's scopes don't cover", async () => {
    const grant = await exchange();
    setup.database.prepare(`UPDATE sam_agent_grant SET scopes = '["admin:read"]'`).run();
    expect((await send("GET", "/api/admin/feedback/id-1", showFeedback as Handler, { grant, id: "id-1" })).response.status).toBe(200);
    const write = await send("PATCH", "/api/admin/feedback/id-1", patchFeedback as Handler, { grant, id: "id-1", body: { status: "IN_PROGRESS" } });
    expect(write.response.status).toBe(403);
    expect(rows(`SELECT status FROM feedback`)).toEqual([{ status: "NEW" }]);
  });
});
