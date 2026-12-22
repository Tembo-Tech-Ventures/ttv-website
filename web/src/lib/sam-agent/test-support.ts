import { PROJECT_ID, SAM_USER_ID, samClaims } from "@/lib/sam-oidc/test-tokens";

/** Test-only: production, as the feedback-triage grant is configured there. */
export const PRODUCTION_ORIGIN = "https://tembotechventures.com";
export const TRIAGE_AUDIENCE = `${PRODUCTION_ORIGIN}/feedback-triage`;
export const TRIAGE_PROFILE_ID = "01M5FFK2TEAN3DWR21V4DTKQ2H";
export const IMPLEMENTER_PROFILE_ID = "01KXH77MRY5EWN4HHA23YZ62PZ";

export const productionEnv = {
  DEPLOYMENT_ENVIRONMENT: "production",
  BETTER_AUTH_URL: PRODUCTION_ORIGIN,
  SAM_FEEDBACK_TRIAGE_PROJECT_ID: PROJECT_ID,
  SAM_FEEDBACK_TRIAGE_USER_IDS: SAM_USER_ID,
  SAM_FEEDBACK_TRIAGE_PROFILE_IDS: TRIAGE_PROFILE_ID,
};

/** Claims as SAM signs them for a session on the given profile, for the triage audience. */
export function triageClaims(overrides: Record<string, unknown> = {}, profileId = TRIAGE_PROFILE_ID): Record<string, unknown> {
  return samClaims({
    aud: TRIAGE_AUDIENCE,
    agent_profile_id: profileId,
    sub: `project:${PROJECT_ID}:user:${SAM_USER_ID}:profile:${profileId}`,
    task_id: "triage-task-1",
    ...overrides,
  });
}
