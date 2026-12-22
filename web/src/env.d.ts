/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />

declare namespace Cloudflare {
  interface Env {
    PRIMARY_DOMAIN?: string;
    REDIRECT_DOMAIN?: string;
    DEPLOYMENT_ENVIRONMENT?: string;
    PLATFORM_FLAGS_OVERRIDE?: string;
    DEPLOYMENT_VERSION?: string;
    AGENT_AUTH_ENABLED?: string;
    STAGING_DEMO_ENABLED?: string;
    STAGING_RETAINED_READ_PROBE_ENABLED?: string;
    /** SAM login (src/lib/sam-login/README.md): staging only, and only with both set. */
    SAM_LOGIN_PROJECT_ID?: string;
    SAM_LOGIN_USER_IDS?: string;
    /** SAM agent grants (src/lib/sam-agent/README.md): feedback triage, wherever all three are set. */
    SAM_FEEDBACK_TRIAGE_PROJECT_ID?: string;
    SAM_FEEDBACK_TRIAGE_USER_IDS?: string;
    SAM_FEEDBACK_TRIAGE_PROFILE_IDS?: string;
    /** Test calls (src/lib/meetings/test-calls.ts): "on" opens them on staging; ignored everywhere else. */
    MEETINGS_TEST_CALLS?: string;
    SAM_ALERT_WEBHOOK_URL?: string;
    SAM_ALERT_WEBHOOK_TOKEN?: string;
  }
}

interface ImportMetaEnv {
  readonly BETTER_AUTH_SECRET: string;
  readonly BETTER_AUTH_URL: string;
  readonly GITHUB_CLIENT_ID: string;
  readonly GITHUB_CLIENT_SECRET: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface AuthSession {
  id: string;
  expiresAt: Date;
  token: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  userId: string;
  createdAt: Date;
  updatedAt: Date;
}

interface AuthUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

declare namespace App {
  interface Locals {
    cfContext: ExecutionContext;
    session: AuthSession | null;
    user: AuthUser | null;
    personalAccessToken: import("@/lib/personal-access-tokens").PersonalAccessTokenSummary | null;
    isAdmin?: boolean;
    stagingDemo?: {persona:string;expiresAt:number} | null;
    stagingQa?: import("@/lib/staging-qa-policy").QaIdentity | null;
    stagingFixture?: import("@/lib/staging-fixtures").StagingFixtureIdentity | null;
    samLogin?: import("@/lib/sam-login/login").SamLoginIdentity | null;
    /** A SAM agent grant (src/lib/sam-agent/README.md): set only on its own routes, with no user or session. */
    samAgent?: import("@/lib/sam-agent/grant").SamAgentGrant | null;
  }
}
