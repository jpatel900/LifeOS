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
} from "./deliveredLinks";
import { clearReceipts, keepReceipt, listReceipts } from "./deliveryReceipts";
import {
  guardDeviceAccount,
  maySendAs,
  ownerStampForNewEntry,
  visibleToAccount,
} from "./deviceAccount";
import type {
  DeliveredIds,
  PendingWrite,
  PendingWriteEntity,
  PendingWritePayload,
} from "./pendingWriteTypes";

export type { PendingWrite, PendingWriteEntity, PendingWritePayload };

const DB_NAME = "lifeos-pending-writes";
/**
 * v2 replaced a v1 store keyed by `client_write_id` (see the FIFO note above).
 * v1 was never wired into any UI, so no user data can exist in it and the
 * upgrade recreates the store outright rather than migrating rows.
 */
const DB_VERSION = 2;
const STORE_NAME = "pending";
const CLIENT_WRITE_ID_INDEX = "by_client_write_id";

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
  signal?: AbortSignal,
) => Promise<HandlerResult>;

export type PendingWriteHandlers = Partial<
  Record<PendingWriteEntity, PendingWriteHandler>
>;

export interface ReplaySummary {
  /** The caller stopped waiting for admission. The pass still has a turn. */
  deferred?: true;
  /** Waiting for a reply expired. Delivery is not yet known. */
  unknown?: number;
  /** Handler completed; its matching attempt is removed from the journal. */
  synced: number;
  /** Handler threw; the record stays queued for the next replay. */
  failed: number;
  /** No handler registered for the entity; the record stays queued. */
  skipped: number;
}

// Also serialize locally when the browser cannot coordinate same-origin tabs.
let replayTail: Promise<void> = Promise.resolve();
const LOCK_WAIT_MS = 2_000;
const SEND_WAIT_MS = 15_000;
const SEND_LIMIT_MS = 60_000;

export function withPendingWriteReplayLock<T>(
  operation: (report: (result: T) => void) => Promise<T>,
  whenBusy?: () => T,
): Promise<T> {
  let started = false;
  let timer: ReturnType<typeof setTimeout>;
  let report!: (result: T) => void;
  const early = new Promise<T>((resolve, reject) => {
    report = resolve;
    timer = setTimeout(() => {
      try {
        if (whenBusy) resolve(whenBusy());
        else
          reject(
            new Error("Journal replay is busy. Work remains on this device."),
          );
      } catch (error) {
        reject(error);
      }
    }, LOCK_WAIT_MS);
  });
  const start = async () => {
    started = true;
    clearTimeout(timer);
    return operation(report);
  };
  const replay = replayTail.then(async (): Promise<T> => {
    try {
      if (typeof navigator === "undefined" || !navigator.locks) return start();
      return await navigator.locks.request(
        "lifeos-pending-write-replay",
        {},
        start,
      );
    } catch (error) {
      if (started) throw error;
      // Some contexts expose Web Locks but deny the request. Keep local
      // serialization. An error from the operation must never run it twice.
      return start();
    }
  });
  // Bound the admission wait for the caller while keeping its turn in the
  // queue. The operation rechecks the original session when the turn starts.
  replayTail = replay.then(
    () => undefined,
    () => undefined,
  );
  return Promise.race([replay, early]);
}

const changeTopic = "lifeos-pending-writes-changed";
let listenerChannel: BroadcastChannel | undefined;
const localRefreshes = new Set<() => void>();

export function subscribePendingWriteChanges(refresh: () => void): () => void {
  try {
    listenerChannel ??= new window.BroadcastChannel(changeTopic);
  } catch {
    // This tab still needs to observe its own deferred deliveries.
  }
  const channel = listenerChannel;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (scheduled !== undefined) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      refresh();
    }, 40);
  };
  const receive = (event: MessageEvent) => {
    if (event.data === null) schedule();
  };
  localRefreshes.add(schedule);
  channel?.addEventListener("message", receive);
  return () => {
    if (!localRefreshes.delete(schedule)) return;
    clearTimeout(scheduled);
    channel?.removeEventListener("message", receive);
    if (!localRefreshes.size) {
      listenerChannel?.close();
      listenerChannel = undefined;
    }
  };
}

