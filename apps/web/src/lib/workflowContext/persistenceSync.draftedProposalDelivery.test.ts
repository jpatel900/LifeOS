import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingWrites,
  enqueuePendingWrite,
  listPendingWrites,
} from "../durability/pendingWriteJournal";
import {
  replayDurableWrites,
  visibleProposalRows,
} from "../durability/durableWrites";
import {
  getDeviceAccount,
  setDeviceAccount,
} from "../durability/deviceAccount";
import {
  createPersistenceSync,
  createProposalSaveState,
} from "./persistenceSync";
import type { Phase2TimeBlockProposal } from "@lifeos/schemas";
import { savedOnThisDeviceBanner } from "../statusVocabulary";
import {
  createLocalProposalFromTask,
  updateProposal,
} from "../workflow/planning";
import type { WorkflowState } from "../workflow/shared";
import { ProposalSkippedError } from "../workflow/droppedProposal";

/**
 * #840 follow-up — THE DRAFTED BLOCK THAT NEVER REACHED THE ACCOUNT.
 *
 * `plan-port-truth.spec.ts`'s "draft a block" test failed nondeterministically.
 * One of its shapes, reproduced locally, was this seam: the drafted proposal's
 * create was NEVER SENT. The trace held exactly one `POST /time_block_proposals`
 * and it was triage's, not the draft's. The probe that caught it read
 * `persistedTaskId: null` with an EMPTY id map while workflow state still held
 * the device-local task id `task-1`.
 *
 * Why the map can be empty and the task still real: a task's account id is
 * recorded only when its journalled accept is REPLAYED
 * (`recordTaskDraftAcceptIds`). Draft a block before that replay lands and the
 * lookup answers null.
 *
 * Previously a local-only notice was the end of this operation. Keep the
 * proposal in the journal until its task is known and creation succeeds.
 *
 * These specs pin the fix and the honest fallback it must NOT swallow.
 */

const direct = vi.hoisted(() => ({
  edit: vi.fn(),
  reject: vi.fn(),
  journal: vi.fn(),
}));
vi.mock("../durability/durableWrites", async (original) => ({
  ...(await original<typeof import("../durability/durableWrites")>()),
  journalProposalEditWrite: direct.journal,
}));
const createTimeBlockProposalMock = vi.hoisted(() => vi.fn());
const createSupabaseBrowserClientMock = vi.hoisted(() => vi.fn());

vi.mock("../data/workflow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../data/workflow")>();
  return {
    ...actual,
    createTimeBlockProposal: createTimeBlockProposalMock,
    editTimeBlockProposal: direct.edit,
    rejectTimeBlockProposal: direct.reject,
  };
});

vi.mock("../supabase/browser", () => ({
  createSupabaseBrowserClient: createSupabaseBrowserClientMock,
}));

const LOCAL_TASK_ID = "task-1";
const ACCOUNT_TASK_ID = "44444444-4444-4444-8444-444444444444";
const ACCOUNT_PROPOSAL_ID = "55555555-5555-4555-8555-555555555555";

it("still shows the account proposals when the rejection journal cannot be read", async () => {
  const rows = [{ client_write_id: "synthetic-key", status: "proposed" }];
  const open = vi.spyOn(indexedDB, "open").mockImplementationOnce(() => {
    throw new DOMException("Storage blocked", "SecurityError");
  });
  try {
    expect(await visibleProposalRows(rows)).toBe(rows);
    expect(open).toHaveBeenCalledOnce();
  } finally {
    open.mockRestore();
  }
});

function localDraftedProposal(): Phase2TimeBlockProposal {
  return {
    id: "proposal-3",
    task_id: LOCAL_TASK_ID,
    proposed_start: "2026-08-05T19:00:00.000Z",
    proposed_end: "2026-08-05T19:45:00.000Z",
    rationale: "Drafted a block for 7 p.m.",
  } as unknown as Phase2TimeBlockProposal;
}

function makeSync(options: {
  paused?: () => boolean;
  proposalSaves?: ReturnType<typeof createProposalSaveState>;
  /** What `replayJournaledWrites` does to the task id map when it drains. */
  onReplay?: (taskIdMap: Map<string, string>) => void;
}) {
  const persistedCaptureIdByLocalIdRef = { current: new Map<string, string>() };
  const persistedTaskIdByLocalIdRef = { current: new Map<string, string>() };
  const persistedProposalIdByLocalIdRef = {
    current: new Map<string, string>(),
  };
  const persistedBlockIdByLocalIdRef = { current: new Map<string, string>() };
  const persistedSessionIdByLocalIdRef = { current: new Map<string, string>() };
  const refByFamily = {
    captures: persistedCaptureIdByLocalIdRef,
    tasks: persistedTaskIdByLocalIdRef,
    proposals: persistedProposalIdByLocalIdRef,
    blocks: persistedBlockIdByLocalIdRef,
    sessions: persistedSessionIdByLocalIdRef,
  } as const;
  // Mirrors the real recorder's ref half (#844): the durable dispatch half is
  // the reducer's job and is pinned by `localRowRetirementGuard.test.ts`.
  const recordAccountAlias = vi.fn(
    (family: keyof typeof refByFamily, localId: string, accountId: string) => {
      refByFamily[family].current.set(localId, accountId);
    },
  );
  const markLocalOnly = vi.fn();
  const markDeviceStorageBlocked = vi.fn();
  const markPersistedLoadFailure = vi.fn();
  const syncPersistedWorkflowRows = vi.fn().mockResolvedValue(undefined);
  const replayJournaledWrites = vi.fn().mockImplementation(async () => {
    options.onReplay?.(persistedTaskIdByLocalIdRef.current);
  });

  createSupabaseBrowserClientMock.mockReturnValue({ rpc: vi.fn() });

  const ops = createPersistenceSync({
    proposalSaves: options.proposalSaves,
    captureDeliveryPaused: () => options.paused?.() ?? false,
    persistedAreasRef: { current: [] },
    persistedCaptureIdByLocalIdRef,
    persistedTaskIdByLocalIdRef,
    persistedProposalIdByLocalIdRef,
    persistedBlockIdByLocalIdRef,
    persistedSessionIdByLocalIdRef,
    selectedAreaId: null,
    recordAccountAlias,
    markLocalOnly,
    markDeviceStorageBlocked,
    markPersistedLoadFailure,
    replayJournaledWrites,
    syncPersistedWorkflowRows,
  });

  return {
    ops,
    markPersistedLoadFailure,
    syncPersistedWorkflowRows,
    markDeviceStorageBlocked,
    markLocalOnly,
    replayJournaledWrites,
    persistedProposalIdByLocalIdRef,
    persistedTaskIdByLocalIdRef,
    recordAccountAlias,
  };
}

