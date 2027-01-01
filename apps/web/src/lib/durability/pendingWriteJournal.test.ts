import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingWrites,
  enqueuePendingWrite,
  generateClientWriteId,
  listPendingWrites,
  markPendingWriteSynced,
  pendingWriteCount,
  replayPendingWrites,
  subscribePendingWriteChanges,
  type PendingWrite,
} from "./pendingWriteJournal";
import { PersistenceWriteError } from "../persistenceFailureKind";
import { getDeviceAccount, setDeviceAccount } from "./deviceAccount";

/**
 * #737-A slice 1: the device-local pending-writes journal kernel.
 *
 * Mirrors `lib/capture/offlineQueue.test.ts`: `fake-indexeddb/auto` polyfills
 * the global `indexedDB`, and each test deletes the database first so state
 * never leaks. The "survives a fresh DB open" test deliberately does NOT
 * delete between the enqueue and the later read — that is the whole point of
 * the journal, standing in for a real tab close and reopen.
 */

async function freshDatabase(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase("lifeos-pending-writes");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

beforeEach(async () => {
  await freshDatabase();
});

it.each([true, false])(
  "refreshes the sending tab after deferred delivery (channel available: %s)",
  async (available) => {
    const gate = deferred();
    const entered = deferred();
    const delivered = deferred();
    const late = vi.fn();
    const refresh = vi.fn();
    vi.stubGlobal("window", {
      BroadcastChannel: available
        ? class extends EventTarget {
            postMessage() {}
            close() {}
          }
        : undefined,
    });
    vi.stubGlobal("navigator", {
      locks: {
        request: async (
          _name: string,
          _options: object,
          start: () => Promise<unknown>,
        ) => {
          entered.resolve();
          await gate.promise;
          return start();
        },
      },
    });
    const stop = subscribePendingWriteChanges(refresh);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await enqueuePendingWrite({ entity: "win", payload: {} });
      const pass = replayPendingWrites(
        { win: async () => delivered.resolve() },
        undefined,
        late,
      );
      await entered.promise;
      await vi.advanceTimersByTimeAsync(2_001);
      expect(await pass).toMatchObject({ deferred: true });
      expect(late).not.toHaveBeenCalled();
      refresh.mockClear();
      gate.resolve();
      await delivered.promise;
      await replayPendingWrites({});
      expect(late).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(50);
      expect(refresh).toHaveBeenCalledOnce();
      expect(await pendingWriteCount()).toBe(0);
      stop();
      await enqueuePendingWrite({ entity: "win", payload: {} });
      await vi.advanceTimersByTimeAsync(50);
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      stop();
      gate.resolve();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);

it.each([false, true])(
  "reports a late success only to its original session (switch: %s)",
  async (switched) => {
    const previous = getDeviceAccount();
    const entered = deferred();
    const held = deferred();
    const late = vi.fn();
    setDeviceAccount("owner");
    try {
      await enqueuePendingWrite({ entity: "proposal_edit", payload: {} });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pass = replayPendingWrites(
        {
          proposal_edit: async () => {
            entered.resolve();
            await held.promise;
          },
        },
        undefined,
        late,
      );
      await entered.promise;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await pass).toMatchObject({ unknown: 1, synced: 0 });
      expect(late).not.toHaveBeenCalled();
      if (switched) {
        setDeviceAccount("other");
        setDeviceAccount("owner");
      }
      held.resolve();
      await replayPendingWrites({});
      expect(late).toHaveBeenCalledTimes(switched ? 0 : 1);
      expect(await pendingWriteCount()).toBe(switched ? 1 : 0);
    } finally {
      held.resolve();
      setDeviceAccount(previous);
      vi.useRealTimers();
    }
  },
);

it("batches peer journal signals and cancels an outstanding refresh on disposal", () => {
  const channel = new EventTarget();
  vi.stubGlobal("window", {
    BroadcastChannel: class {
      addEventListener = channel.addEventListener.bind(channel);
      removeEventListener = channel.removeEventListener.bind(channel);
      close() {}
    },
  });
  vi.useFakeTimers();
  const refresh = vi.fn();
  const stop = subscribePendingWriteChanges(refresh);
  try {
    const signal = () =>
      channel.dispatchEvent(new MessageEvent("message", { data: null }));
    signal();
    signal();
    signal();
    vi.advanceTimersByTime(100);
    expect(refresh).toHaveBeenCalledTimes(1);
    signal();
    stop();
    vi.advanceTimersByTime(100);
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("uses the local queue when Web Locks refuses admission", async () => {
  await enqueuePendingWrite({ entity: "win", payload: {} });
  const win = vi.fn();
  vi.stubGlobal("navigator", {
    locks: {
      request: async () => {
        throw new Error("denied");
      },
    },
  });
  try {
    expect(await replayPendingWrites({ win })).toMatchObject({
      synced: 1,
    });
    expect(win).toHaveBeenCalledOnce();
    expect(await listPendingWrites()).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("reports an unknown outcome, signals abort, and waits for a late success before the next send", async () => {
  const first = await enqueuePendingWrite({ entity: "win", payload: {} });
  const second = await enqueuePendingWrite({ entity: "win", payload: {} });
  const attempts: string[] = [];
  const held = deferred();
  const started = deferred();
  let firstSignal: AbortSignal | undefined;
  const win = async (row: PendingWrite, signal?: AbortSignal) => {
    attempts.push(row.client_write_id);
    if (attempts.length === 1) {
      firstSignal = signal;
      started.resolve();
      await held.promise;
    }
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pass = replayPendingWrites({ win });
    await started.promise;
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await pass).toMatchObject({ synced: 0, failed: 0, unknown: 1 });
    expect(firstSignal?.aborted).toBe(true);
    expect((await listPendingWrites())[0].last_attempt_failed).toBeUndefined();
    const waiting = replayPendingWrites({ win });
    await vi.advanceTimersByTimeAsync(2_001);
    expect(await waiting).toMatchObject({ deferred: true });
    expect(attempts).toEqual([first.client_write_id]);
    held.resolve();
    await replayPendingWrites({ win });
    expect(attempts).toEqual([first.client_write_id, second.client_write_id]);
    expect(await listPendingWrites()).toEqual([]);
  } finally {
    held.resolve();
    vi.useRealTimers();
  }
});

it("keeps recovery available when the retry of a refused write times out", async () => {
  const first = await enqueuePendingWrite({ entity: "win", payload: {} });
  await replayPendingWrites({
    win: async () => {
      throw new PersistenceWriteError("Rejected", "invalid-write");
    },
  });
  const held = deferred();
  const entered = deferred();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const retry = replayPendingWrites({
      win: async () => {
        entered.resolve();
        await held.promise;
      },
    });
    await entered.promise;
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await retry).toMatchObject({ unknown: 1 });
    expect(await listPendingWrites()).toMatchObject([
      {
        client_write_id: first.client_write_id,
        last_attempt_failure_kind: "invalid-write",
      },
    ]);
    held.resolve();
    await replayPendingWrites({});
    expect(await listPendingWrites()).toEqual([]);
  } finally {
    held.resolve();
    vi.useRealTimers();
  }
});

it("checks the pause again when a timeout hands off an unrelated tail", async () => {
  const entered = deferred(),
    held = deferred(),
    checked = deferred();
  const first = await enqueuePendingWrite({
    entity: "win",
    payload: { line: "first" },
  });
  const next = await enqueuePendingWrite({
    entity: "win",
    payload: { line: "second" },
  });
  let paused = false;
  const sent: string[] = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pass = replayPendingWrites(
      {
        win: async (row) => {
          sent.push(row.client_write_id);
          if (row.seq === first.seq) {
            entered.resolve();
            await held.promise;
          } else checked.resolve();
        },
      },
      () => {
        if (paused) checked.resolve();
        return !paused;
      },
    );
    await entered.promise;
    paused = true;
    await vi.advanceTimersByTimeAsync(60_001);
    expect(await pass).toMatchObject({ unknown: 1 });
    await checked.promise;
    expect(sent).toEqual([first.client_write_id]);
    expect(
      (await listPendingWrites()).find((row) => row.seq === next.seq),
    ).toEqual(next);
  } finally {
    held.resolve();
    vi.useRealTimers();
  }
});

it("holds related task changes after timeout but lets a different task through", async () => {
  const entered = deferred(),
    held = deferred(),
    other = deferred();
  for (const id of ["a", "a", "b"])
    await enqueuePendingWrite({
      entity: "task_review",
      payload: { persisted_task_id: id },
    });
  const calls: string[] = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pass = replayPendingWrites({
      task_review: async (row) => {
        const id = (row.payload as { persisted_task_id: string })
          .persisted_task_id;
        calls.push(id);
        if (calls.length === 1) {
          entered.resolve();
          await held.promise;
        }
        if (id === "b") other.resolve();
      },
    });
    await entered.promise;
    await vi.advanceTimersByTimeAsync(60_001);
    expect(await pass).toMatchObject({ unknown: 1 });
    await other.promise;
    expect(calls).toEqual(["a", "b"]);
  } finally {
    held.resolve();
    vi.useRealTimers();
  }
});
it.each(["never answers", "rejects late", "resolves after replacement"])(
  "delivers the next write when the first %s",
  async (mode) => {
    const first = await enqueuePendingWrite({ entity: "win", payload: {} });
    const second = await enqueuePendingWrite({ entity: "win", payload: {} });
    const held = deferred();
    const started = deferred();
    const delivered = deferred();
    const late = vi.fn();
    const keys: string[] = [];
    const win = async (row: PendingWrite) => {
      keys.push(row.client_write_id);
      if (row.client_write_id === second.client_write_id) {
        delivered.resolve();
        return;
      }
      started.resolve();
      await held.promise;
      if (mode === "rejects late") throw new Error("lost reply");
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pass = replayPendingWrites({ win }, undefined, late);
      await started.promise;
      await vi.advanceTimersByTimeAsync(15_001);
      expect(await pass).toMatchObject({ failed: 0, unknown: 1 });
      expect(late).not.toHaveBeenCalled();
      if (mode === "rejects late") held.resolve();
      else await vi.advanceTimersByTimeAsync(45_000);
      await delivered.promise;
      expect(keys).toEqual([first.client_write_id, second.client_write_id]);
      if (mode === "resolves after replacement") {
        await enqueuePendingWrite({
          entity: "win",
          clientWriteId: first.client_write_id,
          payload: { revision: 2 },
        });
        held.resolve();
      }
      const retry = vi.fn(async () => {});
      await replayPendingWrites({ win: retry });
      expect(late).toHaveBeenCalledOnce();
      expect(retry).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          client_write_id: first.client_write_id,
          payload: mode === "resolves after replacement" ? { revision: 2 } : {},
        }),
        expect.any(AbortSignal),
      );
      expect(await listPendingWrites()).toEqual([]);
    } finally {
      held.resolve();
      vi.useRealTimers();
    }
  },
);

