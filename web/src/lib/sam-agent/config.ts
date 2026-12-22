import type { SamClaims } from "@/lib/sam-oidc/oidc";
import type { SamAgentPurpose } from "./routes";

/** The Worker variables that switch the feedback-triage grant on (README.md, "Turning it on"). */
export interface SamAgentEnvironment {
  BETTER_AUTH_URL?: string;
  SAM_FEEDBACK_TRIAGE_PROJECT_ID?: string;
  SAM_FEEDBACK_TRIAGE_USER_IDS?: string;
  SAM_FEEDBACK_TRIAGE_PROFILE_IDS?: string;
}

export interface SamAgentConfig {
  purpose: SamAgentPurpose;
  /** The site's own origin: grants are exchanged and used only here. */
  origin: string;
  /** The only audience a SAM token may name: this origin plus the purpose. */
  audience: string;
  projectId: string;
  userIds: ReadonlySet<string>;
  profileIds: ReadonlySet<string>;
}

const SAM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

function idList(value: string | undefined): string[] | null {
  const ids = (value ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  return ids.length > 0 && ids.every((id) => SAM_ID.test(id)) ? ids : null;
}

/**
 * The feedback-triage grant is on wherever the SAM project, its users and its agent profiles are
 * all configured, production included. Anything missing or malformed leaves it off.
 */
export function samAgentConfig(env: SamAgentEnvironment): SamAgentConfig | null {
  const projectId = env.SAM_FEEDBACK_TRIAGE_PROJECT_ID?.trim() ?? "";
  const userIds = idList(env.SAM_FEEDBACK_TRIAGE_USER_IDS);
  const profileIds = idList(env.SAM_FEEDBACK_TRIAGE_PROFILE_IDS);
  if (!SAM_ID.test(projectId) || !userIds || !profileIds) return null;
  let url: URL;
  try {
    url = new URL(env.BETTER_AUTH_URL ?? "");
  } catch {
    return null;
  }
  // Plain http only for a local build; a deployed site is always https.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) return null;
  const purpose = "feedback-triage";
  return {
    purpose,
    origin: url.origin,
    audience: `${url.origin}/${purpose}`,
    projectId,
    userIds: new Set(userIds),
    profileIds: new Set(profileIds),
  };
}

export type SamAgentOwner = Pick<SamClaims, "projectId" | "userId" | "agentProfileId" | "subject">;

/**
 * A verified token is authorized only for the configured project, one of its users and one of its
 * agent profiles. SAM signs the profile twice, as `agent_profile_id` and in the subject
 * (`project:<p>:user:<u>:profile:<id>`); the two must agree.
 */
export function samAgentAuthorized(config: SamAgentConfig, owner: SamAgentOwner): boolean {
  const { projectId, userId, agentProfileId, subject } = owner;
  if (!agentProfileId) return false;
  const profileSubject = `project:${projectId}:user:${userId}:profile:${agentProfileId}`;
  if (subject !== profileSubject && !subject.startsWith(`${profileSubject}:`)) return false;
  return projectId === config.projectId && config.userIds.has(userId) && config.profileIds.has(agentProfileId);
}
