import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DurableWriteServerOps } from "./durableWrites";
import type { DeliveryReceipt } from "./deliveryReceipts";
import type { PendingWrite } from "./pendingWriteJournal";
import {
  readRunningSession,
  writeRunningSession,
} from "../execute/runningSession";

/**
 * A queued row names its parent (the thought of a decision, the decision of a
 * task) by a number that only means something on this device. These tests pin
 * how that number becomes an account id: written into the waiting row in the
 * step that retires the delivered one, for the right parent, and for the right
 * account. Every "closed tab" below is a fresh module runtime with no memory.
 */

const AREA = "550e8400-e29b-41d4-a716-446655440101";
const TASK = "550e8400-e29b-41d4-a716-446655440201";
const OTHER_TASK = "550e8400-e29b-41d4-a716-446655440202";
const CAPTURE = "550e8400-e29b-41d4-a716-446655440301";
const LATER_CAPTURE = "550e8400-e29b-41d4-a716-446655440302";
const PROPOSAL = "550e8400-e29b-41d4-a716-446655440401";
const BLOCK = "550e8400-e29b-41d4-a716-446655440501";
const USER_A = "22222222-2222-4222-8222-222222222222";
const USER_B = "33333333-3333-4333-8333-333333333333";
const CLOCK = "44444444-4444-4444-8444-444444444444";

/** The error the data layer throws for a database refusal, in this tab. */
async function refusal(code: string) {
  const { toPersistenceWriteError } = await import("../data/workflow/shared");
  return toPersistenceWriteError({ code, message: "refused" });
}

type Runtime = typeof import("./durableWrites") &
  typeof import("./pendingWriteJournal") &
  typeof import("./deviceAccount");

/** A tab: its own module state over the shared device store. */
async function openTab(account?: string | null): Promise<Runtime> {
  vi.resetModules();
  const tab = {
    ...(await import("./pendingWriteJournal")),
    ...(await import("./durableWrites")),
    ...(await import("./deviceAccount")),
  };
  tab.setDeviceAccount(account);
  return tab;
}

const offline = () => Promise.reject(new Error("offline"));

function ops(
  overrides: Partial<DurableWriteServerOps> = {},
): DurableWriteServerOps {
  return {
    syncWin: vi.fn(offline),
    syncReview: vi.fn(offline),
    syncCapture: vi.fn(offline),
    syncTaskDraftAccept: vi.fn(offline),
    syncPlanPlacement: vi.fn(offline),
    syncExecutionSession: vi.fn(offline),
    ...overrides,
  };
}

const sentCapture = (captureId = CAPTURE) =>
  vi.fn(async () => ({ provider: "supabase" as const, captureId }));
const sentAccept = (persistedTaskId = TASK) =>
  vi.fn(async () => ({
    provider: "supabase" as const,
    persistedTaskId,
    persistedProposalId: PROPOSAL,
  }));
const sent = () => vi.fn(async () => ({ provider: "supabase" as const }));

/** The provider's in-memory number -> account id map, one per tab. */
function memory() {
  const captures = new Map<string, string>();
  const tasks = new Map<string, string>();
  return {
    recordCaptureId: (
      payload: { workflow_capture_id: string },
      result: { captureId: string | null },
    ) => {
      captures.set(payload.workflow_capture_id, result.captureId!);
    },
    resolveTaskDraftAcceptIds: (payload: {
      workflow_capture_id: string | null;
    }) => ({
      persistedAreaId: AREA,
      persistedCaptureId: captures.get(payload.workflow_capture_id!) ?? null,
    }),
    recordTaskDraftAcceptIds: (
      payload: { workflow_task_id: string },
      result: { persistedTaskId: string | null },
    ) => {
      tasks.set(payload.workflow_task_id, result.persistedTaskId!);
    },
    resolveExecutionSessionIds: (payload: { workflow_task_id: string }) => ({
      persistedTaskId: tasks.get(payload.workflow_task_id) ?? null,
      persistedBlockId: null,
    }),
  };
}

function capture(tab: Runtime, key: string, number = "capture-1") {
  return tab.journalCaptureWrite({
    workflowCaptureId: number,
    workflowAreaId: null,
    persistedAreaId: null,
    rawText: `Thought ${key}`,
    returnHook: null,
    clientCaptureId: key,
  });
}

function accept(
  tab: Runtime,
  overrides: Partial<
    Parameters<Runtime["journalTaskDraftAcceptWrite"]>[0]
  > = {},
) {
  return tab.journalTaskDraftAcceptWrite({
    workflowDraftId: "draft-1",
    workflowTaskId: "task-1",
    workflowAreaId: "area-local-1",
    persistedAreaId: AREA,
    workflowCaptureId: "capture-1",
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
    workflowProposalId: "proposal-1",
    proposedStart: null,
    proposedEnd: null,
    rationale: null,
    ...overrides,
  });
}

function focusMinutes(
  tab: Runtime,
  overrides: Partial<
    Parameters<Runtime["journalExecutionSessionWrite"]>[0]
  > = {},
) {
  return tab.journalExecutionSessionWrite({
    workflowTaskId: "task-1",
    persistedTaskId: null,
    workflowBlockId: null,
    persistedBlockId: null,
    outcome: "completed",
    actualMinutes: 40,
    notes: null,
    ...overrides,
  });
}

const byEntity = async (tab: Runtime, entity: PendingWrite["entity"]) =>
  (await tab.listPendingWrites(entity))[0];

beforeEach(async () => {
  window.localStorage.clear();
  const tab = await openTab();
  await tab.clearPendingWrites();
});
afterEach(() => window.localStorage.clear());

describe("a decision waits only for its own thought (finding 1)", () => {
  it("does not hold a decision behind a later thought that reuses its number", async () => {
    const tab = await openTab();
    await accept(tab);
    await capture(tab, "a-later-thought");
    const syncTaskDraftAccept = sentAccept();
    await tab.replayDurableWrites(ops({ syncTaskDraftAccept }));
    expect(syncTaskDraftAccept).toHaveBeenCalledWith(
      expect.objectContaining({ source_capture_item_id: null }),
    );
    expect(await tab.pendingWriteCount("task_draft_accept")).toBe(0);
    expect(await tab.pendingWriteCount("capture")).toBe(1);
  });

  it.each(["same tab", "after a reload"])(
    "never links a retried decision to a later thought with its number (%s)",
    async (mode) => {
      let tab = await openTab();
      await accept(tab);
      await capture(tab, "a-later-thought");
      let remembered = memory();
      await tab.replayDurableWrites(
        ops({ ...remembered, syncCapture: sentCapture(LATER_CAPTURE) }),
      );
      expect(await tab.pendingWriteCount("capture")).toBe(0);
      expect(await tab.pendingWriteCount("task_draft_accept")).toBe(1);

      if (mode === "after a reload") {
        // The tab snapshot restores the number -> account id map.
        const restored = memory();
        restored.recordCaptureId(
          { workflow_capture_id: "capture-1" },
          { captureId: LATER_CAPTURE },
        );
        remembered = restored;
        tab = await openTab();
      }
      const syncTaskDraftAccept = sentAccept();
      await tab.replayDurableWrites(
        ops({ ...remembered, syncTaskDraftAccept }),
      );
      expect(syncTaskDraftAccept).toHaveBeenCalledWith(
        expect.objectContaining({ source_capture_item_id: null }),
      );
    },
  );

  const twoThoughts = vi.fn(async (args: { client_capture_id: string }) => ({
    provider: "supabase" as const,
    captureId:
      args.client_capture_id === "first-thought" ? CAPTURE : LATER_CAPTURE,
  }));
  const links = (sent: ReturnType<typeof sentAccept>) =>
    sent.mock.calls.map(([args]: unknown[]) => {
      const row = args as {
        client_write_id: string;
        source_capture_item_id: string | null;
      };
      return [row.client_write_id, row.source_capture_item_id];
    });

  it("links each decision to the thought it names when rows repeat a number", async () => {
    const tab = await openTab();
    await capture(tab, "first-thought");
    const first = await accept(tab, { captureWriteId: "first-thought" });
    await capture(tab, "second-thought");
    const second = await accept(tab, {
      workflowTaskId: "task-2",
      captureWriteId: "second-thought",
    });
    await tab.replayDurableWrites(ops({ syncCapture: twoThoughts }));

    const later = await openTab();
    const syncTaskDraftAccept = sentAccept();
    await later.replayDurableWrites(ops({ syncTaskDraftAccept }));
    expect(links(syncTaskDraftAccept)).toEqual([
      [first.client_write_id, CAPTURE],
      [second.client_write_id, LATER_CAPTURE],
    ]);
  });

  it("sends an old decision without a link when two thoughts could be its own", async () => {
    const tab = await openTab();
    await capture(tab, "first-thought");
    const first = await accept(tab);
    await capture(tab, "second-thought");
    const second = await accept(tab, { workflowTaskId: "task-2" });
    const syncTaskDraftAccept = sentAccept();
    await tab.replayDurableWrites(
      ops({ ...memory(), syncCapture: twoThoughts, syncTaskDraftAccept }),
    );
    expect(links(syncTaskDraftAccept)).toEqual([
      [first.client_write_id, CAPTURE],
      [second.client_write_id, null],
    ]);
  });
});

