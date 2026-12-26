/**
 * #737-A slice 1: the device-local pending-writes journal.
 *
 * Pure module — no React, no Supabase, no network. Deliberately NOT wired into
 * `WorkflowContext` or any UI in this slice; wiring and the server-side
 * idempotency indexes land in later slices.
 *
 * ## Why this exists (inventory evidence, all verified on a running build)
 *
 * `WorkflowContext` mirrors the whole reducer state to `sessionStorage` on
 * every change (`WorkflowContext.tsx:824`) and restores it at mount (`:740`).
 * That is why work survives a page reload — but `sessionStorage` is scoped to
 * ONE TAB. Probed on a dev build: a capture made in tab A is present after a
 * hard reload of tab A and absent in a freshly opened tab B, while an
 * IndexedDB-queued offline capture is visible from BOTH. Wins and rollups are
 * worse still: they never enter the reducer state at all, so no device store
 * holds them — `confirmWin` returns early when there is no Supabase client
 * (`WorkflowContext.tsx:432`), and its fallback banner says the win "is saved
 * on this device" when nothing was saved anywhere.
 *
 * This journal is the missing device-durable tier: the same durability the
 * raw-capture queue already gives captures, generalised to every other user
 * write. One database, one store, carrying a unique `client_write_id` per
 * record — the idempotency key a later slice will send to the server so a
 * replayed write never double-creates a row. (Ordering is a separate concern;
 * see the FIFO section below for why that id is an index, not the key.)
 *
 * ## Why one generic journal rather than a copy of the capture queue per entity
 *
 * The inventory found 7 distinct write shapes with no device-durable home at
 * all (wins, rollups, task-map drafts, first-tiny-step edits, draft
 * edit/split/merge/reject, project-draft decisions, WIP swaps) — 12 once you
 * count the ops that additionally become device-only whenever the account is
 * unreachable (plans, reviews, proposal decisions, task transitions,
 * execution-session outcomes). Copying `offlineQueue.ts` per entity would mean
 * 7 near-identical IndexedDB modules and 7 replay paths to keep in step. One
 * store with a typed `entity` discriminator and a handler-map dispatcher
 * carries all of them with a single durability contract.
 *
 * ## Ordering is FIFO, and the storage mechanism guarantees it
 *
 * Replay MUST be strictly first-in-first-out: journalled writes can depend on
 * each other (edit a draft, then accept it), and replaying them out of order
 * corrupts the result. Two weaker schemes were tried and rejected:
 *
 * - **Keying the store by `client_write_id`.** `getAll()` returns primary-key
 *   order, and those ids are random UUIDs, so replay order was UUID-
 *   lexicographic — i.e. random. CI caught this as a flaky test; it was a real
 *   ordering bug, not a flaky assertion.
 * - **Sorting by `created_at`.** ISO timestamps have millisecond resolution,
 *   so two writes in the same tick tie, and any tie-break by random id is
 *   random again.
 *
 * So the store is keyed by an **auto-increment `seq`**, with
 * `client_write_id` as a **unique index**. `getAll()` is therefore already in
 * insertion order and needs no sort. Re-enqueueing an existing
 * `client_write_id` reuses its stored `seq`, so an idempotent retry updates
 * the record in place without jumping the queue.
 *
 * ## Conventions (mirrored from `lib/capture/offlineQueue.ts`)
 *
 * Promise-wrapped IndexedDB request/transaction callbacks so callers use plain
 * async/await; no runtime dependency beyond the browser's global `indexedDB`
 * (tests polyfill it with `fake-indexeddb`).
 *
 * No-IndexedDB behavior (SSR / unsupported browsers): reads, deletes, clears
 * and replay degrade gracefully (a store that does not exist trivially holds
 * no pending writes). `enqueuePendingWrite` instead throws a descriptive
 * `Error` — silently dropping a write the user believes was saved is the exact
 * data-loss bug this module exists to end, so the write path fails loudly.
 *
 * The capture queue is intentionally left untouched: it already works, and it
 * owns a different lifecycle (offline raw capture, drained by
 * `syncOfflineQueue`).
 */