describe("persistCreatedLocalProposal — the drafted block reaches the account", () => {
  beforeEach(async () => {
    await clearPendingWrites();
    createTimeBlockProposalMock.mockReset();
    createTimeBlockProposalMock.mockResolvedValue({
      provider: "supabase",
      proposal: { id: ACCOUNT_PROPOSAL_ID },
    });
    createSupabaseBrowserClientMock.mockReset();
  });

  // A failing case must not leave its broken storage to the next one.
  afterEach(() => vi.restoreAllMocks());

  it("acknowledges a successful direct creation once and leaves no duplicate for replay", async () => {
    const { ops } = makeSync({});
    await ops.persistCreatedLocalProposal({
      ...localDraftedProposal(),
      task_id: ACCOUNT_TASK_ID,
    });
    expect(createTimeBlockProposalMock).toHaveBeenCalledTimes(1);
    expect(await listPendingWrites()).toEqual([]);
  });

  it("hides and sends a paused account rejection only for its owner", async () => {
    const previous = getDeviceAccount();
    try {
      const owner = "11111111-1111-4111-8111-111111111111";
      setDeviceAccount(owner);
      const { ops } = makeSync({ paused: () => true });
      const row = {
        ...localDraftedProposal(),
        id: ACCOUNT_PROPOSAL_ID,
        status: "proposed" as const,
      };
      expect(await ops.persistRejectedLocalProposal(row)).toBe(true);
      const syncQueuedProposalReject = vi
        .fn()
        .mockResolvedValue({ provider: "supabase" });
      const replay = {
        syncWin: vi.fn(),
        syncReview: vi.fn(),
        syncQueuedProposalReject,
      };
      expect(await visibleProposalRows([row])).toEqual([]);
      await replayDurableWrites({ ...replay, canSend: () => false });
      setDeviceAccount("22222222-2222-4222-8222-222222222222");
      expect(await visibleProposalRows([row])).toEqual([row]);
      await replayDurableWrites(replay);
      expect(syncQueuedProposalReject).not.toHaveBeenCalled();
      setDeviceAccount(owner);
      await replayDurableWrites(replay);
      expect(syncQueuedProposalReject).toHaveBeenCalledExactlyOnceWith(
        ACCOUNT_PROPOSAL_ID,
        owner,
      );
      expect(await listPendingWrites()).toEqual([]);
    } finally {
      setDeviceAccount(previous);
    }
  });

  it("retains an offline proposal and uses its journal key after reopening", async () => {
    const { ops, markLocalOnly } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const proposal = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    await ops.persistCreatedLocalProposal(proposal);
    expect(markLocalOnly).toHaveBeenCalledWith(
      savedOnThisDeviceBanner("Your new proposal"),
    );
    const stored = await listPendingWrites();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      entity: "proposal_create",
      payload: {
        workflow_proposal_id: proposal.id,
        persisted_task_id: ACCOUNT_TASK_ID,
        proposed_start: proposal.proposed_start,
        proposed_end: proposal.proposed_end,
      },
    });
    const syncProposalCreate = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Reply lost"))
      .mockResolvedValue({
        provider: "supabase",
        persistedProposalId: ACCOUNT_PROPOSAL_ID,
      });
    const recordProposalCreateId = vi.fn();
    const reconnect = {
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalCreate,
      recordProposalCreateId,
    };
    await replayDurableWrites(reconnect);
    expect(await listPendingWrites()).toHaveLength(1);
    await replayDurableWrites(reconnect);
    expect(
      syncProposalCreate.mock.calls.map(([args]) => args.client_write_id),
    ).toEqual([stored[0].client_write_id, stored[0].client_write_id]);
    expect(recordProposalCreateId).toHaveBeenCalledWith(
      proposal.id,
      ACCOUNT_PROPOSAL_ID,
    );
    expect(await listPendingWrites()).toEqual([]);
  });

  it("only the delivering account can use a draft receipt after reopening offline", async () => {
    const previous = getDeviceAccount();
    const draft = {
      ...localDraftedProposal(),
      task_id: ACCOUNT_TASK_ID,
      id: `proposal-${ACCOUNT_PROPOSAL_ID}`,
    };
    try {
      setDeviceAccount("owner");
      await makeSync({}).ops.persistCreatedLocalProposal(draft);
      expect(await listPendingWrites()).toEqual([]);
      setDeviceAccount("other");
      const other = makeSync({ paused: () => true });
      await expect(other.ops.persistRejectedLocalProposal(draft)).resolves.toBe(
        false,
      );
      expect(await listPendingWrites()).toEqual([]);
      setDeviceAccount("owner");
      const reopened = makeSync({ paused: () => true });
      await expect(
        reopened.ops.persistRejectedLocalProposal(draft),
      ).resolves.toBe(true);
      expect(await listPendingWrites()).toMatchObject([
        {
          entity: "proposal_reject",
          owner_user_id: "owner",
          payload: { persisted_proposal_id: ACCOUNT_PROPOSAL_ID },
        },
      ]);
    } finally {
      setDeviceAccount(previous);
    }
  });

  it("replays an edit after a lost reply and retries a failed follow-up without changing the journal key", async () => {
    const { ops } = makeSync({});
    const p = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    createTimeBlockProposalMock.mockRejectedValueOnce(
      new TypeError("Lost reply"),
    );
    await ops.persistCreatedLocalProposal(p);
    const [original] = await listPendingWrites();
    const edited = { ...p, proposed_end: "2026-08-05T20:00:00.000Z" };
    await ops.persistEditedLocalProposal(edited);
    const syncProposalEdit = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ provider: "supabase" });
    const handlers = {
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalEdit,
      syncProposalCreate: vi.fn().mockResolvedValue({
        provider: "supabase",
        persistedProposalId: ACCOUNT_PROPOSAL_ID,
        proposedStart: p.proposed_start,
        proposedEnd: p.proposed_end,
      }),
    };
    await replayDurableWrites(handlers);
    expect(syncProposalEdit).toHaveBeenCalledWith({
      proposal_id: ACCOUNT_PROPOSAL_ID,
      proposed_start: edited.proposed_start,
      proposed_end: edited.proposed_end,
    });
    expect(await listPendingWrites()).toMatchObject([
      { client_write_id: original.client_write_id },
    ]);
    await replayDurableWrites(handlers);
    expect(syncProposalEdit).toHaveBeenCalledTimes(2);
    expect(await listPendingWrites()).toEqual([]);
  });

  it("never overwrites a duplicate proposal without an explicit change", async () => {
    const { ops } = makeSync({});
    const p = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    createSupabaseBrowserClientMock.mockReturnValue(null);
    await ops.persistCreatedLocalProposal(p);
    const syncProposalEdit = vi.fn();
    await replayDurableWrites({
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalEdit,
      syncProposalCreate: vi.fn().mockResolvedValue({
        provider: "supabase",
        persistedProposalId: ACCOUNT_PROPOSAL_ID,
        proposedStart: p.proposed_start,
        proposedEnd: "2026-08-05T21:00:00.000Z",
      }),
    });
    expect(syncProposalEdit).not.toHaveBeenCalled();
    expect(await listPendingWrites()).toEqual([]);
  });

  it("does not repeat an edit when the duplicate already has both times with different offsets", async () => {
    const { ops } = makeSync({});
    const p = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    createSupabaseBrowserClientMock.mockReturnValue(null);
    await ops.persistCreatedLocalProposal(p);
    await ops.persistEditedLocalProposal({
      ...p,
      proposed_end: "2026-08-05T20:00:00.000Z",
    });
    const syncProposalEdit = vi.fn();
    await replayDurableWrites({
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalEdit,
      syncProposalCreate: vi.fn().mockResolvedValue({
        provider: "supabase",
        persistedProposalId: ACCOUNT_PROPOSAL_ID,
        proposedStart: "2026-08-05T15:00:00-04:00",
        proposedEnd: "2026-08-05T16:00:00-04:00",
      }),
    });
    expect(syncProposalEdit).not.toHaveBeenCalled();
    expect(await listPendingWrites()).toEqual([]);
  });

  it("does not reopen a settled account proposal after a lost reply and edit", async () => {
    const { ops } = makeSync({});
    const p = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    createTimeBlockProposalMock.mockRejectedValueOnce(new Error("Lost reply"));
    await ops.persistCreatedLocalProposal(p);
    await ops.persistEditedLocalProposal({
      ...p,
      proposed_end: "2026-08-05T20:00:00.000Z",
    });
    const syncProposalEdit = vi
      .fn()
      .mockResolvedValue({ provider: "supabase" });
    const onProposalDecided = vi.fn();
    await replayDurableWrites({
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalEdit,
      onProposalDecided,
      syncProposalCreate: vi.fn().mockResolvedValue({
        provider: "supabase",
        persistedProposalId: ACCOUNT_PROPOSAL_ID,
        proposalStatus: "accepted",
        proposedStart: p.proposed_start,
        proposedEnd: p.proposed_end,
      }),
    });
    expect(syncProposalEdit).not.toHaveBeenCalled();
    expect(onProposalDecided).toHaveBeenCalledTimes(1);
    expect(await listPendingWrites()).toHaveLength(0);
  });

  it("notifies peers after committed proposal revisions without broadcasting the payload", async () => {
    const { ops } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const p = localDraftedProposal();
    await ops.persistCreatedLocalProposal(p);
    const postMessage = vi.fn();
    const original = Object.getOwnPropertyDescriptor(globalThis, "window");
    const target = original ? window : {};
    const channel = Object.getOwnPropertyDescriptor(target, "BroadcastChannel");
    try {
      if (!original)
        Object.defineProperty(globalThis, "window", {
          configurable: true,
          value: target,
        });
      Object.defineProperty(target, "BroadcastChannel", {
        configurable: true,
        value: class {
          postMessage = postMessage;
          close = vi.fn();
        },
      });
      await ops.persistEditedLocalProposal({
        ...p,
        proposed_end: "2026-08-05T20:00:00.000Z",
      });
      await ops.persistRejectedLocalProposal(p);
      await ops.persistRejectedLocalProposal(p);
      expect(postMessage.mock.calls).toEqual([[null], [null]]);
    } finally {
      if (channel) Object.defineProperty(target, "BroadcastChannel", channel);
      else Reflect.deleteProperty(target, "BroadcastChannel");
      if (!original) Reflect.deleteProperty(globalThis, "window");
    }
  });

  it("keeps rejection while the immediate proposal insert is held and delivers it on replay", async () => {
    const { ops } = makeSync({});
    const p = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    createTimeBlockProposalMock.mockImplementationOnce(async () => {
      await ops.persistRejectedLocalProposal(p);
      return { provider: "supabase", proposal: { id: ACCOUNT_PROPOSAL_ID } };
    });
    await ops.persistCreatedLocalProposal(p);
    expect(await listPendingWrites()).toHaveLength(1);
    const [pending] = await listPendingWrites();
    const peer = { client_write_id: "other", status: "proposed" };
    expect(
      await visibleProposalRows([
        { client_write_id: pending!.client_write_id, status: "proposed" },
        peer,
      ]),
    ).toEqual([peer]);
    const syncProposalReject = vi
      .fn()
      .mockResolvedValue({ provider: "supabase" });
    const handlers = {
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalReject,
      syncProposalCreate: vi.fn().mockResolvedValue({
        provider: "supabase",
        persistedProposalId: ACCOUNT_PROPOSAL_ID,
      }),
    };
    await replayDurableWrites(handlers);
    expect(syncProposalReject).toHaveBeenCalledWith(ACCOUNT_PROPOSAL_ID);
    expect(await listPendingWrites()).toEqual([]);
  });

  it("retires a rejection when the proposal was already accepted and reports it once", async () => {
    const { ops } = makeSync({});
    const p = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    createTimeBlockProposalMock.mockImplementationOnce(async () => {
      await ops.persistRejectedLocalProposal(p);
      return { provider: "supabase", proposal: { id: ACCOUNT_PROPOSAL_ID } };
    });
    await ops.persistCreatedLocalProposal(p);
    expect(await listPendingWrites()).toHaveLength(1);
    const handlers = {
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      onProposalDecided: vi.fn(),
      syncProposalReject: vi.fn(),
      syncProposalCreate: vi.fn().mockResolvedValue({
        provider: "supabase",
        persistedProposalId: ACCOUNT_PROPOSAL_ID,
        proposalStatus: "accepted",
      }),
    };
    await replayDurableWrites(handlers);
    expect(await listPendingWrites()).toEqual([]);
    await replayDurableWrites(handlers);
    expect(handlers.onProposalDecided).toHaveBeenCalledTimes(1);
    expect(handlers.syncProposalReject).not.toHaveBeenCalled();
  });
  it("updates only the journal key created in this tab when another tab reused both local ids", async () => {
    const first = makeSync({}),
      second = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const p = localDraftedProposal();
    await first.ops.persistCreatedLocalProposal(p);
    await second.ops.persistCreatedLocalProposal(p);
    const later = "2026-08-05T21:00:00.000Z";
    await second.ops.persistEditedLocalProposal({ ...p, proposed_end: later });
    expect(
      (await listPendingWrites()).map((row) => row.payload.proposed_end),
    ).toEqual([p.proposed_end, later]);
    await second.ops.persistRejectedLocalProposal(p);
    expect(await listPendingWrites()).toMatchObject([
      { payload: { proposed_end: p.proposed_end } },
    ]);
  });

  it("keeps the proposal's own key through a reducer edit and a new writer after reload", async () => {
    const { ops } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const initial = {
      executionSessions: [],
      calendarBlocks: [],
      tasks: [
        {
          id: ACCOUNT_TASK_ID,
          user_id: "user",
          area_id: "area",
          title: "Review notes",
          status: "active",
          first_tiny_step: "Open notes",
        },
      ],
      timeBlockProposals: [],
      reviewLog: [],
    } as unknown as WorkflowState;
    const drafted = createLocalProposalFromTask(
      initial,
      ACCOUNT_TASK_ID,
      localDraftedProposal(),
    );
    const p = drafted.timeBlockProposals[0];
    await ops.persistCreatedLocalProposal(p);
    const [entry] = await listPendingWrites();
    expect(p.id).toBe("proposal-" + entry.client_write_id);
    const later = "2026-08-05T20:00:00.000Z";
    const edited = updateProposal(drafted, p.id, {
      proposed_start: p.proposed_start,
      proposed_end: later,
      rationale: p.rationale,
    });
    await makeSync({}).ops.persistEditedLocalProposal(
      edited.timeBlockProposals[0],
    );
    expect(await listPendingWrites()).toMatchObject([
      {
        client_write_id: entry.client_write_id,
        payload: { proposed_end: later },
      },
    ]);
  });

  it("does not claim a proposal edit or rejection is saved with unavailable storage or no matching write", async () => {
    const { ops, markLocalOnly, markDeviceStorageBlocked } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const p = localDraftedProposal();
    // Nobody here knows what became of this one. An older draft is different:
    // it was never queued, so its move is stored (see below).
    const retired = { ...p, id: `proposal-${ACCOUNT_PROPOSAL_ID}` };
    await ops.persistEditedLocalProposal(retired);
    await ops.persistRejectedLocalProposal(retired);
    expect(await listPendingWrites()).toEqual([]);
    expect(markLocalOnly.mock.calls.flat().join(" ")).not.toContain(
      "saved on this device",
    );
    await ops.persistCreatedLocalProposal(p);
    markLocalOnly.mockClear();
    const descriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "indexedDB",
    )!;
    try {
      Object.defineProperty(globalThis, "indexedDB", {
        configurable: true,
        value: undefined,
      });
      await ops.persistEditedLocalProposal(p);
      await ops.persistRejectedLocalProposal(p);
      expect(markLocalOnly).not.toHaveBeenCalled();
      expect(markDeviceStorageBlocked).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(globalThis, "indexedDB", descriptor);
    }
  });

  it("edits a triage proposal before delivery and rejects it during the held accept", async () => {
    const { ops } = makeSync({});
    const key = crypto.randomUUID();
    const p = { ...localDraftedProposal(), id: "proposal-" + key };
    type Accept = Parameters<typeof ops.persistAcceptedTaskDraft>;
    await ops.persistAcceptedTaskDraft(
      {
        id: "draft",
        capture_item_id: "capture",
        area_id: "area",
        title: "Review notes",
        person_mentions: [],
      } as unknown as Accept[0],
      { id: p.task_id } as Accept[1],
      p,
      "active",
    );
    expect(await listPendingWrites()).toMatchObject([
      { entity: "task_draft_accept", client_write_id: key },
    ]);
    const later = "2026-08-05T21:00:00.000Z";
    await ops.persistEditedLocalProposal({ ...p, proposed_end: later });
    const syncProposalReject = vi
      .fn()
      .mockResolvedValue({ provider: "supabase" });
    let held = true;
    const syncTaskDraftAccept = vi.fn(async () => {
      if (held) {
        held = false;
        await ops.persistRejectedLocalProposal(p);
      }
      return {
        provider: "supabase" as const,
        persistedTaskId: ACCOUNT_TASK_ID,
        persistedProposalId: ACCOUNT_PROPOSAL_ID,
        proposedStart: p.proposed_start,
        proposedEnd: later,
      };
    });
    const handlers = {
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncTaskDraftAccept,
      syncProposalReject,
      resolveTaskDraftAcceptIds: () => ({
        persistedAreaId: "area",
        persistedCaptureId: null,
      }),
    };
    await replayDurableWrites(handlers);
    expect(syncTaskDraftAccept).toHaveBeenCalledWith(
      expect.objectContaining({
        proposal: expect.objectContaining({ proposed_end: later }),
      }),
    );
    expect(await listPendingWrites()).toHaveLength(1);
    await replayDurableWrites(handlers);
    expect(syncProposalReject).toHaveBeenCalledWith(ACCOUNT_PROPOSAL_ID);
    expect(await listPendingWrites()).toEqual([]);
  });

  it("does not mark a proposal as sent while its task is unresolved", async () => {
    const { ops } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const p = localDraftedProposal();
    await ops.persistCreatedLocalProposal(p);
    const handlers = {
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalCreate: vi.fn(),
    };
    await replayDurableWrites(handlers);
    await ops.persistRejectedLocalProposal(p);
    expect(handlers.syncProposalCreate).not.toHaveBeenCalled();
    expect(await listPendingWrites()).toEqual([]);
  });

  it("does not publish a stale alias when rejection arrives during a held replay", async () => {
    const { ops } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const p = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    await ops.persistCreatedLocalProposal(p);
    const syncProposalReject = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ provider: "supabase" });
    const handlers = {
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalReject,
      recordProposalCreateId: vi.fn(),
      syncProposalCreate: vi
        .fn()
        .mockImplementationOnce(async () => {
          await ops.persistRejectedLocalProposal(p);
          return {
            provider: "supabase",
            persistedProposalId: ACCOUNT_PROPOSAL_ID,
          };
        })
        .mockResolvedValue({
          provider: "supabase",
          persistedProposalId: ACCOUNT_PROPOSAL_ID,
        }),
    };
    await replayDurableWrites(handlers);
    expect(handlers.recordProposalCreateId).not.toHaveBeenCalled();
    expect(await listPendingWrites()).toHaveLength(1);
    await replayDurableWrites(handlers);
    expect(await listPendingWrites()).toHaveLength(1);
    await replayDurableWrites(handlers);
    expect(syncProposalReject).toHaveBeenCalledTimes(2);
    expect(await listPendingWrites()).toEqual([]);
  });

  it("leaves a later rejection pending when the follow-up edit is held", async () => {
    const { ops } = makeSync({});
    const p = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    createTimeBlockProposalMock.mockRejectedValueOnce(new Error("Lost reply"));
    await ops.persistCreatedLocalProposal(p);
    await ops.persistEditedLocalProposal({
      ...p,
      proposed_end: "2026-08-05T20:00:00.000Z",
    });
    const handlers = {
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      recordProposalCreateId: vi.fn(),
      syncProposalCreate: vi.fn().mockResolvedValue({
        provider: "supabase",
        persistedProposalId: ACCOUNT_PROPOSAL_ID,
        proposedStart: p.proposed_start,
        proposedEnd: p.proposed_end,
      }),
      syncProposalEdit: async () => {
        await ops.persistRejectedLocalProposal(p);
        return { provider: "supabase" as const };
      },
      syncProposalReject: vi.fn().mockResolvedValue({ provider: "supabase" }),
    };
    await replayDurableWrites(handlers);
    expect(handlers.recordProposalCreateId).not.toHaveBeenCalled();
    expect(await listPendingWrites()).toHaveLength(1);
    await replayDurableWrites(handlers);
    expect(handlers.syncProposalReject).toHaveBeenCalledWith(
      ACCOUNT_PROPOSAL_ID,
    );
    expect(await listPendingWrites()).toEqual([]);
  });

  it("sends only the task after rejecting an unsent triage proposal", async () => {
    const { ops } = makeSync({});
    const key = crypto.randomUUID();
    const p = { ...localDraftedProposal(), id: "proposal-" + key };
    await enqueuePendingWrite({
      entity: "task_draft_accept",
      clientWriteId: key,
      payload: {
        workflow_task_id: p.task_id,
        workflow_proposal_id: p.id,
        persisted_area_id: "area",
        proposed_start: p.proposed_start,
        proposed_end: p.proposed_end,
        task_status: "active",
      },
    });
    await ops.persistRejectedLocalProposal(p);
    const syncTaskDraftAccept = vi.fn().mockResolvedValue({
      provider: "supabase",
      persistedTaskId: ACCOUNT_TASK_ID,
      persistedProposalId: null,
    });
    await replayDurableWrites({
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncTaskDraftAccept,
    });
    expect(syncTaskDraftAccept).toHaveBeenCalledWith(
      expect.objectContaining({ proposal: null }),
    );
    expect(await listPendingWrites()).toEqual([]);
  });

  it("rejects the account's proposal when an earlier send of the accept had landed", async () => {
    const { ops } = makeSync({});
    const key = crypto.randomUUID();
    const p = { ...localDraftedProposal(), id: "proposal-" + key };
    // A tab with the version before this one sent it without marking the row,
    // so the rejection takes the time out of the accept that goes again.
    await enqueuePendingWrite({
      entity: "task_draft_accept",
      clientWriteId: key,
      payload: {
        workflow_task_id: p.task_id,
        workflow_proposal_id: p.id,
        persisted_area_id: "area",
        proposed_start: p.proposed_start,
        proposed_end: p.proposed_end,
        task_status: "active",
      },
    });
    await ops.persistRejectedLocalProposal(p);
    const syncProposalReject = vi
      .fn()
      .mockResolvedValue({ provider: "supabase" });
    const findAcceptedProposalId = vi
      .fn()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValue(ACCOUNT_PROPOSAL_ID);
    const replay = () =>
      replayDurableWrites({
        syncWin: vi.fn(),
        syncReview: vi.fn(),
        // Without a time to add, the account does not name the proposal.
        syncTaskDraftAccept: async () => ({
          provider: "supabase",
          deduplicated: true,
          persistedTaskId: ACCOUNT_TASK_ID,
          persistedProposalId: null,
        }),
        findAcceptedProposalId,
        syncProposalReject,
      });
    await replay();
    expect(await listPendingWrites()).toHaveLength(1);
    await replay();
    expect(findAcceptedProposalId).toHaveBeenCalledWith(key);
    expect(syncProposalReject).toHaveBeenCalledExactlyOnceWith(
      ACCOUNT_PROPOSAL_ID,
    );
    expect(await listPendingWrites()).toEqual([]);
  });

  it("does not send a stale creation after an earlier send let the user edit or reject it", async () => {
    const { ops } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const p = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    const edit = { ...p, id: "later-edit" };
    const reject = { ...p, id: "later-reject" };
    for (const item of [p, edit, reject])
      await ops.persistCreatedLocalProposal(item);
    const queued = await listPendingWrites();
    const changed = {
      ...edit,
      proposed_start: "2026-08-05T21:00:00.000Z",
      proposed_end: "2026-08-05T21:45:00.000Z",
    };
    const sent: string[] = [];
    const syncProposalCreate = vi.fn(
      async (args: {
        client_write_id: string;
        proposed_start: string;
        proposed_end: string;
      }) => {
        sent.push(args.client_write_id + " " + args.proposed_start);
        if (sent.length === 1) {
          await ops.persistEditedLocalProposal(changed);
          await ops.persistRejectedLocalProposal(reject);
        }
        return {
          provider: "supabase" as const,
          persistedProposalId: args.client_write_id,
          proposedStart: args.proposed_start,
          proposedEnd: args.proposed_end,
        };
      },
    );
    const handlers = {
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalCreate,
    };
    await replayDurableWrites(handlers);
    await replayDurableWrites(handlers);
    expect(sent).toEqual([
      queued[0].client_write_id + " " + p.proposed_start,
      queued[1].client_write_id + " " + changed.proposed_start,
    ]);
    expect(await listPendingWrites()).toEqual([]);
  });

  it("rejecting an unsent proposal prevents creation on reconnect", async () => {
    const { ops } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const p = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    await ops.persistCreatedLocalProposal(p);
    expect(await listPendingWrites()).toHaveLength(1);
    await ops.persistRejectedLocalProposal(p);
    const syncProposalCreate = vi.fn();
    await replayDurableWrites({
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalCreate,
    });
    expect(syncProposalCreate).not.toHaveBeenCalled();
    expect(await listPendingWrites()).toEqual([]);
  });

  it("rewrites only the owner's queued proposal with the same key and sequence", async () => {
    const { ops } = makeSync({});
    const previous = getDeviceAccount();
    try {
      createSupabaseBrowserClientMock.mockReturnValue(null);
      const p = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
      setDeviceAccount("owner-a");
      await ops.persistCreatedLocalProposal(p);
      const [initial] = await listPendingWrites();
      setDeviceAccount("owner-b");
      await ops.persistRejectedLocalProposal(p);
      expect(await listPendingWrites()).toEqual([initial]);
      setDeviceAccount("owner-a");
      const edit = {
        ...p,
        proposed_start: "2026-08-05T20:00:00.000Z",
        proposed_end: "2026-08-05T20:45:00.000Z",
      };
      await ops.persistEditedLocalProposal(edit);
      expect(await listPendingWrites()).toMatchObject([
        {
          seq: initial.seq,
          client_write_id: initial.client_write_id,
          owner_user_id: "owner-a",
          payload: {
            proposed_start: edit.proposed_start,
            proposed_end: edit.proposed_end,
          },
        },
      ]);
    } finally {
      setDeviceAccount(previous);
    }
  });

  const moved = (p: Phase2TimeBlockProposal, hour: string) => ({
    ...p,
    proposed_start: `2026-08-05T${hour}:00:00.000Z`,
    proposed_end: `2026-08-05T${hour}:45:00.000Z`,
  });
  const failStorage = () =>
    vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });

  it.each(["working", "failing at the first move"] as const)(
    "stores the move of an older draft once, also after a reload (storage %s)",
    async (storage) => {
      createSupabaseBrowserClientMock.mockReturnValue(null);
      const draft = localDraftedProposal();
      const { ops, markDeviceStorageBlocked } = makeSync({});
      const first = moved(draft, "20");
      if (storage === "failing at the first move") {
        const open = failStorage();
        expect(
          await ops.persistEditedLocalProposal(first, draft.proposed_start),
        ).toBe(false);
        expect(markDeviceStorageBlocked).toHaveBeenCalled();
        open.mockRestore();
      }
      expect(
        await ops.persistEditedLocalProposal(first, draft.proposed_start),
      ).toBe(true);
      const [stored] = await listPendingWrites();
      // A new writer knows nothing of the key. Only the journal row does.
      const reloaded = makeSync({});
      createSupabaseBrowserClientMock.mockReturnValue(null);
      const second = moved(draft, "21");
      expect(
        await reloaded.ops.persistEditedLocalProposal(
          second,
          first.proposed_start,
        ),
      ).toBe(true);
      expect(await listPendingWrites()).toMatchObject([
        {
          entity: "proposal_create",
          client_write_id: stored.client_write_id,
          payload: {
            workflow_proposal_id: draft.id,
            proposed_start: second.proposed_start,
            proposed_end: second.proposed_end,
            proposal_change: "edit",
            drafted_start: draft.proposed_start,
          },
        },
      ]);
      const dropped = makeSync({});
      createSupabaseBrowserClientMock.mockReturnValue(null);
      expect(await dropped.ops.persistRejectedLocalProposal(second)).toBe(
        "dropped",
      );
      expect(await listPendingWrites()).toEqual([]);
    },
  );

  it("stores the move of a draft the device refused, under its own key", async () => {
    const draft = {
      ...localDraftedProposal(),
      id: `proposal-${ACCOUNT_PROPOSAL_ID}`,
    };
    const proposalSaves = createProposalSaveState();
    const { ops } = makeSync({ proposalSaves });
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const open = failStorage();
    await ops.persistCreatedLocalProposal(draft);
    open.mockRestore();
    for (const hour of ["20", "21"])
      expect(await ops.persistEditedLocalProposal(moved(draft, hour))).toBe(
        true,
      );
    const queued = await listPendingWrites();
    expect(queued).toMatchObject([
      {
        client_write_id: ACCOUNT_PROPOSAL_ID,
        payload: { proposed_start: moved(draft, "21").proposed_start },
      },
    ]);
    // It was never sent, so a drop has nothing to tell the account.
    expect(queued[0]).not.toHaveProperty("proposal_attempted");
    expect(proposalSaves.unstoredProposals.size).toBe(0);
  });

  it("moves the account row when the refused draft was sent and its reply lost", async () => {
    const draft = {
      ...localDraftedProposal(),
      id: `proposal-${ACCOUNT_PROPOSAL_ID}`,
      task_id: ACCOUNT_TASK_ID,
    };
    const { ops } = makeSync({});
    const open = failStorage();
    createTimeBlockProposalMock.mockImplementationOnce(
      async (_client, _input, onInsertStart) => {
        onInsertStart();
        throw new TypeError("Lost reply");
      },
    );
    await expect(ops.persistCreatedLocalProposal(draft)).rejects.toThrow();
    open.mockRestore();
    const later = moved(draft, "20");
    expect(await ops.persistEditedLocalProposal(later)).toBe(true);
    expect(await listPendingWrites()).toMatchObject([
      { client_write_id: ACCOUNT_PROPOSAL_ID, proposal_attempted: true },
    ]);
    const syncProposalEdit = vi
      .fn()
      .mockResolvedValue({ provider: "supabase" });
    await replayDurableWrites({
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalEdit,
      // The account answers the same key with the row it already holds.
      syncProposalCreate: async ({ client_write_id }) => ({
        provider: "supabase",
        persistedProposalId: client_write_id,
        proposedStart: draft.proposed_start,
        proposedEnd: draft.proposed_end,
        proposalStatus: "proposed",
      }),
    });
    expect(syncProposalEdit).toHaveBeenCalledExactlyOnceWith({
      proposal_id: ACCOUNT_PROPOSAL_ID,
      proposed_start: later.proposed_start,
      proposed_end: later.proposed_end,
    });
    expect(await listPendingWrites()).toEqual([]);
  });

  describe("an older draft that the account may already hold", () => {
    const owner = "11111111-1111-4111-8111-111111111111";
    const found = "66666666-6666-4666-8666-666666666666";
    const area = "77777777-7777-4777-8777-777777777777";
    const at = "2026-08-05T10:00:00.000Z";
    type Row = Record<string, unknown>;
    interface Query {
      select(): Query;
      eq(column: string, value: unknown): Query;
      in(column: string, values: unknown[]): Query;
      gte(): Query;
      limit(): Query;
      insert(row: Row): Query;
      maybeSingle(): Promise<{ data: Row | null; error: null }>;
      single(): Promise<{ data: Row | null; error: null }>;
    }

    /** The account, answering through the real creation code. */
    function accountWith(
      draft: Phase2TimeBlockProposal,
      history: "sent without a key" | "never sent",
    ) {
      const proposals: Row[] = [];
      if (history === "sent without a key")
        proposals.push({
          id: found,
          user_id: owner,
          area_id: area,
          task_id: ACCOUNT_TASK_ID,
          proposed_start: draft.proposed_start,
          proposed_end: draft.proposed_end,
          rationale_json: { note: "" },
          conflict_flag: false,
          conflict_details_json: null,
          status: "proposed",
          created_at: at,
        });
      const tables: Record<string, Row[]> = {
        time_block_proposals: proposals,
        calendar_blocks: [],
        tasks: [
          {
            id: ACCOUNT_TASK_ID,
            user_id: owner,
            area_id: area,
            project_id: null,
            source_capture_item_id: null,
            title: "Synthetic task",
            description: null,
            status: "active",
            priority_score: null,
            priority_confidence: null,
            task_type: null,
            energy_type: null,
            estimated_minutes_low: null,
            estimated_minutes_high: null,
            due_at: null,
            definition_of_done: null,
            first_tiny_step: null,
            created_at: at,
            updated_at: at,
          },
        ],
      };
      const from = (table: string): Query => {
        let rows = tables[table] ?? [];
        const answer = async () => ({ data: rows[0] ?? null, error: null });
        const query: Query = {
          select: () => query,
          eq(column, value) {
            rows = rows.filter((row) => row[column] === value);
            return query;
          },
          in(column, values) {
            rows = rows.filter((row) => values.includes(row[column]));
            return query;
          },
          gte: () => query,
          limit: () => query,
          insert(row) {
            rows = [{ ...row, created_at: at }];
            tables[table]?.push(rows[0]);
            return query;
          },
          maybeSingle: answer,
          single: answer,
        };
        return query;
      };
      const recordProposalCreateId = vi.fn();
      const onProposalDecided = vi.fn();
      /** Runs after a move landed in the account, before its answer. */
      const landed = { run: async () => {} };
      const replay = async () => {
        const { createTimeBlockProposal } =
          await import("../data/workflow/calendar");
        await replayDurableWrites({
          syncWin: vi.fn(),
          syncReview: vi.fn(),
          recordProposalCreateId,
          onProposalDecided,
          syncProposalEdit: async ({ proposal_id, ...time }) => {
            Object.assign(
              proposals.find((row) => row.id === proposal_id)!,
              time,
            );
            await landed.run();
            return { provider: "supabase" };
          },
          syncProposalCreate: async (args) => {
            const { proposal, provider } = await createTimeBlockProposal(
              {
                auth: {
                  getUser: async () => ({
                    data: { user: { id: owner } },
                    error: null,
                  }),
                },
                from,
              } as never,
              args,
            );
            return {
              provider,
              persistedProposalId: proposal.id,
              proposedStart: proposal.proposed_start,
              proposedEnd: proposal.proposed_end,
              proposalStatus: proposal.status,
            };
          },
        });
      };
      return {
        proposals,
        replay,
        landed,
        recordProposalCreateId,
        onProposalDecided,
      };
    }
    const older = () => ({
      ...localDraftedProposal(),
      task_id: ACCOUNT_TASK_ID,
    });
    const at20 = (p: Phase2TimeBlockProposal) => moved(p, "20");

    it.each(["sent without a key", "never sent"] as const)(
      "keeps one open time after a move (%s)",
      async (history) => {
        const draft = older();
        const account = accountWith(draft, history);
        const { ops } = makeSync({ paused: () => true });
        await ops.persistEditedLocalProposal(at20(draft), draft.proposed_start);
        await account.replay();
        expect(await listPendingWrites()).toEqual([]);
        expect(account.proposals).toMatchObject([
          {
            proposed_start: at20(draft).proposed_start,
            proposed_end: at20(draft).proposed_end,
          },
        ]);
        expect(account.recordProposalCreateId).toHaveBeenCalledExactlyOnceWith(
          draft.id,
          account.proposals[0].id,
        );
      },
    );

    it.each(["its answer is lost", "another move follows at once"] as const)(
      "keeps one open time when the move lands but %s",
      async (trouble) => {
        const draft = older();
        const account = accountWith(draft, "sent without a key");
        const { ops } = makeSync({ paused: () => true });
        let last = at20(draft);
        await ops.persistEditedLocalProposal(last, draft.proposed_start);
        account.landed.run = async () => {
          account.landed.run = async () => {};
          if (trouble === "its answer is lost")
            throw new TypeError("Lost reply");
          const before = last;
          last = moved(draft, "21");
          await ops.persistEditedLocalProposal(last, before.proposed_start);
        };
        await account.replay();
        expect(await listPendingWrites()).toHaveLength(1);
        await account.replay();
        expect(await listPendingWrites()).toEqual([]);
        expect(account.proposals).toMatchObject([
          { id: found, proposed_start: last.proposed_start },
        ]);
      },
    );

    it("keeps one open time after two quick moves", async () => {
      const draft = older();
      const account = accountWith(draft, "sent without a key");
      const { ops } = makeSync({ paused: () => true });
      const last = moved(draft, "21");
      await Promise.all([
        ops.persistEditedLocalProposal(at20(draft), draft.proposed_start),
        ops.persistEditedLocalProposal(last, at20(draft).proposed_start),
      ]);
      await account.replay();
      expect(await listPendingWrites()).toEqual([]);
      expect(account.proposals).toMatchObject([
        { id: found, proposed_start: last.proposed_start },
      ]);
    });

    it("makes no new time when the moved row was dropped before the retry", async () => {
      const draft = older();
      const account = accountWith(draft, "sent without a key");
      const { ops } = makeSync({ paused: () => true });
      await ops.persistEditedLocalProposal(at20(draft), draft.proposed_start);
      account.landed.run = async () => {
        throw new TypeError("Lost reply");
      };
      await account.replay();
      account.proposals[0].status = "rejected";
      await account.replay();
      expect(await listPendingWrites()).toEqual([]);
      expect(account.proposals).toMatchObject([
        { id: found, status: "rejected" },
      ]);
      expect(account.onProposalDecided).toHaveBeenCalledOnce();
    });
  });

  it("drops an older draft that has no key, also while sending is allowed", async () => {
    const { ops, markLocalOnly } = makeSync({});
    // The version before this one kept such drafts in the tab only.
    await expect(
      ops.persistRejectedLocalProposal(localDraftedProposal()),
    ).resolves.toBe("dropped");
    expect(markLocalOnly).toHaveBeenCalledWith(
      "The draft was dropped in this tab.",
    );
  });

  it("uses the same legacy key across writers and removes only its own creation", async () => {
    const proposalSaves = createProposalSaveState();
    const draft = localDraftedProposal();
    const first = makeSync({ proposalSaves });
    createSupabaseBrowserClientMock.mockReturnValue(null);
    await first.ops.persistCreatedLocalProposal(draft);
    const [queued] = await listPendingWrites();
    expect(queued.client_write_id).toBe(
      proposalSaves.legacyProposalKeys.get(draft.id),
    );
    const next = makeSync({ proposalSaves });
    await expect(next.ops.persistRejectedLocalProposal(draft)).resolves.toBe(
      "dropped",
    );
    expect(await listPendingWrites()).toEqual([]);
  });

  it("drops a new draft the device refused to store after a new writer takes over", async () => {
    const proposalSaves = createProposalSaveState();
    const { ops } = makeSync({ proposalSaves });
    const open = vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
    try {
      const draft = localDraftedProposal();
      await ops.persistCreatedLocalProposal(draft);
      const next = makeSync({ proposalSaves });
      await expect(next.ops.persistRejectedLocalProposal(draft)).resolves.toBe(
        "dropped",
      );
      expect(proposalSaves.unstoredProposals.has(draft.id)).toBe(false);
    } finally {
      open.mockRestore();
    }
  });

  it.each(["edit", "reject"] as const)(
    "sends an %s made while the first save is on its way",
    async (action) => {
      const { ops, persistedTaskIdByLocalIdRef, replayJournaledWrites } =
        makeSync({});
      persistedTaskIdByLocalIdRef.current.set(LOCAL_TASK_ID, ACCOUNT_TASK_ID);
      let answer!: () => void;
      createTimeBlockProposalMock.mockReturnValue(
        new Promise((resolve) => {
          answer = () =>
            resolve({
              provider: "supabase",
              proposal: { ...localDraftedProposal(), id: ACCOUNT_PROPOSAL_ID },
            });
        }),
      );
      const draft = localDraftedProposal();
      const later = { ...draft, proposed_end: "2026-08-05T20:15:00.000Z" };
      const edit = vi.fn().mockResolvedValue({ provider: "supabase" });
      const reject = vi.fn().mockResolvedValue({ provider: "supabase" });
      // Keep the real replay behind the original reply. The revision must
      // still be queued then and delivery must start without a manual retry.
      const creating = ops.persistCreatedLocalProposal(draft);
      replayJournaledWrites.mockImplementationOnce(async () => {
        await creating;
        await replayDurableWrites({
          syncWin: vi.fn(),
          syncReview: vi.fn(),
          syncProposalCreate: async () => ({
            provider: "supabase",
            persistedProposalId: ACCOUNT_PROPOSAL_ID,
            proposedStart: draft.proposed_start,
            proposedEnd: draft.proposed_end,
          }),
          syncProposalEdit: edit,
          syncProposalReject: reject,
        });
      });
      await vi.waitFor(() =>
        expect(createTimeBlockProposalMock).toHaveBeenCalled(),
      );
      if (action === "reject") await ops.persistRejectedLocalProposal(draft);
      else await ops.persistEditedLocalProposal(later);
      await vi.waitFor(() => expect(replayJournaledWrites).toHaveBeenCalled());
      expect(await listPendingWrites("proposal_create")).toMatchObject([
        { payload: { proposal_change: action } },
      ]);
      answer();
      await creating;
      await replayJournaledWrites.mock.results[0].value;
      if (action === "reject") {
        expect(reject).toHaveBeenCalledExactlyOnceWith(ACCOUNT_PROPOSAL_ID);
        expect(edit).not.toHaveBeenCalled();
      } else {
        expect(edit).toHaveBeenCalledExactlyOnceWith({
          proposal_id: ACCOUNT_PROPOSAL_ID,
          proposed_start: later.proposed_start,
          proposed_end: later.proposed_end,
        });
        expect(reject).not.toHaveBeenCalled();
      }
      expect(await listPendingWrites()).toEqual([]);
    },
  );

  it("reports a failed refresh separately after a journalled move lands", async () => {
    const { ops, syncPersistedWorkflowRows, markPersistedLoadFailure } =
      makeSync({});
    const error = new Error("Read unavailable");
    syncPersistedWorkflowRows.mockRejectedValueOnce(error);
    direct.journal.mockResolvedValueOnce({ client_write_id: "delivered" });
    try {
      const moved = { ...localDraftedProposal(), id: ACCOUNT_PROPOSAL_ID };
      await expect(ops.persistEditedLocalProposal(moved)).resolves.toBe(true);
      expect(direct.journal).toHaveBeenCalledExactlyOnceWith({
        workflowProposalId: moved.id,
        persistedProposalId: moved.id,
        proposedStart: moved.proposed_start,
        proposedEnd: moved.proposed_end,
      });
      expect(markPersistedLoadFailure).toHaveBeenCalledWith(error);
    } finally {
      direct.journal.mockClear();
    }
  });

  it("keeps a change on the device while sending is paused", async () => {
    let paused = false;
    const { ops, replayJournaledWrites } = makeSync({ paused: () => paused });
    const draft = localDraftedProposal();
    await ops.persistCreatedLocalProposal(draft);
    replayJournaledWrites.mockClear();
    paused = true;
    const later = { ...draft, proposed_end: "2026-08-05T20:15:00.000Z" };
    await expect(ops.persistEditedLocalProposal(later)).resolves.toBe(true);
    expect(await listPendingWrites("proposal_create")).toMatchObject([
      {
        payload: { proposal_change: "edit", proposed_end: later.proposed_end },
      },
    ]);
    expect(replayJournaledWrites).not.toHaveBeenCalled();
  });

  it("allows Drop after a blocked journal and a failed task read before insert", async () => {
    const { ops } = makeSync({});
    const draft = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    const { createTimeBlockProposal } =
      await import("../data/workflow/calendar");
    createTimeBlockProposalMock.mockImplementationOnce(createTimeBlockProposal);
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
      single: vi.fn().mockRejectedValue(new Error("Task read failed")),
      insert: vi.fn(),
    };
    createSupabaseBrowserClientMock.mockReturnValue({
      auth: {
        getUser: async () => ({ data: { user: { id: "owner" } }, error: null }),
      },
      from: () => query,
    });
    const open = vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    });
    try {
      await expect(ops.persistCreatedLocalProposal(draft)).rejects.toThrow(
        "Task read failed",
      );
      expect(query.single).toHaveBeenCalledOnce();
      expect(query.insert).not.toHaveBeenCalled();
      await expect(ops.persistRejectedLocalProposal(draft)).resolves.toBe(
        "dropped",
      );
    } finally {
      open.mockRestore();
    }
  });

  it("sends directly when storage fails with an account task", async () => {
    const { ops, markDeviceStorageBlocked } = makeSync({});
    const descriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "indexedDB",
    )!;
    try {
      Object.defineProperty(globalThis, "indexedDB", {
        configurable: true,
        value: undefined,
      });
      await ops.persistCreatedLocalProposal({
        ...localDraftedProposal(),
        task_id: ACCOUNT_TASK_ID,
      });
      expect(markDeviceStorageBlocked).toHaveBeenCalled();
      expect(createTimeBlockProposalMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          task_id: ACCOUNT_TASK_ID,
          client_write_id: expect.any(String),
        }),
        expect.any(Function),
      );
    } finally {
      Object.defineProperty(globalThis, "indexedDB", descriptor);
    }
  });

  it("retires an offline creation when its task was dropped and reports why", async () => {
    const { ops } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    await ops.persistCreatedLocalProposal(localDraftedProposal());
    const notice = vi.fn();
    const syncProposalCreate = vi.fn();
    await replayDurableWrites({
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalCreate,
      isProposalTaskDropped: (id) => id === LOCAL_TASK_ID,
      onProposalSkipped: notice,
    });
    expect(notice).toHaveBeenCalledOnce();
    expect(notice).toHaveBeenCalledWith({
      reason: "dropped",
      taskId: LOCAL_TASK_ID,
      accountTaskId: null,
      proposalId: "proposal-3",
    });
    expect(syncProposalCreate).not.toHaveBeenCalled();
    expect(await listPendingWrites()).toEqual([]);
  });

  it("keeps the same key when an immediate insert loses its reply", async () => {
    const { ops, markLocalOnly } = makeSync({});
    createTimeBlockProposalMock.mockRejectedValueOnce(
      new TypeError("Reply lost"),
    );
    await ops.persistCreatedLocalProposal({
      ...localDraftedProposal(),
      task_id: ACCOUNT_TASK_ID,
    });
    const [row] = await listPendingWrites();
    expect(row).toBeDefined();
    expect(createTimeBlockProposalMock.mock.calls[0][1].client_write_id).toBe(
      row.client_write_id,
    );
    expect(markLocalOnly).toHaveBeenCalledWith(
      savedOnThisDeviceBanner("Your new proposal"),
    );
  });

  it("holds an hour picked for a task until its earlier drafted time is sent", async () => {
    const { ops } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const draft = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    await ops.persistCreatedLocalProposal(draft);
    // Another idea for the same task: the person puts it straight on an hour.
    await ops.persistPlannedTask(
      ACCOUNT_TASK_ID,
      { ...draft, id: "proposal-4", proposed_start: "2026-08-05T09:00:00Z" },
      { id: "block-1" } as Parameters<typeof ops.persistPlannedTask>[2],
    );
    const sent: string[] = [];
    let online = false;
    const handlers = {
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalCreate: vi.fn(async () => {
        if (!online) throw new TypeError("Offline");
        sent.push("draft");
        return {
          provider: "supabase" as const,
          persistedProposalId: ACCOUNT_PROPOSAL_ID,
        };
      }),
      syncPlanPlacement: vi.fn(async () => {
        sent.push("placement");
        return {
          provider: "supabase" as const,
          persistedProposalId: ACCOUNT_PROPOSAL_ID,
          persistedBlockId: "66666666-6666-4666-8666-666666666666",
        };
      }),
    };
    await replayDurableWrites(handlers);
    expect(sent).toEqual([]);
    expect(await listPendingWrites()).toHaveLength(2);
    // The account closes the draft when the placement lands after it.
    online = true;
    await replayDurableWrites(handlers);
    expect(sent).toEqual(["draft", "placement"]);
    expect(await listPendingWrites()).toEqual([]);
  });

  it("does not hold an hour back for another task's drafted time", async () => {
    const { ops } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const draft = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    await ops.persistCreatedLocalProposal(draft);
    const other = "77777777-7777-4777-8777-777777777777";
    await ops.persistPlannedTask(
      other,
      { ...draft, id: "proposal-4", task_id: other },
      { id: "block-1" } as Parameters<typeof ops.persistPlannedTask>[2],
    );
    const syncPlanPlacement = vi
      .fn()
      .mockResolvedValue({ provider: "supabase" });
    await replayDurableWrites({
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalCreate: vi.fn().mockRejectedValue(new Error("offline")),
      syncPlanPlacement,
    });
    expect(syncPlanPlacement).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ task_id: other }),
    );
    expect(await listPendingWrites("proposal_create")).toMatchObject([
      {
        last_attempt_failed: true,
        payload: { workflow_proposal_id: draft.id },
      },
    ]);
  });

  it.each([
    ["says why", null, "placed"],
    ["stays quiet when the person dropped it", "reject", null],
  ])(
    "retires a draft the account no longer needs and %s",
    async (_label, change, reason) => {
      const { ops } = makeSync({});
      const draft = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
      createTimeBlockProposalMock.mockRejectedValueOnce(
        new TypeError("Reply lost"),
      );
      await ops.persistCreatedLocalProposal(draft);
      if (change) await ops.persistRejectedLocalProposal(draft);
      const onProposalSkipped = vi.fn();
      await replayDurableWrites({
        syncWin: vi.fn(),
        syncReview: vi.fn(),
        syncProposalCreate: vi
          .fn()
          .mockRejectedValue(new ProposalSkippedError("placed")),
        onProposalSkipped,
      });
      expect(onProposalSkipped).toHaveBeenCalledExactlyOnceWith({
        reason,
        taskId: ACCOUNT_TASK_ID,
        accountTaskId: ACCOUNT_TASK_ID,
        proposalId: draft.id,
      });
      expect(await listPendingWrites()).toEqual([]);
    },
  );

  it("lets a placement of the same draft carry it when the task already has a time", async () => {
    const { ops } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const draft = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    await ops.persistCreatedLocalProposal(draft);
    await ops.persistAcceptedLocalProposal(draft, null);
    const onProposalSkipped = vi.fn();
    const syncPlanPlacement = vi
      .fn()
      .mockResolvedValue({ provider: "supabase" });
    await replayDurableWrites({
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalCreate: vi
        .fn()
        .mockRejectedValue(new ProposalSkippedError("placed")),
      syncPlanPlacement,
      onProposalSkipped,
    });
    expect(onProposalSkipped).not.toHaveBeenCalled();
    expect(syncPlanPlacement).toHaveBeenCalledOnce();
    expect(await listPendingWrites()).toEqual([]);
  });

  it("never asks placement to mint a second proposal while creation is unresolved", async () => {
    const { ops } = makeSync({});
    createSupabaseBrowserClientMock.mockReturnValue(null);
    const proposal = { ...localDraftedProposal(), task_id: ACCOUNT_TASK_ID };
    await ops.persistCreatedLocalProposal(proposal);
    await ops.persistAcceptedLocalProposal(proposal, null);
    const syncPlanPlacement = vi
      .fn()
      .mockResolvedValue({ provider: "supabase" });
    await replayDurableWrites({
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalCreate: vi.fn().mockRejectedValue(new Error("offline")),
      syncPlanPlacement,
    });
    expect(syncPlanPlacement).not.toHaveBeenCalled();
    expect(await listPendingWrites()).toHaveLength(2);
  });

  it("does not send or report a save into a switched account while the journal opens", async () => {
    const original = getDeviceAccount();
    try {
      setDeviceAccount("owner");
      const { ops, markLocalOnly } = makeSync({});
      const saving = ops.persistCreatedLocalProposal({
        ...localDraftedProposal(),
        task_id: ACCOUNT_TASK_ID,
      });
      setDeviceAccount("other");
      await saving;
      expect(createTimeBlockProposalMock).not.toHaveBeenCalled();
      expect(markLocalOnly).not.toHaveBeenCalled();
      expect((await listPendingWrites())[0].owner_user_id).toBe("owner");
    } finally {
      setDeviceAccount(original);
    }
  });

  it("does not record an old proposal alias into a new account during replay", async () => {
    const original = getDeviceAccount();
    try {
      setDeviceAccount("owner");
      const { ops } = makeSync({});
      createSupabaseBrowserClientMock.mockReturnValue(null);
      await ops.persistCreatedLocalProposal({
        ...localDraftedProposal(),
        task_id: ACCOUNT_TASK_ID,
      });
      const recordProposalCreateId = vi.fn();
      await replayDurableWrites({
        syncWin: vi.fn(),
        syncReview: vi.fn(),
        syncProposalCreate: async () => {
          setDeviceAccount("other");
          return {
            provider: "supabase",
            persistedProposalId: ACCOUNT_PROPOSAL_ID,
          };
        },
        recordProposalCreateId,
      });
      expect(recordProposalCreateId).not.toHaveBeenCalled();
      expect(await listPendingWrites()).toHaveLength(1);
    } finally {
      setDeviceAccount(original);
    }
  });

  it("delivers the draft once the task's own write drains, instead of abandoning it", async () => {
    // THE REGRESSION. Before the fix this returned at the null lookup and the
    // draft never left the device.
    const { ops, markLocalOnly, replayJournaledWrites } = makeSync({
      onReplay: (taskIdMap) => taskIdMap.set(LOCAL_TASK_ID, ACCOUNT_TASK_ID),
    });

    await ops.persistCreatedLocalProposal(localDraftedProposal());

    expect(replayJournaledWrites).toHaveBeenCalledOnce();
    expect(createTimeBlockProposalMock).toHaveBeenCalledOnce();
    // Sent against the ACCOUNT's task id — the whole point of waiting.
    expect(createTimeBlockProposalMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        task_id: ACCOUNT_TASK_ID,
        rationale_note: "Drafted a block for 7 p.m.",
      }),
    );
    expect(markLocalOnly).not.toHaveBeenCalled();
  });

  it("records the account's proposal id, so the accept names the DRAFTED row", async () => {
    // Without this mapping the later accept sends a null proposal id and
    // `place_time_block` mints a SECOND proposal rather than accepting this
    // one — the defect #840's own AGENT-TODO describes.
    const { ops, persistedProposalIdByLocalIdRef, recordAccountAlias } =
      makeSync({
        onReplay: (taskIdMap) => taskIdMap.set(LOCAL_TASK_ID, ACCOUNT_TASK_ID),
      });

    await ops.persistCreatedLocalProposal(localDraftedProposal());

    expect(persistedProposalIdByLocalIdRef.current.get("proposal-3")).toBe(
      ACCOUNT_PROPOSAL_ID,
    );
    // #844: the id is learned through the ONE record point, so the twinship
    // also reaches the reducer's durable alias map — not just this ref.
    expect(recordAccountAlias).toHaveBeenCalledWith(
      "proposals",
      "proposal-3",
      ACCOUNT_PROPOSAL_ID,
    );
  });

  it("does not drain the journal when the task id is already known", async () => {
    // The wait is for the RACE, not a tax on the normal path.
    const { ops, replayJournaledWrites } = makeSync({});
    const proposal = {
      ...localDraftedProposal(),
      task_id: ACCOUNT_TASK_ID,
    } as Phase2TimeBlockProposal;

    await ops.persistCreatedLocalProposal(proposal);

    expect(replayJournaledWrites).not.toHaveBeenCalled();
    expect(createTimeBlockProposalMock).toHaveBeenCalledOnce();
  });

  it("still tells the truth when the task id never arrives", async () => {
    // The honest fallback is NOT swallowed by the retry: a draft that genuinely
    // cannot be sent must still say it is only on this device.
    const { ops, markLocalOnly } = makeSync({});

    await ops.persistCreatedLocalProposal(localDraftedProposal());

    expect(createTimeBlockProposalMock).not.toHaveBeenCalled();
    expect(markLocalOnly).toHaveBeenCalledWith(
      savedOnThisDeviceBanner("Your new proposal"),
    );
  });
});

it("checks the delivery pause after resolving a task and before rejection or a quota fallback", async () => {
  let paused = false;
  const { ops, persistedProposalIdByLocalIdRef, markLocalOnly } = makeSync({
    paused: () => paused,
    onReplay: (ids) => {
      ids.set(LOCAL_TASK_ID, ACCOUNT_TASK_ID);
      paused = true;
    },
  });
  const proposal = localDraftedProposal();
  createTimeBlockProposalMock.mockClear();
  await ops.persistCreatedLocalProposal(proposal);
  expect(paused).toBe(true);
  expect(createTimeBlockProposalMock).not.toHaveBeenCalled();
  persistedProposalIdByLocalIdRef.current.set(proposal.id, ACCOUNT_PROPOSAL_ID);
  await ops.persistRejectedLocalProposal(proposal);
  expect(direct.reject).not.toHaveBeenCalled();
  direct.journal.mockRejectedValueOnce(new Error("Quota"));
  await ops.persistEditedLocalProposal(proposal);
  expect(direct.journal).toHaveBeenCalledOnce();
  expect(direct.edit).not.toHaveBeenCalled();
  expect(markLocalOnly).toHaveBeenCalledTimes(3);
});