describe("delivered account ids survive a closed tab (finding 3)", () => {
  it("sends the decision linked to its thought from a tab that never saw the delivery", async () => {
    const tab = await openTab();
    await capture(tab, "thought");
    await accept(tab, { captureWriteId: "thought" });
    await tab.replayDurableWrites(ops({ syncCapture: sentCapture() }));
    expect(await tab.pendingWriteCount("capture")).toBe(0);

    const next = await openTab();
    const syncTaskDraftAccept = sentAccept();
    await next.replayDurableWrites(ops({ syncTaskDraftAccept }));
    expect(syncTaskDraftAccept).toHaveBeenCalledWith(
      expect.objectContaining({ source_capture_item_id: CAPTURE }),
    );
    expect(await next.pendingWriteCount()).toBe(0);
  });

  it("sends queued minutes, a win, a plan and a move once their task was delivered elsewhere", async () => {
    const tab = await openTab();
    const acceptWriteId = "accept-key";
    await accept(tab, {
      workflowCaptureId: null,
      clientWriteId: acceptWriteId,
    });
    await focusMinutes(tab, { acceptWriteId });
    await tab.journalWinWrite({
      workflowTaskId: "task-1",
      persistedTaskId: null,
      persistedAreaId: null,
      title: "Prepared the agenda",
      detail: null,
      occurredAt: "2026-05-08",
      acceptWriteId,
    });
    await tab.journalPlanPlacementWrite({
      clientWriteId: "placement-key",
      workflowTaskId: "task-1",
      persistedTaskId: null,
      workflowProposalId: "proposal-1",
      persistedProposalId: null,
      workflowBlockId: "block-1",
      proposedStart: "2026-05-08T14:00:00Z",
      proposedEnd: "2026-05-08T15:00:00Z",
      rationale: null,
      acceptWriteId,
      proposalAcceptWriteId: acceptWriteId,
    });
    await tab.journalTaskReviewWrite({
      workflowTaskId: "task-1",
      persistedTaskId: null,
      targetStatus: "backlog",
      acceptClientWriteId: acceptWriteId,
    });
    await tab.replayDurableWrites(ops({ syncTaskDraftAccept: sentAccept() }));
    expect(await tab.pendingWriteCount("task_draft_accept")).toBe(0);

    const next = await openTab();
    const syncExecutionSession = sent();
    const syncWin = sent();
    const syncTaskReview = sent();
    const syncPlanPlacement = vi.fn(async () => ({
      provider: "supabase" as const,
      persistedProposalId: PROPOSAL,
      persistedBlockId: BLOCK,
    }));
    await next.replayDurableWrites(
      ops({
        syncExecutionSession,
        syncWin,
        syncPlanPlacement,
        syncTaskReview,
        // A move asks the account by the same key.
        resolveTaskReviewTaskId: (payload) =>
          payload.accept_client_write_id === acceptWriteId ? TASK : null,
      }),
    );
    expect(syncExecutionSession).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: TASK, actual_minutes: 40 }),
    );
    expect(syncWin).toHaveBeenCalledWith(
      expect.objectContaining({ source_task_id: TASK, area_id: AREA }),
    );
    expect(syncPlanPlacement).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: TASK, proposal_id: PROPOSAL }),
    );
    expect(syncTaskReview).toHaveBeenCalledWith({
      task_id: TASK,
      target_status: "backlog",
    });
    expect(await next.pendingWriteCount()).toBe(0);
  });

  it("gives minutes their delivered block", async () => {
    const tab = await openTab();
    await tab.journalPlanPlacementWrite({
      clientWriteId: "placement-key",
      workflowTaskId: "task-1",
      persistedTaskId: TASK,
      workflowProposalId: null,
      persistedProposalId: null,
      workflowBlockId: "block-1",
      proposedStart: "2026-05-08T14:00:00Z",
      proposedEnd: "2026-05-08T15:00:00Z",
      rationale: null,
    });
    await focusMinutes(tab, {
      persistedTaskId: TASK,
      workflowBlockId: "block-1",
      placementWriteId: "placement-key",
    });
    await tab.replayDurableWrites(
      ops({
        syncPlanPlacement: vi.fn(async () => ({
          provider: "supabase" as const,
          persistedProposalId: PROPOSAL,
          persistedBlockId: BLOCK,
        })),
      }),
    );
    const next = await openTab();
    const syncExecutionSession = sent();
    await next.replayDurableWrites(ops({ syncExecutionSession }));
    expect(syncExecutionSession).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: TASK, calendar_block_id: BLOCK }),
    );
    expect(await next.pendingWriteCount()).toBe(0);
  });

  it("holds minutes for their own waiting task instead of an older task with its number", async () => {
    const tab = await openTab();
    const first = await accept(tab, { workflowCaptureId: null });
    await accept(tab, { workflowCaptureId: null, title: "A second task" });
    await focusMinutes(tab);
    const syncTaskDraftAccept = vi.fn(
      async (args: { client_write_id: string }) => {
        if (args.client_write_id !== first.client_write_id)
          throw new Error("offline");
        return {
          provider: "supabase" as const,
          persistedTaskId: OTHER_TASK,
          persistedProposalId: null,
        };
      },
    );
    const syncExecutionSession = sent();
    await tab.replayDurableWrites(
      ops({ ...memory(), syncTaskDraftAccept, syncExecutionSession }),
    );
    expect(syncExecutionSession).not.toHaveBeenCalled();
    expect(await tab.pendingWriteCount("execution_session")).toBe(1);
  });

  it("stays exact when two tabs deliver the same rows at once", async () => {
    const one = await openTab();
    await capture(one, "thought");
    await accept(one, { captureWriteId: "thought" });
    const two = await openTab();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const sending = new Promise<void>((resolve) => (started = resolve));
    const oneAccept = sentAccept();
    const oneDrain = one.replayDurableWrites(
      ops({
        syncCapture: vi.fn(async () => {
          started();
          await held;
          return { provider: "supabase" as const, captureId: CAPTURE };
        }),
        syncTaskDraftAccept: oneAccept,
      }),
    );
    await sending;
    // The second tab delivers the thought and loses the decision's reply.
    await two.replayDurableWrites(ops({ syncCapture: sentCapture() }));
    expect((await byEntity(two, "task_draft_accept"))?.payload).toMatchObject({
      persisted_capture_id: CAPTURE,
    });
    release();
    await oneDrain;
    expect(oneAccept).toHaveBeenCalledTimes(1);
    expect(oneAccept).toHaveBeenCalledWith(
      expect.objectContaining({ source_capture_item_id: CAPTURE }),
    );
    expect(await one.pendingWriteCount()).toBe(0);
  });

  it("clears a row that another tab linked while this tab was sending it", async () => {
    const one = await openTab();
    const { client_write_id: acceptWriteId } = await accept(one, {
      workflowCaptureId: null,
    });
    await focusMinutes(one, { acceptWriteId });
    const two = await openTab();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const sending = new Promise<void>((resolve) => (started = resolve));
    const syncExecutionSession = vi.fn(async () => {
      started();
      await held;
      return { provider: "supabase" as const };
    });
    const oneDrain = one.replayDurableWrites(
      ops({ syncTaskDraftAccept: sentAccept(), syncExecutionSession }),
    );
    await sending;
    await two.replayDurableWrites(ops({ syncTaskDraftAccept: sentAccept() }));
    release();
    await oneDrain;
    await one.replayDurableWrites(ops({ syncExecutionSession: sent() }));
    expect(await one.pendingWriteCount()).toBe(0);
  });

  it("keeps the linked ids when the same win is confirmed again", async () => {
    const tab = await openTab();
    const win = {
      workflowTaskId: "task-1",
      persistedTaskId: null,
      persistedAreaId: null,
      title: "Prepared the agenda",
      detail: null,
      occurredAt: "2026-05-08",
      acceptWriteId: "accept-key",
    };
    await accept(tab, {
      workflowCaptureId: null,
      clientWriteId: "accept-key",
    });
    await tab.journalWinWrite(win);
    await tab.replayDurableWrites(ops({ syncTaskDraftAccept: sentAccept() }));
    const next = await openTab();
    await next.journalWinWrite(win);
    const syncWin = sent();
    await next.replayDurableWrites(ops({ syncWin }));
    expect(syncWin).toHaveBeenCalledWith(
      expect.objectContaining({ source_task_id: TASK }),
    );
  });
});

