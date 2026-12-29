/**
 * #737 C1 re-score GAP 3 — the device-durable home for an UNACCEPTED triage
 * draft.
 *
 * ## The gap this closes
 *
 * Sort a capture, edit the draft, close the tab, open a new one: the draft was
 * gone and the capture came back as "Captured, not sorted yet". It survived a
 * reload only because `WorkflowContext` mirrors the whole reducer state to
 * `sessionStorage`, and `sessionStorage` is scoped to ONE TAB. #778 made the
 * ACCEPTED draft durable; the pending one, including every edit made to it,
 * still died with the tab.
 *
 * ## WHY THIS IS NOT A PENDING WRITE, AND MUST NOT BE ONE
 *
 * The obvious move is to journal it like everything else in this folder. Three
 * places in the codebase already rule that out, and they were written before
 * this gap was found:
 *
 *  - `pendingWriteJournal.ts` declares `draft_edit` as an entity and
 *    deliberately leaves it unenqueued, with the rule stated in
 *    `durableWrites.ts`: "NEVER journal an entity before its handler exists.
 *    An unhandled entity is kept forever, so 'enqueue it now, wire it later'
 *    builds an unbounded queue on the user's device."
 *  - `TaskDraftAcceptWritePayload` records why no handler can exist: "a draft
 *    edit with no accept has no server destination and is deliberately NOT
 *    journalled."
 *  - `statusVocabulary.ts` classifies it with the writes that have "no
 *    device-durable home and no re-send path".
 *
 * A journal entry is a PROMISE TO THE ACCOUNT. A pending draft is not a
 * promise to anything: the user has not decided yet, and there is no row for
 * it to become until they do. Journaling it would put an entry in a FIFO queue
 * that no handler can ever drain, where it would be counted as `skipped` on
 * every replay for the life of the device — and it would make the "LifeOS will
 * add it to your account" sentence attach to work that is going nowhere.
 *
 * So this is a different tier with a different contract:
 *
 *  | | pending-writes journal | this draft store |
 *  |---|---|---|
 *  | holds | writes owed to the account | work in progress |
 *  | drained by | `replayDurableWrites` | nothing, ever |
 *  | removed when | the account took it | never — a decision is kept as the draft's status |
 *  | ordering | strict FIFO, by `seq` | none needed — no replay |
 *  | key | `seq`, `client_write_id` indexed | the draft's own id |
 *
 * Because nothing replays, none of the journal's hard-won ordering machinery
 * applies: the store is keyed by the draft id and last-write-wins, which is
 * exactly right for a record whose only reader is the next mount.
 *
 * The moment a draft IS accepted it becomes a real `task_draft_accept`
 * journal entry (#778) — the two tiers hand over at the decision. What stays
 * here is only the record that the draft was decided (bug hunts #8 and #12),
 * never an undecided copy, so no work lives in both. Decided records are not
 * pruned yet; each is one small draft object.
 *
 * ## Conventions
 *
 * Mirrored from `pendingWriteJournal.ts` and `lib/capture/offlineQueue.ts`:
 * promise-wrapped IndexedDB callbacks, no runtime dependency beyond the
 * browser's `indexedDB` global (tests polyfill it with `fake-indexeddb`).
 *
 * No-IndexedDB behavior (SSR / private mode / a blocking extension): reads
 * degrade to "nothing stored". Writes THROW, on the same reasoning the journal
 * gives: the caller must be able to tell the user their work is only in this
 * tab rather than silently implying otherwise. `WorkflowContext` catches that
 * throw into the same `storage: "blocked"` banner the `sessionStorage` mirror
 * already raises.
 */

import type { Phase2TaskDraft } from "@lifeos/schemas";
import { getDeviceAccount, guardDeviceAccount } from "./deviceAccount";
import { listReceipts } from "./deliveryReceipts";
import { preferStoredDraft } from "./draftRevision";

/**
 * A draft with the key under which its thought was queued. A tab that restores
 * the draft may not hold the thought, and its number alone proves nothing.
 */
export type DeviceTaskDraft = Phase2TaskDraft & { capture_write_id?: string };

/** Compare only the shared identity and editable fields, not linkage metadata. */
export function samePendingDraft(
  saved: Phase2TaskDraft,
  draft: Phase2TaskDraft,
) {
  return (
    saved.status === "pending" &&
    draft.status === "pending" &&
    saved.id === draft.id &&
    saved.user_id === draft.user_id &&
    saved.capture_item_id === draft.capture_item_id &&
    saved.created_at === draft.created_at &&
    saved.title === draft.title &&
    saved.first_tiny_step === draft.first_tiny_step &&
    saved.area_id === draft.area_id &&
    saved.description === draft.description
  );
}