function notifyPendingWriteChanges(): void {
  // BroadcastChannel excludes its sender. Share the same coalescing timer
  // with peer messages so a late completion also refreshes this tab.
  for (const schedule of localRefreshes) schedule();
  // Announce only a committed mutation. Each peer reads its own visible rows.
  try {
    const channel = listenerChannel ?? new window.BroadcastChannel(changeTopic);
    try {
      channel.postMessage(null);
    } finally {
      if (!listenerChannel) channel.close();
    }
  } catch {
    // A missing channel cannot turn an already committed save into a failure.
  }
}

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
  /** Resolve dependencies in the insertion transaction, under the original owner. */
  preparePayload?: (visible: PendingWrite[]) => TPayload;
  clientWriteId?: string;
  /** Whose work this is when nobody is known to be signed in. */
  ownerUserId?: string;
  /** The writes this one waits for, by the id field each will fill. */
  parents?: Record<string, string | null | undefined>;
  /** An earlier send of this proposal may have reached the account. */
  proposalAttempted?: boolean;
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
    if (input.preparePayload) {
      const rows = await readRows(store);
      // Explicit null prevents a later sign-in from becoming the lookup owner.
      baseFields.payload = input.preparePayload(
        visibleToAccount(rows, ownerStamp ?? null),
      );
    }

    // Same-owner retries retain ownership. Unowned entries keep their
    // existing signed-out handoff policy.
    const owner = existing ? existing.owner_user_id : ownerStamp;
    const names: Record<string, string> = Object.fromEntries(named);
    const parents = { ...existing?.parents, ...names };
    const written = {
      ...baseFields,
      ...(existing
        ? { payload: keepLinkedIds(existing, baseFields.payload, names) }
        : undefined),
      ...(owner !== undefined ? { owner_user_id: owner } : undefined),
      ...(Object.keys(parents).length > 0 ? { parents } : undefined),
      ...(existing?.possible_parents
        ? { possible_parents: existing.possible_parents }
        : undefined),
      ...(input.proposalAttempted || existing?.proposal_attempted
        ? { proposal_attempted: true as const }
        : undefined),
      ...(existing?.proposal_account_id
        ? { proposal_account_id: existing.proposal_account_id }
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
    notifyPendingWriteChanges();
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
    if (seq !== undefined) notifyPendingWriteChanges();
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
    notifyPendingWriteChanges();
  } finally {
    db.close();
  }
}

// Edit the original row in one transaction. Never recreate a delivered row
// or change its key, queue order, or ownership.
export async function reviseUnsentProposal(
  clientWriteId: string,
  proposalId: string,
  taskId: string,
  time: { proposed_start: string; proposed_end: string } | null,
) {
  if (!hasIndexedDb()) throw new Error("Device storage is unavailable.");
  const session = guardDeviceAccount();
  const db = await openDatabase();
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const row = await requestToPromise(
      store.index(CLIENT_WRITE_ID_INDEX).get(clientWriteId) as IDBRequest<
        PendingWrite | undefined
      >,
    );
    // An old tab may have an acceptance key without a device entry.
    // Only an actual empty read can distinguish that from a refused write.
    if (!row) {
      await transactionDone(tx);
      return session.isCurrent() ? null : false;
    }
    if (
      !session.isCurrent() ||
      (row.entity !== "proposal_create" &&
        row.entity !== "task_draft_accept") ||
      !maySendAs(row.owner_user_id, session.account) ||
      row.payload.workflow_proposal_id !== proposalId ||
      row.payload.workflow_task_id !== taskId ||
      row.payload.proposal_change === "reject"
    )
      return false;
    // Once a send starts, absence of a reply is not evidence of absence.
    // Keep its key until the account has acknowledged the rejection too.
    if (!time && row.entity === "proposal_create" && !row.proposal_attempted) {
      store.delete(row.seq);
    } else {
      store.put({
        ...row,
        payload: {
          ...row.payload,
          ...time,
          // A fresh triage accept still owes the task, but no longer a proposal.
          ...(!time && !row.proposal_attempted
            ? { proposed_start: null, proposed_end: null }
            : {}),
          proposal_change: time ? "edit" : "reject",
        },
      });
    }
    await transactionDone(tx);
    notifyPendingWriteChanges();
    return true;
  } finally {
    db.close();
  }
}