describe("a refused thought cannot block the work behind it (finding 5)", () => {
  it("delivers the original once after reload when a 23514 rule is widened", async () => {
    const tab = await openTab(USER_A);
    await capture(tab, "same-key");
    await tab.replayDurableWrites(
      ops({ syncCapture: vi.fn().mockRejectedValue(await refusal("23514")) }),
    );
    expect((await byEntity(tab, "capture")).last_attempt_failure_kind).toBe(
      "invalid-write",
    );
    const reopened = await openTab(USER_A);
    const syncCapture = sentCapture();
    await reopened.replayDurableWrites(ops({ syncCapture }));
    await reopened.replayDurableWrites(ops({ syncCapture }));
    expect(syncCapture).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        client_capture_id: "same-key",
        raw_text: "Thought same-key",
      }),
    );
    expect(await reopened.pendingWriteCount()).toBe(0);
  });

  it("releases a later decision after reload without exposing the refused thought to another account", async () => {
    const tab = await openTab(USER_A);
    await capture(tab, "original");
    await tab.replayDurableWrites(
      ops({ syncCapture: vi.fn().mockRejectedValue(await refusal("23514")) }),
    );
    const peer = await openTab(USER_B);
    expect(await peer.listVisiblePendingWrites()).toEqual([]);
    const owner = await openTab(USER_A);
    await accept(owner, { captureWriteId: "original" });
    const syncTaskDraftAccept = sentAccept();
    const syncCapture = vi.fn().mockRejectedValue(await refusal("23514"));
    await owner.replayDurableWrites(ops({ syncTaskDraftAccept, syncCapture }));
    expect(syncCapture).toHaveBeenCalledTimes(1);
    expect(syncTaskDraftAccept).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ source_capture_item_id: null }),
    );
    expect(await owner.listVisiblePendingWrites()).toMatchObject([
      {
        client_write_id: "original",
        last_attempt_failure_kind: "invalid-write",
      },
    ]);
  });

  it.each(["22021", "23514", "23502"])(
    "releases the decision and its minutes after the account refuses the text (%s)",
    async (code) => {
      const tab = await openTab();
      await capture(tab, "refused");
      const { client_write_id: acceptWriteId } = await accept(tab, {
        captureWriteId: "refused",
      });
      await focusMinutes(tab, { acceptWriteId });
      const syncTaskDraftAccept = sentAccept();
      const syncExecutionSession = sent();
      await tab.replayDurableWrites(
        ops({
          syncCapture: vi.fn().mockRejectedValue(await refusal(code)),
          syncTaskDraftAccept,
          syncExecutionSession,
        }),
      );
      expect(syncTaskDraftAccept).toHaveBeenCalledWith(
        expect.objectContaining({ source_capture_item_id: null }),
      );
      expect(syncExecutionSession).toHaveBeenCalledWith(
        expect.objectContaining({ task_id: TASK }),
      );
      // The thought itself is never dropped.
      expect(await tab.pendingWriteCount("capture")).toBe(1);
      expect(await tab.pendingWriteCount()).toBe(1);
      const saved = await byEntity(tab, "capture");
      expect(saved.last_attempt_failure_kind).toBe("invalid-write");
      const reopened = await openTab();
      const disconnected = vi.fn(offline);
      await reopened.replayDurableWrites(ops({ syncCapture: disconnected }));
      expect(disconnected).toHaveBeenCalledTimes(1);
      expect(await byEntity(reopened, "capture")).toMatchObject({
        payload: saved.payload,
        last_attempt_failure_kind: "invalid-write",
      });
      const resend = sentCapture();
      await reopened.replayDurableWrites(
        ops({ syncCapture: resend, syncTaskDraftAccept, syncExecutionSession }),
      );
      expect(resend).toHaveBeenCalledTimes(1);
      expect(syncTaskDraftAccept).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ source_capture_item_id: null }),
      );
      expect(syncExecutionSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ task_id: TASK }),
      );
      expect(await reopened.pendingWriteCount()).toBe(0);
    },
  );

  it.each([
    ["a lost connection", ""],
    ["a sign-in refusal", "42501"],
    ["an app update", "42703"],
    ["a removed area", "23503"],
    ["a database timeout", "57014"],
  ])("keeps the decision waiting after %s", async (_name, code) => {
    const tab = await openTab();
    await capture(tab, "waiting");
    await accept(tab, { captureWriteId: "waiting" });
    const syncTaskDraftAccept = sentAccept();
    await tab.replayDurableWrites(
      ops({
        syncCapture: vi
          .fn()
          .mockRejectedValue(code ? await refusal(code) : new Error("offline")),
        syncTaskDraftAccept,
      }),
    );
    expect(syncTaskDraftAccept).not.toHaveBeenCalled();
    expect(await tab.pendingWriteCount("task_draft_accept")).toBe(1);
  });
});

