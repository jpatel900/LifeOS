import "fake-indexeddb/auto";
import { beforeEach, expect, it, vi } from "vitest";
import { setDeviceAccount } from "../durability/deviceAccount";
import {
  clearPendingWrites,
  listPendingWrites,
  markPendingWriteSynced,
} from "../durability/pendingWriteJournal";
import {
  clearStoredTaskDrafts,
  listStoredTaskDrafts,
  reconcileStoredTaskDrafts,
  withCaptureKeys,
} from "../durability/draftStore";
import { buildParsedWorkflowResult } from "../ai/parseCaptureWorkflow";
import { parseCaptureRegressionFixtures } from "../ai/fixtures/parseCaptureFixtures";
import {
  acceptDraft,
  appendRawCapture,
  createInitialWorkflowState,
  createRawCaptureItem,
  submitCapture,
  type WorkflowState,
} from "../workflow";
import { journalTaskDraftAcceptWrite } from "../durability/durableWrites";
import {
  reloadWorkflowState,
  workflowSeed,
} from "../../__tests__/helpers/workflowReachability";
import type { DeliveredIds } from "../durability/deliveredLinks";
import { keepReceipt } from "../durability/deliveryReceipts";
import { createPersistenceSync } from "./persistenceSync";

// Work names the write it waits for by that write's own key. These tests take
// the key from the real state changes and follow it into the real queue.

vi.mock("../supabase/browser", () => ({
  createSupabaseBrowserClient: () => null,
}));

const TASK = "550e8400-e29b-41d4-a716-446655440201";
const AREA_ID = "area-main-job";
const USER_A = "22222222-2222-4222-8222-222222222222";
const USER_B = "33333333-3333-4333-8333-333333333333";

function sync(
  state: ReturnType<typeof workflowSeed>,
  tasks = new Map<string, string>(),
  others = new Map<string, string>(),
  block?: WorkflowState["calendarBlocks"][number],
) {
  const ref = () => ({ current: others });
  return createPersistenceSync({
    persistedAreasRef: { current: [] },
    persistedCaptureIdByLocalIdRef: ref(),
    persistedTaskIdByLocalIdRef: { current: tasks },
    persistedProposalIdByLocalIdRef: ref(),
    persistedBlockIdByLocalIdRef: ref(),
    persistedSessionIdByLocalIdRef: ref(),
    selectedAreaId: null,
    resolveCaptureKey: (id) =>
      state.captureItems.find((row) => row.id === id)?.client_capture_id ??
      undefined,
    resolveAccept: (id) => {
      const task = state.tasks.find((row) => row.id === id);
      return (
        task && {
          key: task.accept_write_id,
          proposalId: task.accept_proposal_id,
        }
      );
    },
    resolvePlacementKey: () => block?.placement_write_id,
    recordAccountAlias: vi.fn(),
    markLocalOnly: vi.fn(),
    markDeviceStorageBlocked: vi.fn(),
    markPersistedLoadFailure: vi.fn(),
    replayJournaledWrites: vi.fn().mockResolvedValue(undefined),
    syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
  });
}

function accepted() {
  const raw = createRawCaptureItem({
    rawText: "Prepare the agenda",
    areaId: AREA_ID,
  });
  const captured = submitCapture(
    appendRawCapture(createInitialWorkflowState(), raw),
    { rawText: raw.raw_text, areaId: AREA_ID, existingCapture: raw },
  );
  const draft = captured.taskDrafts[0]!;
  const state = acceptDraft(captured, draft.id);
  const task = state.tasks[0]!;
  const proposal = state.timeBlockProposals[0]!;
  return { state, draft, task, proposal };
}

const deliver = (key: string, ids: DeliveredIds, owner: string | null = null) =>
  keepReceipt({
    key,
    parent: "task_draft_accept",
    ids,
    owner,
    not_for: [],
    delivered_at: new Date().toISOString(),
  });

const only = async (entity: Parameters<typeof listPendingWrites>[0]) => {
  const rows = await listPendingWrites(entity);
  expect(rows).toHaveLength(1);
  return rows[0]!;
};