import {
  getPersistenceFailureKind,
  isRefusedForGood,
} from "../persistenceFailureKind";
import type { PersistenceFailureKind } from "../persistenceFailureKind";
import {
  asksMemory,
  idsOfOthers,
  inDoubt,
  keepLinkedIds,
  linkDependents,
  linkToReceipts,
  notePossibleParents,
  rowsItIsNotFor,
  waitingParents,
  type DeliveredIds,
} from "./deliveredLinks";
import { clearReceipts, keepReceipt, listReceipts } from "./deliveryReceipts";
import {
  guardDeviceAccount,
  maySendAs,
  ownerStampForNewEntry,
  visibleToAccount,
} from "./deviceAccount";

const DB_NAME = "lifeos-pending-writes";
/**
 * v2 replaced a v1 store keyed by `client_write_id` (see the FIFO note above).
 * v1 was never wired into any UI, so no user data can exist in it and the
 * upgrade recreates the store outright rather than migrating rows.
 */
const DB_VERSION = 2;
const STORE_NAME = "pending";
const CLIENT_WRITE_ID_INDEX = "by_client_write_id";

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
   * RECENT failed attempt, from `getPersistenceFailureKind` — never a raw
   * thrown object, code, message, id, or stack. Absent until a handler has
   * thrown at least once; every later failed attempt overwrites this with
   * ITS OWN kind (an `"unknown"` attempt replaces an earlier known one —
   * this field describes the LATEST attempt, not the best one ever seen).
   * Any value that is not a recognized `PersistenceFailureKind` (absent,
   * legacy, or otherwise invalid) reads as `"unknown"` to every consumer.
   */
  last_attempt_failure_kind?: PersistenceFailureKind;
}

/** Replays one journalled write. Throwing keeps the record queued. */
type ClosedTaskRefusal = {
  refused: "task_finished";
  taskId: string;
  assertCurrent: () => void;
};
/** The account ids a delivery produced, for the rows waiting behind it. */
type Delivery = { delivered: DeliveredIds };
type HandlerResult = void | ClosedTaskRefusal | Delivery;
export type PendingWriteHandler = (
  write: PendingWrite,
) => Promise<HandlerResult>;

export type PendingWriteHandlers = Partial<
  Record<PendingWriteEntity, PendingWriteHandler>
>;

export interface ReplaySummary {
  /** Handler completed; its matching attempt is removed from the journal. */
  synced: number;
  /** Handler threw; the record stays queued for the next replay. */
  failed: number;
  /** No handler registered for the entity; the record stays queued. */
  skipped: number;
}

// This only coordinates overlapping replays in one JavaScript runtime. It is
// deliberately not a cross-tab lock: IndexedDB remains the durable shared
// store, while callers in this module queue fresh replays instead of
// snapshotting and handling the same records twice. The tail absorbs a
// rejection only for queue continuity; the individual caller still receives
// its original result or error.
let replayTail: Promise<void> = Promise.resolve();

/** True when the browser's IndexedDB global is present and usable. */
function hasIndexedDb(): boolean {
  return typeof indexedDB !== "undefined";
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (db.objectStoreNames.contains(STORE_NAME)) {
        db.deleteObjectStore(STORE_NAME);
      }
      const store = db.createObjectStore(STORE_NAME, {
        keyPath: "seq",
        autoIncrement: true,
      });
      store.createIndex(CLIENT_WRITE_ID_INDEX, "client_write_id", {
        unique: true,
      });
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(
        request.error ?? new Error("Failed to open pending-writes database."),
      );
  });
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction failed."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
  });
}

/** Every row of the store in order. */
const readRows = (store: IDBObjectStore): Promise<PendingWrite[]> =>
  requestToPromise(store.getAll() as IDBRequest<PendingWrite[]>);

/** An ownership rejection must never be treated as a storage outage. */
export class PendingWriteOwnershipError extends Error {
  constructor() {
    super("Cannot replace work held for another account.");
    this.name = "PendingWriteOwnershipError";
  }
}