describe("work follows the account of its thought (finding 10)", () => {
  it("holds a signed-out decision about account A's thought while account B is signed in", async () => {
    const tab = await openTab(USER_A);
    await capture(tab, "thought-of-a");
    tab.setDeviceAccount(null);
    await accept(tab, { captureWriteId: "thought-of-a" });
    tab.setDeviceAccount(USER_B);
    const syncTaskDraftAccept = sentAccept();
    const syncCapture = sentCapture();
    await tab.replayDurableWrites(ops({ syncCapture, syncTaskDraftAccept }));
    expect(syncCapture).not.toHaveBeenCalled();
    expect(syncTaskDraftAccept).not.toHaveBeenCalled();

    tab.setDeviceAccount(USER_A);
    await tab.replayDurableWrites(ops({ syncCapture, syncTaskDraftAccept }));
    expect(syncTaskDraftAccept).toHaveBeenCalledWith(
      expect.objectContaining({ source_capture_item_id: CAPTURE }),
    );
    expect(await tab.pendingWriteCount()).toBe(0);
  });

  it("keeps signed-out work with the account that received its thought", async () => {
    const tab = await openTab(null);
    await capture(tab, "signed-out-thought");
    await accept(tab, { captureWriteId: "signed-out-thought" });
    tab.setDeviceAccount(USER_A);
    await tab.replayDurableWrites(ops({ syncCapture: sentCapture() }));
    expect(await tab.pendingWriteCount("capture")).toBe(0);

    tab.setDeviceAccount(USER_B);
    const syncTaskDraftAccept = sentAccept();
    await tab.replayDurableWrites(ops({ syncTaskDraftAccept }));
    expect(syncTaskDraftAccept).not.toHaveBeenCalled();
    expect((await byEntity(tab, "task_draft_accept"))?.owner_user_id).toBe(
      USER_A,
    );
  });

  it("does not link account B's decision to account A's thought with the same number", async () => {
    const tab = await openTab(USER_A);
    await capture(tab, "thought-of-a");
    tab.setDeviceAccount(USER_B);
    await accept(tab);
    const syncTaskDraftAccept = sentAccept();
    await tab.replayDurableWrites(ops({ syncTaskDraftAccept }));
    expect(syncTaskDraftAccept).toHaveBeenCalledWith(
      expect.objectContaining({ source_capture_item_id: null }),
    );
  });
});

describe("a running clock follows its delivered task (finding 3)", () => {
  const clock = (
    startedAtMs: number,
    ownerUserId?: string,
    acceptWriteId?: string,
  ) =>
    writeRunningSession({
      sessionId: CLOCK,
      activeTaskId: "task-1",
      running: true,
      total: 1500,
      remaining: 1300,
      startedAtMs,
      ...(ownerUserId ? { ownerUserId } : {}),
      ...(acceptWriteId ? { acceptWriteId } : {}),
    });

  it("names the account task once the decision is delivered", async () => {
    const tab = await openTab(USER_A);
    const { client_write_id } = await accept(tab, { workflowCaptureId: null });
    clock(Date.now() + 5, undefined, client_write_id);
    await tab.replayDurableWrites(ops({ syncTaskDraftAccept: sentAccept() }));
    expect(readRunningSession(Date.now, "active")).toMatchObject({
      sessionId: CLOCK,
      activeTaskId: TASK,
      total: 1500,
    });
  });

  it.each(["an older clock", "a nearer waiting decision", "another account"])(
    "leaves %s with the same number alone",
    async (mode) => {
      const tab = await openTab(USER_A);
      const first = await accept(tab, { workflowCaptureId: null });
      if (mode === "a nearer waiting decision")
        await accept(tab, { workflowCaptureId: null });
      clock(
        mode === "an older clock"
          ? Date.parse(first.created_at) - 60_000
          : Date.now() + 5,
        mode === "another account" ? USER_B : undefined,
      );
      await tab.replayDurableWrites(
        ops({
          syncTaskDraftAccept: vi.fn(
            async (args: { client_write_id: string }) => {
              if (args.client_write_id !== first.client_write_id)
                throw new Error("offline");
              return {
                provider: "supabase" as const,
                persistedTaskId: TASK,
                persistedProposalId: null,
              };
            },
          ),
        }),
      );
      expect(readRunningSession(Date.now, "active")?.activeTaskId).toBe(
        "task-1",
      );
    },
  );
});

/** An older build retires a delivered row by deleting it, and says nothing. */
const deliveredByAnOldTab = (tab: Runtime, key: string) =>
  tab.markPendingWriteSynced(key);
/** Everything in a device store, also what the journal does not list. */
async function rawRows<T>(name: string, store: string): Promise<T[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(name);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    // An older tab opens the journal as version 2, and fails on any other.
    if (name === "lifeos-pending-writes") expect(db.version).toBe(2);
    return await new Promise((resolve, reject) => {
      const all = db.transaction(store).objectStore(store).getAll();
      all.onsuccess = () => resolve(all.result as T[]);
      all.onerror = () => reject(all.error);
    });
  } finally {
    db.close();
  }
}
const journalRows = () =>
  rawRows<PendingWrite>("lifeos-pending-writes", "pending");
const receiptRows = () =>
  rawRows<DeliveryReceipt>("lifeos-delivery-receipts", "receipts");

describe("a number alone never picks an unrelated parent", () => {
  it.each(["an older tab", "this build"])(
    "does not link a decision to an older waiting thought after its own was delivered by %s",
    async (by) => {
      const tab = await openTab();
      await capture(tab, "alpha");
      await capture(tab, "beta");
      if (by === "an older tab") await deliveredByAnOldTab(tab, "beta");
      else
        await tab.replayDurableWrites(
          ops({
            syncCapture: vi.fn(async (args: { client_capture_id: string }) => {
              if (args.client_capture_id === "alpha")
                throw new Error("offline");
              return {
                provider: "supabase" as const,
                captureId: LATER_CAPTURE,
              };
            }),
          }),
        );
      await accept(tab);

      const next = await openTab();
      const syncTaskDraftAccept = sentAccept();
      await next.replayDurableWrites(
        ops({ ...memory(), syncCapture: sentCapture(), syncTaskDraftAccept }),
      );
      expect(syncTaskDraftAccept).toHaveBeenCalledTimes(1);
      expect(syncTaskDraftAccept).toHaveBeenCalledWith(
        expect.objectContaining({ source_capture_item_id: null }),
      );
      expect(await next.pendingWriteCount()).toBe(0);
    },
  );

  it("keeps minutes on the device when their own task left before they were queued", async () => {
    const tab = await openTab();
    await accept(tab, { workflowCaptureId: null });
    const later = await accept(tab, { workflowCaptureId: null });
    await deliveredByAnOldTab(tab, later.client_write_id);
    await focusMinutes(tab);

    const next = await openTab();
    const syncExecutionSession = sent();
    const deliver = () =>
      next.replayDurableWrites(
        ops({
          ...remembered,
          syncTaskDraftAccept: sentAccept(OTHER_TASK),
          syncExecutionSession,
        }),
      );
    const remembered = memory();
    await deliver();
    await deliver();
    expect(await next.pendingWriteCount("task_draft_accept")).toBe(0);
    expect(syncExecutionSession).not.toHaveBeenCalled();
    expect((await byEntity(next, "execution_session"))?.payload).toMatchObject({
      actual_minutes: 40,
      persisted_task_id: null,
    });
  });

  it("still delivers one old tab's own work after a pass that failed half-way", async () => {
    const tab = await openTab();
    await accept(tab, { workflowCaptureId: null });
    await tab.journalWinWrite({
      workflowTaskId: "task-8",
      persistedTaskId: OTHER_TASK,
      persistedAreaId: AREA,
      title: "Something else",
      detail: null,
      occurredAt: "2026-05-08",
    });
    await focusMinutes(tab);
    await tab.replayDurableWrites(ops({ syncWin: sent() }));
    expect(await tab.pendingWriteCount()).toBe(2);

    const next = await openTab();
    const syncExecutionSession = sent();
    await next.replayDurableWrites(
      ops({
        ...memory(),
        syncTaskDraftAccept: sentAccept(),
        syncExecutionSession,
      }),
    );
    expect(syncExecutionSession).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: TASK }),
    );
    expect(await next.pendingWriteCount()).toBe(0);
  });
});

