import { samKeySource, SamTokenError, verifySamToken, type KeySource, type SamClaims } from "@/lib/sam-oidc/oidc";
import type { PersonalAccessTokenScope } from "@/lib/personal-access-tokens";
import { samAgentAuthorized, samAgentConfig, type SamAgentConfig, type SamAgentEnvironment } from "./config";
import { SAM_AGENT_SCOPES, type SamAgentPurpose } from "./routes";

export interface SamAgentWorkerEnv extends SamAgentEnvironment {
  DB: D1Database;
}

export interface SamAgentOptions {
  keys?: KeySource;
  /** Epoch seconds. */
  now?: number;
}

/** A live grant, as middleware puts it on `locals.samAgent`. */
export interface SamAgentGrant {
  id: string;
  purpose: SamAgentPurpose;
  scopes: readonly PersonalAccessTokenScope[];
  samUserId: string;
  samProfileId: string;
  samTaskId: string | null;
  /** Epoch seconds. */
  expiresAt: number;
}

export const SAM_AGENT_GRANT_PREFIX = "ttv_sag_";
const GRANT_PATTERN = /^ttv_sag_[a-f0-9]{64}$/;
const JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** A grant never outlives the SAM token it came from, nor this. */
const MAX_GRANT_SECONDS = 600;
/** A backstop against a runaway loop: a weekly triage run makes a few dozen. */
export const GRANTS_PER_HOUR = 240;

const defaultKeys = samKeySource();

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
});
const notFound = () => json(404, { error: "Not found." });

class GrantRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const nowSeconds = (options: SamAgentOptions) => options.now ?? Math.floor(Date.now() / 1000);

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function newGrant(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return SAM_AGENT_GRANT_PREFIX + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function samToken(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (!JWT_PATTERN.test(token)) throw new GrantRequestError(401, "A SAM OIDC token is required as the bearer credential.");
  return token;
}

async function verifiedOwner(config: SamAgentConfig, request: Request, options: SamAgentOptions): Promise<SamClaims> {
  let claims: SamClaims;
  try {
    claims = await verifySamToken(samToken(request), { audience: config.audience, keys: options.keys ?? defaultKeys, now: options.now });
  } catch (error) {
    if (error instanceof SamTokenError) throw new GrantRequestError(401, `The SAM OIDC token is not valid for ${config.audience}.`);
    throw error;
  }
  if (!samAgentAuthorized(config, claims)) {
    throw new GrantRequestError(403, `This SAM project, user or agent profile may not use ${config.purpose}.`);
  }
  return claims;
}

/** Spends one SAM token for one grant. The token's id is unique, so a replay makes nothing. */
async function exchange(env: SamAgentWorkerEnv, config: SamAgentConfig, request: Request, options: SamAgentOptions) {
  const now = nowSeconds(options);
  const claims = await verifiedOwner(config, request, options);
  const recent = await env.DB.prepare(`SELECT count(*) AS n FROM sam_agent_grant WHERE purpose=? AND samUserId=? AND createdAt>?`)
    .bind(config.purpose, claims.userId, now - 3600).first<{ n: number }>();
  if ((recent?.n ?? 0) >= GRANTS_PER_HOUR) throw new GrantRequestError(429, "Too many SAM agent grants in the last hour.");

  const id = crypto.randomUUID();
  const grant = newGrant();
  const scopes = SAM_AGENT_SCOPES[config.purpose];
  const expiresAt = Math.min(claims.expiresAt, now + MAX_GRANT_SECONDS);
  const result = await env.DB.prepare(`INSERT INTO sam_agent_grant (id,purpose,jti,tokenHash,samProjectId,samUserId,samProfileId,samSubject,
      samTaskId,samWorkspaceId,samAgentSessionId,samChatSessionId,samTriggeredBy,scopes,tokenIssuedAt,createdAt,expiresAt)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(jti) DO NOTHING`)
    .bind(id, config.purpose, claims.jti, await sha256Hex(grant), claims.projectId, claims.userId, claims.agentProfileId, claims.subject,
      claims.taskId, claims.workspaceId, claims.agentSessionId, claims.chatSessionId, claims.triggeredBy, JSON.stringify(scopes), claims.issuedAt, now, expiresAt)
    .run();
  if ((result.meta.changes ?? 0) === 0) throw new GrantRequestError(401, "This SAM OIDC token has already been used.");
  return json(201, { grant, grantId: id, purpose: config.purpose, scopes, expiresAt: new Date(expiresAt * 1000).toISOString() });
}

/**
 * POST exchanges a SAM OIDC token (audience: this origin plus the purpose) for a grant. DELETE,
 * made with the grant itself, revokes it; middleware has already authenticated it. Off (404)
 * unless samAgentConfig says it is on.
 */
export async function handleSamAgentGrant(
  env: SamAgentWorkerEnv,
  request: Request,
  grant: SamAgentGrant | null | undefined,
  options: SamAgentOptions = {},
): Promise<Response> {
  const config = samAgentConfig(env);
  if (!config || new URL(request.url).origin !== config.origin) return notFound();
  try {
    if (request.method === "POST") return await exchange(env, config, request, options);
    if (request.method === "DELETE" && grant) {
      await env.DB.prepare(`UPDATE sam_agent_grant SET revokedAt=? WHERE id=? AND revokedAt IS NULL`).bind(nowSeconds(options), grant.id).run();
      return json(200, { revoked: true });
    }
    return notFound();
  } catch (error) {
    if (error instanceof GrantRequestError) return json(error.status, { error: error.message });
    throw error;
  }
}

/** Whether a request presents a SAM agent grant, valid or not; middleware then never reads cookies. */
export function hasSamAgentGrantAuthorization(request: Request): boolean {
  return request.headers.get("authorization")?.startsWith(`Bearer ${SAM_AGENT_GRANT_PREFIX}`) ?? false;
}

interface GrantRow {
  id: string;
  purpose: string;
  scopes: string;
  samProjectId: string;
  samUserId: string;
  samProfileId: string;
  samSubject: string;
  samTaskId: string | null;
  expiresAt: number;
}

function grantedScopes(purpose: SamAgentPurpose, stored: string): PersonalAccessTokenScope[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return [];
  }
  // Only what the purpose grants today, so narrowing a purpose narrows its live grants too.
  return Array.isArray(parsed) ? SAM_AGENT_SCOPES[purpose].filter((scope) => parsed.includes(scope)) : [];
}