/** The drafts as the device keeps them, each naming its thought if known. */
export function withCaptureKeys(
  drafts: readonly DeviceTaskDraft[],
  captures: readonly { id: string; client_capture_id?: string | null }[],
): DeviceTaskDraft[] {
  const keys = new Map(captures.map((row) => [row.id, row.client_capture_id]));
  return drafts.map((draft) => {
    const key = draft.capture_write_id ?? keys.get(draft.capture_item_id);
    return key ? { ...draft, capture_write_id: key } : draft;
  });
}

const DB_NAME = "lifeos-triage-drafts";
const DB_VERSION = 1;
const STORE_NAME = "drafts";

/**
 * One stored draft. `saved_at` is diagnostic only — nothing orders or expires
 * on it, because nothing replays this store.
 */
export interface StoredTaskDraft {
  // Legacy string keys have no trustworthy owner. Keep them untouched.
  id: string | [number, string, string];
  owner_user_id?: string | null;
  draft: DeviceTaskDraft;
  saved_at: string;
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== "undefined";
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Failed to open the draft store."));
  });
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Draft-store request failed."));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("Draft-store transaction failed."));
    transaction.onabort = () =>
      reject(
        transaction.error ?? new Error("Draft-store transaction aborted."),
      );
  });
}

type CaptureEvidence = {
  id: string;
  user_id: string;
  client_capture_id?: string | null;
};

const accountId = (id: string) =>
  /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);

/**
 * The prior store keyed drafts by a string, without an owner. Only a
 * matching account capture or its exact delivery receipt can recover one.
 * Local numbers can repeat, and a signed-out row is never a legacy row.
 * Keep the source intact. The normal draft mirror saves the recovered
 * copy under the account, and that copy wins on all subsequent reads.
 */
async function recoverLegacyDrafts(
  records: StoredTaskDraft[],
  owner: string,
  captures: readonly CaptureEvidence[],
) {
  const legacy = records.filter(
    (row) =>
      row?.draft &&
      typeof row.id === "string" &&
      row.id === row.draft.id &&
      row.owner_user_id === undefined,
  );
  if (!legacy.length) return [];
  const owned = new Set(
    records
      .filter((row) => row?.draft && row.owner_user_id === owner)
      .map((row) => row.draft.id),
  );
  const byId = new Map<string, string | null | undefined>();
  const byKey = new Map<string, string | null>();
  function index(id: string, key: string | null | undefined, matches: boolean) {
    if (!accountId(id)) return;
    const prior = byId.get(id);
    if (!matches || prior === null || (prior && key && prior !== key)) {
      byId.set(id, null);
    } else {
      byId.set(id, prior || key || undefined);
    }
    if (key) {
      byKey.set(
        key,
        matches && (!byKey.has(key) || byKey.get(key) === id) ? id : null,
      );
    }
  }
  // A recovered copy has a known owner even if the delivery receipt is
  // gone. Another account can use the same client key for a different
  // capture. Keep the original record, but do not recover its text twice.
  for (const row of records) {
    if (!row?.draft || !row.owner_user_id || row.owner_user_id === owner)
      continue;
    const { capture_item_id: id, capture_write_id: key } = row.draft;
    if (accountId(id)) byId.set(id, null);
    if (key) byKey.set(key, null);
  }
  for (const row of captures) {
    index(row.id, row.client_capture_id, row.user_id === owner);
  }
  for (const receipt of await listReceipts()) {
    if (receipt.parent === "capture" && receipt.ids.captureId) {
      index(
        receipt.ids.captureId,
        receipt.key,
        receipt.owner === owner &&
          (!receipt.ids.userId || receipt.ids.userId === owner),
      );
    }
  }
  const restored: DeviceTaskDraft[] = [];
  for (const { draft } of legacy) {
    if (owned.has(draft.id)) continue;
    const key = draft.capture_write_id;
    const id = accountId(draft.capture_item_id)
      ? draft.capture_item_id
      : key && byKey.get(key);
    if (!id || !byId.has(id) || byId.get(id) === null) continue;
    if (key && byKey.get(key) !== id) continue;
    restored.push({ ...draft, capture_item_id: id });
  }
  return restored;
}

/**
 * Only this owner's drafts. Order is unspecified and no caller may
 * depend on it: the reducer keys drafts by id, and there is no replay to
 * sequence.
 */