it("does not deliver a deferred pass after an A to B to A switch", async () => {
  const previous = getDeviceAccount();
  const held = deferred();
  const entered = deferred();
  const waiting = vi.fn(async () => {});
  setDeviceAccount("a");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await enqueuePendingWrite({ entity: "win", payload: {} });
    const first = replayPendingWrites({
      win: async () => {
        entered.resolve();
        await held.promise;
        throw new Error("offline");
      },
    });
    await entered.promise;
    const queued = replayPendingWrites({ win: waiting });
    await vi.advanceTimersByTimeAsync(2_001);
    expect(await queued).toMatchObject({ deferred: true });
    setDeviceAccount("b");
    setDeviceAccount("a");
    held.resolve();
    await first;
    await replayPendingWrites({});
    expect(waiting).not.toHaveBeenCalled();
    expect(await pendingWriteCount()).toBe(1);
  } finally {
    held.resolve();
    setDeviceAccount(previous);
    vi.useRealTimers();
  }
});

it("skips removed and replaced rows in a stale snapshot without Web Locks", async () => {
  vi.stubGlobal("navigator", {});
  try {
    const add = (clientWriteId: string, revision = 1) =>
      enqueuePendingWrite({
        entity: "win",
        clientWriteId,
        payload: { revision },
      });
    await add("first");
    await add("removed");
    await add("changed");
    const sent: string[] = [];
    await replayPendingWrites({
      win: async (row) => {
        sent.push(row.client_write_id);
        if (row.client_write_id === "first") {
          await markPendingWriteSynced("removed");
          await add("changed", 2);
        }
      },
    });
    expect(sent).toEqual(["first"]);
    expect(await listPendingWrites()).toMatchObject([
      { client_write_id: "changed", payload: { revision: 2 } },
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("enqueuePendingWrite / listPendingWrites", () => {
  it("enqueues a write and lists it with a generated id and the right fields", async () => {
    const queued = await enqueuePendingWrite({
      entity: "win",
      payload: { title: "shipped the journal", source_task_id: "task-1" },
    });

    expect(queued.client_write_id).toEqual(expect.any(String));
    expect(queued.client_write_id.length).toBeGreaterThan(0);
    expect(queued.entity).toBe("win");
    expect(queued.payload).toEqual({
      title: "shipped the journal",
      source_task_id: "task-1",
    });
    expect(queued.created_at).toEqual(expect.any(String));

    const pending = await listPendingWrites();
    expect(pending).toEqual([queued]);
  });

  it("honours a caller-supplied client_write_id so a retry is idempotent", async () => {
    const id = generateClientWriteId();

    await enqueuePendingWrite({
      entity: "rollup",
      payload: { period_type: "week" },
      clientWriteId: id,
    });
    await enqueuePendingWrite({
      entity: "rollup",
      payload: { period_type: "week" },
      clientWriteId: id,
    });

    const pending = await listPendingWrites();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.client_write_id).toBe(id);
  });

  it("generates distinct ids for distinct writes", async () => {
    const first = await enqueuePendingWrite({ entity: "win", payload: {} });
    const second = await enqueuePendingWrite({ entity: "win", payload: {} });

    expect(first.client_write_id).not.toBe(second.client_write_id);
    expect(await pendingWriteCount()).toBe(2);
  });

  // Re-anchored (was "returns writes in created_at order"). Insertion order is
  // now the guarantee and it deliberately OVERRIDES created_at: a clock that
  // jumps backwards (NTP correction, DST, a device with a bad clock) must not
  // be able to reorder replay and break dependent writes.
  it("returns writes in insertion order even when created_at disagrees", async () => {
    // Pin the clock, but fake ONLY `Date`: `fake-indexeddb` dispatches its
    // request/transaction events through the real timer queue, so a full
    // `vi.useFakeTimers()` freezes every IndexedDB call in this file.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-03-02T10:00:00.000Z"));
      const insertedFirst = await enqueuePendingWrite({
        entity: "review",
        payload: { line: "written first, but stamped later" },
      });
      vi.setSystemTime(new Date("2026-03-01T10:00:00.000Z"));
      const insertedSecond = await enqueuePendingWrite({
        entity: "review",
        payload: { line: "written second, but stamped earlier" },
      });

      const pending = await listPendingWrites();
      expect(pending.map((write) => write.client_write_id)).toEqual([
        insertedFirst.client_write_id,
        insertedSecond.client_write_id,
      ]);
      // The timestamps really do disagree with the order — otherwise this
      // test would pass for the wrong reason.
      expect(pending[0]!.created_at > pending[1]!.created_at).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("orders by insertion even when the ids sort against it and the clock cannot separate them (FIFO regression guard)", async () => {
    // The regression this pins down: ordering must come from the storage
    // mechanism, never from the id and never from the timestamp.
    //
    // Fixed ids so lexicographic id order is the REVERSE of insertion order,
    // AND a frozen clock so both records carry an identical `created_at`.
    // Both halves are load-bearing. Without the frozen clock this test passes
    // against the very implementation it is meant to catch: each enqueue takes
    // more than a millisecond, so `created_at` differs and a timestamp sort
    // accidentally lands on the right answer. Freezing the clock removes that
    // accident and leaves the id as the only tie-break — which is exactly the
    // random ordering CI caught.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-05-04T12:00:00.000Z"));

      const firstId = "zzzzzzzz-zzzz-4zzz-zzzz-zzzzzzzzzzzz";
      const secondId = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";

      await enqueuePendingWrite({
        entity: "draft_edit",
        payload: { step: 1 },
        clientWriteId: firstId,
      });
      await enqueuePendingWrite({
        entity: "draft_edit",
        payload: { step: 2 },
        clientWriteId: secondId,
      });

      const pending = await listPendingWrites();
      // The timestamps really are identical, so nothing but `seq` can order
      // these — otherwise this test would pass for the wrong reason.
      expect(pending[0]!.created_at).toBe(pending[1]!.created_at);
      expect(pending.map((write) => write.client_write_id)).toEqual([
        firstId,
        secondId,
      ]);

      const replayed: number[] = [];
      await replayPendingWrites({
        draft_edit: async (write) => {
          replayed.push(write.payload.step as number);
        },
      });
      expect(replayed).toEqual([1, 2]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("assigns a strictly increasing seq and keeps it when a write is re-enqueued", async () => {
    const first = await enqueuePendingWrite({ entity: "win", payload: {} });
    const second = await enqueuePendingWrite({ entity: "rollup", payload: {} });
    expect(second.seq).toBeGreaterThan(first.seq);

    // A retry under the same client id must update in place, not jump the
    // queue: the record keeps its original seq, so FIFO order is preserved.
    const retried = await enqueuePendingWrite({
      entity: "win",
      payload: { retried: true },
      clientWriteId: first.client_write_id,
    });
    expect(retried.seq).toBe(first.seq);

    const pending = await listPendingWrites();
    expect(pending.map((write) => write.client_write_id)).toEqual([
      first.client_write_id,
      second.client_write_id,
    ]);
    expect(pending[0]!.payload).toEqual({ retried: true });
  });

  it("filters by entity when one is given", async () => {
    await enqueuePendingWrite({ entity: "win", payload: { title: "a" } });
    await enqueuePendingWrite({ entity: "rollup", payload: { title: "b" } });

    const wins = await listPendingWrites("win");
    expect(wins).toHaveLength(1);
    expect(wins[0]?.entity).toBe("win");
    expect(await pendingWriteCount("rollup")).toBe(1);
  });
});

describe("durability", () => {
  it("keeps a queued write across a fresh database open (tab close and reopen)", async () => {
    const queued = await enqueuePendingWrite({
      entity: "first_tiny_step",
      payload: { task_id: "task-9", first_tiny_step: "open the file" },
    });

    // No freshDatabase() here: every call above opened and closed its own
    // connection, so this read is a new JS-session read of persisted data.
    const pending = await listPendingWrites();
    expect(pending).toEqual([queued]);
  });
});

describe("markPendingWriteSynced / clearPendingWrites", () => {
  it("removes only the synced write", async () => {
    const first = await enqueuePendingWrite({ entity: "win", payload: {} });
    const second = await enqueuePendingWrite({ entity: "rollup", payload: {} });

    await markPendingWriteSynced(first.client_write_id);

    const pending = await listPendingWrites();
    expect(pending.map((write) => write.client_write_id)).toEqual([
      second.client_write_id,
    ]);
  });

  it("is a no-op for an unknown id", async () => {
    await enqueuePendingWrite({ entity: "win", payload: {} });
    await expect(
      markPendingWriteSynced("not-a-queued-id"),
    ).resolves.toBeUndefined();
    expect(await pendingWriteCount()).toBe(1);
  });

  it("clearPendingWrites empties the journal", async () => {
    await enqueuePendingWrite({ entity: "win", payload: {} });
    await enqueuePendingWrite({ entity: "rollup", payload: {} });

    await clearPendingWrites();

    expect(await listPendingWrites()).toEqual([]);
    expect(await pendingWriteCount()).toBe(0);
  });
});

describe("replayPendingWrites", () => {
  it("serializes overlapping drains while preserving later handlers and queued writes", async () => {
    await enqueuePendingWrite({ entity: "win", payload: { title: "first" } });
    const handlerStarted = deferred();
    const releaseHandler = deferred();
    const winHandler = vi.fn(async () => {
      handlerStarted.resolve();
      await releaseHandler.promise;
    });
    const captureHandler = vi.fn(async () => {});

    const firstDrain = replayPendingWrites({ win: winHandler });
    await handlerStarted.promise;
    await enqueuePendingWrite({ entity: "capture", payload: { raw: "later" } });
    const secondDrain = replayPendingWrites({ capture: captureHandler });

    expect(winHandler).toHaveBeenCalledTimes(1);
    expect(captureHandler).not.toHaveBeenCalled();
    releaseHandler.resolve();

    await expect(Promise.all([firstDrain, secondDrain])).resolves.toEqual([
      { synced: 1, failed: 0, skipped: 0 },
      { synced: 1, failed: 0, skipped: 0 },
    ]);
    expect(winHandler).toHaveBeenCalledTimes(1);
    expect(captureHandler).toHaveBeenCalledTimes(1);
    expect(await listPendingWrites()).toEqual([]);
  });

  it("keeps a transient handler failure pending and retries it on a later drain", async () => {
    const queued = await enqueuePendingWrite({
      entity: "win",
      payload: { title: "retry" },
    });
    const handler = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("temporarily unavailable"))
      .mockResolvedValueOnce();

    await expect(replayPendingWrites({ win: handler })).resolves.toEqual({
      synced: 0,
      failed: 1,
      skipped: 0,
    });
    const failed = await listPendingWrites();
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      client_write_id: queued.client_write_id,
      last_attempt_failed: true,
    });
    expect(failed[0]?.last_attempt_failed_at).toEqual(expect.any(String));
    expect(
      new Date(failed[0]?.last_attempt_failed_at ?? "").toISOString(),
    ).toBe(failed[0]?.last_attempt_failed_at);
    expect(JSON.stringify(failed[0])).not.toContain("temporarily unavailable");

    await expect(replayPendingWrites({ win: handler })).resolves.toEqual({
      synced: 1,
      failed: 0,
      skipped: 0,
    });
    expect(handler).toHaveBeenCalledTimes(2);
    expect(await pendingWriteCount()).toBe(0);
  });

  // #967 typed failure category: the journal reads only the safe,
  // allowlisted kind off a genuine `PersistenceWriteError` — never the raw
  // thrown value — via `getPersistenceFailureKind`, and stores nothing
  // beyond that one string.
  it("records the safe failure category from a genuine PersistenceWriteError, without the raw provider detail", async () => {
    const queued = await enqueuePendingWrite({
      entity: "win",
      payload: { title: "capability gap" },
    });
    const rawCode = "PGRST202";
    const handler = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(
        new PersistenceWriteError(
          "Google calendar RPC is not supported.",
          "server-capability-missing",
        ),
      );

    await expect(replayPendingWrites({ win: handler })).resolves.toEqual({
      synced: 0,
      failed: 1,
      skipped: 0,
    });

    const failed = await listPendingWrites();
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      client_write_id: queued.client_write_id,
      last_attempt_failed: true,
      last_attempt_failure_kind: "server-capability-missing",
    });
    // Never the raw code, the human message, or any other provider detail —
    // only the one allowlisted category string.
    expect(JSON.stringify(failed[0])).not.toContain(rawCode);
    expect(JSON.stringify(failed[0])).not.toContain(
      "Google calendar RPC is not supported.",
    );
  });

  it("records unknown for an ordinary thrown error", async () => {
    const queued = await enqueuePendingWrite({
      entity: "win",
      payload: { title: "plain failure" },
    });
    const handler = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("network unavailable"));

    await replayPendingWrites({ win: handler });

    const failed = await listPendingWrites();
    expect(failed[0]).toMatchObject({
      client_write_id: queued.client_write_id,
      last_attempt_failure_kind: "unknown",
    });
  });

  it("replaces an earlier known category with unknown on a later attempt — the field describes the LATEST attempt, not the best one ever seen", async () => {
    await enqueuePendingWrite({
      entity: "win",
      payload: { title: "flip-flopping cause" },
    });
    const handler = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(
        new PersistenceWriteError("missing", "server-capability-missing"),
      )
      .mockRejectedValueOnce(new Error("now a different, unclassified cause"));

    await replayPendingWrites({ win: handler });
    expect((await listPendingWrites())[0]).toMatchObject({
      last_attempt_failure_kind: "server-capability-missing",
    });

    await replayPendingWrites({ win: handler });
    expect((await listPendingWrites())[0]).toMatchObject({
      last_attempt_failure_kind: "unknown",
    });
  });

  it("clears the failure category once a retried attempt succeeds", async () => {
    await enqueuePendingWrite({
      entity: "win",
      payload: { title: "eventually fine" },
    });
    const handler = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(
        new PersistenceWriteError("missing", "server-capability-missing"),
      )
      .mockResolvedValueOnce();

    await replayPendingWrites({ win: handler });
    expect((await listPendingWrites())[0]).toMatchObject({
      last_attempt_failure_kind: "server-capability-missing",
    });

    await replayPendingWrites({ win: handler });
    expect(await pendingWriteCount()).toBe(0);
    expect(await listPendingWrites()).toEqual([]);
  });

  it("does not mark an unattempted write with no registered handler as failed", async () => {
    await enqueuePendingWrite({ entity: "review", payload: { line: "wait" } });

    await expect(replayPendingWrites({})).resolves.toEqual({
      synced: 0,
      failed: 0,
      skipped: 1,
    });
    expect(await listPendingWrites()).toEqual([
      expect.not.objectContaining({ last_attempt_failed: true }),
    ]);
  });

  it("does not overwrite a newer re-enqueued payload with an older failure", async () => {
    const clientWriteId = generateClientWriteId();
    await enqueuePendingWrite({
      entity: "win",
      payload: { title: "older" },
      clientWriteId,
    });
    const started = deferred();
    const release = deferred();
    const drain = replayPendingWrites({
      win: async () => {
        started.resolve();
        await release.promise;
        throw new Error("older attempt failed");
      },
    });

    await started.promise;
    await enqueuePendingWrite({
      entity: "win",
      payload: { title: "newer" },
      clientWriteId,
    });
    release.resolve();

    await expect(drain).resolves.toEqual({
      synced: 0,
      failed: 1,
      skipped: 0,
    });
    expect(await listPendingWrites()).toEqual([
      expect.objectContaining({
        client_write_id: clientWriteId,
        payload: { title: "newer" },
      }),
    ]);
    expect((await listPendingWrites())[0]).not.toHaveProperty(
      "last_attempt_failed",
    );
    // #967 typed failure category: the SAME `sameAttempt` guard that skips
    // the boolean/timestamp pair must skip this field too — a stale attempt
    // must never stamp a category onto a write it no longer describes.
    expect((await listPendingWrites())[0]).not.toHaveProperty(
      "last_attempt_failure_kind",
    );
  });

  it("keeps retrying when failure metadata cannot be stored", async () => {
    await enqueuePendingWrite({ entity: "win", payload: { title: "keep" } });
    const put = vi
      .spyOn(IDBObjectStore.prototype, "put")
      .mockImplementation(() => {
        throw new Error("metadata store unavailable");
      });

    await expect(
      replayPendingWrites({
        win: async () => {
          throw new Error("handler failed");
        },
      }),
    ).resolves.toEqual({ synced: 0, failed: 1, skipped: 0 });
    put.mockRestore();

    expect(await listPendingWrites()).toEqual([
      expect.not.objectContaining({ last_attempt_failed: true }),
    ]);
    await expect(replayPendingWrites({ win: async () => {} })).resolves.toEqual(
      { synced: 1, failed: 0, skipped: 0 },
    );
  });

  it("does not mark a successful handler as failed when journal deletion fails", async () => {
    const queued = await enqueuePendingWrite({
      entity: "win",
      payload: { title: "account accepted" },
    });
    const remove = vi
      .spyOn(IDBObjectStore.prototype, "delete")
      .mockImplementation(() => {
        throw new Error("journal deletion unavailable");
      });

    await expect(replayPendingWrites({ win: async () => {} })).resolves.toEqual(
      { synced: 0, failed: 1, skipped: 0 },
    );
    remove.mockRestore();

    expect(await listPendingWrites()).toEqual([
      expect.objectContaining({ client_write_id: queued.client_write_id }),
    ]);
    expect((await listPendingWrites())[0]).not.toHaveProperty(
      "last_attempt_failed",
    );
    await expect(replayPendingWrites({ win: async () => {} })).resolves.toEqual(
      { synced: 1, failed: 0, skipped: 0 },
    );
  });

  it("continues the drain queue after a replay operation rejects", async () => {
    await enqueuePendingWrite({ entity: "win", payload: { title: "recover" } });
    const open = vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new Error("database temporarily unavailable");
    });

    await expect(replayPendingWrites({ win: async () => {} })).rejects.toThrow(
      "database temporarily unavailable",
    );
    open.mockRestore();

    await expect(replayPendingWrites({ win: async () => {} })).resolves.toEqual(
      { synced: 1, failed: 0, skipped: 0 },
    );
    expect(await pendingWriteCount()).toBe(0);
  });

  it("dispatches each write to its entity handler in insertion order and clears the synced ones", async () => {
    const seen: string[] = [];
    const first = await enqueuePendingWrite({
      entity: "win",
      payload: { title: "one" },
    });
    const second = await enqueuePendingWrite({
      entity: "rollup",
      payload: { title: "two" },
    });

    const summary = await replayPendingWrites({
      win: async (write) => {
        seen.push(`win:${write.client_write_id}`);
      },
      rollup: async (write) => {
        seen.push(`rollup:${write.client_write_id}`);
      },
    });

    expect(seen).toEqual([
      `win:${first.client_write_id}`,
      `rollup:${second.client_write_id}`,
    ]);
    expect(summary).toEqual({ synced: 2, failed: 0, skipped: 0 });
    expect(await listPendingWrites()).toEqual([]);
  });

  it("keeps a failed write queued and still replays the rest (fault isolation)", async () => {
    const failing = await enqueuePendingWrite({
      entity: "win",
      payload: { title: "boom" },
    });
    const healthy = await enqueuePendingWrite({
      entity: "rollup",
      payload: { title: "fine" },
    });

    const summary = await replayPendingWrites({
      win: async () => {
        throw new Error("server refused the win");
      },
      rollup: async () => {},
    });

    expect(summary).toEqual({ synced: 1, failed: 1, skipped: 0 });
    const pending = await listPendingWrites();
    expect(pending.map((write) => write.client_write_id)).toEqual([
      failing.client_write_id,
    ]);
    expect(healthy.client_write_id).not.toBe(failing.client_write_id);
  });

  it("leaves a write with no registered handler queued rather than dropping it", async () => {
    const orphan = await enqueuePendingWrite({
      entity: "review",
      payload: { line: "no handler yet" },
    });

    const summary = await replayPendingWrites({ win: async () => {} });

    expect(summary).toEqual({ synced: 0, failed: 0, skipped: 1 });
    const pending = await listPendingWrites();
    expect(pending.map((write) => write.client_write_id)).toEqual([
      orphan.client_write_id,
    ]);
  });

  it("leaves the next row untouched when delivery pauses during the first send without an owner change", async () => {
    const started = deferred(),
      finish = deferred();
    const owner = getDeviceAccount();
    let paused = false;
    await enqueuePendingWrite({ entity: "win", payload: { line: "first" } });
    const second = await enqueuePendingWrite({
      entity: "win",
      payload: { line: "second" },
    });
    const send = vi.fn(async () => {
      started.resolve();
      await finish.promise;
    });
    const pass = replayPendingWrites({ win: send }, () => !paused);
    await started.promise;
    paused = true;
    finish.resolve();
    await pass;
    expect(getDeviceAccount()).toBe(owner);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await listPendingWrites()).toEqual([second]);
    paused = false;
    await replayPendingWrites({ win: send }, () => !paused);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await listPendingWrites()).toEqual([]);
  });

  it("hands the whole record to the handler so the id can be the server idempotency key", async () => {
    const queued = await enqueuePendingWrite({
      entity: "win",
      payload: { title: "idempotent" },
    });
    let received: PendingWrite | null = null;

    await replayPendingWrites({
      win: async (write) => {
        received = write;
      },
    });

    expect(received).toEqual(queued);
  });

  it("reports an empty journal as a zero-work replay", async () => {
    expect(await replayPendingWrites({ win: async () => {} })).toEqual({
      synced: 0,
      failed: 0,
      skipped: 0,
    });
  });

  it("keeps a newer same-id write when an older attempt succeeds in another runtime", async () => {
    // Two tabs load separate copies of this module, so each has its own
    // module-scoped replayTail while both see the same IndexedDB database.
    // Resetting the module cache between dynamic imports reproduces that
    // boundary without adding a server or a second journal implementation.
    vi.resetModules();
    const runtimeA = await import("./pendingWriteJournal");
    vi.resetModules();
    const runtimeB = await import("./pendingWriteJournal");

    const clientWriteId = "cross-runtime-same-write";
    await runtimeA.enqueuePendingWrite({
      entity: "win",
      payload: { title: "older" },
      clientWriteId,
    });

    const releaseOlder = deferred();
    const releaseNewer = deferred();
    const olderHandler = vi.fn(async (_write: PendingWrite) => {
      await releaseOlder.promise;
    });
    const newerHandler = vi.fn(async (_write: PendingWrite) => {
      await releaseNewer.promise;
    });
    let olderDrain: ReturnType<typeof runtimeA.replayPendingWrites> | undefined;
    let newerDrain: ReturnType<typeof runtimeB.replayPendingWrites> | undefined;

    try {
      olderDrain = runtimeA.replayPendingWrites({ win: olderHandler });
      await vi.waitFor(() => expect(olderHandler).toHaveBeenCalledTimes(1));
      expect(olderHandler.mock.calls[0]?.[0]).toMatchObject({
        client_write_id: clientWriteId,
        payload: { title: "older" },
      });

      // The other runtime updates the durable record while runtime A still
      // owns its older snapshot, then starts a drain that is not coordinated
      // by runtime A's replayTail.
      await runtimeB.enqueuePendingWrite({
        entity: "win",
        payload: { title: "newer" },
        clientWriteId,
      });
      newerDrain = runtimeB.replayPendingWrites({ win: newerHandler });
      await vi.waitFor(() => expect(newerHandler).toHaveBeenCalledTimes(1));
      expect(newerHandler.mock.calls[0]?.[0]).toMatchObject({
        client_write_id: clientWriteId,
        payload: { title: "newer" },
      });

      // Runtime A acknowledged only its older snapshot. Runtime B's newer
      // record must remain while B's own handler is still blocked.
      releaseOlder.resolve();
      await expect(olderDrain).resolves.toEqual({
        synced: 1,
        failed: 0,
        skipped: 0,
      });
      expect(await runtimeB.listPendingWrites()).toEqual([
        expect.objectContaining({
          client_write_id: clientWriteId,
          payload: { title: "newer" },
        }),
      ]);

      releaseNewer.resolve();
      await expect(newerDrain).resolves.toEqual({
        synced: 1,
        failed: 0,
        skipped: 0,
      });
      expect(await runtimeA.listPendingWrites()).toEqual([]);
    } finally {
      // Never leave either synthetic tab blocked if an assertion above fails.
      releaseOlder.resolve();
      releaseNewer.resolve();
      if (olderDrain) await Promise.allSettled([olderDrain]);
      if (newerDrain) await Promise.allSettled([newerDrain]);
    }
  });

  it("keeps a newer same-id write with its own failure evidence when another runtime's older attempt succeeds", async () => {
    vi.resetModules();
    const runtimeA = await import("./pendingWriteJournal");
    vi.resetModules();
    const runtimeB = await import("./pendingWriteJournal");

    const clientWriteId = "cross-runtime-newer-fails";
    await runtimeA.enqueuePendingWrite({
      entity: "win",
      payload: { title: "older" },
      clientWriteId,
    });

    const releaseOlder = deferred();
    const releaseNewer = deferred();
    const olderHandler = vi.fn(async (_write: PendingWrite) => {
      await releaseOlder.promise;
    });
    const newerHandler = vi.fn(async (_write: PendingWrite) => {
      await releaseNewer.promise;
      throw new Error("newer attempt failed");
    });
    let olderDrain: ReturnType<typeof runtimeA.replayPendingWrites> | undefined;
    let newerDrain: ReturnType<typeof runtimeB.replayPendingWrites> | undefined;

    try {
      olderDrain = runtimeA.replayPendingWrites({ win: olderHandler });
      await vi.waitFor(() => expect(olderHandler).toHaveBeenCalledTimes(1));

      await runtimeB.enqueuePendingWrite({
        entity: "win",
        payload: { title: "newer" },
        clientWriteId,
      });
      newerDrain = runtimeB.replayPendingWrites({ win: newerHandler });
      await vi.waitFor(() => expect(newerHandler).toHaveBeenCalledTimes(1));

      releaseOlder.resolve();
      await expect(olderDrain).resolves.toEqual({
        synced: 1,
        failed: 0,
        skipped: 0,
      });
      expect(await runtimeB.listPendingWrites()).toEqual([
        expect.objectContaining({
          client_write_id: clientWriteId,
          payload: { title: "newer" },
        }),
      ]);

      releaseNewer.resolve();
      await expect(newerDrain).resolves.toEqual({
        synced: 0,
        failed: 1,
        skipped: 0,
      });
      expect(await runtimeA.listPendingWrites()).toEqual([
        expect.objectContaining({
          client_write_id: clientWriteId,
          payload: { title: "newer" },
          last_attempt_failed: true,
          last_attempt_failed_at: expect.any(String),
          last_attempt_failure_kind: "unknown",
        }),
      ]);
    } finally {
      releaseOlder.resolve();
      releaseNewer.resolve();
      if (olderDrain) await Promise.allSettled([olderDrain]);
      if (newerDrain) await Promise.allSettled([newerDrain]);
    }
  });
});

