/** Why an unsent proposed time is no longer wanted. */
export type ProposalSkipReason = "dropped" | "finished" | "placed";

const SKIPPED: Record<ProposalSkipReason, string> = {
  dropped: "The task was dropped. Its proposed time was not saved.",
  finished: "The task is finished. Its proposed time was not saved.",
  placed: "The task already has a time. Its proposed time was not saved.",
};

/** The account moved on while a drafted time waited on a device. */
export class ProposalSkippedError extends Error {
  constructor(readonly reason: ProposalSkipReason) {
    super(SKIPPED[reason]);
  }
}

/** A peer placed or closed the proposal before this conditional write ran. */
export class ProposalAlreadyDecidedError extends Error {
  constructor() {
    super("This proposal is no longer open.");
  }
}