/** Fresh unique id for a journalled write (also the sync idempotency key). */
export function generateClientWriteId(): string {
  return crypto.randomUUID();
}

/**
 * Journal one write. Pass `clientWriteId` to make a retry idempotent — the
 * same id overwrites its own record instead of queueing a duplicate.
 */
export async function enqueuePendingWrite<
  TPayload extends PendingWritePayload = PendingWritePayload,
>(input: {
  entity: PendingWriteEntity;
  payload: TPayload;
  clientWriteId?: string;
  /** Whose work this is when nobody is known to be signed in. */
  ownerUserId?: string;
  /** The writes this one waits for, by the id field each will fill. */
  parents?: Record<string, string | null | undefined>;
}): Promise<PendingWrite<TPayload>> {
  if (!hasIndexedDb()) {
    throw new Error(
      "Cannot journal a write: IndexedDB is unavailable in this environment.",
    );
  }

  const clientWriteId = input.clientWriteId ?? generateClientWriteId();
  // W3-16 #1: read before any await, so the owner is the account signed in
  // at the moment the user made this write.
  const ownerStamp = ownerStampForNewEntry() ?? input.ownerUserId;
  const named = Object.entries(input.parents ?? {}).filter(
    (entry): entry is [string, string] => !!entry[1],
  );
  const baseFields = {
    client_write_id: clientWriteId,
    entity: input.entity,
    payload: input.payload,
    created_at: new Date().toISOString(),
  };
  // Its parent may have reached the account while this tab was not looking.
  // Read before the transaction, which cannot wait for another database. A
  // delivery that slips in between is found when the queue is next replayed.
  const receipts = await listReceipts();

  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);

    // Look up any existing record for this client id INSIDE the same
    // transaction. Awaiting a promise settled from an IndexedDB success
    // callback resumes on a microtask, which runs before the transaction can
    // auto-commit, so the read and the write stay atomic.
    const existing = await requestToPromise(
      store.index(CLIENT_WRITE_ID_INDEX).get(clientWriteId) as IDBRequest<
        PendingWrite<TPayload> | undefined
      >,
    );

    // Only the original owner may replace an owned operation. Compare with
    // the caller captured before opening IndexedDB, not a later session.
    // Finish this unchanged transaction before rejecting.
    if (
      existing?.owner_user_id !== undefined &&
      existing.owner_user_id !== ownerStamp
    ) {
      // A storage abort must not downgrade a known ownership refusal into
      // the generic storage-failure path (which can use a direct POST).
      await transactionDone(transaction).catch(() => undefined);
      throw new PendingWriteOwnershipError();
    }

    // Two tabs may finish the same restored clock. Never replace the
    // verdict already being delivered. The read and decision share a
    // readwrite transaction, including when both tabs save at once.
    if (existing && input.entity === "execution_session") {
      await transactionDone(transaction);
      if (
        existing.entity !== input.entity ||
        existing.owner_user_id !== ownerStamp
      )
        throw new PendingWriteOwnershipError();
      return existing;
    }

    // Same-owner retries retain ownership. Unowned entries keep their
    // existing signed-out handoff policy.
    const owner = existing ? existing.owner_user_id : ownerStamp;
    const names: Record<string, string> = Object.fromEntries(named);
    const parents = { ...existing?.parents, ...names };
    const written = {
      ...baseFields,
      ...(existing
        ? { payload: keepLinkedIds(existing, input.payload, names) }
        : undefined),
      ...(owner !== undefined ? { owner_user_id: owner } : undefined),
      ...(Object.keys(parents).length > 0 ? { parents } : undefined),
      ...(existing?.possible_parents
        ? { possible_parents: existing.possible_parents }
        : undefined),
    };
    const { seq: _place, ...fields } = linkToReceipts(
      { ...written, seq: existing?.seq ?? Infinity },
      receipts,
    ) as PendingWrite<TPayload>;

    // A retry of the same logical write keeps its original queue position:
    // reuse the stored `seq` rather than appending a fresh one, so replay
    // order still reflects when the user first made the change.
    const seq = existing
      ? existing.seq
      : ((await requestToPromise(store.add(fields))) as number);

    if (existing) {
      store.put({ ...fields, seq });
    }

    await transactionDone(transaction);
    return { ...fields, seq };
  } finally {
    db.close();
  }
}

