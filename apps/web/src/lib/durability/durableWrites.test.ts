import "fake-indexeddb/auto";
import { ProposalAlreadyDecidedError } from "../workflow/droppedProposal";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDeviceAccount, setDeviceAccount } from "./deviceAccount";
import {
  findQueuedWriteToSupersede,
  journalCaptureWrite,
  journalExecutionSessionWrite,
  journalPlanPlacementWrite,
  journalPlanUnplacementWrite,
  journalProposalCreateWrite,
  journalProposalEditWrite,
  journalReviewWrite,
  journalTaskReviewWrite,
  journalTaskDraftAcceptWrite,
  journalWinWrite,
  createDurableWriteHandlers,
  replayDurableWrites,
  resolveSupersededWrites,
  type DurableWriteServerOps,
} from "./durableWrites";
import {
  enqueuePendingWrite,
  listPendingWrites,
  pendingWriteCount,
} from "./pendingWriteJournal";

/**
 * #737-A slice 2: the win/review durable-write dispatcher.
 *
 * Same conventions as `pendingWriteJournal.test.ts` — `fake-indexeddb/auto`
 * polyfills the global `indexedDB` and each test starts from a deleted
 * database. What this file adds on top of the kernel's tests is the *contract
 * between a user action and the account*:
 *
 *  1. the payload journalled at confirm time carries everything the replay
 *     needs, including the moment the user confirmed (never re-derived at
 *     replay time from a later clock),
 *  2. replay is exactly-once from the client's side — the handler runs, the
 *     entry is cleared, and a second replay finds nothing to send,
 *  3. a write whose persisted ids cannot be resolved yet stays queued rather
 *     than being dropped or sent with wrong ids.
 */

async function freshDatabase(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase("lifeos-pending-writes");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

beforeEach(async () => {
  await freshDatabase();
});

/**
 * Deliberately a FIXED PAST DATE, and deliberately not `vi.useFakeTimers()`.
 *
 * Fake timers stall `fake-indexeddb` (its request callbacks never fire), so
 * the clock is pinned by choosing a date the real clock can never produce
 * instead. That makes the assertion stronger, not weaker: if any code path
 * re-derived the date from `new Date()` at journal or replay time, the value
 * would be today's date and every assertion below would fail.
 */
const CONFIRMED_ON = "2026-05-08";

const PERSISTED_AREA = "550e8400-e29b-41d4-a716-446655440101";
const PERSISTED_TASK = "550e8400-e29b-41d4-a716-446655440201";

function serverOps(overrides: Partial<DurableWriteServerOps> = {}) {
  return {
    syncWin: vi.fn().mockResolvedValue({ provider: "supabase" as const }),
    syncReview: vi.fn().mockResolvedValue({ provider: "supabase" as const }),
    ...overrides,
  };
}

it("places a queued suggestion against its exact accepted task despite reused task numbers", async () => {
  await journalProposalCreateWrite({
    task_accept_write_id: "original-accept",
    workflow_task_id: "task-1",
    workflow_proposal_id: "proposal-1",
    persisted_task_id: null,
    proposed_start: "2026-05-08T18:00:00.000Z",
    proposed_end: "2026-05-08T19:00:00.000Z",
    rationale: null,
  });
  const syncProposalCreate = vi.fn().mockResolvedValue({
    provider: "supabase",
    persistedProposalId: "saved-proposal",
  });
  const findAcceptedTask = vi.fn().mockResolvedValue({
    taskId: PERSISTED_TASK,
    areaId: PERSISTED_AREA,
  });
  await replayDurableWrites(
    serverOps({
      findAcceptedTask,
      resolveProposalTaskId: () => "unrelated-task",
      syncProposalCreate,
    }),
  );
  expect(findAcceptedTask).toHaveBeenCalledWith("original-accept");
  expect(syncProposalCreate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ task_id: PERSISTED_TASK }),
  );
  expect(await listPendingWrites()).toEqual([]);
});

it("replays a draft accept with its original journal key after a lost reply", async () => {
  const write = await journalTaskDraftAcceptWrite({
    workflowDraftId: "draft-lost-reply",
    workflowTaskId: "task-lost-reply",
    workflowAreaId: "area-local-1",
    persistedAreaId: PERSISTED_AREA,
    workflowCaptureId: null,
    persistedCaptureId: null,
    title: "Prepare the agenda",
    description: null,
    confidence: 0.9,
    taskType: "task",
    isReversible: null,
    dueAt: null,
    estimatedMinutesLow: 20,
    estimatedMinutesHigh: 30,
    firstTinyStep: null,
    isCommitment: false,
    personMentions: [],
    taskStatus: "active",
    acceptedAt: "2026-05-08T13:00:00.000Z",
    workflowProposalId: null,
    proposedStart: null,
    proposedEnd: null,
    rationale: null,
  });
  const sent: string[] = [];
  const ops = serverOps({
    async syncTaskDraftAccept({ client_write_id }) {
      sent.push(client_write_id);
      if (sent.length === 1)
        throw new TypeError("Connection lost before reply");
      return {
        provider: "supabase",
        persistedTaskId: PERSISTED_TASK,
        persistedProposalId: null,
      };
    },
  });
  await replayDurableWrites(ops);
  expect(sent).toEqual([write.client_write_id]);
  expect((await listPendingWrites()).map((row) => row.client_write_id)).toEqual(
    [write.client_write_id],
  );
  await replayDurableWrites(ops);
  expect(sent).toEqual([write.client_write_id, write.client_write_id]);
  expect(await pendingWriteCount()).toBe(0);
});

describe("journalWinWrite", () => {
  it("journals the win before any network call, with the confirm-time date pinned", async () => {
    // The user confirmed the win on 2026-05-08. Replay may not run until days
    // later; the win must still be dated the day it happened.
    const journalled = await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: PERSISTED_TASK,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });

    const pending = await listPendingWrites("win");
    expect(pending).toHaveLength(1);
    expect(pending[0]!.client_write_id).toBe(journalled.client_write_id);
    expect(pending[0]!.payload).toMatchObject({
      workflow_task_id: "task-local-1",
      persisted_task_id: PERSISTED_TASK,
      persisted_area_id: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      occurred_at: CONFIRMED_ON,
    });
  });

  it("journals a win even when no persisted ids are known yet", async () => {
    // Signed out, or the area/task has not synced to the account. The old
    // behaviour returned early and wrote nothing anywhere.
    await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: null,
      persistedAreaId: null,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });

    expect(await pendingWriteCount("win")).toBe(1);
  });

  // #737 C1 re-score GAP 1. The judge logged one win, opened a NEW TAB, was
  // offered the same win again, took the offer, and the account ended up
  // holding TWO `win_records` rows for one accomplishment -- the only defect
  // in the C1 set that makes the app invent a record of the user's work.
  //
  // `win_records_user_client_write_id_key` (20260726120000) was already there
  // and already enforced. It caught nothing because the VALUE was minted per
  // action (`crypto.randomUUID()`), so the second mount produced a key the
  // index had never seen. The key is now derived from the FACT -- this task,
  // this local day -- which is what makes the index the backstop it was built
  // to be. The user is deliberately absent from the key: the index is already
  // scoped `(user_id, client_write_id)`, and asking for an identity at journal
  // time would break the journal-before-network order that slice 2 exists for.
  it("derives the same idempotency key for the same task on the same local day", async () => {
    const first = await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: PERSISTED_TASK,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });
    const second = await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: PERSISTED_TASK,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });

    expect(second.client_write_id).toBe(first.client_write_id);
    // And the journal itself collapses the replay rather than queueing twice.
    expect(await pendingWriteCount("win")).toBe(1);
  });

  it("keys on the ACCOUNT task id when there is one, so a task that syncs mid-day cannot mint a second key", async () => {
    // The trap this pins: a task created locally carries a non-uuid workflow
    // id until it syncs, after which the account uuid IS its workflow id.
    // Keying on the workflow id alone would give the pre-sync tab and the
    // post-sync tab two different keys for one win -- GAP 1 again, one sync
    // boundary later.
    const beforeSync = await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: PERSISTED_TASK,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });
    const afterSync = await journalWinWrite({
      workflowTaskId: PERSISTED_TASK,
      persistedTaskId: PERSISTED_TASK,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });

    expect(afterSync.client_write_id).toBe(beforeSync.client_write_id);
    expect(await pendingWriteCount("win")).toBe(1);
  });

  // The seam this records, deliberately rather than by omission: a win
  // journalled with NO account id yet keys on the local id, and the same task
  // after it syncs would key on the account uuid. Those keys differ, and that
  // is safe -- but only because the OTHER half of the fix covers it. The
  // journal payload keeps both ids, the Close moment reports both as aliases
  // (`LoggedWinRecord.taskIdAliases`), so the offer is withdrawn across the
  // sync boundary and the second key is never derived by a user action. Pinned
  // in `momentsViewModel.test.ts` ("still withdraws the offer after the task
  // crosses the sync boundary"). If that suppression is ever removed, this
  // difference becomes a duplicate again -- which is why it is stated here.
  it("keys a win with no account id on the local id, and says so", async () => {
    const preSync = await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: null,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });

    expect(preSync.client_write_id).toBe(`win:task-local-1:${CONFIRMED_ON}`);
    // Confirming the SAME pre-sync win twice is still idempotent -- the case
    // that actually repeats without a network round trip.
    const preSyncAgain = await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: null,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });
    expect(preSyncAgain.client_write_id).toBe(preSync.client_write_id);
    expect(await pendingWriteCount("win")).toBe(1);
  });

  it("keeps different tasks, and the same task on a different day, distinct", async () => {
    const a = await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: PERSISTED_TASK,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });
    const otherTask = await journalWinWrite({
      workflowTaskId: "task-local-2",
      persistedTaskId: null,
      persistedAreaId: PERSISTED_AREA,
      title: "Something else",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });
    const otherDay = await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: PERSISTED_TASK,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: "2026-05-09",
    });

    expect(
      new Set([a, otherTask, otherDay].map((w) => w.client_write_id)).size,
    ).toBe(3);
    expect(await pendingWriteCount("win")).toBe(3);
  });
});

