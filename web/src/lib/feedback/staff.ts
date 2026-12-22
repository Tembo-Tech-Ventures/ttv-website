/**
 * Who works the feedback queue: an admin signed in as themselves (a browser session or their own
 * personal access token), or a SAM agent grant for feedback triage (src/lib/sam-agent/README.md),
 * which has no user. A change records exactly one of the two.
 */
export type FeedbackActor =
  | { userId: string; agentGrantId: null }
  | { userId: null; agentGrantId: string };

type StaffLocals = Pick<App.Locals, "isAdmin" | "user" | "samAgent">;

/** The actor allowed this access, or null. A grant needs the matching admin scope. */
export function feedbackStaff(locals: StaffLocals, access: "read" | "write"): FeedbackActor | null {
  const grant = locals.samAgent;
  if (grant) {
    return grant.scopes.includes(access === "read" ? "admin:read" : "admin:write")
      ? { userId: null, agentGrantId: grant.id }
      : null;
  }
  if (locals.isAdmin && locals.user) return { userId: locals.user.id, agentGrantId: null };
  return null;
}

/** An admin acting as themselves, from a signed-in admin page. */
export const userActor = (userId: string): FeedbackActor => ({ userId, agentGrantId: null });

/** Who made a note's last change, for staff: an admin's name, or the agent and its SAM task. */
export function feedbackHandlerLabel(record: {
  handledBy: { name: string } | null;
  handledByAgent: { purpose: string; samTaskId: string | null } | null;
}): string | null {
  if (record.handledBy) return record.handledBy.name;
  const agent = record.handledByAgent;
  if (!agent) return null;
  const name = agent.purpose === "feedback-triage" ? "Feedback triage agent" : `SAM agent (${agent.purpose})`;
  return agent.samTaskId ? `${name}, SAM task ${agent.samTaskId}` : name;
}