/**
 * All journalled writes in strict insertion (FIFO) order, optionally narrowed
 * to one entity.
 *
 * `getAll()` returns records in primary-key order, and the primary key is the
 * auto-increment `seq`, so this order IS the order the writes were made. No
 * post-sort: `created_at` has millisecond resolution and cannot separate two
 * writes made in the same tick.
 */
export async function listPendingWrites(
  entity?: PendingWriteEntity,
): Promise<PendingWrite[]> {
  if (!hasIndexedDb()) {
    return [];
  }

  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readonly");
    const store = transaction.objectStore(STORE_NAME);
    const queued = await readRows(store);
    await transactionDone(transaction);

    return queued.filter(
      (write) => entity === undefined || write.entity === entity,
    );
  } finally {
    db.close();
  }
}

/**
 * The queue at the start of a replay. Every named row whose parent has been
 * delivered has its id, and every other one of an older build has a note of
 * the write it can mean, stored before anything is sent.
 */
async function listSettledWrites(): Promise<PendingWrite[]> {
  if (!hasIndexedDb()) return [];
  const receipts = await listReceipts();
  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const queued = await readRows(store);
    const noted = new Map(
      notePossibleParents(queued).map((row) => [row.seq, row]),
    );
    const settled = queued.map((row) =>
      linkToReceipts(noted.get(row.seq) ?? row, receipts),
    );
    settled.forEach((row, index) => {
      if (row !== queued[index]) store.put(row);
    });
    // A device that cannot store this can still use it in this pass.
    await transactionDone(transaction).catch(() => undefined);
    return settled;
  } finally {
    db.close();
  }
}

/**
 * W3-16 #1: the journalled writes this account may see — its own, plus
 * writes with no owner. A write known to belong to another account is left
 * out, so this account never sees or counts it. Used for what the UI shows;
 * `listPendingWrites` stays the whole-device view.
 */
export async function listVisiblePendingWrites(
  entity?: PendingWriteEntity,
): Promise<PendingWrite[]> {
  return visibleToAccount(await listPendingWrites(entity));
}

/** W3-16 #1: `pendingWriteCount` for the account signed in now. */
export async function visiblePendingWriteCount(
  entity?: PendingWriteEntity,
): Promise<number> {
  return (await listVisiblePendingWrites(entity)).length;
}

/** Drop one journalled write once its server write has landed. */
export async function markPendingWriteSynced(
  clientWriteId: string,
): Promise<void> {
  if (!hasIndexedDb()) {
    return;
  }

  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    // `client_write_id` is an index now, not the primary key, so resolve it to
    // the `seq` key before deleting. An unknown id resolves to undefined and
    // the delete is skipped (documented no-op).
    const seq = await requestToPromise(
      store.index(CLIENT_WRITE_ID_INDEX).getKey(clientWriteId),
    );
    if (seq !== undefined) {
      store.delete(seq);
    }
    await transactionDone(transaction);
  } finally {
    db.close();
  }
}

/** Pre-key undo records rely on the task id of a now-obsolete device block.
 * Amend only still-pending rows in one transaction, never recreate an undo
 * consumed by another tab or replace its ownership or failure history. */