export async function listStoredTaskDrafts(
  onWaiting?: (
    count: number,
    ids: ReadonlySet<string>,
    excluded: ReadonlySet<string>,
  ) => void,
  captures: readonly CaptureEvidence[] = [],
): Promise<Phase2TaskDraft[]> {
  const session = guardDeviceAccount();
  const owner = session.account ?? null;
  if (!hasIndexedDb()) {
    onWaiting?.(0, new Set(), new Set());
    return [];
  }

  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readonly");
    const records = await requestToPromise(
      transaction.objectStore(STORE_NAME).getAll() as IDBRequest<
        StoredTaskDraft[]
      >,
    );
    await transactionDone(transaction);
    const recovered = owner
      ? await recoverLegacyDrafts(records, owner, captures)
      : [];
    try {
      session.assertCurrent();
    } catch {
      return [];
    }
    if (onWaiting) {
      const waiting = new Set<string>(),
        excluded = new Set(recovered.map((draft) => draft.id));
      for (const row of records) {
        if (!row?.draft) continue;
        const { id, status } = row.draft;
        if (row.owner_user_id === owner) excluded.add(id);
        else if (row.owner_user_id == null) {
          if (status === "pending") waiting.add(id);
          else excluded.add(id);
        }
      }
      for (const id of excluded) waiting.delete(id);
      onWaiting(waiting.size, waiting, excluded);
    }
    return records
      .filter(
        (record) =>
          record?.draft &&
          record.owner_user_id === owner &&
          Array.isArray(record.id) &&
          record.id[2] === record.draft.id,
      )
      .map((record) => record.draft)
      .concat(recovered);
  } finally {
    db.close();
  }
}

export async function storedTaskDraftCount(): Promise<number> {
  return (await listStoredTaskDrafts()).length;
}

/**
 * Save `drafts` to the device: upsert each one, by id.
 *
 * ## Never remove by absence (bug hunt #12)
 *
 * Every open LifeOS tab calls this with ITS OWN drafts. This used to delete
 * every stored draft not in the list, so two open tabs erased each other's
 * pending drafts: close one and its sort results and edits were gone. A
 * draft that one tab does not hold is not a draft the user decided about.
 *
 * ## A decision is final (bug hunt #8)
 *
 * The caller passes decided drafts (accepted or rejected) too, and the
 * stored copy keeps that status, so a new tab knows the thought was already
 * sorted. Once a stored draft is decided, an undecided copy of it (another
 * tab's older state) never overwrites it.
 *
 * ONE TRANSACTION for the read and the writes, so a tab that dies mid-write
 * cannot leave a half-applied set.
 *
 * THE CALLER MUST NOT CALL THIS BEFORE `listStoredTaskDrafts` HAS RESOLVED:
 * an older pending copy written first would be harmless now, but the restore
 * is still what brings this device's drafts into a fresh tab.
 */
export async function reconcileStoredTaskDrafts(
  drafts: readonly Phase2TaskDraft[],
  owner: string | null = getDeviceAccount() ?? null,
): Promise<void> {
  if (!hasIndexedDb()) {
    throw new Error(
      "Cannot save this draft: IndexedDB is unavailable in this environment.",
    );
  }

  const savedAt = new Date().toISOString();

  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);

    // Read INSIDE the transaction. Awaiting a promise settled from an
    // IndexedDB success callback resumes on a microtask, which runs before
    // the transaction can auto-commit, so the read and the writes stay
    // atomic (the same idiom `enqueuePendingWrite` uses).
    const existing = await requestToPromise(
      store.getAll() as IDBRequest<StoredTaskDraft[]>,
    );
    const owned = new Map(
      existing
        .filter((record) => record?.draft && record.owner_user_id === owner)
        .map((record) => [record.draft.id, record.draft]),
    );

    for (const draft of drafts) {
      if (preferStoredDraft(owned.get(draft.id), draft)) continue;
      store.put({
        id: [owner === null ? 0 : 1, owner ?? "", draft.id],
        owner_user_id: owner,
        draft,
        saved_at: savedAt,
      } satisfies StoredTaskDraft);
    }

    await transactionDone(transaction);
  } finally {
    db.close();
  }
}

// A decision belongs to the row the person reviewed. Checking before
// opening the write transaction lets another tab edit in between.
export async function decideStoredTaskDraft(
  draft: DeviceTaskDraft,
  status: "accepted" | "rejected",
  owner: string | null,
  stillCurrent: () => boolean,
): Promise<DeviceTaskDraft | null> {
  const account = guardDeviceAccount();
  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const id: [number, string, string] = [
      owner === null ? 0 : 1,
      owner ?? "",
      draft.id,
    ];
    const record = await requestToPromise(
      store.get(id) as IDBRequest<StoredTaskDraft | undefined>,
    );
    const stored = record?.draft;
    const changed =
      stored &&
      (!samePendingDraft(stored, draft) || preferStoredDraft(stored, draft));
    if (!changed && account.isCurrent() && stillCurrent()) {
      store.put({
        id,
        owner_user_id: owner,
        saved_at: new Date().toISOString(),
        draft: { ...stored, ...draft, status },
      } satisfies StoredTaskDraft);
    }
    await transactionDone(transaction);
    account.assertCurrent();
    return changed ? stored : null;
  } finally {
    db.close();
  }
}

/** Drop everything. Used by tests and by a full reset of the workflow state. */
export async function clearStoredTaskDrafts(): Promise<void> {
  if (!hasIndexedDb()) {
    return;
  }

  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    transaction.objectStore(STORE_NAME).clear();
    await transactionDone(transaction);
  } finally {
    db.close();
  }
}