describe("journalReviewWrite", () => {
  it("journals the review with its period pinned at save time", async () => {
    await journalReviewWrite({
      workflowAreaId: "area-local-1",
      persistedAreaId: PERSISTED_AREA,
      reviewType: "daily",
      periodStart: CONFIRMED_ON,
      periodEnd: CONFIRMED_ON,
      summaryJson: { verdict: "saved", open_tasks: 2 },
    });

    const pending = await listPendingWrites("review");
    expect(pending).toHaveLength(1);
    expect(pending[0]!.payload).toMatchObject({
      persisted_area_id: PERSISTED_AREA,
      review_type: "daily",
      period_start: CONFIRMED_ON,
      period_end: CONFIRMED_ON,
      summary_json: { verdict: "saved", open_tasks: 2 },
    });
  });
});

describe("replayDurableWrites", () => {
  it("sends a journalled win once, clears it, and sends nothing on a second replay", async () => {
    const ops = serverOps();
    await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: PERSISTED_TASK,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });

    const first = await replayDurableWrites(ops);
    expect(first).toMatchObject({ synced: 1, failed: 0, skipped: 0 });
    expect(ops.syncWin).toHaveBeenCalledTimes(1);
    expect(ops.syncWin).toHaveBeenCalledWith(
      expect.objectContaining({
        area_id: PERSISTED_AREA,
        source_task_id: PERSISTED_TASK,
        title: "Shipped the onboarding flow",
        occurred_at: CONFIRMED_ON,
      }),
    );
    expect(await pendingWriteCount("win")).toBe(0);

    // THE GUARD: replaying again must not re-send. Client-side exactly-once;
    // the server's (user_id, client_write_id) index is the second line.
    const second = await replayDurableWrites(ops);
    expect(second).toMatchObject({ synced: 0, failed: 0, skipped: 0 });
    expect(ops.syncWin).toHaveBeenCalledTimes(1);
  });

  it("sends the journal entry's own client_write_id as the idempotency key", async () => {
    const ops = serverOps();
    const journalled = await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: PERSISTED_TASK,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });

    await replayDurableWrites(ops);

    expect(ops.syncWin).toHaveBeenCalledWith(
      expect.objectContaining({
        client_write_id: journalled.client_write_id,
      }),
    );
  });

  it("sends a journalled review once and clears it", async () => {
    const ops = serverOps();
    await journalReviewWrite({
      workflowAreaId: "area-local-1",
      persistedAreaId: PERSISTED_AREA,
      reviewType: "daily",
      periodStart: CONFIRMED_ON,
      periodEnd: CONFIRMED_ON,
      summaryJson: { verdict: "saved" },
    });

    const summary = await replayDurableWrites(ops);

    expect(summary).toMatchObject({ synced: 1 });
    expect(ops.syncReview).toHaveBeenCalledWith(
      expect.objectContaining({
        area_id: PERSISTED_AREA,
        review_type: "daily",
        period_start: CONFIRMED_ON,
        period_end: CONFIRMED_ON,
      }),
    );
    expect(await pendingWriteCount("review")).toBe(0);
  });

  it("keeps a write queued when the server call fails", async () => {
    const ops = serverOps({
      syncWin: vi.fn().mockRejectedValue(new Error("offline")),
    });
    await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: PERSISTED_TASK,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });

    const summary = await replayDurableWrites(ops);

    expect(summary).toMatchObject({ synced: 0, failed: 1 });
    expect(await pendingWriteCount("win")).toBe(1);
  });

  it("keeps a write queued when the data layer reports mock, not a real account write", async () => {
    // THE GUARD FOR THE WORST FAILURE MODE. `syncJournaledWin(null, ...)`
    // resolves happily with provider "mock" when there is no Supabase client.
    // If replay treated that as success it would DELETE the journal entry and
    // the user's win would be gone -- the exact data loss #737 exists to end.
    const ops = serverOps({
      syncWin: vi.fn().mockResolvedValue({ provider: "mock" as const }),
    });
    await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: PERSISTED_TASK,
      persistedAreaId: PERSISTED_AREA,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });

    const summary = await replayDurableWrites(ops);

    expect(summary).toMatchObject({ synced: 0, failed: 1 });
    expect(await pendingWriteCount("win")).toBe(1);
  });

  it("keeps a review queued when the data layer reports mock", async () => {
    const ops = serverOps({
      syncReview: vi.fn().mockResolvedValue({ provider: "mock" as const }),
    });
    await journalReviewWrite({
      workflowAreaId: "area-local-1",
      persistedAreaId: PERSISTED_AREA,
      reviewType: "daily",
      periodStart: CONFIRMED_ON,
      periodEnd: CONFIRMED_ON,
      summaryJson: { verdict: "saved" },
    });

    const summary = await replayDurableWrites(ops);

    expect(summary).toMatchObject({ synced: 0, failed: 1 });
    expect(await pendingWriteCount("review")).toBe(1);
  });

  it("drops a review the account already holds for that day, instead of retrying forever", async () => {
    // Final UX Loop C1, Target Cards 1+7 (audit P0#4). Migration
    // 20260727120000 makes a second daily close RAISE rather than be ignored
    // (it is deliberately not the upsert's ON CONFLICT arbiter). Every other
    // throw in this dispatcher means "keep it queued"; this one must not, or
    // a duplicate close would be re-sent on every mount and every reconnect
    // for the rest of the account's life.
    const ops = serverOps({
      syncReview: vi
        .fn()
        .mockRejectedValue(
          new Error(
            'duplicate key value violates unique constraint "review_entries_user_daily_close_key"',
          ),
        ),
    });
    await journalReviewWrite({
      workflowAreaId: "area-local-1",
      persistedAreaId: PERSISTED_AREA,
      reviewType: "daily",
      periodStart: CONFIRMED_ON,
      periodEnd: CONFIRMED_ON,
      summaryJson: { verdict: "saved" },
    });

    const summary = await replayDurableWrites(ops);

    // Terminal SUCCESS: the day is closed, the account has it, nothing is
    // left to send.
    expect(summary).toMatchObject({ synced: 1, failed: 0 });
    expect(await pendingWriteCount("review")).toBe(0);
  });

  it("still keeps a review queued when the failure is a DIFFERENT unique violation", async () => {
    // The narrowness of the branch above, proven. A client_write_id collision
    // means something else entirely and must not be read as "already closed".
    const ops = serverOps({
      syncReview: vi
        .fn()
        .mockRejectedValue(
          new Error(
            'duplicate key value violates unique constraint "review_entries_user_client_write_id_key"',
          ),
        ),
    });
    await journalReviewWrite({
      workflowAreaId: "area-local-1",
      persistedAreaId: PERSISTED_AREA,
      reviewType: "daily",
      periodStart: CONFIRMED_ON,
      periodEnd: CONFIRMED_ON,
      summaryJson: { verdict: "saved" },
    });

    const summary = await replayDurableWrites(ops);

    expect(summary).toMatchObject({ synced: 0, failed: 1 });
    expect(await pendingWriteCount("review")).toBe(1);
  });

  it("keeps a review queued when its selected area has no account id yet", async () => {
    // THE PRE-#737-A GUARANTEE, PRESERVED. `persistReviewEntry` used to refuse
    // to write when `selectedAreaId && !persistedAreaId` — an area was chosen
    // but had not synced. Sending null there would file the review under NO
    // area, permanently, which the old code correctly never did.
    const ops = serverOps();
    await journalReviewWrite({
      workflowAreaId: "area-local-1",
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: CONFIRMED_ON,
      periodEnd: CONFIRMED_ON,
      summaryJson: { verdict: "saved" },
    });

    const summary = await replayDurableWrites(ops);

    expect(summary).toMatchObject({ synced: 0, failed: 1 });
    expect(ops.syncReview).not.toHaveBeenCalled();
    expect(await pendingWriteCount("review")).toBe(1);
  });

  it("sends an All-areas review with a null area, because that null is a real choice", async () => {
    // The other null. `workflow_area_id === null` means the user explicitly
    // chose All areas (#691), which is a legitimate review with no area — it
    // must not be blocked by the guard above.
    const ops = serverOps();
    await journalReviewWrite({
      workflowAreaId: null,
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: CONFIRMED_ON,
      periodEnd: CONFIRMED_ON,
      summaryJson: { verdict: "saved" },
    });

    const summary = await replayDurableWrites(ops);

    expect(summary).toMatchObject({ synced: 1 });
    expect(ops.syncReview).toHaveBeenCalledWith(
      expect.objectContaining({ area_id: null }),
    );
  });

  it("resolves a review's area at replay time once it has synced", async () => {
    const ops = serverOps();
    await journalReviewWrite({
      workflowAreaId: "area-local-1",
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: CONFIRMED_ON,
      periodEnd: CONFIRMED_ON,
      summaryJson: { verdict: "saved" },
    });

    const summary = await replayDurableWrites({
      ...ops,
      resolveReviewAreaId: () => PERSISTED_AREA,
    });

    expect(summary).toMatchObject({ synced: 1 });
    expect(ops.syncReview).toHaveBeenCalledWith(
      expect.objectContaining({ area_id: PERSISTED_AREA }),
    );
  });

  it("keeps a win queued when its persisted ids cannot be resolved yet", async () => {
    // Journalled while signed out: no persisted area or task exists. Sending
    // it with local workflow ids would write a wrong row, so it waits.
    const ops = serverOps();
    await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: null,
      persistedAreaId: null,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });

    const summary = await replayDurableWrites(ops);

    expect(summary).toMatchObject({ synced: 0, failed: 1 });
    expect(ops.syncWin).not.toHaveBeenCalled();
    expect(await pendingWriteCount("win")).toBe(1);
  });

  it("resolves ids at replay time when the journal entry has none", async () => {
    // The account became reachable after the win was journalled, so the local
    // -> persisted mapping now exists. The queued win must use it.
    const ops = serverOps();
    await journalWinWrite({
      workflowTaskId: "task-local-1",
      persistedTaskId: null,
      persistedAreaId: null,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: CONFIRMED_ON,
    });

    const summary = await replayDurableWrites({
      ...ops,
      resolveWinIds: () => ({
        persistedTaskId: PERSISTED_TASK,
        persistedAreaId: PERSISTED_AREA,
      }),
    });

    expect(summary).toMatchObject({ synced: 1 });
    expect(ops.syncWin).toHaveBeenCalledWith(
      expect.objectContaining({
        area_id: PERSISTED_AREA,
        source_task_id: PERSISTED_TASK,
      }),
    );
  });

  it("replays a win journalled before a reload, oldest first", async () => {
    // Stands in for a tab close and reopen: nothing is deleted between the
    // journal writes and the replay, and the order is the order the user
    // confirmed them in.
    const sentTitles: string[] = [];
    const ops = serverOps({
      syncWin: vi.fn().mockImplementation(async (args: { title: string }) => {
        sentTitles.push(args.title);
        return { provider: "supabase" as const };
      }),
    });
    // Two DIFFERENT tasks, which is what two different wins are. The fixture
    // used to give both the same `persistedTaskId`; since the C1 re-score fix
    // the idempotency key is derived from (account task, local day), so a
    // shared task id would correctly collapse these into ONE journal entry and
    // the ordering this test exists to pin would have nothing to order. The
    // assertion below is unchanged — only the fixture stopped describing one
    // win as two.
    for (const [index, title] of ["first win", "second win"].entries()) {
      await journalWinWrite({
        workflowTaskId: `task-${title}`,
        persistedTaskId: `550e8400-e29b-41d4-a716-44665544030${index}`,
        persistedAreaId: PERSISTED_AREA,
        title,
        detail: null,
        occurredAt: CONFIRMED_ON,
      });
    }

    await replayDurableWrites(ops);

    expect(sentTitles).toEqual(["first win", "second win"]);
  });
});