export async function rememberLegacyUndoTasks(
  stale: ReadonlyArray<{ blockId: string; taskId: string }>,
  isCurrent: () => boolean,
): Promise<void> {
  const db = await openDatabase();
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const rows = await readRows(store);
    if (isCurrent()) {
      // The refresh that calls this may come before the first pass, which is
      // what stores these notes.
      const noted = new Map(
        notePossibleParents(rows).map((row) => [row.seq, row]),
      );
      for (const row of rows) {
        if (row.entity !== "plan_unplacement" || !maySendAs(row.owner_user_id))
          continue;
        const payload = row.payload;
        if (
          payload.persisted_block_id ||
          payload.persisted_task_id ||
          payload.supersedes_client_write_id ||
          inDoubt(noted.get(row.seq) ?? row, "persisted_block_id")
        )
          continue;
        const staleBlock = stale.find(
          (block) => block.blockId === payload.workflow_block_id,
        );
        if (staleBlock)
          store.put({
            ...row,
            payload: { ...payload, persisted_task_id: staleBlock.taskId },
          });
      }
    }
    await transactionDone(tx);
  } finally {
    db.close();
  }
}

export async function pendingWriteCount(
  entity?: PendingWriteEntity,
): Promise<number> {
  return (await listPendingWrites(entity)).length;
}

export async function clearPendingWrites(): Promise<void> {
  if (!hasIndexedDb()) {
    return;
  }

  await clearReceipts();
  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    transaction.objectStore(STORE_NAME).clear();
    await transactionDone(transaction);
  } finally {
    db.close();
  }
}

function sameAttempt(current: PendingWrite, attempted: PendingWrite): boolean {
  return (
    current.seq === attempted.seq &&
    current.entity === attempted.entity &&
    current.created_at === attempted.created_at &&
    JSON.stringify(current.payload) === JSON.stringify(attempted.payload)
  );
}

/**
 * Remove a replayed write only when the journal still holds the exact attempt
 * the handler acknowledged. Another runtime may have re-enqueued the same
 * client id with newer content while this handler was in flight; that newer
 * record must remain for its own replay.
 *
 * The account ids it produced go into its waiting dependents in this same
 * transaction, even when another tab has already settled the row. A receipt
 * for work queued later follows, see `./deliveryReceipts.ts`. `owner` is the
 * account that took the write. Every rewritten row is also published to
 * `queued`, this pass's view of the journal.
 */
async function markPendingWriteAttemptSynced(
  attempted: PendingWrite,
  result: HandlerResult,
  owner: string | undefined,
  queued: Map<number, PendingWrite>,
): Promise<void> {
  if (!hasIndexedDb()) {
    return;
  }

  // An older tab may have queued a row during this pass. The delivered row
  // counts as queued for it, also when another tab has just removed it.
  const withNotes = (rows: PendingWrite[]) => {
    const all = [...rows.filter(({ seq }) => seq !== attempted.seq), attempted];
    const noted = new Map(
      notePossibleParents(all.sort((a, b) => a.seq - b.seq)).map((row) => [
        row.seq,
        row,
      ]),
    );
    return rows.map((row) => noted.get(row.seq) ?? row);
  };
  let notFor: string[] = [];
  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const current = await requestToPromise(
      store
        .index(CLIENT_WRITE_ID_INDEX)
        .get(attempted.client_write_id) as IDBRequest<PendingWrite | undefined>,
    );

    const refusal = result && "refused" in result ? result : null;
    const changed = new Map<number, PendingWrite | null>();
    if (result && "delivered" in result) {
      const rows = await readRows(store);
      const settled = new Map(withNotes(rows).map((row) => [row.seq, row]));
      notFor = rowsItIsNotFor(attempted, owner, [...settled.values()]);
      for (const row of linkDependents(attempted, result.delivered, owner, [
        ...settled.values(),
      ]))
        settled.set(row.seq, row);
      for (const row of rows) {
        const next = settled.get(row.seq)!;
        if (next !== row) store.put(next);
        // Another tab may have linked a row after this pass read it.
        changed.set(row.seq, next);
      }
    }
    if (current && sameAttempt(current, attempted)) {
      // No block id will ever arrive. Keep the session and its original key,
      // detach it in the same transaction that retires the placement and undo.
      if (refusal && attempted.entity === "plan_placement") {
        const rows = withNotes(await readRows(store));
        refusal.assertCurrent();
        for (const row of rows) {
          if (row.seq <= attempted.seq || !maySendAs(row.owner_user_id))
            continue;
          const payload = row.payload;
          if (
            row.entity === "plan_unplacement" &&
            payload.supersedes_client_write_id === attempted.client_write_id
          ) {
            store.delete(row.seq);
            changed.set(row.seq, null);
          } else if (
            row.entity === "execution_session" &&
            !inDoubt(row, "persisted_block_id") &&
            !inDoubt(row, "persisted_task_id") &&
            attempted.payload.workflow_block_id &&
            payload.workflow_block_id === attempted.payload.workflow_block_id &&
            (!payload.placement_write_id ||
              payload.placement_write_id === attempted.client_write_id) &&
            !payload.persisted_block_id &&
            (payload.persisted_task_id
              ? payload.persisted_task_id === refusal.taskId
              : payload.workflow_task_id ===
                  attempted.payload.workflow_task_id ||
                payload.workflow_task_id === refusal.taskId)
          ) {
            const detached = {
              ...row,
              payload: {
                ...payload,
                workflow_block_id: null,
                persisted_task_id: refusal.taskId,
              },
            };
            store.put(detached);
            changed.set(row.seq, detached);
          }
        }
      }
      store.delete(current.seq);
    }

    await transactionDone(transaction);
    for (const [seq, row] of changed) {
      if (!row) queued.delete(seq);
      else if (queued.has(seq)) queued.set(seq, row);
    }
  } finally {
    db.close();
  }
  if (result && "delivered" in result)
    await keepReceipt({
      key: attempted.client_write_id,
      parent: attempted.entity,
      ids: result.delivered,
      owner: owner ?? null,
      not_for: notFor,
      delivered_at: new Date().toISOString(),
    });
}