/** What a queued row may never say on the strength of a repeated number. */
const expectNoClaim = (row: PendingWrite | undefined) => {
  expect(row?.parents).toBeUndefined();
  for (const [field, value] of Object.entries(row?.payload ?? {}))
    if (/^persisted_(task|block|proposal|capture)_id$/.test(field))
      expect(value).toBeNull();
};

describe("an older build's number is never proof", () => {
  /** Two older tabs both made a task-1. A's decision left without a trace. */
  async function aGoneThenB(tab: Runtime) {
    const a = await accept(tab, { workflowCaptureId: null, title: "A" });
    await deliveredByAnOldTab(tab, a.client_write_id);
    return accept(tab, { workflowCaptureId: null, title: "B" });
  }
  const behind = {
    minutes: (tab: Runtime) => focusMinutes(tab),
    "a win": (tab: Runtime) =>
      tab.journalWinWrite({
        workflowTaskId: "task-1",
        persistedTaskId: null,
        persistedAreaId: AREA,
        title: "Prepared the agenda",
        detail: null,
        occurredAt: "2026-05-08",
      }),
    "a plan": (tab: Runtime) =>
      tab.journalPlanPlacementWrite({
        clientWriteId: "placement-key",
        workflowTaskId: "task-1",
        persistedTaskId: null,
        workflowProposalId: "proposal-1",
        persistedProposalId: null,
        workflowBlockId: "block-1",
        proposedStart: "2026-05-08T14:00:00Z",
        proposedEnd: "2026-05-08T15:00:00Z",
        rationale: null,
      }),
    "a drop": (tab: Runtime) =>
      tab.journalTaskDropWrite({
        workflowTaskId: "task-1",
        persistedTaskId: null,
        supersedesClientWriteId: null,
      }),
    "a move": (tab: Runtime) =>
      tab.journalTaskReviewWrite({
        workflowTaskId: "task-1",
        persistedTaskId: null,
        targetStatus: "backlog",
        acceptClientWriteId: null,
      }),
  };
  const receivers = () => ({
    syncExecutionSession: sent(),
    syncWin: sent(),
    syncTaskDrop: sent(),
    syncTaskReview: sent(),
    syncPlanPlacement: vi.fn(async () => ({
      provider: "supabase" as const,
      persistedProposalId: PROPOSAL,
      persistedBlockId: BLOCK,
    })),
  });

  it.each(
    Object.keys(behind).flatMap((kind) =>
      ["before", "after"].map((when) => [kind, when] as const),
    ),
  )(
    "keeps %s of a lost task when it was queued %s another task with its number was sent",
    async (kind, when) => {
      const tab = await openTab();
      await aGoneThenB(tab);
      const queue = behind[kind as keyof typeof behind];
      if (when === "before") await queue(tab);
      const sender = await openTab();
      await sender.replayDurableWrites(
        ops({ syncTaskDraftAccept: sentAccept(OTHER_TASK) }),
      );
      expect(await sender.pendingWriteCount("task_draft_accept")).toBe(0);
      if (when === "after") await queue(tab);

      const fresh = await openTab();
      const to = receivers();
      await fresh.replayDurableWrites(ops(to));
      for (const receive of Object.values(to))
        expect(receive).not.toHaveBeenCalled();
      const rows = await fresh.listPendingWrites();
      expect(rows).toHaveLength(1);
      expectNoClaim(rows[0]);
    },
  );

  it.each(["before", "after"])(
    "sends a decision without a link when it was queued %s another thought with its number was sent",
    async (when) => {
      const tab = await openTab();
      await capture(tab, "thought-a");
      await deliveredByAnOldTab(tab, "thought-a");
      await capture(tab, "thought-b");
      if (when === "before") await accept(tab);
      const sender = await openTab();
      await sender.replayDurableWrites(
        ops({ syncCapture: sentCapture(LATER_CAPTURE) }),
      );
      if (when === "after") await accept(tab);
      const syncTaskDraftAccept = sentAccept();
      const fresh = await openTab();
      await fresh.replayDurableWrites(ops({ syncTaskDraftAccept }));
      expect(syncTaskDraftAccept).toHaveBeenCalledWith(
        expect.objectContaining({ source_capture_item_id: null }),
      );
    },
  );

  it("keeps minutes and an undo of a lost block when another block had its number", async () => {
    const place = (tab: Runtime, clientWriteId: string) =>
      tab.journalPlanPlacementWrite({
        clientWriteId,
        workflowTaskId: "task-1",
        persistedTaskId: TASK,
        workflowProposalId: null,
        persistedProposalId: null,
        workflowBlockId: "block-1",
        proposedStart: "2026-05-08T14:00:00Z",
        proposedEnd: "2026-05-08T15:00:00Z",
        rationale: null,
      });
    const tab = await openTab();
    await place(tab, "block-a");
    await deliveredByAnOldTab(tab, "block-a");
    await place(tab, "block-b");
    await focusMinutes(tab, {
      persistedTaskId: TASK,
      workflowBlockId: "block-1",
    });
    await tab.journalPlanUnplacementWrite({
      workflowBlockId: "block-1",
      persistedBlockId: null,
      supersedesClientWriteId: null,
    });
    await tab.replayDurableWrites(
      ops({ syncPlanPlacement: receivers().syncPlanPlacement }),
    );
    const fresh = await openTab();
    const syncExecutionSession = sent();
    const syncPlanUnplacement = sent();
    await fresh.replayDurableWrites(
      ops({ syncExecutionSession, syncPlanUnplacement }),
    );
    expect(syncExecutionSession).not.toHaveBeenCalled();
    expect(syncPlanUnplacement).not.toHaveBeenCalled();
    expect(await fresh.pendingWriteCount()).toBe(2);
  });

  it("sends one older tab's own work from its memory, and keeps no claim", async () => {
    const queueAll = async (tab: Runtime) => {
      await capture(tab, "thought");
      await accept(tab);
      await focusMinutes(tab);
    };
    const one = await openTab();
    await queueAll(one);
    const syncTaskDraftAccept = sentAccept();
    const syncExecutionSession = sent();
    await one.replayDurableWrites(
      ops({
        ...memory(),
        syncCapture: sentCapture(),
        syncTaskDraftAccept,
        syncExecutionSession,
      }),
    );
    expect(syncTaskDraftAccept).toHaveBeenCalledWith(
      expect.objectContaining({ source_capture_item_id: CAPTURE }),
    );
    expect(syncExecutionSession).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: TASK }),
    );
    expect(await one.pendingWriteCount()).toBe(0);

    // The same, but the tab closes between the decision and its minutes.
    await queueAll(one);
    await one.replayDurableWrites(
      ops({
        ...memory(),
        syncCapture: sentCapture(),
        syncTaskDraftAccept: sentAccept(),
      }),
    );
    const next = await openTab();
    const later = sent();
    await next.replayDurableWrites(ops({ syncExecutionSession: later }));
    expect(later).not.toHaveBeenCalled();
    expectNoClaim(await byEntity(next, "execution_session"));
  });

  it("still lets the tab that sent the right task answer after another one was sent", async () => {
    const stale = await openTab();
    const remembered = memory();
    await accept(stale, { workflowCaptureId: null });
    await stale.replayDurableWrites(
      ops({ ...remembered, syncTaskDraftAccept: sentAccept(TASK) }),
    );
    await focusMinutes(stale);
    await accept(stale, { workflowCaptureId: null, title: "Another task" });
    const other = await openTab();
    await other.replayDurableWrites(
      ops({ syncTaskDraftAccept: sentAccept(OTHER_TASK) }),
    );
    const syncExecutionSession = sent();
    await stale.replayDurableWrites(
      ops({ ...remembered, syncExecutionSession }),
    );
    expect(syncExecutionSession).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: TASK }),
    );
    expect(await stale.pendingWriteCount()).toBe(0);
  });

  it("does not take a large number for proof either", async () => {
    // An older tab that restores a draft counts on from its large number.
    const large = "capture-2814749767106561";
    const tab = await openTab();
    await capture(tab, "thought-a", large);
    await deliveredByAnOldTab(tab, "thought-a");
    await capture(tab, "thought-b", large);
    await accept(tab, { workflowCaptureId: large });
    await tab.replayDurableWrites(
      ops({ syncCapture: sentCapture(LATER_CAPTURE) }),
    );
    const fresh = await openTab();
    const syncTaskDraftAccept = sentAccept();
    await fresh.replayDurableWrites(ops({ syncTaskDraftAccept }));
    expect(syncTaskDraftAccept).toHaveBeenCalledWith(
      expect.objectContaining({ source_capture_item_id: null }),
    );
  });

  it("does not move a clock to a task that only shares its number", async () => {
    const tab = await openTab(USER_A);
    await aGoneThenB(tab);
    writeRunningSession({
      sessionId: CLOCK,
      activeTaskId: "task-1",
      running: true,
      total: 1500,
      remaining: 1300,
      startedAtMs: Date.now() + 5,
    });
    await tab.replayDurableWrites(
      ops({ syncTaskDraftAccept: sentAccept(OTHER_TASK) }),
    );
    expect(readRunningSession(Date.now, "active")?.activeTaskId).toBe("task-1");
  });

  it("uses a tab's earlier answer while another task with the number is queued", async () => {
    const tab = await openTab(USER_A);
    const remembered = memory();
    const first = await accept(tab, { workflowCaptureId: null });
    await tab.replayDurableWrites(
      ops({ ...remembered, syncTaskDraftAccept: sentAccept() }),
    );
    expect(await tab.hasPendingWrite(first.client_write_id)).toBe(false);
    await accept(tab, { workflowCaptureId: null });
    await focusMinutes(tab);
    const syncExecutionSession = sent();
    await tab.replayDurableWrites(ops({ ...remembered, syncExecutionSession }));
    // Later the memory is about the other task, and then it would be wrong.
    expect(syncExecutionSession).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: TASK }),
    );
  });

  it("does not hold a decision for the only thought with its number", async () => {
    // Its own thought was delivered by a live tab and left no trace.
    const old = await openTab(USER_A);
    await capture(old, "own-thought");
    await deliveredByAnOldTab(old, "own-thought");
    await capture(old, "another-thought");
    await accept(old);

    const next = await openTab(USER_A);
    const syncTaskDraftAccept = sentAccept();
    const pass = (syncCapture: ReturnType<typeof sentCapture>) =>
      next.replayDurableWrites(
        ops({ ...remembered, syncCapture, syncTaskDraftAccept }),
      );
    const remembered = memory();
    await pass(vi.fn().mockRejectedValue(new Error("offline")));
    await pass(sentCapture(LATER_CAPTURE));
    // Live sends it without a link. A wait would link it to the other thought.
    expect(syncTaskDraftAccept).toHaveBeenCalledTimes(1);
    expect(syncTaskDraftAccept).toHaveBeenCalledWith(
      expect.objectContaining({ source_capture_item_id: null }),
    );
  });
});