describe("createDurableWriteHandlers", () => {
  it("registers a handler for exactly the entities this slice wired", async () => {
    // A regression guard: if a later slice adds an entity to the journal but
    // forgets its handler, `replayPendingWrites` silently reports it skipped
    // and -- because an unhandled entity is KEPT, not dropped -- it queues on
    // the device forever without ever reaching the account. Re-anchored by
    // #737 C1 slice S4 (a focus-session outcome), again by slice S3 (a placed
    // block and an accepted triage draft), and again by slice S5, which wires
    // an approved rollup plus the two COMPENSATING actions -- an unplan and a
    // drop. Those two matter most to this guard: an unhandled compensating
    // entry would be kept forever AND would never annul the write it exists to
    // annul, so the resurrection it fixes would come back silently.
    const handlers = createDurableWriteHandlers(serverOps());

    expect(Object.keys(handlers).sort()).toEqual([
      "capture",
      "execution_session",
      "plan_placement",
      "plan_unplacement",
      "proposal_create",
      "proposal_edit",
      "proposal_reject",
      "review",
      "rollup",
      "task_draft_accept",
      "task_drop",
      "task_review",
      "win",
    ]);
  });
});

// #960 defect 3: a raw capture whose account write could not be resolved
// (client present, area id not yet synced) used to be dropped by
// `persistCapture` with no device-durable record anywhere. Same contract as
// `reviewHandler`'s area guard: `workflow_area_id !== null` is what tells
// "no area, on purpose" apart from "an area, not synced yet".
describe("journalCaptureWrite / capture replay", () => {
  it("does not accept a draft ahead of its own undelivered capture", async () => {
    const { journalTaskDraftAcceptWrite } = await import("./durableWrites");
    await journalCaptureWrite({
      workflowCaptureId: "capture-310",
      workflowAreaId: "area-local-1",
      persistedAreaId: PERSISTED_AREA,
      rawText: "Prepare the agenda",
      returnHook: null,
      clientCaptureId: "client-capture-310",
    });
    await journalTaskDraftAcceptWrite({
      workflowDraftId: "draft-local-in-flight",
      workflowTaskId: "task-310",
      workflowAreaId: "area-local-1",
      persistedAreaId: PERSISTED_AREA,
      workflowCaptureId: "capture-310",
      persistedCaptureId: null,
      captureWriteId: "client-capture-310",
      title: "Prepare the agenda",
      description: null,
      confidence: 0.9,
      taskType: "task",
      isReversible: null,
      dueAt: null,
      estimatedMinutesLow: 20,
      estimatedMinutesHigh: 30,
      firstTinyStep: "List the decisions",
      isCommitment: false,
      personMentions: [],
      taskStatus: "active",
      acceptedAt: "2026-05-08T13:00:00.000Z",
      workflowProposalId: null,
      proposedStart: null,
      proposedEnd: null,
      rationale: null,
    });
    const syncTaskDraftAccept = vi.fn().mockResolvedValue({
      provider: "supabase",
      persistedTaskId: "77777777-7777-4777-8777-777777777777",
      persistedProposalId: null,
    });
    const syncCapture = vi.fn().mockRejectedValue(new Error("offline"));
    const result = await replayDurableWrites(
      serverOps({ syncCapture, syncTaskDraftAccept }),
    );
    expect(syncCapture).toHaveBeenCalledOnce();
    expect(await listPendingWrites("capture")).toHaveLength(1);
    expect(syncTaskDraftAccept).not.toHaveBeenCalled();
    expect(await listPendingWrites("task_draft_accept")).toHaveLength(1);
    expect(result).toEqual({ synced: 0, failed: 1, skipped: 1 });
    const id = "77777777-7777-4777-8777-777777777778";
    let linked: string | null = null;
    syncCapture.mockResolvedValue({ provider: "supabase", captureId: id });
    await replayDurableWrites(
      serverOps({
        syncCapture,
        syncTaskDraftAccept,
        recordCaptureId: (_, response) => {
          linked = response.captureId;
        },
        resolveTaskDraftAcceptIds: () => ({
          persistedAreaId: PERSISTED_AREA,
          persistedCaptureId: linked,
        }),
      }),
    );
    expect(syncTaskDraftAccept).toHaveBeenCalledOnce();
    expect(syncTaskDraftAccept).toHaveBeenCalledWith(
      expect.objectContaining({ source_capture_item_id: id }),
    );
    expect(await pendingWriteCount()).toBe(0);
  });

  it("journals the capture before any network call", async () => {
    await journalCaptureWrite({
      workflowCaptureId: "capture-local-1",
      workflowAreaId: "area-local-1",
      persistedAreaId: PERSISTED_AREA,
      rawText: "Call the landlord back",
      returnHook: null,
      clientCaptureId: "client-capture-1",
    });

    const pending = await listPendingWrites("capture");
    expect(pending).toHaveLength(1);
    expect(pending[0]!.client_write_id).toBe("client-capture-1");
    expect(pending[0]!.payload).toMatchObject({
      workflow_capture_id: "capture-local-1",
      persisted_area_id: PERSISTED_AREA,
      raw_text: "Call the landlord back",
    });
  });

  it("sends a journalled capture once, clears it, and records the account id", async () => {
    const recordCaptureId = vi.fn();
    const ops = serverOps({
      syncCapture: vi.fn().mockResolvedValue({
        provider: "supabase" as const,
        captureId: "77777777-7777-4777-8777-777777777777",
      }),
      recordCaptureId,
    });
    await journalCaptureWrite({
      workflowCaptureId: "capture-local-1",
      workflowAreaId: "area-local-1",
      persistedAreaId: PERSISTED_AREA,
      rawText: "Call the landlord back",
      returnHook: null,
      clientCaptureId: "client-capture-1",
    });

    const summary = await replayDurableWrites(ops);

    expect(summary).toMatchObject({ synced: 1, failed: 0, skipped: 0 });
    expect(ops.syncCapture).toHaveBeenCalledWith({
      client_capture_id: "client-capture-1",
      area_id: PERSISTED_AREA,
      raw_text: "Call the landlord back",
      return_hook: null,
    });
    expect(recordCaptureId).toHaveBeenCalledWith(
      expect.objectContaining({ workflow_capture_id: "capture-local-1" }),
      expect.objectContaining({
        captureId: "77777777-7777-4777-8777-777777777777",
      }),
    );
    expect(await pendingWriteCount("capture")).toBe(0);

    // Exactly-once: a second replay finds nothing to send.
    const second = await replayDurableWrites(ops);
    expect(second).toMatchObject({ synced: 0, failed: 0, skipped: 0 });
    expect(ops.syncCapture).toHaveBeenCalledTimes(1);
  });

  it("keeps a capture queued when its CHOSEN area has not synced yet", async () => {
    // The user picked an area, journalled it with no persisted id yet — the
    // exact #960 defect 1 window. Sending `area_id: null` would file the
    // capture under no area permanently, so it must wait instead.
    const ops = serverOps({
      syncCapture: vi
        .fn()
        .mockResolvedValue({ provider: "supabase" as const, captureId: null }),
    });
    await journalCaptureWrite({
      workflowCaptureId: "capture-local-1",
      workflowAreaId: "area-local-1",
      persistedAreaId: null,
      rawText: "Call the landlord back",
      returnHook: null,
      clientCaptureId: "client-capture-1",
    });

    const summary = await replayDurableWrites(ops);

    expect(summary).toMatchObject({ synced: 0, failed: 1 });
    expect(ops.syncCapture).not.toHaveBeenCalled();
    expect(await pendingWriteCount("capture")).toBe(1);
  });

  it("resolves the capture's area at replay time once it has synced", async () => {
    const ops = serverOps({
      syncCapture: vi.fn().mockResolvedValue({
        provider: "supabase" as const,
        captureId: "77777777-7777-4777-8777-777777777777",
      }),
    });
    await journalCaptureWrite({
      workflowCaptureId: "capture-local-1",
      workflowAreaId: "area-local-1",
      persistedAreaId: null,
      rawText: "Call the landlord back",
      returnHook: null,
      clientCaptureId: "client-capture-1",
    });

    const summary = await replayDurableWrites({
      ...ops,
      resolveCaptureAreaId: () => PERSISTED_AREA,
    });

    expect(summary).toMatchObject({ synced: 1 });
    expect(ops.syncCapture).toHaveBeenCalledWith(
      expect.objectContaining({ area_id: PERSISTED_AREA }),
    );
  });

  it("sends a capture with genuinely no area straight through, unlike one waiting to resolve", async () => {
    const ops = serverOps({
      syncCapture: vi.fn().mockResolvedValue({
        provider: "supabase" as const,
        captureId: "77777777-7777-4777-8777-777777777777",
      }),
    });
    await journalCaptureWrite({
      workflowCaptureId: "capture-local-1",
      workflowAreaId: null,
      persistedAreaId: null,
      rawText: "Call the landlord back",
      returnHook: null,
      clientCaptureId: "client-capture-1",
    });

    const summary = await replayDurableWrites(ops);

    expect(summary).toMatchObject({ synced: 1 });
    expect(ops.syncCapture).toHaveBeenCalledWith(
      expect.objectContaining({ area_id: null }),
    );
  });

  it("keeps a capture queued (never dropped) when no syncCapture op is wired", async () => {
    await journalCaptureWrite({
      workflowCaptureId: "capture-local-1",
      workflowAreaId: null,
      persistedAreaId: null,
      rawText: "Call the landlord back",
      returnHook: null,
      clientCaptureId: "client-capture-1",
    });

    const summary = await replayDurableWrites(
      serverOps() as DurableWriteServerOps,
    );

    expect(summary).toMatchObject({ synced: 0, failed: 1, skipped: 0 });
    expect(await pendingWriteCount("capture")).toBe(1);
  });
});