/**
 * Record factual, local evidence that a handler was attempted and threw.
 *
 * The record may have been re-enqueued while the handler was in flight. In
 * that case its newer payload is authoritative, so leave it untouched rather
 * than copying failure metadata from the older snapshot onto it.
 *
 * `failureKind` is the safe classification of THIS attempt only, already
 * resolved by the caller via `getPersistenceFailureKind` — this function
 * never inspects the thrown value itself and never stores anything beyond
 * that one allowlisted string. It always overwrites any earlier kind: a
 * later `"unknown"` attempt replaces an earlier known one, because this
 * field is evidence about the LATEST attempt, not a best-ever-seen record.
 */
async function markPendingWriteAttemptFailed(
  attempted: PendingWrite,
  failureKind: PersistenceFailureKind,
): Promise<void> {
  if (!hasIndexedDb()) {
    return;
  }

  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const current = await requestToPromise(
      store
        .index(CLIENT_WRITE_ID_INDEX)
        .get(attempted.client_write_id) as IDBRequest<PendingWrite | undefined>,
    );

    if (current && sameAttempt(current, attempted)) {
      store.put({
        ...current,
        last_attempt_failed: true,
        last_attempt_failed_at: new Date().toISOString(),
        last_attempt_failure_kind: failureKind,
      });
    }

    await transactionDone(transaction);
  } finally {
    db.close();
  }
}

/**
 * Replay the journal through per-entity handlers, oldest write first.
 *
 * Fault-isolated per item, exactly like `syncOfflineQueue`: a handler that
 * throws leaves its record queued for the next replay and does not stop the
 * remaining writes. A record whose entity has no registered handler is
 * reported as `skipped` and also stays queued — an unwired entity must never
 * be silently discarded.
 */
export function replayPendingWrites(
  handlers: PendingWriteHandlers,
): Promise<ReplaySummary> {
  const replay = replayTail.then(() => replayPendingWritesUnlocked(handlers));
  replayTail = replay.then(
    () => undefined,
    () => undefined,
  );
  return replay;
}