// A preceding network call can leave this pass holding an obsolete snapshot.
// Claim the current revision by key before sending. A concurrent rejection
// either wins this transaction (no send) or leaves a durable follow-up.
export async function currentProposalCreate<T extends PendingWritePayload>(
  snapshot: PendingWrite<T>,
  mode: "read" | "send" | "confirm" = "read",
): Promise<PendingWrite<T> | null> {
  const session = guardDeviceAccount();
  const db = await openDatabase();
  try {
    const tx = db.transaction(
      STORE_NAME,
      mode === "send" ? "readwrite" : "readonly",
    );
    const row = await requestToPromise(
      tx
        .objectStore(STORE_NAME)
        .index(CLIENT_WRITE_ID_INDEX)
        .get(snapshot.client_write_id) as IDBRequest<
        PendingWrite<T> | undefined
      >,
    );
    session.assertCurrent();
    if (
      !row ||
      row.seq !== snapshot.seq ||
      row.entity !== snapshot.entity ||
      (row.entity !== "proposal_create" &&
        row.entity !== "task_draft_accept") ||
      row.owner_user_id !== snapshot.owner_user_id ||
      !maySendAs(row.owner_user_id)
    )
      return null;
    if (mode !== "read" && !sameAttempt(row, snapshot)) return null;
    if (mode === "send" && !row.proposal_attempted) {
      row.proposal_attempted = true;
      tx.objectStore(STORE_NAME).put(row);
      await transactionDone(tx);
      notifyPendingWriteChanges();
      session.assertCurrent();
    }
    return row;
  } finally {
    db.close();
  }
}

/** Keep which account row this draft already is. Once that row is moved, its
 * first time no longer finds it, and a retry would make a second one. */
export async function rememberProposalRow(
  write: PendingWrite,
  accountId: string,
) {
  const db = await openDatabase();
  try {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const row: PendingWrite | undefined = await requestToPromise(
      store.get(write.seq),
    );
    // The person may have moved the draft again meanwhile. It is still this row.
    if (
      row?.client_write_id === write.client_write_id &&
      row.owner_user_id === write.owner_user_id
    )
      store.put({ ...row, proposal_account_id: accountId });
    await transactionDone(tx);
  } finally {
    db.close();
  }
}

function sameAttempt(current: PendingWrite, attempted: PendingWrite): boolean {
  return (
    current.seq === attempted.seq &&
    current.client_write_id === attempted.client_write_id &&
    current.owner_user_id === attempted.owner_user_id &&
    current.entity === attempted.entity &&
    current.created_at === attempted.created_at &&
    JSON.stringify(current.payload) === JSON.stringify(attempted.payload)
  );
}

// Without Web Locks a peer can drain or replace the rest of our snapshot.
// This narrows the race but cannot serialize sends after this read.
async function stillQueued(attempt: PendingWrite): Promise<boolean> {
  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readonly");
    const current = await requestToPromise(
      transaction.objectStore(STORE_NAME).get(attempt.seq) as IDBRequest<
        PendingWrite | undefined
      >,
    );
    await transactionDone(transaction);
    return !!current && sameAttempt(current, attempt);
  } finally {
    db.close();
  }
}

