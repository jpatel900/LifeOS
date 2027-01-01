import "fake-indexeddb/auto";
import { beforeEach, expect, it, vi } from "vitest";
import type { Area, Phase2TimeBlockProposal } from "@lifeos/schemas";
import { clearReceipts, keepReceipt } from "../durability/deliveryReceipts";
import {
  clearPendingWrites,
  listPendingWrites,
} from "../durability/pendingWriteJournal";
import { createPersistenceSync } from "./persistenceSync";

// A new proposal can wait by key. Other changes still need an id. Right after a
// reload a tab knows no id by key, only by number, and that one may be another
// tab's row. Then the account is asked by the key.

const calls = vi.hoisted(() => ({
  create: vi.fn(),
  review: vi.fn(),
  edit: vi.fn(),
  reject: vi.fn(),
  task: vi.fn(),
  findTask: vi.fn(),
  findProposal: vi.fn(),
}));
vi.mock("../data/workflow", async (original) => ({
  ...(await original<typeof import("../data/workflow")>()),
  createTimeBlockProposal: calls.create,
  applyTaskReviewTransition: calls.review,
  editTimeBlockProposal: calls.edit,
  rejectTimeBlockProposal: calls.reject,
}));
vi.mock("../data/workflow/draftAccept", async (original) => ({
  ...(await original<typeof import("../data/workflow/draftAccept")>()),
  findJournaledTaskIdByClientWriteId: calls.findTask,
  findJournaledProposalIdByAccept: calls.findProposal,
}));
vi.mock("../data/workflow/taskEditing", async (original) => ({
  ...(await original<typeof import("../data/workflow/taskEditing")>()),
  editBacklogTaskAccountRow: calls.task,
}));
vi.mock("../supabase/browser", () => ({
  createSupabaseBrowserClient: () => ({}),
}));

const TASK = "550e8400-e29b-41d4-a716-446655440201";
const PROPOSAL = "550e8400-e29b-41d4-a716-446655440203";
const WRONG = "550e8400-e29b-41d4-a716-446655440299";
const AREA = "550e8400-e29b-41d4-a716-446655440101";
const proposal = {
  id: "proposal-1",
  task_id: "task-1",
  proposed_start: "2026-05-08T14:00:00.000Z",
  proposed_end: "2026-05-08T15:00:00.000Z",
  rationale: "r",
} as unknown as Phase2TimeBlockProposal;

function sync(onReplay?: () => void, paused = false) {
  let onPage = true;
  const wrong = () => ({
    current: new Map([
      ["task-1", WRONG],
      ["proposal-1", WRONG],
    ]),
  });
  const markLocalOnly = vi.fn();
  const markPersistedLoadFailure = vi.fn();
  const syncPersistedWorkflowRows = vi.fn().mockResolvedValue(undefined);
  const ops = createPersistenceSync({
    persistedAreasRef: { current: [{ id: AREA, name: "a" } as Area] },
    persistedCaptureIdByLocalIdRef: wrong(),
    persistedTaskIdByLocalIdRef: wrong(),
    persistedProposalIdByLocalIdRef: wrong(),
    persistedBlockIdByLocalIdRef: wrong(),
    persistedSessionIdByLocalIdRef: wrong(),
    selectedAreaId: null,
    resolveAccept: () =>
      onPage ? { key: "accept", proposalId: "proposal-1" } : undefined,
    recordAccountAlias: vi.fn(),
    markLocalOnly,
    markDeviceStorageBlocked: vi.fn(),
    markPersistedLoadFailure,
    captureDeliveryPaused: () => paused,
    replayJournaledWrites: vi.fn(async () => onReplay?.()),
    syncPersistedWorkflowRows,
  });
  return {
    ops,
    markLocalOnly,
    markPersistedLoadFailure,
    syncPersistedWorkflowRows,
    refresh: () => void (onPage = false),
  };
}
type Ops = ReturnType<typeof sync>["ops"];

beforeEach(async () => {
  await clearPendingWrites();
  await clearReceipts();
  vi.clearAllMocks();
  calls.create.mockResolvedValue({ provider: "mock" });
  calls.reject.mockResolvedValue({ provider: "supabase" });
  calls.task.mockResolvedValue({ status: "conflict" });
});

const createProposal = (ops: Ops) => ops.persistCreatedLocalProposal(proposal);
const editTask = (ops: Ops) =>
  ops.persistBacklogTaskEdit(
    "task-1",
    { title: "t", description: null, area_id: AREA },
    "2026-05-08T13:00:00.000Z",
  );

/** The account id that the change was sent or saved with. */
const changes: [
  string,
  (ops: Ops) => Promise<unknown>,
  () => unknown,
  string,
][] = [
  [
    "a new proposal",
    createProposal,
    () => calls.create.mock.calls[0]?.[1].task_id,
    TASK,
  ],
  [
    "a proposal's new time",
    (ops) => ops.persistEditedLocalProposal(proposal),
    () => calls.edit.mock.calls[0]?.[1],
    PROPOSAL,
  ],
  [
    "a rejected proposal",
    (ops) => ops.persistRejectedLocalProposal(proposal),
    () => calls.reject.mock.calls[0]?.[1],
    PROPOSAL,
  ],
  ["a task edit", editTask, () => calls.task.mock.calls[0]?.[1], TASK],
];

