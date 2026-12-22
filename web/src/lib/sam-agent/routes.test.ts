import { describe, expect, it } from "vitest";
import { samAgentRouteAllowed, SAM_AGENT_SCOPES } from "./routes";

describe("samAgentRouteAllowed: feedback-triage", () => {
  it.each([
    ["GET", "/api/admin/feedback"],
    ["GET", "/api/admin/feedback/cm1abc"],
    ["PATCH", "/api/admin/feedback/cm1abc"],
    ["GET", "/api/admin/feedback/themes"],
    ["POST", "/api/admin/feedback/themes"],
    ["GET", "/api/admin/feedback/themes/theme_1"],
    ["PATCH", "/api/admin/feedback/themes/theme_1"],
    ["GET", "/api/feedback/attachments/att-1"],
    ["DELETE", "/api/sam-agent/grant"],
    ["patch", "/api/admin/feedback/cm1abc"],
  ])("allows %s %s", (method, path) => {
    expect(samAgentRouteAllowed("feedback-triage", method, path)).toBe(true);
  });

  it.each([
    // Other admin pages and APIs, however close.
    ["GET", "/admin/feedback"],
    ["GET", "/admin/feedback/cm1abc"],
    ["GET", "/api/admin/users"],
    ["GET", "/api/admin/platform-flags"],
    ["PUT", "/api/admin/platform-flags/spaces"],
    ["GET", "/admin/personal-access-tokens"],
    ["POST", "/admin/personal-access-tokens"],
    ["GET", "/api/admin/feedbackx"],
    ["GET", "/api/admin/feedback/"],
    ["GET", "/api/admin/feedback/a/b"],
    ["GET", "/api/admin/feedback/themes/a/b"],
    ["GET", "/api/admin/feedback/%2e%2e"],
    // Other APIs and pages.
    ["POST", "/api/mcp"],
    ["GET", "/api/feedback/attachments/"],
    ["POST", "/api/feedback"],
    ["GET", "/dashboard"],
    ["GET", "/dashboard/feedback"],
    ["POST", "/api/sam-agent/grant"],
    ["GET", "/api/staging/sam-login"],
    // Methods the routes don't offer.
    ["DELETE", "/api/admin/feedback/cm1abc"],
    ["PUT", "/api/admin/feedback/cm1abc"],
    ["POST", "/api/admin/feedback"],
    ["PATCH", "/api/admin/feedback"],
    ["PATCH", "/api/admin/feedback/themes"],
    ["DELETE", "/api/admin/feedback/themes/theme_1"],
    ["HEAD", "/api/admin/feedback"],
    ["PATCH", "/api/feedback/attachments/att-1"],
  ])("refuses %s %s", (method, path) => {
    expect(samAgentRouteAllowed("feedback-triage", method, path)).toBe(false);
  });

  it("grants the admin read and write scopes and nothing else", () => {
    expect(SAM_AGENT_SCOPES["feedback-triage"]).toEqual(["admin:read", "admin:write"]);
  });
});
