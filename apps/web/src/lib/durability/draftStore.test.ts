import "fake-indexeddb/auto";
import { getDeviceAccount, setDeviceAccount } from "./deviceAccount";
import { clearReceipts, keepReceipt } from "./deliveryReceipts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyWorkflowState } from "../workflow/shared";
import { editDraft } from "../workflow/triage";
import type { Phase2TaskDraft } from "@lifeos/schemas";
import {
  clearStoredTaskDrafts,
  listStoredTaskDrafts,
  reconcileStoredTaskDrafts,
  storedTaskDraftCount,
  type DeviceTaskDraft,
} from "./draftStore";

/**
 * #737 C1 re-score GAP 3 — the draft store's own contract, without React.
 *
 * The guard test (`src/__tests__/durableTriageDraftGuard.test.tsx`) proves the
 * provider uses this correctly; these prove the store itself behaves, so a
 * failure tells you which of the two moved.
 */

function makeDraft(
  overrides: Partial<Phase2TaskDraft> & { id: string },
): Phase2TaskDraft {
  return {
    user_id: "user-1",
    capture_item_id: "capture-1",
    area_id: "area-1",
    title: `Draft ${overrides.id}`,
    description: null,
    confidence: 0.8,
    estimated_minutes_low: 30,
    estimated_minutes_high: 60,
    first_tiny_step: null,
    breakdown: null,
    person_mentions: [],
    is_commitment: false,
    status: "pending",
    created_at: "2026-05-08T12:00:00.000Z",
    ...overrides,
  } as Phase2TaskDraft;
}

beforeEach(async () => {
  await clearStoredTaskDrafts();
});

afterEach(async () => {
  await clearStoredTaskDrafts();
});

async function seedLegacy(...drafts: DeviceTaskDraft[]) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("lifeos-triage-drafts");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const tx = db.transaction("drafts", "readwrite");
    for (const draft of drafts) {
      tx.objectStore("drafts").put({ id: draft.id, draft });
    }
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

describe("first tab after upgrading the unowned store", () => {
  const captureId = "11111111-1111-4111-8111-111111111111";
  const accountCapture = {
    id: captureId,
    user_id: "a",
    client_capture_id: "write-a",
  };
  const pending = {
    ...makeDraft({ id: "edited", title: "Edited before upgrade" }),
    capture_write_id: "write-a",
  };
  const prior = getDeviceAccount();

  afterEach(async () => {
    setDeviceAccount(prior);
    await clearReceipts();
  });

  it("recovers an edit and a prior decision when the account read lands late", async () => {
    const decided = makeDraft({
      id: "decided",
      capture_item_id: captureId,
      status: "rejected",
    });
    await seedLegacy(pending, decided, makeDraft({ id: "unknown" }));
    setDeviceAccount("b");
    expect(await listStoredTaskDrafts(undefined, [accountCapture])).toEqual([]);
    setDeviceAccount("a");
    expect(await listStoredTaskDrafts()).toEqual([]);
    const waiting: number[] = [];
    const restored = await listStoredTaskDrafts(
      (n) => waiting.push(n),
      [accountCapture],
    );
    expect(restored).toEqual(
      expect.arrayContaining([
        { ...pending, capture_item_id: captureId },
        decided,
      ]),
    );
    expect(restored).toHaveLength(2);
    expect(waiting).toEqual([1]);
    await reconcileStoredTaskDrafts([
      { ...pending, status: "accepted", capture_item_id: captureId },
    ]);
    const next = await listStoredTaskDrafts(undefined, [accountCapture]);
    expect(
      next.filter((d) => d.id === pending.id).map((d) => d.status),
    ).toEqual(["accepted"]);
  });

  it("restores through a capture receipt only for its owner, even before account readback", async () => {
    await seedLegacy(pending);
    await keepReceipt({
      key: "write-a",
      parent: "capture",
      ids: { captureId, userId: "a" },
      owner: "a",
      delivered_at: new Date().toISOString(),
      not_for: [],
    });
    for (const owner of [null, "b", undefined]) {
      setDeviceAccount(owner);
      expect(await listStoredTaskDrafts()).toEqual([]);
    }
    setDeviceAccount("a");
    expect(await listStoredTaskDrafts()).toEqual([
      { ...pending, capture_item_id: captureId },
    ]);
  });

  it("does not recover one legacy edit again for a second owner with the same capture key", async () => {
    await seedLegacy(pending);
    setDeviceAccount("a");
    const first = await listStoredTaskDrafts(undefined, [accountCapture]);
    expect(first).toEqual([{ ...pending, capture_item_id: captureId }]);
    await reconcileStoredTaskDrafts(first);
    setDeviceAccount("b");
    const other = {
      ...accountCapture,
      id: "22222222-2222-4222-8222-222222222222",
      user_id: "b",
    };
    expect(await listStoredTaskDrafts(undefined, [other])).toEqual([]);
    setDeviceAccount("a");
    expect(await listStoredTaskDrafts(undefined, [accountCapture])).toEqual(
      first,
    );
  });

  it("does not guess from repeated local numbers, conflicting keys or signed-out work", async () => {
    await seedLegacy(makeDraft({ id: "no-key" }), {
      ...pending,
      capture_item_id: captureId,
      capture_write_id: "other",
    });
    setDeviceAccount(null);
    await reconcileStoredTaskDrafts([
      { ...makeDraft({ id: "signed-out" }), capture_item_id: captureId },
    ]);
    setDeviceAccount("a");
    expect(
      await listStoredTaskDrafts(undefined, [
        accountCapture,
        { id: "capture-1", user_id: "a" },
      ]),
    ).toEqual([]);
  });
});