beforeEach(async () => {
  setDeviceAccount(undefined);
  await clearPendingWrites();
  await clearStoredTaskDrafts();
});

it("keeps a thought's key from the moment it is written until it is sorted", () => {
  const raw = createRawCaptureItem({ rawText: "Plan the garden" });
  expect(raw.client_capture_id).toMatch(/^[\da-f-]{36}$/);
  expect(
    createRawCaptureItem({ rawText: "Plan the garden" }).client_capture_id,
  ).not.toBe(raw.client_capture_id);

  const again = submitCapture(
    appendRawCapture(createInitialWorkflowState(), raw),
    { rawText: "Plan the garden", areaId: AREA_ID, existingCapture: raw },
  );
  expect(
    again.captureItems.find((row) => row.id === raw.id)?.client_capture_id,
  ).toBe(raw.client_capture_id);
  expect(
    buildParsedWorkflowResult({
      response: parseCaptureRegressionFixtures.simpleTask,
      capture: raw,
      workflowAreaId: AREA_ID,
    }).captureItem.client_capture_id,
  ).toBe(raw.client_capture_id);
});

it("queues the thought and the decision under the names other work uses", async () => {
  const { state, draft, task, proposal } = accepted();
  const capture = state.captureItems.find(
    (row) => row.id === draft.capture_item_id,
  )!;
  expect(capture.client_capture_id).toBeTruthy();
  expect(task.accept_write_id).toBeTruthy();
  expect(task.accept_proposal_id).toBe(proposal.id);

  await sync(state).persistAcceptedTaskDraft(draft, task, proposal, "active");
  expect(await only("task_draft_accept")).toMatchObject({
    client_write_id: task.accept_write_id,
    parents: { persisted_capture_id: capture.client_capture_id },
  });
});

it("names the thought of a draft restored in a tab that does not hold it", async () => {
  const { state, draft, task, proposal } = accepted();
  await reconcileStoredTaskDrafts(
    withCaptureKeys(state.taskDrafts, state.captureItems),
  );
  const restored = (await listStoredTaskDrafts()).find(
    (row) => row.id === draft.id,
  )!;
  // Every later save keeps the name, also from a tab without the thought.
  expect(withCaptureKeys([restored], [])).toEqual([restored]);

  const elsewhere = { ...state, captureItems: [] };
  await sync(elsewhere).persistAcceptedTaskDraft(
    restored,
    task,
    proposal,
    "active",
  );
  expect((await only("task_draft_accept")).parents).toEqual({
    persisted_capture_id: state.captureItems[0]!.client_capture_id,
  });
});

it("names the decision's own proposal, and no later one", async () => {
  const { state, task, proposal } = accepted();
  // Accepting the proposal that came with the decision.
  await sync(state).persistAcceptedLocalProposal(proposal, {
    id: "block-own",
    placement_write_id: "key-own",
  } as unknown as WorkflowState["calendarBlocks"][number]);
  expect(await only("plan_placement")).toMatchObject({
    parents: {
      persisted_task_id: task.accept_write_id,
      persisted_proposal_id: task.accept_write_id,
    },
  });
  await clearPendingWrites();
  // Another time offered for the same task later on.
  await sync(state).persistAcceptedLocalProposal(
    { ...proposal, id: "proposal-later" },
    {
      id: "block-later",
      placement_write_id: "key-later",
    } as unknown as WorkflowState["calendarBlocks"][number],
  );
  const later = await only("plan_placement");
  expect(later.parents).toEqual({ persisted_task_id: task.accept_write_id });
});

it("drops a task another tab has already sent, by its name", async () => {
  const { state, draft, task, proposal } = accepted();
  const ops = sync(state);
  await ops.persistAcceptedTaskDraft(draft, task, proposal, "active");
  await markPendingWriteSynced(task.accept_write_id!);
  await ops.persistDroppedTask(task.id);
  expect((await only("task_drop")).payload).toMatchObject({
    persisted_task_id: null,
    supersedes_client_write_id: task.accept_write_id,
  });
});