describe("closed task placement refusal", () => {
  it("does not detach another tab's session when its local block and task ids coincide", async () => {
    const refused = await journalPlanPlacementWrite({
      clientWriteId: "first-placement",
      workflowTaskId: "task-local",
      persistedTaskId: PERSISTED_TASK,
      workflowProposalId: null,
      persistedProposalId: null,
      workflowBlockId: "block-local",
      proposedStart: "2026-05-08T14:00:00Z",
      proposedEnd: "2026-05-08T15:00:00Z",
      rationale: null,
    });
    expect(refused.client_write_id).toBe("first-placement");
    const saved = await journalExecutionSessionWrite(lateSession);
    const syncExecutionSession = vi
      .fn()
      .mockResolvedValue({ provider: "supabase" });
    await replayDurableWrites(
      serverOps({
        syncPlanPlacement: vi.fn().mockResolvedValue({
          provider: "supabase",
          refused: "task_finished",
          persistedBlockId: null,
          persistedProposalId: null,
        }),
        findPlacementBlockId: async () => "other-tab-block",
        syncExecutionSession,
      }),
    );
    expect(syncExecutionSession).toHaveBeenCalledWith(
      expect.objectContaining({
        calendar_block_id: "other-tab-block",
        client_write_id: saved.client_write_id,
      }),
    );
  });

  const lateSession = {
    workflowTaskId: "task-local",
    persistedTaskId: PERSISTED_TASK,
    workflowBlockId: "block-local",
    persistedBlockId: null,
    placementWriteId: "placement-other-tab",
    outcome: "completed",
    actualMinutes: 42,
    notes: null,
  };

  it.each([null, "account-block"])(
    "recovers late minutes after another tab drained the placement (block: %s)",
    async (blockId) => {
      const saved = await journalExecutionSessionWrite(lateSession);
      const unrelated = await journalExecutionSessionWrite({
        ...lateSession,
        workflowBlockId: "unrelated",
        placementWriteId: "other-placement",
      });
      const findPlacementBlockId = vi.fn(async (key: string) => {
        if (key === "other-placement") throw new Error("offline");
        return blockId;
      });
      const syncExecutionSession = vi
        .fn()
        .mockResolvedValue({ provider: "supabase" });
      await replayDurableWrites(
        serverOps({ findPlacementBlockId, syncExecutionSession }),
      );
      expect(findPlacementBlockId).toHaveBeenCalledWith("placement-other-tab");
      expect(syncExecutionSession).toHaveBeenCalledTimes(1);
      expect(syncExecutionSession).toHaveBeenCalledWith(
        expect.objectContaining({
          task_id: PERSISTED_TASK,
          client_write_id: saved.client_write_id,
          calendar_block_id: blockId,
          actual_minutes: 42,
        }),
      );
      expect((await listPendingWrites()).map((w) => w.client_write_id)).toEqual(
        [unrelated.client_write_id],
      );
    },
  );

  it("keeps the accepted proposal as a second lookup when the placement key missed", async () => {
    const saved = await journalExecutionSessionWrite({
      ...lateSession,
      persistedProposalId: "original-proposal",
    });
    const findPlacementBlockId = vi.fn(
      async (_key: string, proposal?: string | null) =>
        proposal === "original-proposal" ? "accepted-block" : null,
    );
    const syncExecutionSession = vi
      .fn()
      .mockResolvedValue({ provider: "supabase" });
    await replayDurableWrites(
      serverOps({ findPlacementBlockId, syncExecutionSession }),
    );
    expect(findPlacementBlockId).toHaveBeenCalledWith(
      "placement-other-tab",
      "original-proposal",
    );
    expect(syncExecutionSession).toHaveBeenCalledWith(
      expect.objectContaining({
        calendar_block_id: "accepted-block",
        client_write_id: saved.client_write_id,
        actual_minutes: 42,
      }),
    );
  });
  it("only retires a late undo after a successful empty placement lookup", async () => {
    await journalPlanUnplacementWrite({
      workflowBlockId: "block-local",
      persistedBlockId: null,
      supersedesClientWriteId: "placement-other-tab",
    });
    const findPlacementBlockId = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(null);
    const syncPlanUnplacement = vi.fn();
    const ops = serverOps({ findPlacementBlockId, syncPlanUnplacement });
    await replayDurableWrites(ops);
    expect(await pendingWriteCount()).toBe(1);
    await replayDurableWrites(ops);
    expect(findPlacementBlockId).toHaveBeenCalledTimes(2);
    expect(syncPlanUnplacement).not.toHaveBeenCalled();
    expect(await pendingWriteCount()).toBe(0);
  });

  it("waits while the named placement is still queued", async () => {
    const p = await journalPlanPlacementWrite({
      workflowTaskId: "task-local",
      persistedTaskId: PERSISTED_TASK,
      workflowProposalId: null,
      persistedProposalId: null,
      workflowBlockId: "block-local",
      proposedStart: "2026-12-25T02:00:00Z",
      proposedEnd: "2026-12-25T03:00:00Z",
      rationale: null,
    });
    await journalExecutionSessionWrite({
      ...lateSession,
      placementWriteId: p.client_write_id,
    });
    const findPlacementBlockId = vi.fn().mockResolvedValue(null);
    const syncExecutionSession = vi.fn();
    await replayDurableWrites(
      serverOps({ findPlacementBlockId, syncExecutionSession }),
    );
    expect(findPlacementBlockId).not.toHaveBeenCalled();
    expect(syncExecutionSession).not.toHaveBeenCalled();
    expect(await pendingWriteCount()).toBe(2);
  });

  it("holds pre-key sessions and undos unless the closed account task has no blocks", async () => {
    await journalExecutionSessionWrite({
      ...lateSession,
      placementWriteId: undefined,
    });
    await journalPlanUnplacementWrite({
      workflowBlockId: "block-local",
      persistedBlockId: null,
      supersedesClientWriteId: null,
    });
    const closedTaskHasNoBlocks = vi.fn().mockResolvedValue(false);
    const syncExecutionSession = vi
      .fn()
      .mockResolvedValue({ provider: "supabase" });
    const syncPlanUnplacement = vi.fn();
    const ops = serverOps({
      closedTaskHasNoBlocks,
      syncExecutionSession,
      syncPlanUnplacement,
      resolvePlacementTaskId: () => PERSISTED_TASK,
    });
    await replayDurableWrites(ops);
    expect(await pendingWriteCount()).toBe(2);
    closedTaskHasNoBlocks.mockResolvedValue(true);
    await replayDurableWrites(ops);
    expect(closedTaskHasNoBlocks).toHaveBeenCalledWith(PERSISTED_TASK);
    expect(syncExecutionSession).toHaveBeenCalledWith(
      expect.objectContaining({ calendar_block_id: null, actual_minutes: 42 }),
    );
    expect(syncPlanUnplacement).not.toHaveBeenCalled();
    expect(await pendingWriteCount()).toBe(0);
  });

  it("holds a late session if the owner changes during lookup", async () => {
    setDeviceAccount("A");
    try {
      await journalExecutionSessionWrite(lateSession);
      const syncExecutionSession = vi.fn();
      await replayDurableWrites(
        serverOps({
          findPlacementBlockId: async () => {
            setDeviceAccount("B");
            return null;
          },
          syncExecutionSession,
        }),
      );
      expect(syncExecutionSession).not.toHaveBeenCalled();
      setDeviceAccount("A");
      expect(await pendingWriteCount()).toBe(1);
    } finally {
      setDeviceAccount(undefined);
    }
  });

  it("cannot detach work or release a snapshot when the owner changes during the placement", async () => {
    setDeviceAccount("A");
    try {
      const workflowBlockId = "block-refused";
      const placement = await journalPlanPlacementWrite({
        workflowTaskId: "task-1",
        persistedTaskId: PERSISTED_TASK,
        workflowProposalId: null,
        persistedProposalId: null,
        workflowBlockId,
        proposedStart: "2026-05-08T14:00:00.000Z",
        proposedEnd: "2026-05-08T15:00:00.000Z",
        rationale: null,
      });
      const session = await journalExecutionSessionWrite({
        workflowTaskId: "task-1",
        persistedTaskId: PERSISTED_TASK,
        workflowBlockId,
        persistedBlockId: null,
        outcome: "completed",
        actualMinutes: 19,
        productivityRating: 4,
        notes: "notes",
        capOutcome: null,
        deferTask: false,
      });
      const onPlanPlacementRefused = vi.fn();
      const syncExecutionSession = vi.fn();
      await replayDurableWrites(
        serverOps({
          syncPlanPlacement: async () => {
            setDeviceAccount("B");
            return {
              provider: "supabase",
              refused: "task_finished",
              persistedProposalId: null,
              persistedBlockId: null,
            };
          },
          onPlanPlacementRefused,
          syncExecutionSession,
        }),
      );
      expect(onPlanPlacementRefused).not.toHaveBeenCalled();
      expect(syncExecutionSession).not.toHaveBeenCalled();
      expect(await listPendingWrites()).toMatchObject([placement, session]);
    } finally {
      setDeviceAccount(undefined);
    }
  });

  it.each([false, true])(
    "retires its undo and preserves the minutes without the block (lost session reply: %s)",
    async (loseReply) => {
      const workflowBlockId = "block-refused";
      const placement = await journalPlanPlacementWrite({
        workflowTaskId: "task-1",
        persistedTaskId: PERSISTED_TASK,
        workflowProposalId: "proposal-1",
        persistedProposalId: null,
        workflowBlockId,
        proposedStart: "2026-05-08T14:00:00.000Z",
        proposedEnd: "2026-05-08T15:00:00.000Z",
        rationale: null,
      });
      const session = await journalExecutionSessionWrite({
        workflowTaskId: "task-1",
        persistedTaskId: PERSISTED_TASK,
        workflowBlockId,
        persistedBlockId: null,
        outcome: "completed",
        actualMinutes: 19,
        productivityRating: 4,
        notes: "notes",
        capOutcome: null,
        deferTask: false,
      });
      await journalPlanUnplacementWrite({
        workflowBlockId,
        persistedBlockId: null,
        supersedesClientWriteId: placement.client_write_id,
      });
      const syncExecutionSession = vi
        .fn()
        .mockResolvedValue({ provider: "supabase" });
      if (loseReply)
        syncExecutionSession.mockRejectedValueOnce(new Error("offline"));
      const ops = {
        ...serverOps(),
        syncPlanPlacement: vi.fn().mockResolvedValue({
          provider: "supabase",
          refused: "task_finished",
          persistedBlockId: null,
          persistedProposalId: null,
        }),
        syncExecutionSession,
        syncPlanUnplacement: vi.fn(),
        recordPlanPlacementIds: vi.fn(),
        onPlanPlacementRefused: vi.fn(),
      };
      await replayDurableWrites(ops);
      expect(ops.onPlanPlacementRefused).toHaveBeenCalledWith(
        placement.payload,
        PERSISTED_TASK,
      );
      expect(ops.recordPlanPlacementIds).not.toHaveBeenCalled();
      expect(ops.syncPlanUnplacement).not.toHaveBeenCalled();
      expect(await pendingWriteCount("plan_unplacement")).toBe(0);
      expect(await pendingWriteCount("plan_placement")).toBe(0);
      expect(syncExecutionSession).toHaveBeenCalledTimes(1);
      if (loseReply) {
        expect(await pendingWriteCount("execution_session")).toBe(1);
        await replayDurableWrites(serverOps({ syncExecutionSession }));
        expect(syncExecutionSession).toHaveBeenCalledTimes(2);
      }
      expect(syncExecutionSession).toHaveBeenLastCalledWith(
        expect.objectContaining({
          task_id: PERSISTED_TASK,
          client_write_id: session.client_write_id,
          calendar_block_id: null,
          actual_minutes: 19,
          notes: "notes",
        }),
      );
      expect(await pendingWriteCount()).toBe(0);
    },
  );
});

