import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Phase2TaskDraft, Phase2TimeBlockProposal } from "@lifeos/schemas";
import { moveNotice } from "@/app/components/cockpit/shared";
import { setDeviceAccount } from "../durability/deviceAccount";
import {
  clearPendingWrites,
  listPendingWrites,
} from "../durability/pendingWriteJournal";
import type { Phase2MockCalendarBlock, Phase2MockTask } from "../types";
import { createPersistenceSync } from "./persistenceSync";

// The device was full once, just when a draft was accepted with "Do today".
// The draft is gone from the page then, so only this tab knows the decision.
// The next change has to write it down, or no later change can ever be kept.

const calls = vi.hoisted(() => ({
  client: null as object | null,
  findTask: vi.fn(),
  findProposal: vi.fn(),
}));
vi.mock("../supabase/browser", () => ({
  createSupabaseBrowserClient: () => calls.client,
}));
vi.mock("../data/workflow/draftAccept", async (original) => ({
  ...(await original<typeof import("../data/workflow/draftAccept")>()),
  findJournaledTaskIdByClientWriteId: calls.findTask,
  findJournaledProposalIdByAccept: calls.findProposal,
}));

const KEY = "550e8400-e29b-41d4-a716-446655440911";
const task = { id: "task-1", accept_write_id: KEY } as Phase2MockTask;
const proposal = {
  id: `proposal-${KEY}`,
  task_id: "task-1",
  proposed_start: "2026-05-08T14:00:00.000Z",
  proposed_end: "2026-05-08T15:00:00.000Z",
  rationale: "r",
} as unknown as Phase2TimeBlockProposal;
const moved = {
  ...proposal,
  proposed_start: "2026-05-08T14:30:00.000Z",
  proposed_end: "2026-05-08T15:30:00.000Z",
};

