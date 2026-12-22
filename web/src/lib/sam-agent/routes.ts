import type { PersonalAccessTokenScope } from "@/lib/personal-access-tokens";

/**
 * What each SAM agent purpose may reach (README.md). The route list is the boundary: a grant
 * reaches these methods on these paths and nothing else, whatever its scopes say.
 */
export const SAM_AGENT_PURPOSES = ["feedback-triage"] as const;
export type SamAgentPurpose = (typeof SAM_AGENT_PURPOSES)[number];

/** The admin scopes the grant carries; the feedback routes read them through feedbackStaff. */
export const SAM_AGENT_SCOPES = {
  "feedback-triage": ["admin:read", "admin:write"],
} as const satisfies Record<SamAgentPurpose, readonly PersonalAccessTokenScope[]>;

interface RouteRule {
  path: RegExp;
  methods: readonly string[];
}

const ID = "[A-Za-z0-9_-]{1,128}";

/** Every grant may revoke itself. */
const REVOKE: RouteRule = { path: /^\/api\/sam-agent\/grant$/, methods: ["DELETE"] };

const ROUTES: Record<SamAgentPurpose, readonly RouteRule[]> = {
  "feedback-triage": [
    { path: /^\/api\/admin\/feedback$/, methods: ["GET"] },
    { path: /^\/api\/admin\/feedback\/themes$/, methods: ["GET", "POST"] },
    { path: new RegExp(`^/api/admin/feedback/themes/${ID}$`), methods: ["GET", "PATCH"] },
    { path: new RegExp(`^/api/admin/feedback/(?!themes$)${ID}$`), methods: ["GET", "PATCH"] },
    { path: new RegExp(`^/api/feedback/attachments/${ID}$`), methods: ["GET"] },
    REVOKE,
  ],
};

/**
 * Whether a purpose's grant may make this request. `pathname` must be Astro's normalized
 * `context.url.pathname`, as for the admin origin guard (src/lib/admin/mutation-security.ts).
 */
export function samAgentRouteAllowed(purpose: SamAgentPurpose, method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  return ROUTES[purpose].some((rule) => rule.path.test(pathname) && rule.methods.includes(verb));
}