/** Annul a local action and its undo only if both original records still exist. */
export async function cancelPendingWritePair(
  target: PendingWrite,
  undo: PendingWrite,
  assertSession: () => void,
): Promise<boolean> {
  if (undo.seq <= target.seq) return false;
  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const read = (seq: number) =>
      requestToPromise(store.get(seq) as IDBRequest<PendingWrite | undefined>);
    const [currentTarget, currentUndo] = await Promise.all([
      read(target.seq),
      read(undo.seq),
    ]);
    const unchanged = (
      current: PendingWrite | undefined,
      snapshot: PendingWrite,
    ) =>
      !!current &&
      sameAttempt(current, snapshot) &&
      current.last_attempt_failed === snapshot.last_attempt_failed &&
      current.last_attempt_failed_at === snapshot.last_attempt_failed_at &&
      current.last_attempt_failure_kind === snapshot.last_attempt_failure_kind;
    const matches =
      unchanged(currentTarget, target) && unchanged(currentUndo, undo);
    if (matches) {
      assertSession();
      try {
        store.delete(target.seq);
        store.delete(undo.seq);
      } catch (error) {
        transaction.abort();
        throw error;
      }
    }
    await transactionDone(transaction);
    if (matches) notifyPendingWriteChanges();
    return matches;
  } finally {
    db.close();
  }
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
export async function markPendingWriteAttemptSynced(
  attempted: PendingWrite,
  canAcknowledge: () => boolean,
  pass: readonly PendingWrite[],
  result?: HandlerResult,
  owner?: string,
  queued?: Map<number, PendingWrite>,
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
  let announceDraft = false;
  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const current = await requestToPromise(
      store
        .index(CLIENT_WRITE_ID_INDEX)
        .get(attempted.client_write_id) as IDBRequest<PendingWrite | undefined>,
    );

    if (!canAcknowledge()) return;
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
    const matches =
      current && sameAttempt(current, attempted) && canAcknowledge();
    if (matches) {
      // A confirmed newer time supersedes older edits to this owner's same
      // proposal, even if an earlier send failed. Retire only exact attempts
      // from this pass, in the same transaction as the newer confirmation.
      if (
        attempted.entity === "proposal_edit" ||
        attempted.entity === "proposal_reject"
      ) {
        const older = pass.filter((row) => supersedesEdit(attempted, row));
        for (const candidate of older) {
          const latest = await requestToPromise(
            store.get(candidate.seq) as IDBRequest<PendingWrite | undefined>,
          );
          if (latest && sameAttempt(latest, candidate)) {
            store.delete(latest.seq);
            changed.set(latest.seq, null);
          }
        }
      }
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
      if (!row) queued?.delete(seq);
      else if (queued?.has(seq)) queued.set(seq, row);
    }
    // A peer looking up a delivered draft needs its receipt to be readable
    // when it gets the signal, even on a slow device.
    if (matches && attempted.entity === "proposal_create") announceDraft = true;
    else if (matches) notifyPendingWriteChanges();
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
  if (announceDraft) notifyPendingWriteChanges();
}

/**
 * Record a handler failure, or clear the previous failure when the new
 * attempt's outcome is unknown. Never replace the payload of a newer edit.
 *
 * The record may have been re-enqueued while the handler was in flight. In
 * that case its newer payload is authoritative, so leave it untouched rather
 * than copying failure metadata from the older snapshot onto it.
 *
 * `failureKind` is the safe classification of THIS attempt only, already
 * resolved by the caller via `getPersistenceFailureKind` — this function
 * never inspects the thrown value itself and never stores anything beyond
 * that one allowlisted string. An inconclusive retry cannot disprove a
 * content refusal for the same payload. Keep its recovery copy available.
 */