describe("cross-runtime compensating writes", () => {
  it("keeps an unplan durable while another runtime's placement is in flight", async () => {
    // Real tabs have separate module-scoped replay tails but share IndexedDB.
    // Resetting the module cache between imports recreates that boundary while
    // retaining fake-indexeddb's one shared database.
    vi.resetModules();
    const runtimeA = await import("./durableWrites");
    vi.resetModules();
    const runtimeB = await import("./durableWrites");

    const workflowBlockId = "block-local-in-flight";
    const persistedBlockId = "550e8400-e29b-41d4-a716-446655440301";
    const placementStarted = deferred();
    const releasePlacement = deferred();
    let accountBlockStatus: "absent" | "scheduled" | "cancelled" = "absent";
    let accountBlockId: string | null = null;
    const recoveredOriginalIds: string[] = [];

    const placementOps = serverOps({
      syncPlanPlacement: vi.fn(async () => {
        placementStarted.resolve();
        await releasePlacement.promise;
        accountBlockStatus = "scheduled";
        accountBlockId = persistedBlockId;
        return {
          provider: "supabase" as const,
          persistedProposalId: "550e8400-e29b-41d4-a716-446655440302",
          persistedBlockId,
        };
      }),
    });
    const syncPlanUnplacement = vi.fn(async () => {
      accountBlockStatus = "cancelled";
      return { provider: "supabase" as const };
    });
    const undoOps = serverOps({
      syncPlanUnplacement,
      resolvePlanUnplacementBlockId: async (payload) => {
        // This models the owner-scoped account lookup by the ORIGINAL journal
        // id. It is deliberately not an alias shared with runtime A.
        if (payload.supersedes_client_write_id) {
          recoveredOriginalIds.push(payload.supersedes_client_write_id);
        }
        return accountBlockId;
      },
    });
    let placementDrain:
      | ReturnType<typeof runtimeA.replayDurableWrites>
      | undefined;

    try {
      const placement = await runtimeA.journalPlanPlacementWrite({
        workflowTaskId: "task-local-in-flight",
        persistedTaskId: PERSISTED_TASK,
        workflowProposalId: null,
        persistedProposalId: null,
        workflowBlockId,
        proposedStart: "2026-05-08T14:00:00.000Z",
        proposedEnd: "2026-05-08T15:00:00.000Z",
        rationale: null,
      });

      placementDrain = runtimeA.replayDurableWrites(placementOps);
      await placementStarted.promise;

      // Runtime B authors the later intent while A still owns the original
      // account call. The placement is still visible in the shared journal,
      // so the compensation correctly names its logical write id.
      const supersedes = await runtimeB.findQueuedWriteToSupersede(
        "plan_placement",
        (payload) => payload.workflow_block_id === workflowBlockId,
      );
      expect(supersedes).toBe(placement.client_write_id);
      await runtimeB.journalPlanUnplacementWrite({
        workflowBlockId,
        persistedBlockId: null,
        supersedesClientWriteId: supersedes,
      });

      // B cannot yet find the block in the account, so both records stay
      // durable. Once A returns and acknowledges the original, B has only the
      // undo and must recover the block by the original journal id.
      await runtimeB.replayDurableWrites(undoOps);
      releasePlacement.resolve();
      await placementDrain;
      await runtimeB.replayDurableWrites(undoOps);

      expect(
        syncPlanUnplacement,
        "the later user-authored unplan must survive and reach the account",
      ).toHaveBeenCalledTimes(1);
      expect(accountBlockStatus).toBe("cancelled");
      expect(recoveredOriginalIds).toEqual([
        placement.client_write_id,
        placement.client_write_id,
      ]);
      expect(await listPendingWrites()).toEqual([]);
    } finally {
      releasePlacement.resolve();
      if (placementDrain) await Promise.allSettled([placementDrain]);
    }
  });

  it("keeps an unplan actionable when the placement reached the account before its response was lost", async () => {
    // The two imports model tabs with independent module state. They share
    // fake-indexeddb, but runtime B deliberately starts with NO copy of the
    // account id runtime A would have learned from a successful response.
    vi.resetModules();
    const runtimeA = await import("./durableWrites");
    vi.resetModules();
    const runtimeB = await import("./durableWrites");

    const workflowBlockId = "block-local-response-lost";
    const persistedBlockId = "550e8400-e29b-41d4-a716-446655440303";
    let accountBlockStatus: "absent" | "scheduled" | "cancelled" = "absent";
    let runtimeBResolvedBlockId: string | null = null;

    try {
      const placement = await runtimeA.journalPlanPlacementWrite({
        workflowTaskId: "task-local-response-lost",
        persistedTaskId: PERSISTED_TASK,
        workflowProposalId: null,
        persistedProposalId: null,
        workflowBlockId,
        proposedStart: "2026-05-08T16:00:00.000Z",
        proposedEnd: "2026-05-08T17:00:00.000Z",
        rationale: null,
      });

      const firstPlacementAttempt = vi.fn(async () => {
        // The RPC committed, but its response never reached the caller. This
        // is the ordinary ambiguous-write boundary: account state changed
        // while the journal correctly retained the unacknowledged attempt.
        accountBlockStatus = "scheduled";
        throw new Error("placement response lost after account commit");
      });
      const failedPlacement = await runtimeA.replayDurableWrites(
        serverOps({ syncPlanPlacement: firstPlacementAttempt }),
      );

      expect(firstPlacementAttempt).toHaveBeenCalledTimes(1);
      expect(accountBlockStatus).toBe("scheduled");
      expect(failedPlacement).toMatchObject({
        synced: 0,
        failed: 1,
        skipped: 0,
      });
      expect(await listPendingWrites("plan_placement")).toEqual([
        expect.objectContaining({
          client_write_id: placement.client_write_id,
          last_attempt_failed: true,
          last_attempt_failure_kind: "unknown",
        }),
      ]);

      const supersedes = await runtimeB.findQueuedWriteToSupersede(
        "plan_placement",
        (payload) => payload.workflow_block_id === workflowBlockId,
      );
      expect(supersedes).toBe(placement.client_write_id);
      const unplan = await runtimeB.journalPlanUnplacementWrite({
        workflowBlockId,
        persistedBlockId: null,
        supersedesClientWriteId: supersedes,
      });
      expect(await listPendingWrites("plan_unplacement")).toEqual([
        expect.objectContaining({
          client_write_id: unplan.client_write_id,
          payload: expect.objectContaining({
            persisted_block_id: null,
            supersedes_client_write_id: placement.client_write_id,
          }),
        }),
      ]);

      // Runtime B does not borrow A's in-memory alias. Its only honest path
      // to the id is to replay the still-queued original idempotently, receive
      // the account's existing ids, record them locally, then apply the later
      // undo. Deleting the pair before dispatch makes that recovery impossible.
      expect(runtimeBResolvedBlockId).toBeNull();
      const retryPlacement = vi.fn(async () => ({
        provider: "supabase" as const,
        persistedProposalId: "550e8400-e29b-41d4-a716-446655440304",
        persistedBlockId,
      }));
      const syncPlanUnplacement = vi.fn(async () => {
        accountBlockStatus = "cancelled";
        return { provider: "supabase" as const };
      });

      await runtimeB.replayDurableWrites(
        serverOps({
          syncPlanPlacement: retryPlacement,
          recordPlanPlacementIds: (_payload, result) => {
            runtimeBResolvedBlockId = result.persistedBlockId;
          },
          syncPlanUnplacement,
          resolvePlanUnplacementBlockId: () => runtimeBResolvedBlockId,
        }),
      );

      expect(
        syncPlanUnplacement,
        "the later user-authored unplan must survive response loss and reach the account",
      ).toHaveBeenCalledTimes(1);
      expect(retryPlacement).toHaveBeenCalledTimes(1);
      expect(runtimeBResolvedBlockId).toBe(persistedBlockId);
      expect(accountBlockStatus).toBe("cancelled");
      expect(await listPendingWrites()).toEqual([]);
    } finally {
      // Keep the expected RED isolated if an assertion throws before the
      // normal empty-journal endpoint.
      await freshDatabase();
    }
  });

  it("recovers an accepted task by original write id before dropping it in a fresh runtime", async () => {
    vi.resetModules();
    const runtimeA = await import("./durableWrites");
    vi.resetModules();
    const runtimeB = await import("./durableWrites");

    const workflowTaskId = "task-local-accepted-in-flight";
    const persistedTaskId = "550e8400-e29b-41d4-a716-446655440305";
    const acceptStarted = deferred();
    const releaseAccept = deferred();
    let accountTaskStatus: "absent" | "active" | "dropped" = "absent";
    let acceptDrain:
      | ReturnType<typeof runtimeA.replayDurableWrites>
      | undefined;

    try {
      const accept = await runtimeA.journalTaskDraftAcceptWrite({
        workflowDraftId: "draft-local-in-flight",
        workflowTaskId,
        workflowAreaId: "area-local-1",
        persistedAreaId: PERSISTED_AREA,
        workflowCaptureId: null,
        persistedCaptureId: null,
        title: "Prepare the agenda",
        description: null,
        confidence: 0.9,
        taskType: "task",
        isReversible: null,
        dueAt: null,
        estimatedMinutesLow: 20,
        estimatedMinutesHigh: 30,
        firstTinyStep: "List the decisions",
        isCommitment: false,
        personMentions: [],
        taskStatus: "active",
        acceptedAt: "2026-05-08T13:00:00.000Z",
        workflowProposalId: null,
        proposedStart: null,
        proposedEnd: null,
        rationale: null,
      });

      acceptDrain = runtimeA.replayDurableWrites(
        serverOps({
          syncTaskDraftAccept: vi.fn(async () => {
            acceptStarted.resolve();
            await releaseAccept.promise;
            accountTaskStatus = "active";
            return {
              provider: "supabase" as const,
              persistedTaskId,
              persistedProposalId: null,
            };
          }),
        }),
      );
      await acceptStarted.promise;

      const supersedes = await runtimeB.findQueuedWriteToSupersede(
        "task_draft_accept",
        (payload) => payload.workflow_task_id === workflowTaskId,
      );
      expect(supersedes).toBe(accept.client_write_id);
      await runtimeB.journalTaskDropWrite({
        workflowTaskId,
        persistedTaskId: null,
        supersedesClientWriteId: supersedes,
      });

      releaseAccept.resolve();
      await acceptDrain;

      const recoveredOriginalIds: string[] = [];
      const syncTaskDrop = vi.fn(async () => {
        accountTaskStatus = "dropped";
        return { provider: "supabase" as const };
      });
      await runtimeB.replayDurableWrites(
        serverOps({
          syncTaskDrop,
          resolveTaskDropTaskId: async (payload) => {
            if (payload.supersedes_client_write_id) {
              recoveredOriginalIds.push(payload.supersedes_client_write_id);
            }
            return persistedTaskId;
          },
        }),
      );

      expect(recoveredOriginalIds).toEqual([accept.client_write_id]);
      expect(syncTaskDrop).toHaveBeenCalledWith({ task_id: persistedTaskId });
      expect(accountTaskStatus).toBe("dropped");
      expect(await listPendingWrites()).toEqual([]);
    } finally {
      releaseAccept.resolve();
      if (acceptDrain) await Promise.allSettled([acceptDrain]);
      await freshDatabase();
    }
  });

  it.each([
    ["has no matching account row", async () => null],
    [
      "hits an account lookup error",
      async () => {
        throw new Error("account lookup failed");
      },
    ],
  ])("keeps an undo queued when its original %s", async (_label, recover) => {
    const syncPlanUnplacement = vi
      .fn()
      .mockResolvedValue({ provider: "supabase" as const });
    await journalPlanUnplacementWrite({
      workflowBlockId: "block-local-missing-alias",
      persistedBlockId: null,
      supersedesClientWriteId: "original-placement-write",
    });

    const summary = await replayDurableWrites(
      serverOps({
        syncPlanUnplacement,
        resolvePlanUnplacementBlockId: recover,
      }),
    );

    expect(summary).toMatchObject({ synced: 0, failed: 1, skipped: 0 });
    expect(syncPlanUnplacement).not.toHaveBeenCalled();
    expect(await listPendingWrites("plan_unplacement")).toHaveLength(1);
  });

  it("leaves both placements alone when an older undo has only their shared number", async () => {
    for (const key of ["first", "second"]) {
      await enqueuePendingWrite({
        entity: "plan_placement",
        clientWriteId: key,
        payload: { workflow_block_id: "shared-block" },
      });
    }
    const undo = await journalPlanUnplacementWrite({
      workflowBlockId: "shared-block",
      persistedBlockId: null,
    });
    expect(undo.payload.supersedes_client_write_id).toBeNull();
    expect(await resolveSupersededWrites()).toEqual({ cancelled: 0 });
    expect(await listPendingWrites()).toHaveLength(3);
  });

  it("stores a live undo with its initiating owner and exact matching placement across an account change", async () => {
    const original = getDeviceAccount();
    try {
      const place = () =>
        enqueuePendingWrite({
          entity: "plan_placement",
          payload: { workflow_block_id: "shared-block" },
        });
      setDeviceAccount("account-a");
      const earlier = await place();
      const newest = await place();
      setDeviceAccount("account-b");
      const other = await place();
      setDeviceAccount("account-a");
      const saving = journalPlanUnplacementWrite({
        workflowBlockId: "shared-block",
        persistedBlockId: null,
        supersedesClientWriteId: newest.client_write_id,
      });
      setDeviceAccount("account-b");
      const undo = await saving;
      expect(undo.owner_user_id).toBe("account-a");
      expect(undo.payload.supersedes_client_write_id).toBe(
        newest.client_write_id,
      );
      expect(await resolveSupersededWrites()).toEqual({ cancelled: 0 });
      setDeviceAccount("account-a");
      expect(await resolveSupersededWrites()).toEqual({ cancelled: 1 });
      expect(await listPendingWrites()).toEqual([earlier, other]);
    } finally {
      setDeviceAccount(original);
    }
  });

  it("filters another owner's placement from lookup and local cancellation for a supplied undo key", async () => {
    const original = getDeviceAccount();
    try {
      setDeviceAccount("account-a");
      const placement = await journalPlanPlacementWrite({
        workflowTaskId: "task-a",
        persistedTaskId: null,
        workflowProposalId: null,
        persistedProposalId: null,
        workflowBlockId: "shared-block",
        proposedStart: "2026-05-08T18:00:00.000Z",
        proposedEnd: "2026-05-08T19:00:00.000Z",
        rationale: null,
      });
      setDeviceAccount("account-b");
      expect(
        await findQueuedWriteToSupersede(
          "plan_placement",
          (row) => row.workflow_block_id === "shared-block",
        ),
      ).toBeNull();
      await journalPlanUnplacementWrite({
        workflowBlockId: "shared-block",
        persistedBlockId: null,
        supersedesClientWriteId: placement.client_write_id,
      });
      const before = await listPendingWrites();
      expect(before).toHaveLength(2);
      expect(await resolveSupersededWrites()).toEqual({ cancelled: 0 });
      expect(await listPendingWrites()).toEqual(before);
    } finally {
      setDeviceAccount(original);
    }
  });

  it("retains both records when storage refuses the second cancellation delete", async () => {
    const target = await enqueuePendingWrite({
      entity: "plan_placement",
      clientWriteId: "target",
      payload: {},
    });
    const undo = await enqueuePendingWrite({
      entity: "plan_unplacement",
      clientWriteId: "undo",
      payload: { supersedes_client_write_id: "target" },
    });
    const original = IDBObjectStore.prototype.delete;
    const remove = vi
      .spyOn(IDBObjectStore.prototype, "delete")
      .mockImplementation(function (this: IDBObjectStore, key) {
        if (key === undo.seq)
          throw new DOMException(
            "Synthetic write failure",
            "InvalidStateError",
          );
        return original.call(this, key);
      });
    try {
      expect(await resolveSupersededWrites()).toEqual({ cancelled: 0 });
      expect(await listPendingWrites()).toEqual([target, undo]);
    } finally {
      remove.mockRestore();
    }
  });

  it("still annuls a queued placement and undo when no account client exists", async () => {
    const placement = await journalPlanPlacementWrite({
      workflowTaskId: "task-local-demo-cancel",
      persistedTaskId: null,
      workflowProposalId: null,
      persistedProposalId: null,
      workflowBlockId: "block-local-demo-cancel",
      proposedStart: "2026-05-08T18:00:00.000Z",
      proposedEnd: "2026-05-08T19:00:00.000Z",
      rationale: null,
    });
    await journalPlanUnplacementWrite({
      workflowBlockId: "block-local-demo-cancel",
      persistedBlockId: null,
      supersedesClientWriteId: placement.client_write_id,
    });

    const summary = await resolveSupersededWrites();

    expect(summary).toEqual({ cancelled: 1 });
    expect(await listPendingWrites()).toEqual([]);
  });
});