describe("no IndexedDB (SSR / unsupported browser)", () => {
  const globalWithIdb = globalThis as { indexedDB?: IDBFactory };

  function withoutIndexedDb<T>(run: () => Promise<T>): Promise<T> {
    const original = globalWithIdb.indexedDB;
    // Deliberately removing the global to exercise the SSR / unsupported path.
    delete globalWithIdb.indexedDB;
    return run().finally(() => {
      globalWithIdb.indexedDB = original;
    });
  }

  it("fails loudly on enqueue rather than silently dropping the write", async () => {
    await withoutIndexedDb(async () => {
      await expect(
        enqueuePendingWrite({ entity: "win", payload: {} }),
      ).rejects.toThrow(/IndexedDB is unavailable/i);
    });
  });

  it("degrades gracefully on reads and clears", async () => {
    await withoutIndexedDb(async () => {
      expect(await listPendingWrites()).toEqual([]);
      expect(await pendingWriteCount()).toBe(0);
      await expect(markPendingWriteSynced("x")).resolves.toBeUndefined();
      await expect(clearPendingWrites()).resolves.toBeUndefined();
      expect(await replayPendingWrites({ win: async () => {} })).toEqual({
        synced: 0,
        failed: 0,
        skipped: 0,
      });
    });
  });
});
