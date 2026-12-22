import { describe, expect, it } from "vitest";
import { PROJECT_ID, SAM_USER_ID } from "@/lib/sam-oidc/test-tokens";
import { samAgentAuthorized, samAgentConfig } from "./config";
import { IMPLEMENTER_PROFILE_ID, PRODUCTION_ORIGIN, productionEnv, TRIAGE_AUDIENCE, TRIAGE_PROFILE_ID } from "./test-support";

describe("samAgentConfig", () => {
  it("is on in production with a project, its users and its agent profiles", () => {
    expect(samAgentConfig({ ...productionEnv, SAM_FEEDBACK_TRIAGE_USER_IDS: ` ${SAM_USER_ID} , second-user ` })).toEqual({
      purpose: "feedback-triage",
      origin: PRODUCTION_ORIGIN,
      audience: TRIAGE_AUDIENCE,
      projectId: PROJECT_ID,
      userIds: new Set([SAM_USER_ID, "second-user"]),
      profileIds: new Set([TRIAGE_PROFILE_ID]),
    });
  });

  it("does not depend on the deployment environment, unlike the staging persona login", () => {
    for (const DEPLOYMENT_ENVIRONMENT of ["production", "staging", undefined]) {
      expect(samAgentConfig({ ...productionEnv, DEPLOYMENT_ENVIRONMENT } as typeof productionEnv)?.audience).toBe(TRIAGE_AUDIENCE);
    }
  });

  it("names the staging origin on staging, so a production token never works there", () => {
    expect(samAgentConfig({ ...productionEnv, BETTER_AUTH_URL: "https://staging.tembotechventures.com" })?.audience)
      .toBe("https://staging.tembotechventures.com/feedback-triage");
  });

  it.each([
    ["no project", { SAM_FEEDBACK_TRIAGE_PROJECT_ID: undefined }],
    ["no users", { SAM_FEEDBACK_TRIAGE_USER_IDS: " , " }],
    ["no profiles", { SAM_FEEDBACK_TRIAGE_PROFILE_IDS: undefined }],
    ["an empty profile list", { SAM_FEEDBACK_TRIAGE_PROFILE_IDS: "" }],
    ["a malformed user", { SAM_FEEDBACK_TRIAGE_USER_IDS: `${SAM_USER_ID},bad user` }],
    ["a malformed profile", { SAM_FEEDBACK_TRIAGE_PROFILE_IDS: "profile:x" }],
    ["a malformed project", { SAM_FEEDBACK_TRIAGE_PROJECT_ID: "../x" }],
    ["no site URL", { BETTER_AUTH_URL: undefined }],
    ["a plain-http deployed site", { BETTER_AUTH_URL: "http://tembotechventures.com" }],
  ])("is off with %s", (_, overrides) => {
    expect(samAgentConfig({ ...productionEnv, ...overrides })).toBeNull();
  });

  it("allows plain http only for a local build", () => {
    expect(samAgentConfig({ ...productionEnv, BETTER_AUTH_URL: "http://127.0.0.1:4321" })?.audience).toBe("http://127.0.0.1:4321/feedback-triage");
  });
});

describe("samAgentAuthorized", () => {
  const config = samAgentConfig(productionEnv)!;
  const owner = (overrides: Partial<{ projectId: string; userId: string; agentProfileId: string | null; subject: string }> = {}) => {
    const projectId = overrides.projectId ?? PROJECT_ID;
    const userId = overrides.userId ?? SAM_USER_ID;
    const agentProfileId = overrides.agentProfileId === undefined ? TRIAGE_PROFILE_ID : overrides.agentProfileId;
    return { projectId, userId, agentProfileId, subject: overrides.subject ?? `project:${projectId}:user:${userId}:profile:${agentProfileId}` };
  };

  it("authorizes the configured project, user and agent profile", () => {
    expect(samAgentAuthorized(config, owner())).toBe(true);
    expect(samAgentAuthorized(config, owner({ subject: `project:${PROJECT_ID}:user:${SAM_USER_ID}:profile:${TRIAGE_PROFILE_ID}:more` }))).toBe(true);
  });

  it.each([
    ["another TTV agent profile running as the same SAM user", owner({ agentProfileId: IMPLEMENTER_PROFILE_ID })],
    ["another SAM user", owner({ userId: "someone-else" })],
    ["another SAM project", owner({ projectId: "another-project" })],
    ["a token naming no profile", owner({ agentProfileId: null, subject: `project:${PROJECT_ID}:user:${SAM_USER_ID}` })],
    ["a subject naming another profile than the claim", owner({ subject: `project:${PROJECT_ID}:user:${SAM_USER_ID}:profile:${IMPLEMENTER_PROFILE_ID}` })],
    ["a subject with no profile", owner({ subject: `project:${PROJECT_ID}:user:${SAM_USER_ID}` })],
    ["a subject whose profile only starts with the allowed one", owner({ subject: `project:${PROJECT_ID}:user:${SAM_USER_ID}:profile:${TRIAGE_PROFILE_ID}X` })],
  ])("refuses %s", (_, candidate) => {
    expect(samAgentAuthorized(config, candidate)).toBe(false);
  });
});