describe("a Google-backed refusal is permanent (calendar hunt #2)", () => {
  it("drops a queued unplan the account refuses because the block is on Google Calendar", async () => {
    await journalPlanUnplacementWrite({
      workflowBlockId: "block-local-google",
      persistedBlockId: "550e8400-e29b-41d4-a716-446655440399",
      supersedesClientWriteId: null,
    });
    const syncPlanUnplacement = vi.fn(async () => {
      throw new Error(
        "Google-backed blocks require calendar approval before unplanning.",
      );
    });

    const onReplayRefusal = vi.fn();
    await replayDurableWrites(
      serverOps({ syncPlanUnplacement, onReplayRefusal }),
    );

    expect(onReplayRefusal).toHaveBeenCalledWith("plan_unplacement");
    expect(syncPlanUnplacement).toHaveBeenCalledOnce();
    // Not left to retry forever.
    expect(await pendingWriteCount()).toBe(0);
  });
});

// Calendar hunt #3: "Move to today", carry forward and put off were never
// queued — with no account id yet they said "saved on this device" and were
// lost, and the next sync undid them.
describe("journalTaskReviewWrite / task review replay (calendar hunt #3)", () => {
  it("waits for the account task, then sends the move", async () => {
    await journalTaskReviewWrite({
      workflowTaskId: "task-local-7",
      persistedTaskId: null,
      targetStatus: "active",
      acceptClientWriteId: "accept-write-7",
    });
    const syncTaskReview = vi.fn(async () => ({
      provider: "supabase" as const,
    }));

    let accountTaskId: string | null = null;
    const ops = serverOps({
      syncTaskReview,
      resolveTaskReviewTaskId: async (payload) => {
        expect(payload.accept_client_write_id).toBe("accept-write-7");
        return accountTaskId;
      },
    });

    await replayDurableWrites(ops);
    expect(syncTaskReview).not.toHaveBeenCalled();
    expect(await pendingWriteCount()).toBe(1);

    accountTaskId = PERSISTED_TASK;
    await replayDurableWrites(ops);
    expect(syncTaskReview).toHaveBeenCalledWith({
      task_id: PERSISTED_TASK,
      target_status: "active",
    });
    expect(await pendingWriteCount()).toBe(0);
  });
});