async function replayPendingWritesUnlocked(
  handlers: PendingWriteHandlers,
): Promise<ReplaySummary> {
  const summary: ReplaySummary = { synced: 0, failed: 0, skipped: 0 };
  const writes = await listSettledWrites();

  // What is still queued, as this pass rewrites and retires rows.
  const queued = new Map(writes.map((row) => [row.seq, row]));
  const refusedForGood = new Set<number>();
  for (const { seq } of writes) {
    const row = queued.get(seq);
    if (!row) continue;
    // Read before the account check below: nothing may wait between that check
    // and the handler, or a switch of account in between would go unseen.
    const notItsParents = asksMemory(row)
      ? idsOfOthers(row, await listReceipts())
      : [];
    // W3-16 #1: never send one account's write through another account's
    // session. Checked per write, right before its handler, so an account
    // switch part-way through a pass holds back the rest of the pass too.
    // The write stays queued, untouched, for its own account.
    if (!maySendAs(row.owner_user_id)) {
      continue;
    }

    // Work made signed out belongs with the work it names, so it also waits
    // while that is held for another account.
    //
    // An undo may still find its block in the account while the answer about its
    // placement is outstanding, so it is the only one that is let through.
    //
    // Waiting is not a second failure, so the parent's own failure keeps its
    // recovery action. Only one that the account has refused for good lets its
    // rows go. A write that merely shares a number holds nothing.
    const waiting = waitingParents(row, queued.values());
    if (
      waiting.some(
        ({ parent, named }) =>
          named &&
          (!maySendAs(parent.owner_user_id) ||
            (parent.entity !== "plan_placement" &&
              !refusedForGood.has(parent.seq))),
      )
    ) {
      summary.skipped += 1;
      continue;
    }
    const handler = handlers[row.entity];
    if (!handler) {
      summary.skipped += 1;
      continue;
    }

    // A parent refused for good never gets an id. There is nothing to ask the
    // account, and no number to go by.
    const gone = waiting.flatMap(({ parent, field, named }) =>
      named && refusedForGood.has(parent.seq) ? [field] : [],
    );
    const linked: PendingWrite = gone.length
      ? {
          ...row,
          parents: Object.fromEntries(
            Object.entries(row.parents ?? {}).filter(
              ([field]) => !gone.includes(field),
            ),
          ),
          possible_parents: {
            ...row.possible_parents,
            ...Object.fromEntries(gone.map((field) => [field, null])),
          },
        }
      : row;
    const write: PendingWrite = notItsParents.length
      ? { ...linked, not_parent_ids: notItsParents }
      : linked;

    const session = guardDeviceAccount();
    let result: HandlerResult;
    try {
      result = await handler(write);
    } catch (error) {
      if (isRefusedForGood(error)) refusedForGood.add(row.seq);
      // Failure evidence must never replace the original durable record or
      // turn a handled failure into a rejected replay. If this best-effort
      // write fails, the next drain still gets its normal retry opportunity.
      //
      // #967 typed failure category: `getPersistenceFailureKind` reads only
      // a genuine, allowlisted classification off a `PersistenceWriteError`
      // — it never inspects raw provider detail, and this call site never
      // stores anything beyond its return value.
      const kind = getPersistenceFailureKind(error);
      // While the write it needs is still on the device, it may yet be linked.
      const failureKind =
        kind === "unlinked" && waiting.length > 0 ? "unknown" : kind;
      try {
        await markPendingWriteAttemptFailed(write, failureKind);
      } catch {
        // The original write remains queued even when its local evidence
        // cannot be stored (for example, a quota or IndexedDB failure).
      }
      summary.failed += 1;
      continue;
    }

    try {
      const ids = result && "delivered" in result ? result.delivered : null;
      await markPendingWriteAttemptSynced(
        row,
        result,
        ids?.userId ?? row.owner_user_id ?? session.account ?? undefined,
        queued,
      );
      queued.delete(row.seq);
      summary.synced += 1;
    } catch {
      // The account handler already resolved, but the device still holds the
      // record. Keep the existing retry semantics without inventing evidence
      // that the handler itself threw.
      summary.failed += 1;
    }
  }

  return summary;
}
