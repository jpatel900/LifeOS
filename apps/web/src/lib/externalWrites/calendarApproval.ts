import type { CalendarBlock, TimeBlockProposal } from "@lifeos/schemas";

// Keep dispatch and reconciliation on opposite sides of the same window.
// The database enforces it again using its own clock.
export const EXTERNAL_WRITE_RECONCILIATION_PENDING_AFTER_MS = 60 * 60 * 1000;

export function isEligibleProposalStatus(status: TimeBlockProposal["status"]) {
  return status === "proposed" || status === "edited" || status === "accepted";
}

// Taking a block off the rail closes the block, not its accepted proposal.
export function isClosedLocalBlock(block: CalendarBlock | null) {
  return (
    block?.google_event_id === null &&
    (block.status === "cancelled" ||
      block.status === "completed" ||
      block.status === "missed")
  );
}
