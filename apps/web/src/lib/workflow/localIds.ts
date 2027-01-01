// The ids this device gives its own rows. A bare uuid always means an account
// row, so every local id carries a word in front.

export function isUuid(value: string | null | undefined) {
  return Boolean(
    value?.match(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    ),
  );
}

/** The number in an id from `nextId`. */
export const NUMBERED_LOCAL_ID =
  /^(?:area|capture|task-draft|project-draft|proposal-draft|ambiguity|task|project|proposal|block|session)-(\d+)$/;

const PROPOSAL_PREFIX = "proposal-";

/** A drafted time keeps its journal key in its id, also through a reload. */
export const draftedProposalId = (key: string) => `${PROPOSAL_PREFIX}${key}`;

/** The journal key of a drafted time. Older ids hold a number instead. */
export function draftedProposalKey(id: string): string | undefined {
  const key = id.startsWith(PROPOSAL_PREFIX)
    ? id.slice(PROPOSAL_PREFIX.length)
    : "";
  return isUuid(key) ? key : undefined;
}

/** Was this id made on this device? The account may hold the row by now. */
export const isLocalId = (id: string) =>
  NUMBERED_LOCAL_ID.test(id) || draftedProposalKey(id) !== undefined;