function page() {
  const ref = () => ({ current: new Map<string, string>() });
  const markLocalOnly = vi.fn();
  const markDeviceStorageBlocked = vi.fn();
  const ops = createPersistenceSync({
    persistedAreasRef: { current: [] },
    persistedCaptureIdByLocalIdRef: ref(),
    persistedTaskIdByLocalIdRef: ref(),
    persistedProposalIdByLocalIdRef: ref(),
    persistedBlockIdByLocalIdRef: ref(),
    persistedSessionIdByLocalIdRef: ref(),
    selectedAreaId: null,
    resolveAccept: () => ({ key: KEY, proposalId: proposal.id }),
    recordAccountAlias: vi.fn(),
    markLocalOnly,
    markDeviceStorageBlocked,
    markPersistedLoadFailure: vi.fn(),
    replayJournaledWrites: vi.fn().mockResolvedValue(undefined),
    syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
  });
  return {
    ops,
    markLocalOnly,
    markDeviceStorageBlocked,
    accept: () =>
      ops.persistAcceptedTaskDraft(
        {
          id: "draft-1",
          area_id: "area-main-job",
          capture_item_id: "capture-1",
          title: "Prepare the agenda",
          person_mentions: [],
        } as unknown as Phase2TaskDraft,
        task,
        proposal,
        "active",
      ),
  };
}
/** The next writes of a new entry fail, as on a full device. */
function full(times: number) {
  const spy = vi.spyOn(IDBObjectStore.prototype, "add");
  for (let i = 0; i < times; i++)
    spy.mockImplementationOnce(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
}

beforeEach(async () => {
  calls.client = null;
  calls.findTask.mockReset();
  calls.findProposal.mockReset();
  await clearPendingWrites();
});
afterEach(() => vi.restoreAllMocks());

it("stores the refused decision with the new time at the next move", async () => {
  const { ops, accept, markDeviceStorageBlocked } = page();
  full(1);
  await accept();
  expect(markDeviceStorageBlocked).toHaveBeenCalledOnce();
  expect(await listPendingWrites()).toEqual([]);

  const held = await ops.persistEditedLocalProposal(moved);
  expect(moveNotice(held)).toBe("Moved 30 minutes later");
  expect(await listPendingWrites()).toEqual([
    expect.objectContaining({
      entity: "task_draft_accept",
      client_write_id: KEY,
      payload: expect.objectContaining({
        title: "Prepare the agenda",
        workflow_proposal_id: proposal.id,
        proposed_start: moved.proposed_start,
        proposed_end: moved.proposed_end,
      }),
    }),
  ]);
});

it("stores the refused decision without the time at a drop", async () => {
  const { ops, accept } = page();
  full(1);
  await accept();
  const queued = vi.fn();
  await expect(
    ops.persistRejectedLocalProposal(proposal, queued),
  ).resolves.toBe(true);
  expect(queued).toHaveBeenCalledOnce();
  expect(await listPendingWrites()).toEqual([
    expect.objectContaining({
      client_write_id: KEY,
      payload: expect.objectContaining({
        title: "Prepare the agenda",
        proposed_start: null,
        proposed_end: null,
      }),
    }),
  ]);
});

it("keeps the decision for one more try while the device stays full", async () => {
  const { ops, accept, markDeviceStorageBlocked } = page();
  full(2);
  await accept();
  await expect(ops.persistEditedLocalProposal(moved)).resolves.toBe(false);
  expect(markDeviceStorageBlocked).toHaveBeenCalledTimes(2);
  expect(await listPendingWrites()).toEqual([]);
  await expect(ops.persistEditedLocalProposal(moved)).resolves.toBe(true);
  expect(await listPendingWrites()).toHaveLength(1);
});

it("keeps the time of the last of two quick moves", async () => {
  const { ops, accept } = page();
  full(1);
  await accept();
  const later = { ...moved, proposed_start: "2026-05-08T14:45:00.000Z" };
  await Promise.all([
    ops.persistEditedLocalProposal(moved),
    ops.persistEditedLocalProposal(later),
  ]);
  const rows = await listPendingWrites();
  expect(rows.map((row) => row.payload.proposed_start)).toEqual([
    later.proposed_start,
  ]);
});

it("stores the refused decision before the block that needs its task", async () => {
  const { ops, accept } = page();
  full(1);
  await accept();
  await ops.persistAcceptedLocalProposal(proposal, {
    id: "block-1",
  } as Phase2MockCalendarBlock);
  expect((await listPendingWrites()).map((row) => row.entity)).toEqual([
    "task_draft_accept",
    "plan_placement",
  ]);
});

it("never stores the block under the account that signs in meanwhile", async () => {
  try {
    setDeviceAccount("owner-a");
    const { ops, accept } = page();
    full(1);
    await accept();
    const placing = ops.persistAcceptedLocalProposal(proposal, {
      id: "block-1",
    } as Phase2MockCalendarBlock);
    setDeviceAccount("owner-b");
    await placing;
    expect(
      (await listPendingWrites()).filter(
        (row) =>
          row.entity === "plan_placement" || row.owner_user_id === "owner-b",
      ),
    ).toEqual([]);
  } finally {
    setDeviceAccount(undefined);
  }
});

// After a reload the tab no longer has the decision to store.
it.each([
  ["never reached the account", {}, null, "add it again"],
  ["lost its time in the account", {}, "task-id", "Plan the task again"],
  ["has no account to be in", null, null, "add it again"],
])(
  "asks for no other try when the decision %s",
  async (_name, client, accountTask, advice) => {
    calls.client = client;
    calls.findProposal.mockResolvedValue(null);
    calls.findTask.mockResolvedValue(accountTask);
    const { ops, markLocalOnly } = page();
    const held = await ops.persistEditedLocalProposal(moved);
    expect(moveNotice(held)).toBeNull();
    expect(markLocalOnly).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(advice),
    );
    expect(markLocalOnly.mock.calls[0][0]).not.toMatch(/try again/i);
    // Nothing is left to send, so the draft can go.
    // Without an account the tab drops it alone.
    await expect(ops.persistRejectedLocalProposal(proposal)).resolves.toBe(
      client ? "dropped" : "tab-only",
    );
  },
);