/**
 * For middleware: the live grant this request presents, counting the use, or null. A grant is
 * live while it is unexpired and unrevoked, on this origin, and its SAM project, user and profile
 * are still configured, so taking one out of the configuration ends its grants at once.
 */
export async function authenticateSamAgentGrant(
  env: SamAgentWorkerEnv,
  request: Request,
  { now = Math.floor(Date.now() / 1000) }: { now?: number } = {},
): Promise<SamAgentGrant | null> {
  const config = samAgentConfig(env);
  if (!config || new URL(request.url).origin !== config.origin) return null;
  const header = request.headers.get("authorization") ?? "";
  const raw = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (!GRANT_PATTERN.test(raw)) return null;
  const row = await env.DB.prepare(`UPDATE sam_agent_grant SET useCount = useCount + 1, lastUsedAt = ?
      WHERE tokenHash = ? AND revokedAt IS NULL AND expiresAt > ?
      RETURNING id, purpose, scopes, samProjectId, samUserId, samProfileId, samSubject, samTaskId, expiresAt`)
    .bind(now, await sha256Hex(raw), now).first<GrantRow>();
  if (!row || row.purpose !== config.purpose) return null;
  const owner = { projectId: row.samProjectId, userId: row.samUserId, agentProfileId: row.samProfileId, subject: row.samSubject };
  if (!samAgentAuthorized(config, owner)) return null;
  return {
    id: row.id,
    purpose: config.purpose,
    scopes: grantedScopes(config.purpose, row.scopes),
    samUserId: row.samUserId,
    samProfileId: row.samProfileId,
    samTaskId: row.samTaskId,
    expiresAt: row.expiresAt,
  };
}