describe("work queued after its parent was delivered elsewhere", () => {
  const KEY = "accept-key";
  const everythingBehind = async (tab: Runtime) => {
    await focusMinutes(tab, { acceptWriteId: KEY });
    await tab.journalWinWrite({
      workflowTaskId: "task-1",
      persistedTaskId: null,
      persistedAreaId: null,
      title: "Prepared the agenda",
      detail: null,
      occurredAt: "2026-05-08",
      acceptWriteId: KEY,
    });
    await tab.journalPlanPlacementWrite({
      clientWriteId: "placement-key",
      workflowTaskId: "task-1",
      persistedTaskId: null,
      workflowProposalId: "proposal-1",
      persistedProposalId: null,
      workflowBlockId: "block-1",
      proposedStart: "2026-05-08T14:00:00Z",
      proposedEnd: "2026-05-08T15:00:00Z",
      rationale: null,
      acceptWriteId: KEY,
      proposalAcceptWriteId: KEY,
    });
  };
  const receivers = () => ({
    syncExecutionSession: sent(),
    syncWin: sent(),
    syncPlanPlacement: vi.fn(async () => ({
      provider: "supabase" as const,
      persistedProposalId: PROPOSAL,
      persistedBlockId: BLOCK,
    })),
  });
  const expectDelivered = (to: ReturnType<typeof receivers>) => {
    expect(to.syncExecutionSession).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: TASK, actual_minutes: 40 }),
    );
    expect(to.syncWin).toHaveBeenCalledWith(
      expect.objectContaining({ source_task_id: TASK, area_id: AREA }),
    );
    expect(to.syncPlanPlacement).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: TASK, proposal_id: PROPOSAL }),
    );
  };

  it.each(["without a reload", "after closing that tab"])(
    "stores the account task in minutes, a win and a plan and delivers them (%s)",
    async (mode) => {
      const a = await openTab();
      await accept(a, { workflowCaptureId: null, clientWriteId: KEY });
      const b = await openTab();
      await b.replayDurableWrites(ops({ syncTaskDraftAccept: sentAccept() }));
      expect(await b.pendingWriteCount()).toBe(0);

      await everythingBehind(a);
      for (const row of await a.listPendingWrites())
        expect(row.payload.persisted_task_id).toBe(TASK);
      const to = receivers();
      const sender = mode === "without a reload" ? a : await openTab();
      await sender.replayDurableWrites(ops(to));
      expectDelivered(to);
      expect(await sender.pendingWriteCount()).toBe(0);
    },
  );

  it("links a decision made after another tab delivered its thought", async () => {
    const a = await openTab();
    await capture(a, "alpha");
    await capture(a, "beta");
    const b = await openTab();
    await b.replayDurableWrites(
      ops({
        syncCapture: vi.fn(async (args: { client_capture_id: string }) => {
          if (args.client_capture_id === "alpha") throw new Error("offline");
          return { provider: "supabase" as const, captureId: LATER_CAPTURE };
        }),
      }),
    );
    await accept(a, { captureWriteId: "beta" });
    const syncTaskDraftAccept = sentAccept();
    await a.replayDurableWrites(ops({ syncTaskDraftAccept }));
    expect(syncTaskDraftAccept).toHaveBeenCalledWith(
      expect.objectContaining({ source_capture_item_id: LATER_CAPTURE }),
    );
    expect(await a.pendingWriteCount("capture")).toBe(1);
  });

  it("asks the account by the exact key when an older tab delivered the task", async () => {
    const a = await openTab(USER_A);
    await accept(a, { workflowCaptureId: null, clientWriteId: KEY });
    await deliveredByAnOldTab(a, KEY);
    await everythingBehind(a);

    const unknown = receivers();
    const findAcceptedTask = vi.fn(async () => null as unknown);
    await a.replayDurableWrites(
      ops({ ...unknown, findAcceptedTask } as Partial<DurableWriteServerOps>),
    );
    expect(findAcceptedTask).toHaveBeenCalledWith(KEY);
    expect(unknown.syncExecutionSession).not.toHaveBeenCalled();
    expect(unknown.syncWin).not.toHaveBeenCalled();
    expect(unknown.syncPlanPlacement).not.toHaveBeenCalled();
    expect(await a.pendingWriteCount()).toBe(3);

    const to = receivers();
    await a.replayDurableWrites(
      ops({
        ...to,
        findAcceptedTask: async () => ({ taskId: TASK, areaId: AREA }),
        findAcceptedProposalId: async () => PROPOSAL,
      } as Partial<DurableWriteServerOps>),
    );
    expectDelivered(to);
    expect(await a.pendingWriteCount()).toBe(0);
  });

  it("keeps a decision whose thought the account cannot be asked about", async () => {
    const a = await openTab(USER_A);
    await accept(a, { captureWriteId: "elsewhere" });
    const syncTaskDraftAccept = sentAccept();
    const send = (findCaptureId: () => Promise<string | null>) =>
      a.replayDurableWrites(
        ops({
          syncTaskDraftAccept,
          findCaptureId,
        } as Partial<DurableWriteServerOps>),
      );
    await send(offline);
    expect(syncTaskDraftAccept).not.toHaveBeenCalled();
    await send(async () => CAPTURE);
    expect(syncTaskDraftAccept).toHaveBeenCalledWith(
      expect.objectContaining({ source_capture_item_id: CAPTURE }),
    );
  });

  it("gives signed-out minutes to the account that received their task", async () => {
    const tab = await openTab(USER_A);
    await accept(tab, { workflowCaptureId: null, clientWriteId: KEY });
    await tab.replayDurableWrites(ops({ syncTaskDraftAccept: sentAccept() }));
    tab.setDeviceAccount(null);
    await focusMinutes(tab, { acceptWriteId: KEY });
    expect(await byEntity(tab, "execution_session")).toMatchObject({
      owner_user_id: USER_A,
      payload: { persisted_task_id: TASK },
    });

    const syncExecutionSession = sent();
    tab.setDeviceAccount(USER_B);
    await tab.replayDurableWrites(ops({ syncExecutionSession }));
    expect(syncExecutionSession).not.toHaveBeenCalled();
    tab.setDeviceAccount(USER_A);
    await tab.replayDurableWrites(ops({ syncExecutionSession }));
    expect(syncExecutionSession).toHaveBeenCalledTimes(1);
  });

  it("never gives account B the task of account A", async () => {
    const tab = await openTab(USER_A);
    await accept(tab, { workflowCaptureId: null, clientWriteId: KEY });
    await tab.replayDurableWrites(ops({ syncTaskDraftAccept: sentAccept() }));
    tab.setDeviceAccount(USER_B);
    await focusMinutes(tab, { acceptWriteId: KEY });
    // The same number, but no exact name: the receipt is another account's.
    await focusMinutes(tab);
    const syncExecutionSession = sent();
    await tab.replayDurableWrites(ops({ syncExecutionSession }));
    expect(syncExecutionSession).not.toHaveBeenCalled();
    for (const row of await tab.listPendingWrites())
      expect(row).toMatchObject({
        owner_user_id: USER_B,
        payload: { persisted_task_id: null },
      });
  });

  it("does not send a signed-out decision to an account without its thought", async () => {
    const tab = await openTab(null);
    await accept(tab, { captureWriteId: "thought-of-a" });
    const syncTaskDraftAccept = sentAccept();
    tab.setDeviceAccount(USER_B);
    await tab.replayDurableWrites(
      ops({
        syncTaskDraftAccept,
        findCaptureId: async () => null,
      } as Partial<DurableWriteServerOps>),
    );
    expect(syncTaskDraftAccept).not.toHaveBeenCalled();
    expect(await tab.pendingWriteCount()).toBe(1);
  });
});