it.each(changes)(
  "sends %s to the row the account has by its key",
  async (_name, change, sentTo, right) => {
    calls.findTask.mockResolvedValue(TASK);
    calls.findProposal.mockResolvedValue(PROPOSAL);
    await change(sync().ops);
    const queued = (await listPendingWrites("proposal_edit"))[0];
    expect(sentTo() ?? queued?.payload.persisted_proposal_id).toBe(right);
    const asked = right === TASK ? calls.findTask : calls.findProposal;
    expect(asked).toHaveBeenCalledWith(expect.anything(), "accept");
  },
);

it.each(changes)(
  "sends %s nowhere when the account cannot be asked",
  async (_name, change, sentTo) => {
    calls.findTask.mockRejectedValue(new Error("offline"));
    calls.findProposal.mockRejectedValue(new Error("offline"));
    const { ops, markLocalOnly } = sync();
    const result = await change(ops);
    expect(sentTo()).toBeUndefined();
    const pending = await listPendingWrites();
    if (change === createProposal) {
      // Keep the draft and the parent key, never the other tab's account id.
      expect(pending).toEqual([
        expect.objectContaining({
          entity: "proposal_create",
          payload: {
            workflow_task_id: proposal.task_id,
            workflow_proposal_id: proposal.id,
            task_accept_write_id: "accept",
            persisted_task_id: null,
            proposed_start: proposal.proposed_start,
            proposed_end: proposal.proposed_end,
            rationale: proposal.rationale,
          },
        }),
      ]);
    } else {
      expect(pending).toEqual([]);
    }
    if (change === editTask) expect(result).toEqual({ status: "unreachable" });
    else expect(markLocalOnly).toHaveBeenCalledOnce();
  },
);

it("still asks by the key when a refresh takes the task off the page meanwhile", async () => {
  calls.findTask.mockResolvedValue(TASK);
  const page = sync(() => page.refresh());
  await page.ops.persistCreatedLocalProposal(proposal);
  expect(calls.create.mock.calls[0]?.[1].task_id).toBe(TASK);
});

it("drops the task it named when a refresh takes it off the page meanwhile", async () => {
  await keepReceipt({
    key: "accept",
    parent: "task_draft_accept",
    ids: { taskId: TASK },
    owner: null,
    not_for: [],
    delivered_at: new Date().toISOString(),
  });
  const page = sync();
  const dropped = page.ops.persistDroppedTask("task-1");
  page.refresh();
  await dropped;
  expect(calls.review.mock.calls[0]?.slice(1)).toEqual([TASK, "dropped"]);
});

it.each(["edit", "reject"])(
  "does not carry a known proposal's %s into the next session",
  async (action) => {
    const { getDeviceAccount, setDeviceAccount } =
      await import("../durability/deviceAccount");
    const original = getDeviceAccount();
    try {
      setDeviceAccount("owner-a");
      const { ops, markLocalOnly } = sync();
      const known = { ...proposal, id: PROPOSAL, user_id: "owner-a" };
      const sending =
        action === "edit"
          ? ops.persistEditedLocalProposal(known)
          : ops.persistRejectedLocalProposal(known);
      setDeviceAccount("owner-b");
      const result = await sending;
      if (action === "reject") expect(result).toBe(false);
      expect(calls.reject).not.toHaveBeenCalled();
      expect(calls.edit).not.toHaveBeenCalled();
      expect(await listPendingWrites()).toEqual([]);
      expect(markLocalOnly).not.toHaveBeenCalled();
    } finally {
      setDeviceAccount(original);
    }
  },
);

it("confirms an account rejection only after it was sent", async () => {
  calls.findProposal.mockResolvedValue(PROPOSAL);
  const paused = sync(undefined, true);
  await expect(paused.ops.persistRejectedLocalProposal(proposal)).resolves.toBe(
    false,
  );
  expect(await listPendingWrites()).toEqual([]);
  expect(calls.reject).not.toHaveBeenCalled();
  const { ops } = sync();
  await expect(ops.persistRejectedLocalProposal(proposal)).resolves.toBe(true);
  expect(calls.reject).toHaveBeenCalledWith(expect.anything(), PROPOSAL);
});

it("allows a local dismissal while signed out", async () => {
  const { ops } = sync(undefined, true);
  await expect(
    ops.persistRejectedLocalProposal({ ...proposal, id: "only-on-device" }),
  ).resolves.toBe("dropped");
  expect(calls.findProposal).not.toHaveBeenCalled();
  expect(calls.reject).not.toHaveBeenCalled();
});

it("reports a failed refresh without undoing a saved rejection", async () => {
  calls.findProposal.mockResolvedValue(PROPOSAL);
  const page = sync();
  const readError = new Error("offline");
  page.syncPersistedWorkflowRows.mockRejectedValueOnce(readError);
  await expect(page.ops.persistRejectedLocalProposal(proposal)).resolves.toBe(
    true,
  );
  expect(calls.reject).toHaveBeenCalledOnce();
  expect(page.markPersistedLoadFailure).toHaveBeenCalledWith(readError);
});

it("keeps an account proposal open when the key lookup fails", async () => {
  calls.findProposal.mockRejectedValue(new Error("offline"));
  const { ops, markLocalOnly } = sync();
  await expect(ops.persistRejectedLocalProposal(proposal)).resolves.toBe(false);
  expect(markLocalOnly).toHaveBeenCalledWith(
    "This proposal change was not saved. Keep this tab open and try again.",
  );
  expect(calls.reject).not.toHaveBeenCalled();
});
