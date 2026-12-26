/**
 * What a delivered write leaves behind on this device.
 *
 * A tab that never saw the delivery can still queue work behind it: minutes on
 * a task another tab has just sent. The receipt keeps the account ids that the
 * delivered write produced, under its exact `client_write_id`, so that later
 * work finds them from any tab. It holds ids and times only, never the
 * person's text.
 *
 * It has a database of its own. A tab that still runs an older build lists and
 * downloads every row of the journal's store, whoever owns it, and a new store
 * in that database would need an upgrade that locks the old tab out.
 *
 * So a receipt and its journal row cannot change in one transaction. The row
 * goes first, together with the ids for the rows that wait behind it, and the
 * receipt follows. A tab that dies in between leaves no receipt.
 *
 * A tab also remembers them by the same key (`deliveredAs`), for the moment
 * between a delivery and the refresh that shows the account row.
 *
 * Bounded by age and per account. Every function here is best effort: without
 * a receipt the account is asked by the same exact key.
 */
import type { DeliveredIds } from "./deliveredLinks";
import { getDeviceAccount } from "./deviceAccount";
import type { PendingWriteEntity } from "./pendingWriteJournal";

const DB_NAME = "lifeos-delivery-receipts";
const DB_VERSION = 1;
const STORE_NAME = "receipts";
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PER_ACCOUNT = 200;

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

const settled = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/** Run `work` in one transaction, or give `fallback` if the device cannot. */
async function withStore<T>(
  mode: IDBTransactionMode,
  fallback: T,
  work: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
  let db: IDBDatabase | undefined;
  try {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME, {
        keyPath: "seq",
        autoIncrement: true,
      });
    };
    db = await settled(request);
    const transaction = db.transaction(STORE_NAME, mode);
    const done = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
    const [result] = await Promise.all([
      work(transaction.objectStore(STORE_NAME)),
      done,
    ]);
    return result;
  } catch {
    return fallback;
  } finally {
    db?.close();
  }
}

const known = new Map<string, DeliveryReceipt>();

export async function listReceipts(): Promise<DeliveryReceipt[]> {
  const receipts = await withStore(
    "readonly",
    [] as DeliveryReceipt[],
    (store) => settled(store.getAll() as IDBRequest<DeliveryReceipt[]>),
  );
  for (const receipt of receipts) known.set(receipt.key, receipt);
  return receipts;
}

/**
 * What was delivered under this exact key to the account signed in now, as far
 * as this tab has seen: by itself, or in the receipts it last read.
 */
export function deliveredAs(key: string): DeliveredIds | undefined {
  const receipt = known.get(key);
  return receipt?.owner === (getDeviceAccount() ?? null)
    ? receipt.ids
    : undefined;
}

/** Has any account received it, as far as this tab has seen? */
export const wasDelivered = (key: string): boolean => known.has(key);

export const clearReceipts = (): Promise<void> => {
  known.clear();
  return withStore("readwrite", undefined, async (store) => {
    store.clear();
  });
};

/** Keep one receipt, and drop those too old or beyond their account's share. */
export const keepReceipt = (receipt: DeliveryReceipt): Promise<void> => {
  known.set(receipt.key, receipt);
  return withStore("readwrite", undefined, async (store) => {
    const older = await settled(
      store.getAll() as IDBRequest<(DeliveryReceipt & { seq: number })[]>,
    );
    store.add(receipt);
    let kept = 1;
    for (const { seq, key, owner, delivered_at } of older.reverse()) {
      const expired = Date.now() - Date.parse(delivered_at) > MAX_AGE_MS;
      if (
        key === receipt.key ||
        expired ||
        (owner === receipt.owner && ++kept > MAX_PER_ACCOUNT)
      )
        store.delete(seq);
    }
  });
};
