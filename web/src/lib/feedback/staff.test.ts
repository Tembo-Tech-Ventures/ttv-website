import { describe, expect, it } from "vitest";
import type { SamAgentGrant } from "@/lib/sam-agent/grant";
import { feedbackHandlerLabel, feedbackStaff, userActor } from "./staff";

const admin = { id: "admin-1", name: "Rafa Admin" } as AuthUser;
const grant = (scopes: SamAgentGrant["scopes"]): SamAgentGrant => ({
  id: "grant-1", purpose: "feedback-triage", scopes, samUserId: "u", samProfileId: "p", samTaskId: "task-1", expiresAt: 1,
});

describe("feedbackStaff", () => {
  it("lets an admin read and write as themselves", () => {
    expect(feedbackStaff({ isAdmin: true, user: admin }, "read")).toEqual(userActor(admin.id));
    expect(feedbackStaff({ isAdmin: true, user: admin }, "write")).toEqual({ userId: admin.id, agentGrantId: null });
  });

  it("refuses anyone else signed in, and nobody", () => {
    expect(feedbackStaff({ isAdmin: false, user: admin }, "read")).toBeNull();
    expect(feedbackStaff({ isAdmin: true, user: null }, "read")).toBeNull();
    expect(feedbackStaff({ user: null }, "read")).toBeNull();
  });

  it("lets a grant do what its scopes cover, as the grant", () => {
    expect(feedbackStaff({ user: null, samAgent: grant(["admin:read", "admin:write"]) }, "write")).toEqual({ userId: null, agentGrantId: "grant-1" });
    expect(feedbackStaff({ user: null, samAgent: grant(["admin:read"]) }, "read")).toEqual({ userId: null, agentGrantId: "grant-1" });
    expect(feedbackStaff({ user: null, samAgent: grant(["admin:read"]) }, "write")).toBeNull();
    expect(feedbackStaff({ user: null, samAgent: grant([]) }, "read")).toBeNull();
  });

  it("never lets a grant borrow an admin flag", () => {
    expect(feedbackStaff({ isAdmin: true, user: admin, samAgent: grant([]) }, "read")).toBeNull();
  });
});

describe("feedbackHandlerLabel", () => {
  it("names the admin, or the agent and its SAM task", () => {
    expect(feedbackHandlerLabel({ handledBy: { name: "Rafa Admin" }, handledByAgent: null })).toBe("Rafa Admin");
    expect(feedbackHandlerLabel({ handledBy: null, handledByAgent: { purpose: "feedback-triage", samTaskId: "01M" } }))
      .toBe("Feedback triage agent, SAM task 01M");
    expect(feedbackHandlerLabel({ handledBy: null, handledByAgent: { purpose: "feedback-triage", samTaskId: null } })).toBe("Feedback triage agent");
    expect(feedbackHandlerLabel({ handledBy: null, handledByAgent: { purpose: "other", samTaskId: null } })).toBe("SAM agent (other)");
    expect(feedbackHandlerLabel({ handledBy: null, handledByAgent: null })).toBeNull();
  });
});