describe("draftStore", () => {
  it("does not assign an unmarked record to either visitor or overwrite it", async () => {
    const prior = getDeviceAccount();
    const draft = makeDraft({ id: "legacy" });
    const access = async (write: boolean) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("lifeos-triage-drafts");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const tx = db.transaction("drafts", "readwrite");
        const store = tx.objectStore("drafts");
        if (write) store.put({ id: draft.id, draft });
        const read = store.get(draft.id);
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
        return read.result;
      } finally {
        db.close();
      }
    };
    try {
      await access(true);
      for (const owner of ["a", "b", null]) {
        setDeviceAccount(owner);
        expect(await listStoredTaskDrafts()).toEqual([]);
        await reconcileStoredTaskDrafts([{ ...draft, title: "new" }]);
      }
      setDeviceAccount("a");
      let waiting = 0;
      await listStoredTaskDrafts((count) => {
        waiting = count;
      });
      // The current owner already sees this draft, despite two older copies.
      expect(waiting).toBe(0);
      setDeviceAccount("visitor");
      await listStoredTaskDrafts((count) => {
        waiting = count;
      });
      expect(waiting).toBe(1);
      await reconcileStoredTaskDrafts([{ ...draft, status: "accepted" }]);
      await listStoredTaskDrafts((count) => {
        waiting = count;
      });
      expect(waiting).toBe(0);
      expect(await access(false)).toEqual({ id: draft.id, draft });
    } finally {
      setDeviceAccount(prior);
    }
  });

  it("keeps a write with its original owner when the account changes while storage opens", async () => {
    const prior = getDeviceAccount();
    try {
      setDeviceAccount("a");
      const draft = makeDraft({ id: "late" });
      const write = reconcileStoredTaskDrafts([draft]);
      setDeviceAccount("b");
      await write;
      expect(await listStoredTaskDrafts()).toEqual([]);
      setDeviceAccount("a");
      expect(await listStoredTaskDrafts()).toEqual([draft]);
    } finally {
      setDeviceAccount(prior);
    }
  });
  it("isolates identical draft IDs, counts and decisions across two owners", async () => {
    const prior = getDeviceAccount();
    try {
      setDeviceAccount("a");
      const a = makeDraft({
        id: "same",
        title: "Private A",
        status: "rejected",
      });
      await reconcileStoredTaskDrafts([a]);
      setDeviceAccount(null);
      expect(await listStoredTaskDrafts()).toEqual([]);
      setDeviceAccount("b");
      expect(await storedTaskDraftCount()).toBe(0);
      const b = makeDraft({ id: "same", title: "Private B" });
      await reconcileStoredTaskDrafts([b]);
      expect(await listStoredTaskDrafts()).toEqual([b]);
      setDeviceAccount("a");
      expect(await listStoredTaskDrafts()).toEqual([a]);
    } finally {
      setDeviceAccount(prior);
    }
  });

  it("discards a late read across A to B to A without losing A's draft", async () => {
    const prior = getDeviceAccount();
    try {
      setDeviceAccount("a");
      const draft = makeDraft({ id: "a" });
      await reconcileStoredTaskDrafts([draft]);
      const late = listStoredTaskDrafts();
      setDeviceAccount("b");
      setDeviceAccount("a");
      expect(await late).toEqual([]);
      expect(await listStoredTaskDrafts()).toEqual([draft]);
    } finally {
      setDeviceAccount(prior);
    }
  });
  it("holds a draft and reads it back whole", async () => {
    const draft = makeDraft({ id: "d-1", title: "Renew the certificate" });
    await reconcileStoredTaskDrafts([draft]);

    expect(await listStoredTaskDrafts()).toEqual([draft]);
  });

  it("last write wins for the same draft id", async () => {
    await reconcileStoredTaskDrafts([makeDraft({ id: "d-1", title: "First" })]);
    await reconcileStoredTaskDrafts([
      makeDraft({ id: "d-1", title: "Edited by the user" }),
    ]);

    const stored = await listStoredTaskDrafts();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.title).toBe("Edited by the user");
  });

  // Bug hunt #12: with two LifeOS tabs open, each tab reconciled the store
  // to ITS OWN drafts and deleted the other tab's. A draft only leaves the
  // device when the user decides about it, and that decision is written as
  // the draft's status — never inferred from one tab not knowing it.
  it("keeps a draft another tab wrote, even when this tab does not hold it", async () => {
    // Tab A sorted capture X.
    await reconcileStoredTaskDrafts([makeDraft({ id: "tab-a-x" })]);
    // Tab B, which never saw X, sorts capture Y.
    await reconcileStoredTaskDrafts([
      makeDraft({ id: "tab-b-y", capture_item_id: "capture-2" }),
    ]);

    expect(
      (await listStoredTaskDrafts()).map((draft) => draft.id).sort(),
    ).toEqual(["tab-a-x", "tab-b-y"]);
  });

  it("an empty set changes nothing", async () => {
    await reconcileStoredTaskDrafts([makeDraft({ id: "d-1" })]);
    await reconcileStoredTaskDrafts([]);

    expect((await listStoredTaskDrafts()).map((draft) => draft.id)).toEqual([
      "d-1",
    ]);
  });

  it("ignores a stale pending mirror after another tab edits the draft", async () => {
    const initial = makeDraft({ id: "d-1" });
    const edited = {
      ...initial,
      device_edit_revision: 2,
      title: "New outline",
    };
    await reconcileStoredTaskDrafts([edited]);
    await reconcileStoredTaskDrafts([initial]);
    const older = { ...initial, device_edit_revision: 1 };
    await reconcileStoredTaskDrafts([older]);
    expect(await listStoredTaskDrafts()).toEqual([edited]);
  });

  it.each([1, 2])(
    "keeps the later edit from a second tab after %i edits in the first",
    async (count) => {
      const initial = {
        ...createEmptyWorkflowState(),
        taskDrafts: [makeDraft({ id: "d-1" })],
      };
      const time = vi.spyOn(Date, "now");
      try {
        const start = Date.parse("2026-05-08T12:00:00Z");
        let first = initial;
        for (let i = 0; i < count; i++) {
          time.mockReturnValue(start + i * 1000);
          first = editDraft(first, "d-1", { title: `First tab ${i + 1}` });
        }
        await reconcileStoredTaskDrafts(first.taskDrafts);

        // Both tabs loaded the same original draft. The second tab now
        // edits it once, after the first tab has stopped typing.
        time.mockReturnValue(start + 5000);
        const second = editDraft(initial, "d-1", { title: "Latest outline" });
        await reconcileStoredTaskDrafts(second.taskDrafts);
        expect.soft(await listStoredTaskDrafts()).toEqual(second.taskDrafts);

        // A new mirror of the first tab is not another edit.
        time.mockReturnValue(start + 6000);
        await reconcileStoredTaskDrafts(first.taskDrafts);
        expect(await listStoredTaskDrafts()).toEqual(second.taskDrafts);
      } finally {
        time.mockRestore();
      }
    },
  );

  it("records a decision, and a stale undecided copy from another tab cannot undo it", async () => {
    await reconcileStoredTaskDrafts([makeDraft({ id: "d-1" })]);
    // This tab rejected it.
    await reconcileStoredTaskDrafts([
      makeDraft({ id: "d-1", status: "rejected" }),
    ]);
    // Another tab still holds its older, undecided copy and writes it back.
    await reconcileStoredTaskDrafts([makeDraft({ id: "d-1" })]);

    const stored = await listStoredTaskDrafts();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.status).toBe("rejected");
  });

  it("reads degrade to nothing stored when IndexedDB is missing", async () => {
    const realIndexedDb = globalThis.indexedDB;
    // @ts-expect-error deliberately removing the global.
    delete globalThis.indexedDB;
    try {
      expect(await listStoredTaskDrafts()).toEqual([]);
      expect(await storedTaskDraftCount()).toBe(0);
    } finally {
      globalThis.indexedDB = realIndexedDb;
    }
  });

  it("a write THROWS when IndexedDB is missing, rather than pretending", async () => {
    // The caller must be able to tell the user their draft is only in this
    // tab. A silent no-op here is the exact data-loss shape this tier exists
    // to end — the same rule `enqueuePendingWrite` follows.
    const realIndexedDb = globalThis.indexedDB;
    // @ts-expect-error deliberately removing the global.
    delete globalThis.indexedDB;
    try {
      await expect(
        reconcileStoredTaskDrafts([makeDraft({ id: "d-1" })]),
      ).rejects.toThrow(/IndexedDB is unavailable/);
    } finally {
      globalThis.indexedDB = realIndexedDb;
    }
  });
});