// Calendar hunt #4: a "Move later" edit was sent once, directly; if that
// failed (offline, a dropped connection) it was lost, and the account kept
// the older time.
describe("journalProposalEditWrite / proposal edit replay (calendar hunt #4)", () => {
  it("retires a late edit once and reports the other tab's placement", async () => {
    await journalProposalEditWrite({
      workflowProposalId: "local-proposal",
      persistedProposalId: "550e8400-e29b-41d4-a716-446655440502",
      proposedStart: "2026-05-08T10:00:00.000Z",
      proposedEnd: "2026-05-08T11:00:00.000Z",
    });
    const onProposalDecided = vi.fn();
    const syncProposalEdit = vi
      .fn()
      .mockRejectedValue(new ProposalAlreadyDecidedError());
    const ops = serverOps({ onProposalDecided, syncProposalEdit });
    await replayDurableWrites(ops);
    await replayDurableWrites(ops);
    expect(onProposalDecided).toHaveBeenCalledOnce();
    expect(syncProposalEdit).toHaveBeenCalledOnce();
    expect(await pendingWriteCount()).toBe(0);
  });
  it("keeps the last confirmed time after a prior edit fails and the queue drains again", async () => {
    const base = {
      workflowProposalId: "local-proposal",
      persistedProposalId: "550e8400-e29b-41d4-a716-446655440502",
    };
    const earlier = "2026-05-08T10:00:00.000Z";
    const later = "2026-05-08T11:00:00.000Z";
    await journalProposalEditWrite({
      ...base,
      proposedStart: earlier,
      proposedEnd: later,
    });
    const sends: string[] = [];
    const ops = serverOps({
      syncProposalEdit: async ({ proposed_start }) => {
        sends.push(proposed_start);
        if (sends.length === 1) throw new Error("Synthetic failure");
        return { provider: "supabase" };
      },
    });
    await replayDurableWrites(ops);
    expect(sends).toEqual([earlier]);
    expect(await pendingWriteCount()).toBe(1);
    await journalProposalEditWrite({
      ...base,
      proposedStart: later,
      proposedEnd: "2026-05-08T12:00:00.000Z",
    });
    await replayDurableWrites(ops);
    await replayDurableWrites(ops);
    expect(sends).toEqual([earlier, later]);
    expect(await pendingWriteCount()).toBe(0);
  });
  it("sends the edited time when the account is reachable, and keeps it queued until then", async () => {
    await journalProposalEditWrite({
      workflowProposalId: "proposal-local-2",
      persistedProposalId: "550e8400-e29b-41d4-a716-446655440502",
      proposedStart: "2026-05-08T15:00:00.000Z",
      proposedEnd: "2026-05-08T16:00:00.000Z",
    });

    const failing = vi.fn(async () => {
      throw new Error("Network request failed");
    });
    await replayDurableWrites(serverOps({ syncProposalEdit: failing }));
    expect(await pendingWriteCount()).toBe(1);

    const syncProposalEdit = vi.fn(async () => ({
      provider: "supabase" as const,
    }));
    await replayDurableWrites(serverOps({ syncProposalEdit }));
    expect(syncProposalEdit).toHaveBeenCalledWith({
      proposal_id: "550e8400-e29b-41d4-a716-446655440502",
      proposed_start: "2026-05-08T15:00:00.000Z",
      proposed_end: "2026-05-08T16:00:00.000Z",
    });
    expect(await pendingWriteCount()).toBe(0);
  });
});

