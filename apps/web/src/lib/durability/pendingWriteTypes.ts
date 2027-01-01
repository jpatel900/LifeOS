/**
 * The shapes that the journal, its links and its receipts share. They live
 * here so that those three files need not import each other for them.
 */
import type { PersistenceFailureKind } from "../persistenceFailureKind";

/**
 * The write shapes the inventory found with no device-durable home. Listing
 * them as a union (rather than a bare `string`) keeps a typo from silently
 * creating an entity no replay handler will ever match. Entities are added
 * here as later slices wire them; an entity with no registered handler is
 * *kept queued*, never dropped.
 */
export type PendingWriteEntity =
  | "win"
  | "rollup"
  | "review"
  | "first_tiny_step"
  | "draft_edit"
  | "project_draft_decision"
  | "wip_swap"
  | "task_map_approval"
  // #737 C1 card 1 (slice S4): the outcome the user picked in the end sheet.
  // The ONLY execution-session write there is — a running session carries no
  // outcome and is device state, never a journal entry.
  | "execution_session"
  // #737 C1 slice S3: a block the user put on the day. Covers BOTH placement
  // paths (`planTaskAtHour` and `acceptLocalProposal`) because they produce the
  // same thing — one scheduled block — and differ only in whether the account
  // already holds a proposal row for it.
  | "plan_placement"
  // #737 C1 slice S3: a triage draft the user accepted, to today or to the
  // backlog. The payload carries the draft AS EDITED, which is what makes an
  // edit-then-accept durable; a draft edit with no accept has no server
  // destination and is deliberately NOT journalled (see `durableWrites.ts`).
  // #737 C1 re-score GAP 3: that undecided draft is device-durable all the
  // same — in `durability/draftStore.ts`, a store this journal never touches,
  // because holding work in progress and owing a row to the account are two
  // different jobs.
  | "task_draft_accept"
  // #737 C1 slice S5 — THE COMPENSATING ACTIONS. Both undo a write that may
  // still be queued, and both are journalled for the same reason the write
  // they undo is: an undo the user made offline must survive the tab, or the
  // reconnect delivers a write the user already took back (#778's disclosed
  // resurrection). See `SUPERSEDES_KEY` in `durableWrites.ts` for how a
  // compensating entry cancels its target.
  | "plan_unplacement"
  | "task_drop"
  // Calendar hunt #3: "Move to today", carry forward and put off. Before
  // this they were sent directly, or — with no account id yet — reported as
  // saved on this device and then lost.
  | "task_review"
  // Calendar hunt #4: a "Move later" edit to a proposal the account already
  // holds. Lost before on any failed send, while the approval used the
  // account's older time.
  | "proposal_edit"
  | "proposal_reject"
  | "proposal_create"
  // #960 defect 3: a raw capture whose account write could not be resolved at
  // the moment it was made (a client existed but the area id, or the
  // account itself, had not synced yet). Previously `persistCapture` simply
  // dropped these — `markLocalOnly` and returned, with no device-durable
  // record anywhere. See `durableWrites.ts`'s `CaptureWritePayload`.
  | "capture";

export type PendingWritePayload = Record<string, unknown>;

export interface PendingWrite<
  TPayload extends PendingWritePayload = PendingWritePayload,
> {
  /**
   * Auto-increment primary key and the ONLY ordering authority. Assigned by
   * IndexedDB at first enqueue; a re-enqueue under the same
   * `client_write_id` keeps its original `seq`, so a retry never jumps the
   * queue. Never set this by hand.
   */
  seq: number;
  /**
   * Unique index, and the idempotency key a later slice sends to the server.
   * Deliberately NOT the primary key — see the FIFO note in the file header.
   */
  client_write_id: string;
  entity: PendingWriteEntity;
  payload: TPayload;
  created_at: string;
  /**
   * W3-16 #1: the account that was signed in when this write was made. Absent
   * for a write made signed out (or before the account was known), which the
   * next account to sign in receives (#960). An owned write is sent only
   * through its own account's session; see `./deviceAccount.ts`.
   */
  owner_user_id?: string;
  /** A request could have reached the account, even without a reply. */
  proposal_attempted?: true;
  /** The account row an earlier version made for this draft without a key. */
  proposal_account_id?: string;
  /**
   * Payload id field -> `client_write_id` of the write that brings that id
   * back. Beside the payload, because it can be learned while another tab is
   * sending this row. See `./deliveredLinks.ts`.
   */
  parents?: Record<string, string>;
  /**
   * For a row of an older build, which has only its parent's device number:
   * payload id field -> the `seq` of the one queued write that number can mean,
   * or null when in doubt. Never proof. See `./deliveredLinks.ts`.
   */
  possible_parents?: Record<string, number | null>;
  /**
   * Only on the copy a handler receives, never stored: account ids a tab may
   * remember for this row's number, but that are another row's.
   */
  not_parent_ids?: string[];
  /** Factual replay evidence only; absent until a handler has thrown. */
  last_attempt_failed?: true;
  /** ISO time for the failed attempt; never contains a raw handler error. */
  last_attempt_failed_at?: string;
  /**
   * #967 typed failure category: the safe classification of the MOST
   * RECENT failed attempt, except that an unknown failure preserves a prior
   * invalid-write for recovery until a definitive result or payload change.
   * Never a raw thrown object, code, message, id, or stack.
   * Any value that is not a recognized `PersistenceFailureKind` (absent,
   * legacy, or otherwise invalid) reads as `"unknown"` to every consumer.
   */
  last_attempt_failure_kind?: PersistenceFailureKind;
}

/** What the account gave back for one delivered write. */
export interface DeliveredIds {
  /** The account that holds the row, when the response names it. */
  userId?: string | null;
  captureId?: string | null;
  taskId?: string | null;
  areaId?: string | null;
  proposalId?: string | null;
  blockId?: string | null;
}

export interface DeliveryReceipt {
  /** The delivered write's own `client_write_id`. */
  key: string;
  parent: PendingWriteEntity;
  ids: DeliveredIds;
  /** The account that received it. */
  owner: string | null;
  /**
   * Keys of rows that share its device number but are not its children. Kept
   * here because a row may be another account's, see `./deliveredLinks.ts`.
   */
  not_for: string[];
  delivered_at: string;
}