it("changes a task this tab knows on the account without the queue", async () => {
  const { state, task } = accepted();
  await deliver(task.accept_write_id!, { taskId: TASK });
  // No account in this test, so the direct path only notes the device.
  await sync(state, new Map([[task.id, TASK]])).persistDroppedTask(task.id);
  expect(await listPendingWrites()).toEqual([]);
});

// This tab may have sent another tab's row with the same number. Its memory of
// the number is then about that row, and nothing on screen says so.
const PROPOSAL = "550e8400-e29b-41d4-a716-446655440203";
const WRONG = "550e8400-e29b-41d4-a716-446655440299";
type Block = WorkflowState["calendarBlocks"][number];
type Session = WorkflowState["executionSessions"][number];
const named = (state: ReturnType<typeof workflowSeed>) => {
  const { task, proposal } = { task: state.tasks[0]!, proposal: state.timeBlockProposals[0]! }; // prettier-ignore
  const block = {
    id: "block-1",
    task_id: task.id,
    proposal_id: proposal.id,
    placement_write_id: "placement",
  } as unknown as Block;
  const session = {
    id: "session-1",
    task_id: task.id,
    calendar_block_id: block.id,
  } as unknown as Session;
  return { task, proposal, block, session };
};
type Ops = ReturnType<typeof sync>;
type Named = ReturnType<typeof named>;
const saves: [string, (ops: Ops, rows: Named) => Promise<unknown>, string[]][] =
  [
    [
      "minutes",
      (ops, { session }) => ops.persistMarkedSession(session, "completed", 40),
      ["persisted_task_id", "persisted_block_id", "persisted_proposal_id"],
    ],
    [
      "put off minutes",
      (ops, { session, task }) =>
        ops.persistDeferredTaskWithSession(session, task.id, 40, null),
      ["persisted_task_id", "persisted_block_id", "persisted_proposal_id"],
    ],
    [
      "plan",
      (ops, { task, proposal, block }) =>
        ops.persistPlannedTask(task.id, proposal, block),
      ["persisted_task_id"],
    ],
    [
      "plan from its proposal",
      (ops, { proposal, block }) =>
        ops.persistAcceptedLocalProposal(proposal, block),
      ["persisted_task_id", "persisted_proposal_id"],
    ],
    [
      "undo",
      (ops, { block }) => ops.persistUnplannedBlock(block.id, block),
      ["persisted_task_id", "persisted_block_id", "persisted_proposal_id"],
    ],
    [
      "drop",
      (ops, { task }) => ops.persistDroppedTask(task.id),
      ["persisted_task_id"],
    ],
  ];

it.each(saves)(
  "never saves %s with what this tab remembers about the number",
  async (_name, save, fields) => {
    const { state } = accepted();
    const rows = named(state);
    const wrong = new Map([
      [rows.task.id, WRONG],
      [rows.proposal.id, WRONG],
      [rows.block.id, WRONG],
    ]);
    await save(sync(state, wrong, wrong, rows.block), rows);
    const [saved] = await listPendingWrites();
    for (const field of fields)
      expect(saved!.payload[field] ?? null).toBeNull();
    expect(JSON.stringify(saved)).not.toContain(WRONG);
  },
);

it("uses what this tab delivered under the exact key, for that account only", async () => {
  const { state } = accepted();
  const { task, session } = named(state);
  const minutes = async () => {
    await sync(state).persistDeferredTaskWithSession(
      session,
      task.id,
      40,
      null,
    );
    const row = await only("execution_session");
    await markPendingWriteSynced(row.client_write_id);
    return row.payload.persisted_task_id;
  };
  setDeviceAccount(USER_A);
  await deliver(task.accept_write_id!, { taskId: TASK }, USER_A);
  expect(await minutes()).toBe(TASK);
  setDeviceAccount(USER_B);
  expect(await minutes()).toBeNull();
});