describe("a Google-backed refusal of a session deferral (#1091 follow-up)", () => {
  const sessionInput = {
    workflowTaskId: "task-local-google",
    persistedTaskId: "550e8400-e29b-41d4-a716-446655440401",
    workflowBlockId: "block-local-google",
    persistedBlockId: "550e8400-e29b-41d4-a716-446655440402",
    outcome: "blocked",
    actualMinutes: 25,
    productivityRating: 1,
    notes: "dod_cap.v1 deferred: synthetic carry note",
    capOutcome: "deferred",
    deferTask: true,
  } as const;

  it("records the session as Stuck without the deferral instead of retrying forever", async () => {
    const journalled = await journalExecutionSessionWrite(sessionInput);
    const syncExecutionSession = vi.fn(
      async (args: { defer_task: boolean }) => {
        if (args.defer_task) {
          throw new Error(
            "Google-backed blocks require calendar approval before changing this task.",
          );
        }
        return { provider: "supabase" as const };
      },
    );

    await replayDurableWrites(serverOps({ syncExecutionSession }));

    expect(syncExecutionSession).toHaveBeenCalledTimes(2);
    expect(syncExecutionSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        client_write_id: journalled.client_write_id,
        outcome: "blocked",
        cap_outcome: null,
        defer_task: false,
      }),
    );
    expect(await pendingWriteCount()).toBe(0);
  });

  it("keeps any other deferral failure queued for retry", async () => {
    await journalExecutionSessionWrite(sessionInput);
    const syncExecutionSession = vi.fn(async () => {
      throw new Error("Synthetic network failure");
    });

    await replayDurableWrites(serverOps({ syncExecutionSession }));

    expect(syncExecutionSession).toHaveBeenCalledOnce();
    expect(await pendingWriteCount()).toBe(1);
  });
});