describe("what a delivery leaves on the device", () => {
  it("is out of an older tab's reach, and holds no text", async () => {
    const tab = await openTab(USER_A);
    await capture(tab, "private-thought");
    await tab.replayDurableWrites(ops({ syncCapture: sentCapture() }));
    expect(await tab.listPendingWrites()).toEqual([]);
    expect(await tab.pendingWriteCount()).toBe(0);
    expect(await tab.hasPendingWrite("private-thought")).toBe(false);

    // An older tab lists, counts and downloads every row of this store.
    expect(await journalRows()).toEqual([]);
    const [receipt, ...rest] = await receiptRows();
    expect(rest).toEqual([]);
    expect(JSON.stringify(receipt)).toContain(CAPTURE);
    expect(JSON.stringify(receipt)).not.toContain("Thought");
  });

  it("goes with everything else when this browser is reset", async () => {
    const tab = await openTab(USER_A);
    await capture(tab, "thought");
    await tab.replayDurableWrites(ops({ syncCapture: sentCapture() }));
    expect(await receiptRows()).toHaveLength(1);
    await tab.clearPendingWrites();
    expect(await receiptRows()).toEqual([]);
  });

  it("asks the account when the tab closed before it could leave a receipt", async () => {
    const KEY = "accept-key";
    const tab = await openTab(USER_A);
    await accept(tab, { workflowCaptureId: null, clientWriteId: KEY });
    const real = indexedDB.open.bind(indexedDB);
    const open = vi.spyOn(indexedDB, "open").mockImplementation((name, v) => {
      if (name === "lifeos-delivery-receipts") throw new Error("closed");
      return real(name, v);
    });
    await tab.replayDurableWrites(ops({ syncTaskDraftAccept: sentAccept() }));
    open.mockRestore();
    // The row left the queue all the same, so it is never sent twice.
    expect(await (await import("./deliveryReceipts")).listReceipts()).toEqual(
      [],
    );
    expect(await tab.pendingWriteCount()).toBe(0);

    const next = await openTab(USER_A);
    await focusMinutes(next, { acceptWriteId: KEY });
    const findAcceptedTask = vi.fn(async () => ({
      taskId: TASK,
      areaId: AREA,
    }));
    const syncExecutionSession = sent();
    await next.replayDurableWrites(
      ops({ findAcceptedTask, syncExecutionSession }),
    );
    expect(findAcceptedTask).toHaveBeenCalledWith(KEY);
    expect(syncExecutionSession).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: TASK }),
    );
  });

  it("delivers and links the same without a place for receipts", async () => {
    const real = indexedDB.open.bind(indexedDB);
    const open = vi.spyOn(indexedDB, "open").mockImplementation((name, v) => {
      if (name === "lifeos-delivery-receipts") throw new Error("no room");
      return real(name, v);
    });
    try {
      const tab = await openTab(USER_A);
      await capture(tab, "thought");
      await accept(tab, { captureWriteId: "thought" });
      await tab.replayDurableWrites(ops({ syncCapture: sentCapture() }));
      const next = await openTab(USER_A);
      const syncTaskDraftAccept = sentAccept();
      await next.replayDurableWrites(ops({ syncTaskDraftAccept }));
      expect(syncTaskDraftAccept).toHaveBeenCalledWith(
        expect.objectContaining({ source_capture_item_id: CAPTURE }),
      );
      expect(await next.pendingWriteCount()).toBe(0);
    } finally {
      open.mockRestore();
    }
  });

  it("finds a parent that was delivered while its child was being queued", async () => {
    const tab = await openTab(USER_A);
    await accept(tab, { workflowCaptureId: null, clientWriteId: "accept-key" });
    const minutes = focusMinutes(tab, { acceptWriteId: "accept-key" });
    const other = await openTab(USER_A);
    await Promise.all([
      minutes,
      other.replayDurableWrites(ops({ syncTaskDraftAccept: sentAccept() })),
    ]);
    const next = await openTab(USER_A);
    const syncExecutionSession = sent();
    await next.replayDurableWrites(ops({ syncExecutionSession }));
    expect(syncExecutionSession).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: TASK }),
    );
  });

  it("is bounded per account and by age", async () => {
    const deliver = async (tab: Runtime, from: number, count: number) => {
      for (let n = from; n < from + count; n += 1) {
        await capture(tab, `thought-${n}`, `capture-${n}`);
      }
      await tab.replayDurableWrites(ops({ syncCapture: sentCapture() }));
    };
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-05-01") });
    try {
      const tab = await openTab(USER_B);
      await deliver(tab, 0, 2);
      tab.setDeviceAccount(USER_A);
      await deliver(tab, 10, 205);
      expect(await journalRows()).toEqual([]);
      const rows = await receiptRows();
      expect(rows).toHaveLength(202);
      expect(JSON.stringify(rows)).toContain("thought-214");
      expect(JSON.stringify(rows)).not.toContain('"thought-10"');

      vi.setSystemTime(Date.parse("2026-06-15"));
      await deliver(tab, 300, 1);
      expect(await receiptRows()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["account B's", USER_B],
    ["signed-out", null],
  ])(
    "writes nothing about account A into %s row with the same number",
    async (_name, owner) => {
      const other = await openTab(owner);
      const { client_write_id: key } = await focusMinutes(other);
      const tab = await openTab(USER_A);
      const before = await accept(tab, { workflowCaptureId: null });
      // An ownerless row can also follow A's task.
      tab.setDeviceAccount(owner);
      await tab.journalWinWrite({
        workflowTaskId: "task-1",
        persistedTaskId: null,
        persistedAreaId: AREA,
        title: "Not A's",
        detail: null,
        occurredAt: "2026-05-08",
      });
      tab.setDeviceAccount(USER_A);
      await tab.replayDurableWrites(ops({ syncTaskDraftAccept: sentAccept() }));

      const left = JSON.stringify(await journalRows());
      expect(left).toContain(key);
      for (const ofA of [TASK, PROPOSAL, USER_A, before.client_write_id])
        expect(left).not.toContain(ofA);
    },
  );

  it("never sends a row through an account that signs in during the pass", async () => {
    const tab = await openTab(USER_A);
    await focusMinutes(tab);
    const syncExecutionSession = sent();
    // Switch at every moment the pass touches a device store.
    const real = indexedDB.open.bind(indexedDB);
    for (let at = 1; at <= 6; at += 1) {
      tab.setDeviceAccount(USER_A);
      let opened = 0;
      const open = vi.spyOn(indexedDB, "open").mockImplementation((name, v) => {
        opened += 1;
        if (opened === at) tab.setDeviceAccount(USER_B);
        return real(name, v);
      });
      const accounts: unknown[] = [];
      await tab.replayDurableWrites(
        ops({
          resolveExecutionSessionIds: () => {
            accounts.push(tab.getDeviceAccount());
            return { persistedTaskId: null, persistedBlockId: null };
          },
          syncExecutionSession,
        }),
      );
      open.mockRestore();
      expect(accounts).not.toContain(USER_B);
    }
    expect(syncExecutionSession).not.toHaveBeenCalled();
  });
});