async function setPendingWriteFailure(
  attempted: PendingWrite,
  failureKind: PersistenceFailureKind | undefined,
  isCurrent: () => boolean,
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

    const matches = current && sameAttempt(current, attempted) && isCurrent();
    if (matches && failureKind !== undefined) {
      store.put({
        ...current,
        last_attempt_failed: true,
        last_attempt_failed_at: new Date().toISOString(),
        last_attempt_failure_kind:
          failureKind === "unknown" &&
          current.last_attempt_failure_kind === "invalid-write"
            ? "invalid-write"
            : failureKind,
      });
    } else if (
      matches &&
      current.last_attempt_failed &&
      current.last_attempt_failed_at === attempted.last_attempt_failed_at
    ) {
      delete current.last_attempt_failed;
      delete current.last_attempt_failed_at;
      delete current.last_attempt_failure_kind;
      store.put(current);
    }

    await transactionDone(transaction);
    if (matches) notifyPendingWriteChanges();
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
 * reported as `skipped` and also stays queued. A send deadline reports an
 * unknown result to the caller. The turn ends on settlement or the hard
 * limit. An unresolved attempt retains its original key for later replay.
 */
export function replayPendingWrites(
  handlers: PendingWriteHandlers,
  canSend: () => boolean = () => true,
  onLateDelivery?: () => void,
): Promise<ReplaySummary> {
  // Handlers were created for this session. A waiting tab may have signed
  // out and back in before the preceding tab released the lock.
  const session = guardDeviceAccount();
  let deferred = false;
  return withPendingWriteReplayLock<ReplaySummary>(
    (report) =>
      replayPendingWritesUnlocked(
        handlers,
        session,
        report,
        canSend,
        onLateDelivery,
        deferred,
      ),
    () => {
      deferred = true;
      return { synced: 0, failed: 0, skipped: 0, deferred: true };
    },
  );
}

// A placement may link a task to a block or proposal. Propagate the
// hold through those aliases, even if later rows know only one of them.
function independentTail(head: PendingWrite, tail: PendingWrite[]) {
  const held = new Set<string>();
  function targets(row: PendingWrite) {
    const keys = ["write:" + row.client_write_id];
    if (!row.payload || typeof row.payload !== "object") return keys;
    for (const [field, value] of Object.entries(row.payload)) {
      if (typeof value !== "string" || !value) continue;
      const match =
        /^(?:workflow_|persisted_)?(task|proposal|block|session|capture)_id$/.exec(
          field,
        );
      if (match) keys.push(match[1] + ":" + value);
      if (field.endsWith("_write_id")) keys.push("write:" + value);
      if (field === "period_start") keys.push(row.entity + ":" + value);
    }
    for (const key of Object.values(row.parents ?? {}))
      keys.push("write:" + key);
    return keys;
  }
  for (const key of targets(head)) held.add(key);
  return tail.filter((row) => {
    const keys = targets(row);
    if (!keys.some((key) => held.has(key))) return true;
    for (const key of keys) held.add(key);
    return false;
  });
}
function supersedesEdit(newer: PendingWrite, older: PendingWrite): boolean {
  if (
    (newer.entity !== "proposal_edit" && newer.entity !== "proposal_reject") ||
    older.entity !== "proposal_edit"
  )
    return false;
  const id = newer.payload.persisted_proposal_id;
  return (
    newer.seq > older.seq &&
    newer.owner_user_id === older.owner_user_id &&
    typeof id === "string" &&
    id.length > 0 &&
    older.payload.persisted_proposal_id === id
  );
}

async function replayPendingWritesUnlocked(
  handlers: PendingWriteHandlers,
  session: ReturnType<typeof guardDeviceAccount>,
  report: (summary: ReplaySummary) => void,
  canSend: () => boolean,
  onLateDelivery: (() => void) | undefined,
  deferred: boolean,
  remaining?: PendingWrite[],
): Promise<ReplaySummary> {
  const summary: ReplaySummary = { synced: 0, failed: 0, skipped: 0 };
  // A pass admitted late, including a resumed tail, has no waiting caller.
  // Otherwise the first timeout fixes how many deliveries the caller saw.
  let reported = deferred ? 0 : undefined;
  const settled = await listSettledWrites();
  // Even a resumed tail needs the full dependency graph. Only unchanged
  // members of that tail can take this turn, never the uncertain head.
  const queued = new Map(settled.map((row) => [row.seq, row]));
  const writes = remaining
    ? remaining.filter((row) => {
        const current = queued.get(row.seq);
        return current && sameAttempt(current, row);
      })
    : settled;
  const refusedForGood = new Set<number>();
  for (const [index, { seq }] of writes.entries()) {
    if (!session.isCurrent()) break;
    const snapshot = queued.get(seq);
    if (!snapshot || !maySendAs(snapshot.owner_user_id)) continue;
    let candidate: PendingWrite | null = snapshot;
    if (
      snapshot.entity === "proposal_create" ||
      (snapshot.entity === "task_draft_accept" &&
        snapshot.payload.workflow_proposal_id)
    ) {
      try {
        candidate = await currentProposalCreate(snapshot);
      } catch {
        // A failed verification must not send stale data or block other writes.
        summary.skipped += 1;
        continue;
      }
    }
    if (!candidate || !session.isCurrent()) continue;
    const row = candidate;
    queued.set(seq, row);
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

    // Retain earlier attempts until confirmation, but send only the latest time.
    if (
      row.entity === "proposal_edit" &&
      writes.some((candidate) => supersedesEdit(candidate, row))
    ) {
      summary.skipped += 1;
      continue;
    }
    // Work made signed out belongs with the work it names, so it also waits
    // while that is held for another account.
    //
    // An undo may still find its block in the account while the answer about its
    // placement is outstanding, so it is the only one that is let through.
    //
    // Waiting is not a second failure, so the parent's own failure keeps its
    // recovery action. Only a refusal in this pass releases children.
    // Account rules can change, so past refusals never suppress a retry.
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

    // A parent refused in this pass has no account id to link now.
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

    if (!(await stillQueued(write))) continue;
    // The auth revision can stay unchanged when a read pauses delivery.
    // Recheck after the last await, including a tail resumed under a new lock.
    if (!session.isCurrent() || !canSend()) break;

    // Give an issued request time to settle after the caller stops waiting.
    // A handler ignoring cancellation must not own the origin lock forever.
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reported ??= summary.synced;
      report({ ...summary, unknown: 1 });
      controller.abort();
      if (
        write.last_attempt_failed &&
        write.last_attempt_failure_kind !== "invalid-write"
      )
        void setPendingWriteFailure(write, undefined, session.isCurrent).catch(
          () => {},
        );
    }, SEND_WAIT_MS);
    let limit: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      limit = setTimeout(
        () => reject(new Error("Replay deadline")),
        SEND_LIMIT_MS,
      );
    });
    let result: HandlerResult;
    try {
      result = await Promise.race([
        handler(write, controller.signal),
        deadline,
      ]);
    } catch (error) {
      if (!session.isCurrent()) break;
      if (timedOut) {
        summary.unknown = 1;
        // End this pass. Give the untouched tail its own turn, behind any
        // waiting peers. Do not immediately retry the uncertain head.
        const tail = independentTail(write, writes.slice(index + 1));
        if (tail.length) {
          void withPendingWriteReplayLock<ReplaySummary>(
            (nextReport) =>
              replayPendingWritesUnlocked(
                handlers,
                session,
                nextReport,
                canSend,
                onLateDelivery,
                true,
                tail,
              ),
            () => ({ synced: 0, failed: 0, skipped: 0, deferred: true }),
          ).catch(() => {});
        }
        break;
      }
      if (isRefusedForGood(error)) refusedForGood.add(row.seq);
      // Failure evidence must never replace the original durable record or
      // turn a handled failure into a rejected replay. If this best-effort
      // write fails, the next drain still gets its normal retry opportunity.
      //
      // #967 typed failure category: `getPersistenceFailureKind` reads only
      // a genuine, allowlisted classification off a `PersistenceWriteError`
      // — it never inspects raw provider detail, and this call site never
      // stores anything beyond its return value.
      const kind = isRefusedForGood(error)
        ? "invalid-write"
        : getPersistenceFailureKind(error);
      // While the write it needs is still on the device, it may yet be linked.
      const failureKind =
        kind === "unlinked" && waiting.length > 0 ? "unknown" : kind;
      try {
        await setPendingWriteFailure(write, failureKind, session.isCurrent);
      } catch {
        // The original write remains queued even when its local evidence
        // cannot be stored (for example, a quota or IndexedDB failure).
      }
      summary.failed += 1;
      continue;
    } finally {
      clearTimeout(timer);
      clearTimeout(limit);
    }

    try {
      if (timedOut && !session.isCurrent()) break;
      const ids = result && "delivered" in result ? result.delivered : null;
      await markPendingWriteAttemptSynced(
        row,
        () => !timedOut || session.isCurrent(),
        writes,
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

  if (
    reported !== undefined &&
    summary.synced > reported &&
    session.isCurrent()
  )
    onLateDelivery?.();
  return summary;
}