it("still knows the decision's own proposal behind a block that another tab sent", async () => {
  const { state } = accepted();
  const { task, block } = named(state);
  await deliver(task.accept_write_id!, { taskId: TASK, proposalId: PROPOSAL });
  await sync(state, undefined, undefined, block).persistUnplannedBlock(
    block.id,
    block,
  );
  expect((await only("plan_unplacement")).payload).toMatchObject({
    persisted_proposal_id: PROPOSAL,
    persisted_block_id: null,
  });
});

it("knows after a reload what was delivered before it", async () => {
  const { state } = accepted();
  const { task } = named(state);
  await deliver(task.accept_write_id!, { taskId: TASK });
  vi.resetModules();
  const receipts = await import("../durability/deliveryReceipts");
  expect(receipts.deliveredAs(task.accept_write_id!)).toBeUndefined();
  await receipts.listReceipts();
  expect(receipts.deliveredAs(task.accept_write_id!)).toEqual({ taskId: TASK });
});

it("follows the draft's own thought when its number was used again", async () => {
  const { state, draft, task, proposal } = accepted();
  const restored = { ...draft, capture_write_id: "own-thought" };
  const reused = new Map([[draft.capture_item_id, WRONG]]);
  await sync(state, undefined, reused).persistAcceptedTaskDraft(
    restored,
    task,
    proposal,
    "active",
  );
  expect(state.captureItems[0]!.client_capture_id).not.toBe("own-thought");
  expect(await only("task_draft_accept")).toMatchObject({
    parents: { persisted_capture_id: "own-thought" },
    payload: { persisted_capture_id: null },
  });
});

it("still knows the names after a reload", () => {
  const { state, task } = accepted();
  const reloaded = reloadWorkflowState(state);
  expect(reloaded.tasks[0]).toMatchObject({
    accept_write_id: task.accept_write_id,
    accept_proposal_id: task.accept_proposal_id,
  });
  expect(reloaded.captureItems[0]?.client_capture_id).toBe(
    state.captureItems[0]?.client_capture_id,
  );
  expect(
    task.accept_write_id && state.captureItems[0]?.client_capture_id,
  ).toBeTruthy();
});

// A task from an older build has only its number. Dropping it cancels a queued
// decision for good, so it may only cancel one that cannot be another task's.
const oldAccept = (key: string) =>
  journalTaskDraftAcceptWrite({
    clientWriteId: key,
    workflowDraftId: key,
    workflowTaskId: "task-1",
    workflowAreaId: AREA_ID,
    persistedAreaId: null,
    workflowCaptureId: null,
    persistedCaptureId: null,
    title: key,
    description: null,
    confidence: 0.9,
    taskType: null,
    isReversible: null,
    dueAt: null,
    estimatedMinutesLow: null,
    estimatedMinutesHigh: null,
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
const dropOld = (tasks?: Map<string, string>) =>
  sync(createInitialWorkflowState(), tasks).persistDroppedTask("task-1");
const cancels = async () =>
  (await only("task_drop")).payload.supersedes_client_write_id;

it("cancels the one queued decision an old task can mean", async () => {
  await oldAccept("own");
  await dropOld();
  expect(await cancels()).toBe("own");
});

it("cancels no decision when two old tasks share the number", async () => {
  await oldAccept("first");
  await oldAccept("second");
  await dropOld();
  expect(await cancels()).toBeNull();
  expect(await listPendingWrites("task_draft_accept")).toHaveLength(2);
});

it("cancels no decision of another account", async () => {
  setDeviceAccount(USER_A);
  await oldAccept("theirs");
  setDeviceAccount(USER_B);
  await dropOld();
  expect(await cancels()).toBeNull();
});

it("cancels no queued decision for a task the account already has", async () => {
  await oldAccept("unrelated");
  await dropOld(new Map([["task-1", TASK]]));
  expect(await listPendingWrites("task_drop")).toEqual([]);
  expect(await listPendingWrites("task_draft_accept")).toHaveLength(1);
});
