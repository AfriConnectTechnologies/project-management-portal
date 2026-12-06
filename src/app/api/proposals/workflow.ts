// Shared by the proposals API and the proposals pages, so it must stay free of server-only imports.

export const PROPOSAL_STATUSES = ["draft", "submitted", "under_review", "approved", "rejected", "withdrawn"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const PROPOSAL_TRANSITIONS: Record<ProposalStatus, ProposalStatus[]> = {
  draft: ["submitted", "withdrawn"],
  submitted: ["under_review", "withdrawn"],
  under_review: ["approved", "rejected", "withdrawn"],
  approved: [],
  rejected: [],
  withdrawn: [],
};

const DECISION_STATUSES: ReadonlySet<ProposalStatus> = new Set(["approved", "rejected"]);
const READ_ONLY_STATUSES: ReadonlySet<ProposalStatus> = new Set(["approved", "rejected", "withdrawn"]);

export function isProposalStatus(value: unknown): value is ProposalStatus {
  return typeof value === "string" && (PROPOSAL_STATUSES as readonly string[]).includes(value);
}

export function isProposalReadOnly(status: string): boolean {
  return READ_ONLY_STATUSES.has(status as ProposalStatus);
}

type Actor = { id: string; role: string };

// Returns why `actor` may not move the proposal from `from` to `to`, or null when the move is allowed.
export function proposalTransitionError(
  actor: Actor,
  proposal: { status: string; createdBy: string },
  to: ProposalStatus
): string | null {
  const from = proposal.status as ProposalStatus;
  if (!(PROPOSAL_TRANSITIONS[from] ?? []).includes(to)) {
    return `A ${from.replace("_", " ")} proposal can't be moved to ${to.replace("_", " ")}`;
  }
  if (actor.role !== "admin" && actor.role !== "project_manager") {
    return "You don't have permission to change proposal status";
  }
  if (DECISION_STATUSES.has(to) && actor.role !== "admin") {
    return "Only an admin can approve or reject a proposal";
  }
  if (DECISION_STATUSES.has(to) && proposal.createdBy === actor.id) {
    return "You can't approve or reject a proposal you created";
  }
  return null;
}

export function allowedNextStatuses(actor: Actor, proposal: { status: string; createdBy: string }): ProposalStatus[] {
  const from = proposal.status as ProposalStatus;
  return (PROPOSAL_TRANSITIONS[from] ?? []).filter((to) => proposalTransitionError(actor, proposal, to) === null);
}