describe("work that can never be linked says so (round 3, finding 3)", () => {
  const kinds = async (tab: Runtime) =>
    Object.fromEntries(
      (await tab.listPendingWrites()).map((row) => [
        row.entity,
        row.last_attempt_failure_kind,
      ]),
    );
  const nothing = {
    findAcceptedTask: vi.fn(async () => null),
    resolveTaskDropTaskId: () => null,
    resolveTaskReviewTaskId: () => null,
    resolvePlanUnplacementBlockId: () => null,
    syncExecutionSession: sent(),
    syncWin: sent(),
    syncPlanPlacement: vi.fn(),
    syncPlanUnplacement: sent(),
    syncTaskDrop: sent(),
    syncTaskReview: sent(),
  };
  const queue = async (tab: Runtime, key?: string) => {
    const parents = key ? { persisted_task_id: key } : undefined;
    const task = { workflow_task_id: "task-1", persisted_task_id: null };
    await focusMinutes(tab, key ? { acceptWriteId: key } : {});
    for (const [entity, payload] of [
      ["win", { ...task, persisted_area_id: AREA, title: "Win" }],
      ["plan_placement", { ...task, workflow_block_id: "block-1" }],
      ["task_drop", { ...task, supersedes_client_write_id: key ?? null }],
      ["task_review", { ...task, accept_client_write_id: key ?? null }],
    ] as const)
      await tab.enqueuePendingWrite({ entity, payload, parents });
  };

  it.each([
    ["signed in", USER_A],
    ["signed out", null],
  ])(
    "marks every kind of row that has only a number, %s",
    async (_n, account) => {
      const tab = await openTab(account);
      await queue(tab);
      await tab.replayDurableWrites(ops(nothing));
      expect(await kinds(tab)).toEqual({
        execution_session: "unlinked",
        win: "unlinked",
        plan_placement: "unlinked",
        task_drop: "unlinked",
        task_review: "unlinked",
      });
    },
  );

  it("marks an owned row whose own account does not have its named task", async () => {
    const tab = await openTab(USER_A);
    await queue(tab, "gone");
    await tab.replayDurableWrites(ops(nothing));
    expect(new Set(Object.values(await kinds(tab)))).toEqual(
      new Set(["unlinked"]),
    );
  });

  it("does not call signed-out work lost while another account may have its task", async () => {
    const tab = await openTab(null);
    await queue(tab, "elsewhere");
    tab.setDeviceAccount(USER_A);
    await tab.replayDurableWrites(ops(nothing));
    expect(new Set(Object.values(await kinds(tab)))).toEqual(
      new Set(["unknown"]),
    );
  });

  it("does not call work lost while the task it can mean is still queued", async () => {
    const tab = await openTab(USER_A);
    await accept(tab, { workflowCaptureId: null });
    await focusMinutes(tab);
    await tab.replayDurableWrites(
      ops({
        ...nothing,
        syncTaskDraftAccept: vi.fn().mockRejectedValue(new Error("offline")),
      }),
    );
    expect((await kinds(tab)).execution_session).toBe("unknown");
  });

  it("keeps a failed connection a plain failure", async () => {
    const tab = await openTab(USER_A);
    await queue(tab, "asked");
    await tab.replayDurableWrites(
      ops({
        ...nothing,
        findAcceptedTask: vi.fn().mockRejectedValue(new Error("offline")),
      }),
    );
    expect((await kinds(tab)).execution_session).toBe("unknown");
    expect((await kinds(tab)).win).toBe("unknown");
  });
});
