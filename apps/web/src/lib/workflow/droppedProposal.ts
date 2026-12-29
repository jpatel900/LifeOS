/** A peer placed or closed the proposal before this conditional write ran. */
export class ProposalAlreadyDecidedError extends Error {
  constructor() {
    super("This proposal is no longer open.");
  }
}
