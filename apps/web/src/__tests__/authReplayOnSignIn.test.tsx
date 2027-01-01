// #960 defects 1+2 — integration pin.
//
// Root cause (adjudicated, see the comment on GitHub issue #960): the
// account-sync effect in `WorkflowContext.tsx` has an all-`[]`-stable dep
// array, so it runs EXACTLY ONCE per document. `WorkflowProvider` mounts from
// the root layout, wrapping every route including `/login` — so when that one
// run lands signed-out (the ordinary case for `/login`), `markSignedOutLocal`
// latches the posture and `persistedAreasRef` stays `[]` forever.
// `login/page.tsx`'s post-sign-in navigation is a client-side `router.push`,
// which never remounts the provider, so nothing ever gets a second chance to
// populate the refs or drain the journal — until this fix added an
// `onAuthStateChange` listener that re-runs the same sync body and, strictly
// afterward, replays the journal.
//
// This file drives the REAL `WorkflowProvider` with a Supabase client whose
// data-layer functions are mocked (not raw HTTP) — the same boundary
// `WorkflowContext.areas.test.tsx` and `durableWinsReviewsGuard.test.tsx` use.
// "POST /rest/v1/capture_items is issued" is proven at that boundary:
// `syncJournaledCapture` (the function that performs the actual PostgREST
// upsert — see `lib/data/workflow/capture.ts` and its own unit tests in
// `lib/data/workflow.test.ts` for the literal request shape) is invoked with
// the resolved account area id once the sign-in listener fires.
import "fake-indexeddb/auto";
import { useState } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LifeOSCockpit } from "../app/components/LifeOSCockpit";
import { WorkflowProvider, useWorkflow } from "@/lib/WorkflowContext";
import {
  clearPendingWrites,
  listPendingWrites,
  markPendingWriteSynced,
  subscribePendingWriteChanges,
  visiblePendingWriteCount,
  withPendingWriteReplayLock,
} from "@/lib/durability/pendingWriteJournal";
import {
  journalPlanUnplacementWrite,
  journalWinWrite,
  journalReviewWrite,
} from "@/lib/durability/durableWrites";
import {
  ACCOUNT_NEEDS_APP_UPDATE,
  ACCOUNT_SAVE_FAILED,
  SIGNED_OUT_SAVING_ON_THIS_DEVICE,
  savedOnThisDeviceBanner,
  savedOnThisDeviceAndSendingBanner,
} from "@/lib/statusVocabulary";
import { STORAGE_KEY } from "@/lib/workflowContext/reducerCore";
import {
  getDeviceAccount,
  setDeviceAccount,
} from "@/lib/durability/deviceAccount";
import { resolveDeviceSaveNotice } from "@/lib/deviceSaveNotice";
import { PersistenceWriteError } from "@/lib/persistenceFailureKind";
import {
  bindSnapshotAccount,
  trackSnapshotChanges,
  snapshotCursor,
} from "@/lib/workflowContext/snapshotOwnership";
import {
  acceptLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "./helpers/workflowReachability";

vi.mock("next/navigation", () => ({
  usePathname: () => "/today",
  useRouter: () => ({ push: vi.fn() }),
}));

// A task that already synced in some EARLIER session — its id is a real
// account uuid, mirrored to `sessionStorage` the way every workflow write is
// (`WorkflowContext.tsx`'s state-mirror effect). This is what makes the win
// leg of the pin realistic rather than contrived: `resolveWinIds` (see
// `WorkflowContext.tsx`) resolves a task id straight through when it is
// already a uuid (`persistedIdForLocalId`), with no alias-map lookup needed —
// exactly the shape of a task the account already knows about, confirmed
// against while this device happens to be signed out right now.
const PRESYNCED_TASK_ID = "33333333-3333-4333-8333-333333333333";

// #967 follow-up review, finding 2: the real `listPendingWrites`, captured
// fresh each `beforeEach` via `vi.importActual` (which always bypasses
// `vi.mock`, regardless of call site) — so the one test that overrides
// `mockListPendingWrites` for its own `"review"` argument can still route
// every OTHER argument (and the no-arg call `replayPendingWritesUnlocked`
// makes) to the genuine implementation.
let listPendingWritesActual: (
  entity?: Parameters<typeof listPendingWrites>[0],
) => ReturnType<typeof listPendingWrites>;

function seedSessionStorageWithPresyncedTask() {
  const now = "2026-08-01T00:00:00.000Z";
  const seededState = {
    areas: [
      {
        id: "area-main-job",
        user_id: PERSISTED_AREA.user_id,
        name: "Main Job",
        color: "#4c80cd",
        created_at: now,
      },
    ],
    captureItems: [],
    taskDrafts: [],
    projectDrafts: [],
    ambiguityAssessments: [],
    timeBlockProposalDrafts: [],
    projects: [],
    tasks: [
      {
        id: PRESYNCED_TASK_ID,
        user_id: PERSISTED_AREA.user_id,
        area_id: "area-main-job",
        project_id: null,
        source_capture_item_id: null,
        title: "Ship the onboarding flow",
        description: null,
        status: "active",
        priority_score: null,
        priority_confidence: null,
        task_type: null,
        is_reversible: null,
        energy_type: null,
        estimated_minutes_low: null,
        estimated_minutes_high: null,
        due_at: null,
        definition_of_done: null,
        first_tiny_step: null,
        created_at: now,
        updated_at: now,
      },
    ],
    timeBlockProposals: [],
    calendarBlocks: [],
    executionSessions: [],
    healthChecks: [],
    reviewLog: [],
    wipRefusal: null,
    accountIdByLocalId: {},
    // This fixture explicitly represents delivered account state. Legacy
    // snapshots without receipts are conservatively covered in ownership tests.
    snapshotOwnership: { version: 1, epoch: 0, revision: 0, rows: {} },
  };
  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(seededState));
}

const PERSISTED_AREA = {
  id: "11111111-1111-4111-8111-111111111111",
  user_id: "22222222-2222-4222-8222-222222222222",
  name: "Main Job",
  slug: "main-job",
  description: null,
  color: "#4c80cd",
  icon: "briefcase",
  sort_order: 0,
  is_active: true,
  created_at: "2026-08-01T00:00:00.000Z",
  updated_at: "2026-08-01T00:00:00.000Z",
};

const {
  mockCreateArea,
  mockListAreas,
  mockListCaptureItems,
  mockListPlanningItems,
  mockListExecutionReviewItems,
  mockListWinRecords,
  mockListOverrideRecords,
  mockListDurationProfiles,
  mockListSuggestionRecords,
  mockSyncQueuedCapture,
  mockSyncJournaledCapture,
  mockSyncJournaledWin,
  mockSyncJournaledReviewEntry,
  mockCreateSupabaseBrowserClient,
  mockGetUser,
  mockListPendingWrites,
  authListener,
} = vi.hoisted(() => ({
  mockCreateArea: vi.fn(),
  mockListAreas: vi.fn(),
  mockListCaptureItems: vi.fn(),
  mockListPlanningItems: vi.fn(),
  mockListExecutionReviewItems: vi.fn(),
  mockListWinRecords: vi.fn(),
  mockListOverrideRecords: vi.fn(),
  mockListDurationProfiles: vi.fn(),
  mockListSuggestionRecords: vi.fn(),
  mockSyncQueuedCapture: vi.fn(),
  mockSyncJournaledCapture: vi.fn(),
  mockSyncJournaledWin: vi.fn(),
  mockSyncJournaledReviewEntry: vi.fn(),
  mockCreateSupabaseBrowserClient: vi.fn(),
  // #967 follow-up review, finding 2: lets ONE test fail the pre-replay
  // `listPendingWrites("review")` snapshot inside `runAccountSync` without
  // disturbing `replayPendingWritesUnlocked`'s own `listPendingWrites()`
  // (no-arg) call or `refreshJournalledDurableState`'s — every other call,
  // in every other test, is routed to the real implementation (see the
  // `beforeEach` passthrough below).
  mockListPendingWrites: vi.fn(),
  // #967 review: the identity `readbackAccountReviewClosedDays` checks
  // before/after its own account read. A single shared `vi.fn()` (not a
  // fresh one per `createSupabaseBrowserClient()` call) so a test can
  // sequence `.mockResolvedValueOnce()` across the two calls that ONE
  // readback makes, to simulate a session change mid-read.
  mockGetUser: vi.fn(),
  // Captures the callback `WorkflowProvider`'s auth listener registers, so
  // the test can fire a SIGNED_IN event without a remount — the exact shape
  // of `login/page.tsx`'s post-sign-in `router.push`.
  authListener: {
    callback: null as
      | ((event: string, session: { user: { id: string } } | null) => void)
      | null,
  },
}));

vi.mock("@/lib/supabase/browser", () => ({
  createSupabaseBrowserClient: mockCreateSupabaseBrowserClient,
}));

vi.mock("@/lib/data/workflow", async () => {
  const actual = await vi.importActual<typeof import("@/lib/data/workflow")>(
    "@/lib/data/workflow",
  );
  return {
    ...actual,
    createArea: mockCreateArea,
    listAreas: mockListAreas,
    listCaptureItems: mockListCaptureItems,
    listPlanningItems: mockListPlanningItems,
    listExecutionReviewItems: mockListExecutionReviewItems,
    listWinRecords: mockListWinRecords,
    listOverrideRecords: mockListOverrideRecords,
    listDurationProfiles: mockListDurationProfiles,
    listSuggestionRecords: mockListSuggestionRecords,
    syncQueuedCapture: mockSyncQueuedCapture,
    syncJournaledCapture: mockSyncJournaledCapture,
    syncJournaledTaskDraftAccept: vi
      .fn()
      .mockRejectedValue(new Error("Temporary connection problem")),
    syncJournaledWin: mockSyncJournaledWin,
    syncJournaledReviewEntry: async (
      ...args: Parameters<typeof actual.syncJournaledReviewEntry>
    ) => {
      const result = await mockSyncJournaledReviewEntry(...args);
      // Existing successful fixtures write to A. Account-switch fixtures
      // explicitly override the transport's authenticated receipt owner.
      return result?.provider === "supabase"
        ? { userId: PERSISTED_AREA.user_id, ...result }
        : result;
    },
  };
});

vi.mock("@/lib/durability/pendingWriteJournal", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/durability/pendingWriteJournal")
  >("@/lib/durability/pendingWriteJournal");
  return {
    ...actual,
    listPendingWrites: mockListPendingWrites,
    subscribePendingWriteChanges: vi.fn(actual.subscribePendingWriteChanges),
    visiblePendingWriteCount: vi.fn(actual.visiblePendingWriteCount),
  };
});

function SIGNED_OUT_ERROR() {
  // Recognized by `isSignedOutError` (reducerCore.ts) — the real shape
  // `requireSupabaseUser` throws when a client exists but no session does.
  return new Error("Sign in before loading areas from Supabase.");
}

let observedWorkflow: ReturnType<typeof useWorkflow>;

it("resumes a local session task after confirmed sign-out but refuses an account task", async () => {
  seedSessionStorageWithPresyncedTask();
  const state = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!);
  state.tasks.push({
    ...state.tasks[0],
    id: "task-251",
    user_id: "00000000-0000-0000-0000-000000000001",
  });
  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
  render(
    <WorkflowProvider>
      <Harness />
    </WorkflowProvider>,
  );
  await waitFor(() => expect(authListener.callback).toBeTypeOf("function"));
  await act(async () => {
    authListener.callback?.("SIGNED_OUT", null);
  });
  expect(observedWorkflow.resolveSessionTaskId("task-251")).toBe("task-251");
  expect(observedWorkflow.resolveSessionTaskId(PRESYNCED_TASK_ID)).toBeNull();
});

// The provider intentionally remounts its children at an owner boundary.
const retrySettlements = vi.fn();
function Harness() {
  observedWorkflow = useWorkflow();
  const {
    state,
    selectedAreaId,
    submitCaptureText,
    confirmWin,
    syncStatus,
    accountClosedDays,
    journalledClosedDays,
    journalledLoggedWins,
    journalledCompletedSessionDays,
    journalledRollupKeys,
    retryPendingAccountWrites,
    areasReadbackSettled,
  } = observedWorkflow;
  const unsortedCapture = state.captureItems[0];
  // #967 root/independent review: assert the ACTUAL composed notice
  // (`resolveDeviceSaveNotice`), not only the raw `pendingSaveFailed` flag —
  // the flag alone does not prove the shared notice both real consumers
  // read actually changes.
  const notice = resolveDeviceSaveNotice(syncStatus);
  // #967 manual retry, root review: an explicit boundary for the WRAPPER
  // call's OWN settlement — `retryPendingAccountWrites()`'s in-flight guard
  // makes it resolve near-instantly when a pass is already running, so a
  // fixed sleep cannot reliably distinguish "the guard returned early" from
  // "a real pass ran". Tests wait on this count instead of a timer.
  const [retrySettledCount, setRetrySettledCount] = useState(0);

  return (
    <div>
      <span data-testid="sync-account">{syncStatus.account}</span>
      <span data-testid="sync-signed-out">
        {String(syncStatus.signedOut ?? false)}
      </span>
      <span data-testid="sync-message">{syncStatus.message ?? ""}</span>
      <span data-testid="capture-area">{unsortedCapture?.area_id ?? ""}</span>
      <span data-testid="account-closed-days">
        {accountClosedDays.join(",")}
      </span>
      <span data-testid="journalled-closed-days">
        {journalledClosedDays.join(",")}
      </span>
      <span data-testid="journalled-logged-wins">
        {journalledLoggedWins.map((win) => win.taskId).join(",")}
      </span>
      <span data-testid="journalled-completed-session-days">
        {journalledCompletedSessionDays.join(",")}
      </span>
      <span data-testid="journalled-rollup-keys">
        {journalledRollupKeys.join(",")}
      </span>
      <span data-testid="task-count">{state.tasks.length}</span>
      <span data-testid="pending-save-failed">
        {String(syncStatus.pendingSaveFailed ?? false)}
      </span>
      <span data-testid="pending-save-failure-kind">
        {syncStatus.pendingSaveFailureKind ?? ""}
      </span>
      <span data-testid="pending-unlinked-work">
        {String(syncStatus.pendingUnlinkedWork ?? false)}
      </span>
      <span data-testid="pending-unfound-work">
        {String(syncStatus.pendingUnfoundWork ?? false)}
      </span>
      <span data-testid="notice-tone">{notice?.tone ?? ""}</span>
      <span data-testid="notice-message">{notice?.message ?? ""}</span>
      <span data-testid="retry-settled-count">{retrySettledCount}</span>
      <span data-testid="areas-readback-settled">
        {String(areasReadbackSettled)}
      </span>
      <button
        type="button"
        onClick={() =>
          submitCaptureText("Call the landlord back", selectedAreaId)
        }
      >
        Capture
      </button>
      <button
        type="button"
        onClick={() => {
          void confirmWin({
            taskId: PRESYNCED_TASK_ID,
            title: "Shipped the onboarding flow",
          });
        }}
      >
        Confirm win
      </button>
      <button
        type="button"
        onClick={() => {
          void retryPendingAccountWrites().then(() => {
            retrySettlements();
            setRetrySettledCount((count) => count + 1);
          });
        }}
      >
        Retry pending writes
      </button>
    </div>
  );
}

beforeEach(async () => {
  retrySettlements.mockClear();
  authListener.callback = null;

  mockGetUser.mockReset().mockResolvedValue({
    data: { user: { id: PERSISTED_AREA.user_id } },
    error: null,
  });

  mockCreateSupabaseBrowserClient.mockReset().mockReturnValue({
    mocked: true,
    auth: {
      onAuthStateChange: (
        callback: (
          event: string,
          session: { user: { id: string } } | null,
        ) => void,
      ) => {
        authListener.callback = callback;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
      getUser: mockGetUser,
    },
  });

  // The failing path, reproduced exactly: a client exists (the env is
  // configured) but no session does yet — every account read throws the
  // signed-out shape until the test fires SIGNED_IN.
  mockListAreas.mockReset().mockRejectedValue(SIGNED_OUT_ERROR());
  mockListCaptureItems
    .mockReset()
    .mockResolvedValue({ provider: "supabase", captures: [] });
  mockListPlanningItems.mockReset().mockResolvedValue({
    provider: "supabase",
    proposals: [],
  });
  mockListExecutionReviewItems.mockReset().mockResolvedValue({
    provider: "supabase",
    tasks: [],
    blocks: [],
    sessions: [],
    reviewEntries: [],
  });
  mockListWinRecords.mockReset().mockResolvedValue({
    provider: "supabase",
    winRecords: [],
  });
  mockListOverrideRecords
    .mockReset()
    .mockResolvedValue({ provider: "supabase", overrideRecords: [] });
  mockListDurationProfiles
    .mockReset()
    .mockResolvedValue({ provider: "supabase", durationProfiles: [] });
  mockListSuggestionRecords
    .mockReset()
    .mockResolvedValue({ provider: "supabase", suggestionRecords: [] });
  mockSyncQueuedCapture.mockReset();
  mockSyncJournaledCapture.mockReset();
  mockSyncJournaledWin.mockReset();
  mockSyncJournaledReviewEntry.mockReset();

  // Default: every call routes straight through to the real journal, exactly
  // as if this module were never mocked. Only the one #967 follow-up-review
  // negative test below overrides this, and only for its own `"review"` arg.
  const actualPendingWriteJournal = await vi.importActual<
    typeof import("@/lib/durability/pendingWriteJournal")
  >("@/lib/durability/pendingWriteJournal");
  listPendingWritesActual = actualPendingWriteJournal.listPendingWrites;
  mockListPendingWrites.mockReset().mockImplementation(listPendingWritesActual);

  window.sessionStorage.clear();
  await clearPendingWrites();
});

afterEach(async () => {
  window.sessionStorage.clear();
  await clearPendingWrites();
});

it("keeps an unassigned draft hidden and intact when a second copy exceeds quota", async () => {
  seedSessionStorageWithPresyncedTask();
  const seed = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!);
  const drafts = [
    {
      id: "prior-draft",
      user_id: "legacy-parser",
      capture_item_id: "prior-capture",
      area_id: seed.areas[0].id,
      title: "Private legacy draft",
      description: null,
      confidence: 0.8,
      estimated_minutes_low: 30,
      estimated_minutes_high: 60,
      first_tiny_step: "Open the calendar",
      breakdown: null,
      person_mentions: [],
      is_commitment: false,
      status: "pending",
      created_at: "2026-12-23T08:00:00.000Z",
    },
  ];
  window.sessionStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ ...seed, taskDrafts: drafts }),
  );
  const write = Storage.prototype.setItem;
  let attempts = 0;
  const spy = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith(STORAGE_KEY + ".unassigned.")) {
        attempts++;
        throw new DOMException("Full", "QuotaExceededError");
      }
      write.call(this, key, value);
    });
  try {
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() => expect(attempts).toBeGreaterThan(0));
    expect(observedWorkflow?.state.taskDrafts).toEqual([]);
    const persisted = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!);
    expect(persisted.taskDrafts).toEqual(drafts);
  } finally {
    spy.mockRestore();
  }
});

it("settles first sync and a new device save while a peer holds replay indefinitely", async () => {
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let admitted = false;
  const request = vi.fn(
    async (
      _name: string,
      _options: LockOptions,
      start: () => Promise<unknown>,
    ) => {
      await held;
      admitted = true;
      return start();
    },
  );
  let unmount: (() => void) | undefined;
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request },
  });
  try {
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    ({ unmount } = render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    ));
    await waitFor(() => expect(request).toHaveBeenCalled());
    await waitFor(
      () => {
        expect(screen.getByTestId("sync-account")).toHaveTextContent("synced");
        // Only the caller's wait ends. The lock request must keep its turn.
        expect(request.mock.calls[0]?.[1].signal?.aborted).not.toBe(true);
        expect(admitted).toBe(false);
      },
      { timeout: 3500 },
    );
    fireEvent.click(screen.getByText("Confirm win"));
    await waitFor(
      () => {
        expect(screen.getByTestId("notice-message")).toHaveTextContent(
          savedOnThisDeviceAndSendingBanner("Your win"),
        );
      },
      { timeout: 3500 },
    );
    expect(await listPendingWrites("win")).toHaveLength(1);
    expect(mockSyncJournaledWin).not.toHaveBeenCalled();
  } finally {
    unmount?.();
    if (previous) Object.defineProperty(navigator, "locks", previous);
    else Reflect.deleteProperty(navigator, "locks");
    // A never-resolved mock leaves the module-wide replayTail stuck across
    // every subsequent sign-in test. Drain it even on assertion failure.
    release();
    await withPendingWriteReplayLock(async () => undefined);
  }
  expect(admitted).toBe(true);
}, 10_000);

it.each([
  "online edit",
  "direct rejection",
  "newer edit",
  "failed rejection",
] as const)(
  "respects the account decision and retires only the confirmed proposal change (%s)",
  async (path) => {
    seedSessionStorageWithPresyncedTask();
    const task = {
      ...JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!).tasks[0],
      area_id: PERSISTED_AREA.id,
      first_tiny_step: "Open notes",
    };
    const proposal = {
      id: "88888888-8888-4888-8888-888888888881",
      task_id: PRESYNCED_TASK_ID,
      area_id: PERSISTED_AREA.id,
      user_id: PERSISTED_AREA.user_id,
      status: "proposed",
      proposed_start: "2027-01-01T10:00:00.000Z",
      proposed_end: "2027-01-01T11:00:00.000Z",
      rationale_json: { note: "Synthetic" },
      conflict_flag: false,
      created_at: "2026-08-01T00:00:00.000Z",
    };
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    mockListExecutionReviewItems.mockResolvedValue({
      provider: "supabase",
      tasks: [task],
      blocks: [],
      sessions: [],
      reviewEntries: [],
    });
    const read = (status: string) =>
      mockListPlanningItems.mockResolvedValue({
        provider: "supabase",
        proposals: [{ ...proposal, status }],
      });
    read("proposed");
    const api = await import("@/lib/data/workflow");
    const { ProposalAlreadyDecidedError } =
      await import("@/lib/workflow/droppedProposal");
    const decide = async () => {
      read("accepted");
      throw new ProposalAlreadyDecidedError();
    };
    let offline = true;
    const edit = vi
      .spyOn(api, "editTimeBlockProposal")
      .mockImplementation(async () => {
        if (offline) throw new Error("offline");
        return decide();
      });
    const reject = vi
      .spyOn(api, "rejectTimeBlockProposal")
      .mockImplementation(decide);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      const current = () =>
        observedWorkflow.state.timeBlockProposals.find(
          (p) => p.id === proposal.id,
        );
      await waitFor(() => expect(current()?.status).toBe("proposed"));
      if (path === "failed rejection") {
        reject.mockRejectedValueOnce(new Error("offline"));
        await act(async () => {
          expect(await observedWorkflow.rejectLocalProposal(proposal.id)).toBe(
            false,
          );
        });
        expect(reject).toHaveBeenCalledTimes(1);
        expect(current()?.status).toBe("proposed");
        expect(await listPendingWrites("proposal_edit")).toEqual([]);
        return;
      }
      if (path === "newer edit") {
        edit.mockImplementationOnce(async () => {
          await held;
          return decide();
        });
        const first = {
          proposed_start: "2027-01-01T14:00:00.000Z",
          proposed_end: "2027-01-01T15:00:00.000Z",
          rationale: "Later",
        };
        const second = { ...first, proposed_end: "2027-01-01T16:00:00.000Z" };
        act(() => {
          void observedWorkflow.editLocalProposal(proposal.id, first);
        });
        await waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
        act(() => {
          void observedWorkflow.editLocalProposal(proposal.id, second);
        });
        await waitFor(async () =>
          expect(await listPendingWrites("proposal_edit")).toHaveLength(2),
        );
        const reads = mockListPlanningItems.mock.calls.length;
        release();
        await waitFor(async () => {
          expect(mockListPlanningItems.mock.calls.length).toBeGreaterThan(
            reads,
          );
          expect(await listPendingWrites("proposal_edit")).toMatchObject([
            {
              last_attempt_failed: true,
              payload: { proposed_end: second.proposed_end },
            },
          ]);
        });
        expect(current()).toMatchObject({
          status: "edited",
          proposed_start: second.proposed_start,
          proposed_end: second.proposed_end,
        });
        return;
      }
      if (path === "online edit") {
        act(() => {
          void observedWorkflow.editLocalProposal(proposal.id, {
            proposed_start: "2027-01-01T14:00:00.000Z",
            proposed_end: "2027-01-01T15:00:00.000Z",
            rationale: "Later",
          });
        });
        await waitFor(async () => {
          expect(current()?.status).toBe("edited");
          expect(edit).toHaveBeenCalled();
          expect(await listPendingWrites("proposal_edit")).toMatchObject([
            { last_attempt_failed: true },
          ]);
        });
        const attempts = edit.mock.calls.length;
        offline = false;
        act(() => {
          window.dispatchEvent(new Event("online"));
        });
        await waitFor(() =>
          expect(edit.mock.calls.length).toBeGreaterThan(attempts),
        );
      } else {
        await act(async () => {
          expect(await observedWorkflow.rejectLocalProposal(proposal.id)).toBe(
            false,
          );
        });
        expect(reject).toHaveBeenCalledTimes(1);
      }
      await waitFor(() => {
        expect(current()).toMatchObject({
          status: "accepted",
          proposed_start: proposal.proposed_start,
          proposed_end: proposal.proposed_end,
        });
        expect(observedWorkflow.syncStatus.pendingLocalChanges).toBeFalsy();
        expect(screen.getByTestId("notice-message")).toHaveTextContent(
          "This time was already accepted, rejected or replaced. Your change wasn’t applied.",
        );
      });
      expect(await listPendingWrites()).toEqual([]);
    } finally {
      release();
      edit.mockRestore();
      reject.mockRestore();
    }
  },
);

it.each([
  "immediate",
  "online",
  "overlapping counts",
  "other tab",
  "old undo",
] as const)(
  "S1: the mounted provider clears a refused placement and keeps Done after reload (%s)",
  async (path) => {
    seedSessionStorageWithPresyncedTask();
    const task = {
      ...JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!).tasks[0],
      area_id: PERSISTED_AREA.id,
      first_tiny_step: "Open the checklist",
    };
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    const read = (status: string) =>
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [{ ...task, status }],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
    read("active");
    const api = await import("@/lib/data/workflow");
    const place = vi.spyOn(api, "placeTimeBlock");
    const heldCounts: Array<() => void> = [];
    const count = vi.mocked(visiblePendingWriteCount);
    const countReal = count.getMockImplementation()!;
    let offline = path !== "immediate";
    place.mockImplementation(async () => {
      if (offline) throw new Error("offline");
      read("done");
      return {
        provider: "supabase",
        proposal: null,
        block: null,
        deduplicated: true,
        refused: "task_finished",
      };
    });
    const mount = () =>
      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
    const check = async () => {
      await waitFor(() => {
        expect(
          observedWorkflow.state.tasks.find(
            (row) => row.id === PRESYNCED_TASK_ID,
          )?.status,
        ).toBe("done");
        expect(observedWorkflow.state.calendarBlocks).toHaveLength(0);
        expect(observedWorkflow.state.timeBlockProposals).toHaveLength(0);
        expect(observedWorkflow.syncStatus.account).toBe("synced");
        expect(observedWorkflow.syncStatus.pendingLocalChanges).toBeFalsy();
      });
      expect(await listPendingWrites()).toEqual([]);
    };
    try {
      const view = mount();
      await waitFor(() =>
        expect(observedWorkflow.syncStatus.account).toBe("synced"),
      );
      act(() => {
        expect(observedWorkflow.planTaskAtHour(PRESYNCED_TASK_ID, 11)).toBe(
          true,
        );
      });
      await waitFor(() => expect(place).toHaveBeenCalled());
      if (path !== "immediate") {
        await waitFor(async () =>
          expect(
            (await listPendingWrites("plan_placement"))[0]?.last_attempt_failed,
          ).toBe(true),
        );
        if (path === "overlapping counts") {
          await waitFor(() => {
            expect(observedWorkflow.areasReadbackSettled).toBe(true);
            expect(observedWorkflow.syncStatus.account).toBe("local-only");
            expect(observedWorkflow.syncStatus.pendingLocalChanges).toBe(true);
          });
          count.mockImplementation(async () => {
            const value = await countReal();
            if (!value)
              await new Promise<void>((resolve) => heldCounts.push(resolve));
            return value;
          });
        }
        place.mockClear();
        offline = false;
        if (path === "other tab" || path === "old undo") {
          await clearPendingWrites();
          if (path === "old undo") {
            const block = observedWorkflow.state.calendarBlocks[0];
            await journalPlanUnplacementWrite({
              workflowBlockId: block.id,
              persistedBlockId: null,
              supersedesClientWriteId: null,
            });
            const legacy = JSON.parse(
              window.sessionStorage.getItem(STORAGE_KEY)!,
            );
            delete legacy.calendarBlocks[0].placement_write_id;
            window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(legacy));
            const query = {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              in: vi.fn().mockReturnThis(),
              maybeSingle: async () => ({
                data: { status: "done", calendar_blocks: [] },
                error: null,
              }),
            };
            mockCreateSupabaseBrowserClient.mockReturnValue({
              ...mockCreateSupabaseBrowserClient(),
              from: () => query,
            });
          }
          read("done");
          view.unmount();
          mount();
        } else {
          act(() => {
            window.dispatchEvent(new Event("online"));
          });
          await waitFor(() => expect(place).toHaveBeenCalledTimes(1));
          if (path === "overlapping counts") {
            await waitFor(() => expect(heldCounts.length).toBeGreaterThan(0));
            const first = heldCounts.length;
            act(() => {
              window.dispatchEvent(new Event("focus"));
            });
            await waitFor(() =>
              expect(heldCounts.length).toBeGreaterThan(first),
            );
            await act(async () => {
              for (const release of heldCounts.slice(0, first)) release();
            });
            await waitFor(() =>
              expect(
                observedWorkflow.state.tasks.find(
                  (row) => row.id === PRESYNCED_TASK_ID,
                )?.status,
              ).toBe("done"),
            );
            count.mockImplementation(countReal);
            await act(async () => {
              for (const release of heldCounts) release();
            });
          }
        }
      }
      await check();
      expect(observedWorkflow.syncStatus.placementRefused).toBe(true);
      if (path === "other tab" || path === "old undo") return;
      view.unmount();
      expect(
        JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!).tasks[0].status,
      ).toBe("done");
      mount();
      await check();
      expect(place).toHaveBeenCalledTimes(1);
    } finally {
      count.mockImplementation(countReal);
      for (const release of heldCounts) release();
      place.mockRestore();
    }
  },
);

describe("#967 cross-runtime compensation replay", () => {
  it.each(["original key", "accepted proposal"] as const)(
    "finds an acknowledged placement by %s, unplans it, and acknowledges the queued undo",
    async (path) => {
      const originalClientWriteId = "placement-acknowledged-by-other-runtime";
      const workflowBlockId = "local-block-with-no-tab-alias";
      const proposalId = "44444444-4444-4444-8444-444444444444";
      const blockId = "55555555-5555-4555-8555-555555555555";
      const taskId = "66666666-6666-4666-8666-666666666666";

      // Model the state left after another runtime acknowledged the original:
      // this tab sees only its later undo and has no block alias to reuse.
      await journalPlanUnplacementWrite({
        workflowBlockId,
        persistedBlockId: null,
        supersedesClientWriteId: originalClientWriteId,
        persistedProposalId: path === "accepted proposal" ? proposalId : null,
      });
      const beforeReplay = await listPendingWrites();
      expect(beforeReplay).toHaveLength(1);
      expect(beforeReplay[0]?.entity).toBe("plan_unplacement");
      expect(beforeReplay[0]?.payload.supersedes_client_write_id).toBe(
        originalClientWriteId,
      );

      const proposalMaybeSingle = vi.fn().mockResolvedValue({
        data: path === "accepted proposal" ? null : { id: proposalId },
        error: null,
      });
      const proposalClientWriteEq = vi.fn().mockReturnValue({
        maybeSingle: proposalMaybeSingle,
      });
      const proposalUserEq = vi.fn().mockReturnValue({
        eq: proposalClientWriteEq,
      });
      const proposalSelect = vi.fn().mockReturnValue({ eq: proposalUserEq });

      const blockMaybeSingle = vi.fn().mockResolvedValue({
        data: { id: blockId },
        error: null,
      });
      const blockProposalEq = vi.fn().mockReturnValue({
        maybeSingle: blockMaybeSingle,
      });
      const blockUserEq = vi.fn().mockReturnValue({ eq: blockProposalEq });
      const blockSelect = vi.fn().mockReturnValue({ eq: blockUserEq });

      const from = vi.fn((table: string) => {
        if (table === "time_block_proposals") {
          return { select: proposalSelect };
        }
        if (table === "calendar_blocks") return { select: blockSelect };
        throw new Error(`Unexpected account lookup table: ${table}`);
      });

      let accountBlockStatus = "scheduled";
      const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn !== "unplan_calendar_block" || args.p_block_id !== blockId) {
          return { data: null, error: { message: "Unexpected RPC" } };
        }
        accountBlockStatus = "cancelled";
        return {
          data: {
            block: {
              id: blockId,
              user_id: PERSISTED_AREA.user_id,
              area_id: PERSISTED_AREA.id,
              proposal_id: proposalId,
              task_id: taskId,
              google_event_id: null,
              start_at: "2026-09-14T13:00:00.000Z",
              end_at: "2026-09-14T14:00:00.000Z",
              status: accountBlockStatus,
              created_at: "2026-09-14T12:00:00.000Z",
              updated_at: "2026-09-14T12:05:00.000Z",
            },
            task: null,
          },
          error: null,
        };
      });

      mockCreateSupabaseBrowserClient.mockReturnValue({
        from,
        rpc,
        auth: {
          onAuthStateChange: (
            callback: (
              event: string,
              session: { user: { id: string } } | null,
            ) => void,
          ) => {
            authListener.callback = callback;
            return { data: { subscription: { unsubscribe: vi.fn() } } };
          },
          getUser: mockGetUser,
        },
      });
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      await waitFor(async () => {
        expect(await listPendingWrites("plan_unplacement")).toHaveLength(0);
      });

      expect(accountBlockStatus).toBe("cancelled");
      expect(from).toHaveBeenNthCalledWith(1, "time_block_proposals");
      expect(proposalSelect).toHaveBeenCalledWith("id");
      expect(proposalUserEq).toHaveBeenCalledWith(
        "user_id",
        PERSISTED_AREA.user_id,
      );
      expect(proposalClientWriteEq).toHaveBeenCalledWith(
        "client_write_id",
        originalClientWriteId,
      );
      expect(from).toHaveBeenNthCalledWith(2, "calendar_blocks");
      expect(blockSelect).toHaveBeenCalledWith("id");
      expect(blockUserEq).toHaveBeenCalledWith(
        "user_id",
        PERSISTED_AREA.user_id,
      );
      expect(blockProposalEq).toHaveBeenCalledWith("proposal_id", proposalId);
      expect(rpc).toHaveBeenCalledWith("unplan_calendar_block", {
        p_block_id: blockId,
      });
    },
  );
});

describe("snapshot account replay fence", () => {
  it("does not start the old account's replay after a switch during its journal snapshot", async () => {
    await journalReviewWrite({
      workflowAreaId: null,
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: "2026-10-25",
      periodEnd: "2026-10-25",
      summaryJson: {},
    });
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    let heldSnapshot = false;
    mockListPendingWrites.mockImplementation(
      async (entity?: Parameters<typeof listPendingWrites>[0]) => {
        const rows = await listPendingWritesActual(entity);
        if (entity === "review" && !heldSnapshot) {
          expect(rows).toHaveLength(1);
          heldSnapshot = true;
          await snapshotGate;
        }
        return rows;
      },
    );
    let finishNewAreas!: (value: unknown) => void;
    mockListAreas
      .mockReset()
      .mockResolvedValueOnce({ provider: "supabase", areas: [PERSISTED_AREA] })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishNewAreas = resolve;
        }),
      );
    mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });
    const view = render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() => expect(heldSnapshot).toBe(true));
    const userB = "99999999-9999-4999-8999-999999999999";
    mockGetUser.mockResolvedValue({
      data: { user: { id: userB } },
      error: null,
    });
    await act(async () => {
      authListener.callback!("SIGNED_IN", { user: { id: userB } });
      releaseSnapshot();
    });
    await waitFor(() => expect(mockListAreas).toHaveBeenCalledTimes(2));
    expect(mockSyncJournaledReviewEntry).not.toHaveBeenCalled();
    view.unmount();
    await act(async () => finishNewAreas({ provider: "supabase", areas: [] }));
    expect(mockSyncJournaledReviewEntry).not.toHaveBeenCalled();
  });
});

describe("#960 defects 1+2: a session arriving without a remount drains the journal", () => {
  it("reads back a previous tab's delivered capture once on first load", async () => {
    const { journalCaptureWrite } =
      await import("@/lib/durability/durableWrites");
    await journalCaptureWrite({
      workflowCaptureId: "capture-311",
      workflowAreaId: PERSISTED_AREA.id,
      persistedAreaId: PERSISTED_AREA.id,
      rawText: "Plan next week",
      returnHook: null,
      clientCaptureId: "client-capture-311",
    });
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    const id = "77777777-7777-4777-8777-777777777777";
    mockSyncJournaledCapture.mockImplementation(async () => {
      mockListCaptureItems.mockResolvedValue({
        provider: "supabase",
        captures: [
          {
            id,
            area_id: PERSISTED_AREA.id,
            user_id: PERSISTED_AREA.user_id,
            raw_text: "Plan next week",
            source: "manual",
            status: "unprocessed",
            created_at: "2026-08-01T00:00:00.000Z",
            updated_at: "2026-08-01T00:00:00.000Z",
          },
        ],
      });
      return { provider: "supabase", captureId: id };
    });
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(async () =>
      expect(await listPendingWrites("capture")).toHaveLength(0),
    );
    expect(mockSyncJournaledCapture).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(
        observedWorkflow.state.captureItems.map((row) => row.id),
      ).toContain(id),
    );
    expect(mockListCaptureItems).toHaveBeenCalledTimes(2);
  });

  it("does not declare a missing clock task settled while its accept is queued", async () => {
    const { writeRunningSession } =
      await import("@/lib/execute/runningSession");
    writeRunningSession({
      sessionId: "44444444-4444-4444-8444-444444444444",
      activeTaskId: "task-310",
      running: true,
      total: 1500,
      remaining: 1300,
    });
    try {
      const { journalTaskDraftAcceptWrite } =
        await import("@/lib/durability/durableWrites");
      await journalTaskDraftAcceptWrite({
        workflowDraftId: "draft-local-in-flight",
        workflowTaskId: "task-310",
        workflowAreaId: "area-local-1",
        persistedAreaId: PERSISTED_AREA.id,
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
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      await waitFor(() =>
        expect(observedWorkflow.syncStatus.account).toBe("synced"),
      );
      await waitFor(() =>
        expect(observedWorkflow.syncStatus.pendingSaveFailed).toBe(true),
      );
      expect(await listPendingWrites("task_draft_accept")).toHaveLength(1);
      expect(observedWorkflow.sessionReadComplete).toBe(false);
    } finally {
      localStorage.removeItem("lifeos.running-session");
    }
  });

  it.each([true, false])(
    "does not deliver an area-free thought during signed-out posture (null user %s)",
    async (nullUser) => {
      if (nullUser)
        mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      await waitFor(() =>
        expect(observedWorkflow.syncStatus.signedOut).toBe(true),
      );
      act(() =>
        observedWorkflow.submitCaptureText("Synthetic private note", null),
      );
      await waitFor(async () =>
        expect(await listPendingWrites("capture")).toHaveLength(1),
      );
      await waitFor(() =>
        expect(screen.getByTestId("sync-message")).toHaveTextContent(
          savedOnThisDeviceBanner("Your capture"),
        ),
      );
      await act(async () => {
        await observedWorkflow.retryPendingAccountWrites();
      });
      expect(mockSyncJournaledCapture).not.toHaveBeenCalled();
      expect(await listPendingWrites("capture")).toHaveLength(1);
    },
  );

  it("resumes area-free captures after a verified read without another auth event", async () => {
    mockSyncJournaledCapture.mockResolvedValue({
      provider: "supabase",
      captureId: "77777777-7777-4777-8777-777777777777",
    });
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(observedWorkflow.syncStatus.signedOut).toBe(true),
    );
    await act(async () => {
      await observedWorkflow.refreshPersistedWorkflow();
    });
    await waitFor(() =>
      expect(observedWorkflow.syncStatus.signedOut).toBe(false),
    );
    act(() =>
      observedWorkflow.submitCaptureText("After a verified read", null),
    );
    await waitFor(() =>
      expect(mockSyncJournaledCapture).toHaveBeenCalledTimes(1),
    );
    await waitFor(async () =>
      expect(await listPendingWrites("capture")).toHaveLength(0),
    );
  });

  it.each(["online", "TOKEN_REFRESHED", "SIGNED_IN"] as const)(
    "rechecks a paused account after network failure and delivers its review once on %s",
    async (event) => {
      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      await waitFor(() =>
        expect(observedWorkflow.syncStatus.signedOut).toBe(true),
      );
      const row = await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: "2026-10-22",
        periodEnd: "2026-10-22",
        summaryJson: {},
      });
      expect(row.owner_user_id).toBe(PERSISTED_AREA.user_id);
      mockListAreas.mockRejectedValueOnce(
        new TypeError("Synthetic network failure"),
      );
      await act(async () => {
        await observedWorkflow.retryPendingAccountWrites();
      });
      expect(observedWorkflow.syncStatus.account).toBe("sync-error");
      expect(mockSyncJournaledReviewEntry).not.toHaveBeenCalled();
      expect(await listPendingWritesActual("review")).toEqual([row]);
      const owners: ReturnType<typeof getDeviceAccount>[] = [];
      mockSyncJournaledReviewEntry.mockImplementation(async () => {
        owners.push(getDeviceAccount());
        return { provider: "supabase", userId: PERSISTED_AREA.user_id };
      });
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      const reads = mockListPendingWrites.mock.results.length;
      const passes = mockListAreas.mock.calls.length;
      await act(async () => {
        if (event === "online") window.dispatchEvent(new Event("online"));
        else
          authListener.callback?.(event, {
            user: { id: PERSISTED_AREA.user_id },
          });
      });
      await waitFor(async () =>
        expect(await listPendingWritesActual("review")).toHaveLength(0),
      );
      await settleJournalReads(reads);
      expect(mockListAreas.mock.calls.length - passes).toBe(1);
      expect(owners).toEqual([PERSISTED_AREA.user_id]);
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
    },
  );

  it("coalesces token renewals during a failed paused read into one retry", async () => {
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(observedWorkflow.syncStatus.signedOut).toBe(true),
    );
    const before = mockListAreas.mock.calls.length;
    const renew = () =>
      authListener.callback?.("TOKEN_REFRESHED", {
        user: { id: PERSISTED_AREA.user_id },
      });
    mockListAreas
      .mockImplementationOnce(async () => {
        renew();
        renew();
        throw new TypeError("Synthetic server error");
      })
      .mockImplementationOnce(async () => {
        renew();
        return { provider: "supabase", areas: [PERSISTED_AREA] };
      });
    await act(async () => {
      await observedWorkflow.retryPendingAccountWrites();
    });
    await waitFor(() =>
      expect(observedWorkflow.syncStatus.account).toBe("synced"),
    );
    expect(mockListAreas.mock.calls.length - before).toBe(2);
  });

  it("queues account proposals and rejections for the known owner when direct delivery is paused", async () => {
    seedSessionStorageWithPresyncedTask();
    const seed = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!);
    seed.tasks[0].first_tiny_step = "Open notes";
    const proposal = {
      id: "88888888-8888-4888-8888-888888888881",
      task_id: PRESYNCED_TASK_ID,
      area_id: "area-main-job",
      user_id: PERSISTED_AREA.user_id,
      status: "proposed",
      proposed_start: "2027-01-01T10:00:00.000Z",
      proposed_end: "2027-01-01T11:00:00.000Z",
      rationale: "Synthetic",
      conflict_flag: false,
      created_at: "2026-08-01T00:00:00.000Z",
    };
    seed.timeBlockProposals = [proposal];
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(seed));
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(observedWorkflow.syncStatus.signedOut).toBe(true),
    );
    const rows = observedWorkflow.state.timeBlockProposals;
    expect(rows).toMatchObject([{ id: proposal.id, status: "proposed" }]);
    expect(getDeviceAccount()).toBe(PERSISTED_AREA.user_id);
    await act(async () => {
      expect(await observedWorkflow.rejectLocalProposal(proposal.id)).toBe(
        true,
      );
    });
    expect(observedWorkflow.state.timeBlockProposals[0].status).toBe(
      "rejected",
    );
    await act(async () => {
      expect(
        await observedWorkflow.createLocalProposalForTask({
          taskId: PRESYNCED_TASK_ID,
          proposedStart: proposal.proposed_start,
          proposedEnd: proposal.proposed_end,
          rationale: "New time",
        }),
      ).toBe(true);
    });
    expect(observedWorkflow.state.timeBlockProposals).toHaveLength(2);
    for (const entity of ["proposal_reject", "proposal_create"] as const) {
      expect(await listPendingWritesActual(entity)).toMatchObject([
        { owner_user_id: PERSISTED_AREA.user_id },
      ]);
    }
  });
  it("leaves area-free journal work untouched during a signed-out reconnect", async () => {
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(observedWorkflow.syncStatus.signedOut).toBe(true),
    );
    await journalReviewWrite({
      workflowAreaId: null,
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: "2026-10-21",
      periodEnd: "2026-10-21",
      summaryJson: {},
    });
    const before = await listPendingWritesActual("review");
    expect(before).toHaveLength(1);
    const reads = mockListPendingWrites.mock.results.length;
    const areas = mockListAreas.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() =>
      expect(mockListAreas.mock.calls.length).toBeGreaterThan(areas),
    );
    await settleJournalReads(reads);
    // A new win asks for replay even while the area read is signed out.
    // Await its entire save so the guard is exercised independently of online.
    await act(async () => {
      await observedWorkflow.confirmWin({
        taskId: PRESYNCED_TASK_ID,
        title: "Synthetic paused win",
      });
    });
    await settleJournalReads(reads);
    expect(mockSyncJournaledWin).not.toHaveBeenCalled();
    expect(mockSyncJournaledReviewEntry).not.toHaveBeenCalled();
    expect(await listPendingWritesActual("review")).toEqual(before);
  });
  it("journals a capture and a win while signed out, then delivers both once SIGNED_IN fires with no remount", async () => {
    // A task from an earlier signed-in session is already mirrored to this
    // tab's storage — the realistic shape of "signed out right now, but the
    // account already knows this task".
    seedSessionStorageWithPresyncedTask();

    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );

    // Baseline (#960 defect 2, negative control): the mount's one sync
    // attempt fails signed-out, and the masthead must say so plainly.
    await waitFor(() =>
      expect(screen.getByTestId("sync-signed-out")).toHaveTextContent("true"),
    );
    expect(screen.getByTestId("sync-message")).toHaveTextContent(
      SIGNED_OUT_SAVING_ON_THIS_DEVICE,
    );
    expect(mockListAreas).toHaveBeenCalledTimes(1);

    act(() => observedWorkflow.setSelectedAreaId("area-main-job"));
    expect(observedWorkflow.selectedAreaId).toBe("area-main-job");
    // A capture with an area selected, made while still signed out — the
    // exact #960 defect 3 window (a client exists, but the area cannot
    // resolve because defect 1 left `persistedAreasRef` empty).
    fireEvent.click(screen.getByText("Capture"));
    await waitFor(async () => {
      const pending = await listPendingWrites("capture");
      expect(pending).toHaveLength(1);
    });
    // RED against origin/main: the pre-fix `persistCapture` never journals
    // this at all (`markLocalOnly` and return), so this assertion — and every
    // one below it — fails on the pre-fix source.
    expect(mockSyncJournaledCapture).not.toHaveBeenCalled();

    // A win confirmed the same way — already durable since #737-A, but never
    // delivered because the mount's own replay ran before areas resolved.
    fireEvent.click(screen.getByText("Confirm win"));
    await waitFor(async () => {
      const pending = await listPendingWrites("win");
      expect(pending).toHaveLength(1);
    });
    expect(mockSyncJournaledWin).not.toHaveBeenCalled();

    // The session arrives. No remount: this is `login/page.tsx`'s
    // `router.push`, simulated by firing the SAME callback the provider's
    // listener registered.
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    // The account's own copy of the presynced task, keyed by the SAME uuid —
    // without this, `mergePersistedRows` (reducerCore.ts) retires the local
    // uuid-id row the instant this read lands (a uuid-id local row absent
    // from a fresh account read is treated as already migrated elsewhere),
    // and `resolveWinIds`'s task lookup would find nothing.
    mockListExecutionReviewItems.mockResolvedValue({
      provider: "supabase",
      tasks: [
        {
          id: PRESYNCED_TASK_ID,
          user_id: PERSISTED_AREA.user_id,
          area_id: PERSISTED_AREA.id,
          project_id: null,
          source_capture_item_id: null,
          title: "Shipped the onboarding flow",
          description: null,
          status: "active",
          priority_score: null,
          priority_confidence: null,
          task_type: null,
          is_reversible: null,
          energy_type: null,
          estimated_minutes_low: null,
          estimated_minutes_high: null,
          due_at: null,
          definition_of_done: null,
          first_tiny_step: null,
          created_at: "2026-08-01T00:00:00.000Z",
          updated_at: "2026-08-01T00:00:00.000Z",
        },
      ],
      blocks: [],
      sessions: [],
      reviewEntries: [],
    });
    mockSyncJournaledCapture.mockResolvedValue({
      provider: "supabase",
      captureId: "77777777-7777-4777-8777-777777777777",
    });
    mockSyncJournaledWin.mockResolvedValue({ provider: "supabase" });

    await act(async () => {
      authListener.callback?.("SIGNED_IN", {
        user: { id: PERSISTED_AREA.user_id },
      });
      // Flushes the async sync-then-replay chain the listener kicks off —
      // `waitFor` alone races ahead of `act`'s microtask flush here because
      // the listener callback itself is synchronous even though its body is
      // not (see this repo's own note: RTL `waitFor` does not flush effects).
      await Promise.resolve();
      await Promise.resolve();
    });

    // (a) the capture's write reaches the account layer — the POST this
    // pin's contract asks for, at the boundary this test can observe without
    // a raw HTTP mock (see `syncJournaledCapture`'s own request-shape unit
    // tests in `lib/data/workflow.test.ts`).
    await waitFor(() => expect(mockSyncJournaledCapture).toHaveBeenCalled());
    // Replay carries the chosen area and binds the actual write to this
    // account across the writer's own asynchronous identity read.
    expect(mockSyncJournaledCapture).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        area_id: PERSISTED_AREA.id,
        raw_text: "Call the landlord back",
      }),
      {
        expectedUserId: PERSISTED_AREA.user_id,
        assertCurrentAccount: expect.any(Function),
      },
    );

    // (b) the win leaves the journal — ORDER was the bug: replay must run
    // strictly after `applyPersistedAreas`/`syncPersistedWorkflowRows`
    // populate the refs, or `winHandler` throws "not known on this device"
    // and re-queues itself forever.
    await waitFor(async () => {
      const pending = await listPendingWrites("win");
      expect(pending).toHaveLength(0);
    });
    expect(mockSyncJournaledWin).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ area_id: PERSISTED_AREA.id }),
    );

    // The capture leaves the journal too, once its account id is known.
    await waitFor(async () => {
      const pending = await listPendingWrites("capture");
      expect(pending).toHaveLength(0);
    });

    // #960 defect 2: the stale signed-out posture clears — same event, same
    // sync body, `markAccountSynced` at the end of it.
    await waitFor(() =>
      expect(screen.getByTestId("sync-signed-out")).toHaveTextContent("false"),
    );
    expect(screen.getByTestId("sync-message")).not.toHaveTextContent(
      SIGNED_OUT_SAVING_ON_THIS_DEVICE,
    );

    // #960 review finding 1 — POSITIVE assertion, not merely "the signed-out
    // string is gone". `markAccountSynced` reads `pendingLocalChanges`
    // SYNCHRONOUSLY, so without `runAccountSync`'s post-replay
    // `refreshPendingLocalChanges()` call, a drain that fully emptied the
    // journal (proven above: both pending counts are 0) still left the
    // masthead holding the STALE "some of your work is saved on this
    // device" fallback from before the drain — a chip that keeps claiming
    // device-only when every write has in fact synced. The account posture
    // must read `synced` with nothing left to say.
    await waitFor(() => {
      expect(screen.getByTestId("sync-account")).toHaveTextContent("synced");
    });
    expect(screen.getByTestId("sync-message").textContent).toBe("");
  });

  it("companion assertion: a genuinely signed-out session keeps showing the signed-out sentence (the fix cannot pass by deleting the state)", async () => {
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("sync-signed-out")).toHaveTextContent("true"),
    );
    expect(screen.getByTestId("sync-message")).toHaveTextContent(
      SIGNED_OUT_SAVING_ON_THIS_DEVICE,
    );

    // No SIGNED_IN ever fires. Give any stray microtask a chance to run, then
    // confirm the sentence is still exactly what it was — the listener must
    // not clear a posture that is still true.
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId("sync-signed-out")).toHaveTextContent("true");
    expect(screen.getByTestId("sync-message")).toHaveTextContent(
      SIGNED_OUT_SAVING_ON_THIS_DEVICE,
    );
  });

  // #960 review finding 2 — completeness. The two tests above both start
  // from a SIGNED-OUT mount, which never reaches
  // `runAccountSync`'s posture guard at all on the way in (the guard only
  // matters for the LISTENER's decision to re-run). The bug this test pins
  // is different: an ORDINARY signed-in fresh load — `INITIAL_SESSION`
  // firing with a session already present, no prior signed-out posture, the
  // shape a real return visit or hard reload takes. `initialSyncStatus`
  // starts `account: "checking"`, which fails the listener's own
  // `local-only`/`signedOut` guard, so the listener does nothing here BY
  // DESIGN — the mount call itself must be the one that drains the journal,
  // ordered, with no separate un-awaited replay racing it. Red on the
  // pre-review-fix code: the mount call passed no `replayAfter`, so a win
  // journalled in an earlier session (device-durable, per #737-A) was left
  // to the old un-awaited "sync on mount" replay, which could fire BEFORE
  // `persistedAreasRef` populated and had no ordering guarantee at all.
  it("an ordinary signed-in fresh load (INITIAL_SESSION, no prior signed-out posture) still drains a journalled win with no user write", async () => {
    // A win journalled in an EARLIER session (e.g. the tab crashed or was
    // closed before the account took it) — present in the device journal
    // before this mount even starts, exactly like a real reload.
    await journalWinWrite({
      workflowTaskId: PRESYNCED_TASK_ID,
      persistedTaskId: PRESYNCED_TASK_ID,
      persistedAreaId: null,
      title: "Shipped the onboarding flow",
      detail: null,
      occurredAt: "2026-08-29",
    });

    seedSessionStorageWithPresyncedTask();

    // Signed in from the very first paint — `listAreas` succeeds on attempt
    // 1, never throwing the signed-out shape the other two tests rely on.
    //
    // Deliberately delayed (a real macrotask, not a microtask): without this,
    // every mocked promise in this file resolves in the same microtask tick,
    // and a race between two un-awaited calls can accidentally land in the
    // "lucky" order every single run — proving nothing about whether an
    // ORDERING GUARANTEE exists versus mere scheduling coincidence. Forcing
    // `listAreas` to resolve LATER than an un-awaited `replayJournaledWrites`
    // call would (fake-indexeddb's own round trip) is what makes this test
    // RED, deterministically, on the pre-review-fix mount effect (which fired
    // the replay independently of this call, so a slow `listAreas` meant the
    // replay ran first, found `persistedAreasRef` still empty, and had no
    // second chance) and GREEN, deterministically, once the mount path is a
    // single ordered chain (`runAccountSync({ replayAfter: true })`), which
    // by construction cannot run the replay before this promise settles no
    // matter how long it takes.
    mockListAreas.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(
            () => resolve({ provider: "supabase", areas: [PERSISTED_AREA] }),
            30,
          );
        }),
    );
    mockListExecutionReviewItems.mockResolvedValue({
      provider: "supabase",
      tasks: [
        {
          id: PRESYNCED_TASK_ID,
          user_id: PERSISTED_AREA.user_id,
          area_id: PERSISTED_AREA.id,
          project_id: null,
          source_capture_item_id: null,
          title: "Shipped the onboarding flow",
          description: null,
          status: "active",
          priority_score: null,
          priority_confidence: null,
          task_type: null,
          is_reversible: null,
          energy_type: null,
          estimated_minutes_low: null,
          estimated_minutes_high: null,
          due_at: null,
          definition_of_done: null,
          first_tiny_step: null,
          created_at: "2026-08-01T00:00:00.000Z",
          updated_at: "2026-08-01T00:00:00.000Z",
        },
      ],
      blocks: [],
      sessions: [],
      reviewEntries: [],
    });
    mockSyncJournaledWin.mockResolvedValue({ provider: "supabase" });

    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );

    // No click, no auth event fired by this test — the auth listener may or
    // may not fire INITIAL_SESSION on its own in this fake client (it never
    // does; `authListener.callback` is only invoked explicitly elsewhere in
    // this file), so this is deliberately proving the MOUNT path alone
    // drains the journal, exactly the completeness gap finding 2 named.
    await waitFor(async () => {
      const pending = await listPendingWrites("win");
      expect(pending).toHaveLength(0);
    });
    expect(mockSyncJournaledWin).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ source_task_id: PRESYNCED_TASK_ID }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("sync-account")).toHaveTextContent("synced");
    });
  });

  // #967: a daily close journalled in an earlier session (device closed the
  // day while the account was unreachable) must not lose its closed-day
  // truth once the mount's own replay delivers it. Mirrors the win test
  // above's shape (a pre-seeded journal entry, a signed-in fresh mount) for
  // the review lane instead, with one addition wins don't need:
  // `syncPersistedWorkflowRows` (called BEFORE replay) already reads reviews
  // once, so the mock must answer that FIRST read with nothing and only a
  // LATER read with the delivered row — that sequencing is what proves the
  // transfer this fix adds, not merely that the review eventually reaches
  // the account.
  it("a successful daily-review replay transfers closed-day truth to the account before the journal refresh clears it (#967)", async () => {
    const day = "2026-08-29";

    await journalReviewWrite({
      workflowAreaId: null,
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: day,
      periodEnd: day,
      summaryJson: {},
    });

    seedSessionStorageWithPresyncedTask();

    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });

    // The FIRST account read — inside `syncPersistedWorkflowRows`, which
    // `runAccountSync` calls BEFORE replay — sees no reviews yet, but DOES
    // carry the account's own copy of the presynced task, exactly like the
    // "ordinary signed-in fresh load" test above: without it, THIS read's own
    // (unrelated, real, always-dispatched) whole-workflow merge would retire
    // the uuid-id local task row on the spot, before replay even runs, and
    // the concurrent-state assertion below would prove nothing. This is the
    // exact "GET [] -> POST 201 -> no further GET" moment from the CI trace
    // (`pr987-signed-in-diagnosis.md`, finding 1) for reviews specifically.
    mockListExecutionReviewItems.mockResolvedValueOnce({
      provider: "supabase",
      tasks: [
        {
          id: PRESYNCED_TASK_ID,
          user_id: PERSISTED_AREA.user_id,
          area_id: PERSISTED_AREA.id,
          project_id: null,
          source_capture_item_id: null,
          title: "Shipped the onboarding flow",
          description: null,
          status: "active",
          priority_score: null,
          priority_confidence: null,
          task_type: null,
          is_reversible: null,
          energy_type: null,
          estimated_minutes_low: null,
          estimated_minutes_high: null,
          due_at: null,
          definition_of_done: null,
          first_tiny_step: null,
          created_at: "2026-08-01T00:00:00.000Z",
          updated_at: "2026-08-01T00:00:00.000Z",
        },
      ],
      blocks: [],
      sessions: [],
      reviewEntries: [],
    });
    // #967 CI repair (PR993, 34759295095): `journalled-closed-days` clears
    // in a SEPARATE, later step than `accountClosedDays` is set —
    // `runAccountSync` awaits `readbackAccountReviewClosedDays` (which sets
    // `accountClosedDays` directly) and only THEN, if confirmed, awaits
    // `refreshJournalledDurableState()`, whose OWN `listPendingWrites()`
    // read is what clears the device tier. Both tiers legitimately report
    // the day closed at once in between; that overlap is SAFE
    // (`resolveDayClose`'s union still reads "closed" either way) and is
    // exactly what #967 intends — only BOTH tiers empty is forbidden. A
    // synchronous assertion right after the first tier updates cannot tell
    // whether the second has run yet, which is what let CI fail here once.
    //
    // `accountReadbackResponded` is the named lifecycle gate: true once the
    // account readback's own `listExecutionReviewItems` call has been asked
    // to respond with the confirmed review rows — the one signal that
    // reliably precedes the specific `listPendingWrites()` call this test
    // needs to hold, regardless of how many other journal reads happen
    // before it.
    let accountReadbackResponded = false;
    // The SECOND account read is `readbackAccountReviewClosedDays`'s own —
    // this fix's seam. Its `tasks` come back EMPTY on purpose: if this seam
    // ever dispatched what it reads (the #984 failure mode it exists to
    // avoid), `mergePersistedRows` would retire the presynced task the
    // moment this response landed, and `task-count` below would drop to 0.
    mockListExecutionReviewItems.mockImplementation(async () => {
      accountReadbackResponded = true;
      return {
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [
          {
            id: "44444444-4444-4444-8444-444444444444",
            user_id: PERSISTED_AREA.user_id,
            area_id: null,
            review_type: "daily",
            period_start: day,
            period_end: day,
            summary_json: {},
            created_at: "2026-08-29T00:00:00.000Z",
          },
        ],
      };
    });
    mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });

    // Defer the FIRST journal read that starts once the readback has
    // responded — the confirmation-gated `refreshJournalledDurableState()`
    // call, the only thing that can clear `journalledClosedDays`. Same
    // named `mockListPendingWrites` seam the stale-read/ordering tests
    // above use — no new mock, no sleep, no production hook.
    let releaseJournalRead!: (
      value: Awaited<ReturnType<typeof listPendingWrites>>,
    ) => void;
    let journalReadIntercepted = false;
    mockListPendingWrites.mockImplementation((entity) => {
      if (
        entity === undefined &&
        accountReadbackResponded &&
        !journalReadIntercepted
      ) {
        journalReadIntercepted = true;
        return new Promise((resolve) => {
          releaseJournalRead = resolve;
        });
      }
      return listPendingWritesActual(entity);
    });

    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );

    // The journalled review drains — the replay succeeded and reached the
    // account (the part that already worked before this fix).
    await waitFor(async () => {
      const pending = await listPendingWritesActual("review");
      expect(pending).toHaveLength(0);
    });
    expect(mockSyncJournaledReviewEntry).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ review_type: "daily", period_start: day }),
    );

    // #967 — the regression this test pins: the day must read closed from
    // the ACCOUNT tier once the replay delivered it. Before this fix,
    // `accountClosedDays` stayed at its pre-replay (empty) snapshot forever
    // within this pass — nothing re-read it after the POST succeeded.
    await waitFor(() => {
      expect(screen.getByTestId("account-closed-days")).toHaveTextContent(day);
    });
    // SAFE OVERLAP, explicitly observed: with that read held open, the
    // device tier has NOT cleared yet — both tiers report the day closed at
    // once. This is the exact moment the old assertion (checked
    // synchronously, with no such hold) could land in and wrongly fail; here
    // it is the documented, asserted, correct intermediate state, not a race.
    await waitFor(() => {
      expect(journalReadIntercepted).toBe(true);
    });
    expect(screen.getByTestId("journalled-closed-days")).toHaveTextContent(day);
    // Concurrent unrelated state preservation holds THROUGH the overlap too.
    expect(screen.getByTestId("task-count")).toHaveTextContent("1");

    // Release the held read with the REAL current journal contents (the
    // review entry is already gone — replay drained it above) — the
    // no-loss handoff invariant completes: the device tier is now safe to
    // clear because the account tier already, verifiably, carries the day.
    releaseJournalRead(await listPendingWritesActual());

    await waitFor(() => {
      expect(
        screen.getByTestId("journalled-closed-days"),
      ).not.toHaveTextContent(day);
    });
    // Still there — the account tier is untouched by this release.
    expect(screen.getByTestId("account-closed-days")).toHaveTextContent(day);
    // Concurrent unrelated state preservation: the presynced task, confirmed
    // by the FIRST account read above, must still be there. This is the
    // #984 failure mode `readbackAccountReviewClosedDays` is deliberately
    // narrower to avoid — its own (empty-tasks) response must never reach
    // `mergePersistedRows`.
    expect(screen.getByTestId("task-count")).toHaveTextContent("1");
  });

  // #967 review, negative case 1/3: a successful account read is not itself
  // proof of the specific day replay just delivered — it must also NAME that
  // day among its daily reviews before the caller may treat device evidence
  // as safe to drop.
  it("a successful account read that OMITS the just-replayed day does not clear its device-tier evidence (#967 review)", async () => {
    const day = "2026-08-30";
    // A marker day, distinct from `day`, on the readback's own response —
    // its appearance in `account-closed-days` is the deterministic signal
    // that the readback has completed (a fixed sleep would otherwise be the
    // only way to know), without asserting anything about `day` itself yet.
    const marker = "1900-01-01";

    await journalReviewWrite({
      workflowAreaId: null,
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: day,
      periodEnd: day,
      summaryJson: {},
    });

    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    mockListExecutionReviewItems.mockResolvedValueOnce({
      provider: "supabase",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: [],
    });
    // The readback's own read answers `provider: "supabase"` (success) but
    // its `reviewEntries` do not include `day` — exactly the "delayed,
    // stale, or wrong read" scenario the contract named. The marker day
    // lets the test observe completion without asserting on `day` itself.
    mockListExecutionReviewItems.mockResolvedValue({
      provider: "supabase",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: [
        {
          id: "55555555-5555-4555-8555-555555555555",
          user_id: PERSISTED_AREA.user_id,
          area_id: null,
          review_type: "daily",
          period_start: marker,
          period_end: marker,
          summary_json: {},
          created_at: "1900-01-01T00:00:00.000Z",
        },
      ],
    });
    mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });

    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );

    await waitFor(async () => {
      const pending = await listPendingWrites("review");
      expect(pending).toHaveLength(0);
    });
    // Deterministic completion signal for the readback itself (not just the
    // replay that precedes it).
    await waitFor(() => {
      expect(screen.getByTestId("account-closed-days")).toHaveTextContent(
        marker,
      );
    });

    // The account tier must not claim `day` — the read genuinely did not
    // confirm it.
    expect(screen.getByTestId("account-closed-days")).not.toHaveTextContent(
      day,
    );
    // The device tier's evidence for `day` — populated by the ordinary
    // "sync on mount" effect's own `refreshJournalledDurableState()` call
    // before replay drained the journal — must survive: the readback's
    // return value gated OFF the later refresh that would otherwise have
    // re-derived (and cleared) it from the now-empty journal.
    expect(screen.getByTestId("journalled-closed-days")).toHaveTextContent(day);
  });

  // #967 review, negative case 2/3: a thrown read must behave exactly like a
  // missing period — no account confirmation invented, no device evidence
  // dropped.
  it("a failed account read does not clear device-tier evidence and does not invent account confirmation (#967 review)", async () => {
    const day = "2026-08-31";

    await journalReviewWrite({
      workflowAreaId: null,
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: day,
      periodEnd: day,
      summaryJson: {},
    });

    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    mockListExecutionReviewItems.mockResolvedValueOnce({
      provider: "supabase",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: [],
    });
    // The readback's own read throws — a network error, not a "mock"
    // provider or an empty result.
    mockListExecutionReviewItems.mockRejectedValue(
      new Error("network unavailable"),
    );
    mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });

    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );

    await waitFor(async () => {
      const pending = await listPendingWrites("review");
      expect(pending).toHaveLength(0);
    });
    // No positive completion signal is possible here (the read never
    // succeeds), so wait for the account-sync posture itself to settle —
    // `markAccountSynced` is the last thing `runAccountSync` does, strictly
    // after the readback attempt has already rejected and been caught.
    await waitFor(() => {
      expect(screen.getByTestId("sync-account")).toHaveTextContent("synced");
    });

    expect(screen.getByTestId("account-closed-days")).not.toHaveTextContent(
      day,
    );
    expect(screen.getByTestId("journalled-closed-days")).toHaveTextContent(day);
  });

  // #967 review, negative case 3/3, widened by the #967 follow-up review's
  // finding 1: a session that changes ANYWHERE between the pre-replay
  // identity capture and the readback's own post-read check — not merely
  // during the readback's own account read — must never let another
  // identity's account state land on this tab. The mock sequencing below
  // spans that full replay-to-read gap (see the inline comment at the
  // `mockGetUser` call), which is exactly the window the follow-up review
  // found the original before/after-inside-the-helper shape could not see:
  // a "before" fetched only at the helper's own start would already observe
  // a session that changed during replay, comparing a changed identity
  // against itself and finding no change at all.
  it("a session change mid-readback is not applied and does not clear device-tier evidence (#967 review)", async () => {
    const day = "2026-09-01";
    const userA = PERSISTED_AREA.user_id;
    const userB = "99999999-9999-4999-8999-999999999999";

    await journalReviewWrite({
      workflowAreaId: null,
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: day,
      periodEnd: day,
      summaryJson: {},
    });

    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    mockListExecutionReviewItems.mockResolvedValueOnce({
      provider: "supabase",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: [],
    });
    // The readback's own read DOES confirm `day` — if the identity check
    // were skipped, this alone would (wrongly) authorize the clear.
    mockListExecutionReviewItems.mockResolvedValue({
      provider: "supabase",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: [
        {
          id: "66666666-6666-4666-8666-666666666666",
          user_id: userA,
          area_id: null,
          review_type: "daily",
          period_start: day,
          period_end: day,
          summary_json: {},
          created_at: "2026-09-01T00:00:00.000Z",
        },
      ],
    });
    mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });

    // The first two reads bind area/workflow hydration to A. The third
    // captures `expectedUserId` before the journal snapshot/replay.
    // Answering A through that capture and B every time after means the
    // switch spans the ENTIRE gap between those two calls — snapshot,
    // replay, and the readback's own read all happen while this mock is
    // already answering B, matching the follow-up review's "replay-to-read
    // gap" scenario rather than a change during the read alone.
    mockGetUser
      .mockReset()
      .mockResolvedValueOnce({ data: { user: { id: userA } }, error: null })
      .mockResolvedValueOnce({ data: { user: { id: userA } }, error: null })
      .mockResolvedValueOnce({ data: { user: { id: userA } }, error: null })
      .mockResolvedValue({ data: { user: { id: userB } }, error: null });

    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );

    await waitFor(async () => {
      const pending = await listPendingWrites("review");
      expect(pending).toHaveLength(0);
    });
    await waitFor(() => {
      expect(screen.getByTestId("sync-account")).toHaveTextContent("synced");
    });

    // B's response — even though it genuinely names `day` — must not be
    // applied to this tab.
    expect(screen.getByTestId("account-closed-days")).not.toHaveTextContent(
      day,
    );
    expect(screen.getByTestId("journalled-closed-days")).toHaveTextContent(day);
  });

  // #967 follow-up review, finding 2: a failed pre-replay snapshot must not
  // be treated as "nothing was pending" — that would make the readback's own
  // `every(...)` vacuously true and authorize clearing device-tier evidence
  // for a day this pass never actually confirmed. Replay and the readback
  // itself still run and still succeed here (mirroring the review's own
  // "lets replay/readback continue" framing) — only the pre-replay
  // `listPendingWrites("review")` snapshot fails.
  it("a failed pre-replay snapshot does not authorize clearing device-tier evidence, even though replay and readback continue (#967 follow-up review)", async () => {
    const day = "2026-09-02";

    await journalReviewWrite({
      workflowAreaId: null,
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: day,
      periodEnd: day,
      summaryJson: {},
    });

    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    mockListExecutionReviewItems.mockResolvedValueOnce({
      provider: "supabase",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: [],
    });
    // The readback's own read succeeds AND genuinely names `day` — if the
    // snapshot-failure guard were missing, this alone would (wrongly)
    // authorize the clear, since `expectedDailyPeriods` would be an empty
    // array and `[].every(...)` is vacuously `true` regardless of what this
    // response contains.
    mockListExecutionReviewItems.mockResolvedValue({
      provider: "supabase",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: [
        {
          id: "77777777-7777-4777-8777-777777777777",
          user_id: PERSISTED_AREA.user_id,
          area_id: null,
          review_type: "daily",
          period_start: day,
          period_end: day,
          summary_json: {},
          created_at: "2026-09-02T00:00:00.000Z",
        },
      ],
    });
    mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });

    // Only the pre-replay snapshot call (`listPendingWrites("review")`)
    // fails. `replayPendingWritesUnlocked`'s own no-arg call, and every other
    // test's use of the real journal, are untouched.
    mockListPendingWrites.mockImplementation((entity) => {
      if (entity === "review") {
        return Promise.reject(new Error("indexeddb read failed"));
      }
      return listPendingWritesActual(entity);
    });

    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );

    // Replay still drains the journal — the snapshot failure is upstream of
    // replay and does not block it.
    await waitFor(async () => {
      const pending = await listPendingWritesActual("review");
      expect(pending).toHaveLength(0);
    });
    // The readback itself still runs and still confirms `day` on the account
    // tier — this proves the guard is specifically about the CLEARANCE
    // decision, not about suppressing the readback or its own truthful
    // account-tier update.
    await waitFor(() => {
      expect(screen.getByTestId("account-closed-days")).toHaveTextContent(day);
    });

    // Despite the account tier confirming `day`, the failed snapshot must
    // still refuse the journal-derived clearance: the device tier's evidence
    // survives.
    expect(screen.getByTestId("journalled-closed-days")).toHaveTextContent(day);
  });

  // #967 final-candidate review: a wrong-user row must refuse the WHOLE
  // readback before `setAccountClosedDays` runs, not just get filtered out
  // of the array passed to it. An A-to-B-to-A read (identity checks both see
  // A; a B row rides along in the response body anyway) previously still
  // called `setAccountClosedDays` with the filtered (A-only, now missing the
  // stray B row) array — which, for a response containing ONLY a B row,
  // means an EMPTY array, silently erasing A's real, previously-confirmed
  // account evidence for no reason visible to the caller.
  it("a wrong-user row in an otherwise same-identity response does not erase the account's existing closed-day evidence (#967 final-candidate review)", async () => {
    const markerDay = "1800-01-01";
    const day = "2026-09-03";
    const userA = PERSISTED_AREA.user_id;
    const userB = "99999999-9999-4999-8999-999999999999";

    await journalReviewWrite({
      workflowAreaId: null,
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: day,
      periodEnd: day,
      summaryJson: {},
    });

    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    // The FIRST account read (`syncPersistedWorkflowRows`, before replay)
    // seeds A's real, already-confirmed account evidence for `markerDay` —
    // the thing this test proves must survive.
    mockListExecutionReviewItems.mockResolvedValueOnce({
      provider: "supabase",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: [
        {
          id: "88888888-8888-4888-8888-888888888888",
          user_id: userA,
          area_id: null,
          review_type: "daily",
          period_start: markerDay,
          period_end: markerDay,
          summary_json: {},
          created_at: "1800-01-01T00:00:00.000Z",
        },
      ],
    });
    // The readback's own (second) read: `getUser()` will answer A both
    // before and after (the `beforeEach` default, left untouched by this
    // test), but the response body itself carries a B row — the "mixed/
    // wrong-user fixture" the review named as unproven by the existing
    // A-to-B account-switch test, which only changes the mocked identity,
    // never the row content.
    mockListExecutionReviewItems.mockResolvedValue({
      provider: "supabase",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: [
        {
          id: "99999999-8888-4888-8888-888888888888",
          user_id: userB,
          area_id: null,
          review_type: "daily",
          period_start: day,
          period_end: day,
          summary_json: {},
          created_at: "2026-09-03T00:00:00.000Z",
        },
      ],
    });
    mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });

    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );

    await waitFor(async () => {
      const pending = await listPendingWrites("review");
      expect(pending).toHaveLength(0);
    });
    // No positive completion signal names this pass (the readback is
    // refused, so nothing it does is observable) — wait for the account-sync
    // posture itself to settle, the last thing `runAccountSync` does.
    await waitFor(() => {
      expect(screen.getByTestId("sync-account")).toHaveTextContent("synced");
    });

    // A's real, previously-confirmed marker survives — the wrong-user row
    // must not have authorized overwriting it, empty or otherwise.
    expect(screen.getByTestId("account-closed-days")).toHaveTextContent(
      markerDay,
    );
    // B's row must never land on this tab.
    expect(screen.getByTestId("account-closed-days")).not.toHaveTextContent(
      day,
    );
    // The refused readback must not authorize journal-derived clearance
    // either — the device tier's evidence for `day` survives.
    expect(screen.getByTestId("journalled-closed-days")).toHaveTextContent(day);
  });

  // #967 visibility: a queued write whose last account-save attempt is
  // known to have failed (`durability/pendingWriteJournal.ts`'s own
  // `last_attempt_failed`, set by `markPendingWriteAttemptFailed` when a
  // replay attempt throws) must become visible through
  // `syncStatus.pendingSaveFailed`, derived on `refreshJournalledDurableState`'s
  // existing `listPendingWrites()` read — no new watcher or read loop.
  describe("pendingSaveFailed (#967 visibility)", () => {
    it("becomes visible after a failed replay attempt, is STILL visible (actual notice, not just the flag) after a provider remount whose own recovery attempt has not resolved yet, then clears once that attempt actually succeeds", async () => {
      const day = "2026-09-10";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      // The FIRST replay attempt for this entry rejects — the real shape
      // `markPendingWriteAttemptFailed` reacts to (a per-handler throw
      // inside `replayPendingWritesUnlocked`), not a mock-provider response.
      mockSyncJournaledReviewEntry.mockRejectedValueOnce(
        new Error("server rejected the review"),
      );

      const first = render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      // The failed attempt leaves the write JOURNALLED (not drained) —
      // replay's fault isolation retries it later rather than discarding it.
      await waitFor(async () => {
        const pending = await listPendingWrites("review");
        expect(pending).toHaveLength(1);
      });
      await waitFor(() => {
        expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
          "true",
        );
      });
      // The ACTUAL composed notice, not just the raw flag — its own
      // `waitFor`, since `pendingLocalChanges` and `pendingSaveFailed` are
      // set by separate calls and can land on different renders.
      await waitFor(() => {
        expect(screen.getByTestId("notice-tone")).toHaveTextContent("alarm");
      });
      // Visible through the NEW field, not by way of the account posture —
      // one rejected write must not be reported as the whole account
      // erroring, which would be a false, broader claim.
      expect(screen.getByTestId("sync-account")).toHaveTextContent("synced");

      first.unmount();

      // #967 root/independent review: hold the SECOND mount's own recovery
      // attempt open (a real pending promise, never resolved until this
      // test says so) so the assertion below cannot pass merely because the
      // mock happened to resolve before any check ran.
      let resolveSecondAttempt!: (value: { provider: "supabase" }) => void;
      mockSyncJournaledReviewEntry.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSecondAttempt = resolve;
        }),
      );

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      // The durable evidence SURVIVED the remount (fake-indexeddb persists
      // across the unmount, exactly like a real reload would) — the fresh
      // provider's own mount-time journal read (independent of, and faster
      // than, its OWN still-in-flight replay attempt above) confirms this
      // BEFORE recovery has had any chance to complete.
      await waitFor(() => {
        expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
          "true",
        );
      });
      await waitFor(() => {
        expect(screen.getByTestId("notice-tone")).toHaveTextContent("alarm");
      });
      expect(screen.getByTestId("notice-message")).toHaveTextContent(
        ACCOUNT_SAVE_FAILED,
      );
      // The write is STILL held open above — not yet actually resent.
      await waitFor(async () => {
        const pending = await listPendingWrites("review");
        expect(pending).toHaveLength(1);
      });

      // NOW release recovery.
      resolveSecondAttempt({ provider: "supabase" });

      await waitFor(async () => {
        const pending = await listPendingWrites("review");
        expect(pending).toHaveLength(0);
      });
      await waitFor(() => {
        expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
          "false",
        );
      });
      expect(screen.getByTestId("notice-tone")).not.toHaveTextContent("alarm");
    });

    it("stays calm for an ordinary queued write whose first attempt simply hasn't landed yet", async () => {
      const day = "2026-09-11";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      // No rejection anywhere — an ordinary successful drain.
      mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      await waitFor(async () => {
        const pending = await listPendingWrites("review");
        expect(pending).toHaveLength(0);
      });
      expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
        "false",
      );
    });

    it("a journal read failure never fabricates failed-save visibility", async () => {
      // No journalled write at all this time — the point is that a broken
      // READ must not invent a failure that was never confirmed, not that a
      // real failure gets hidden.
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      // Every `listPendingWrites()` call this pass rejects — the read
      // `refreshJournalledDurableState` (and replay's own internal read)
      // depend on is entirely unavailable, not merely slow.
      mockListPendingWrites.mockRejectedValue(
        new Error("indexeddb unavailable"),
      );

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      // No positive signal names a broken journal read, so wait for the
      // account-sync posture itself to settle — best-effort read failures
      // never block `markAccountSynced`.
      await waitFor(() => {
        expect(screen.getByTestId("sync-account")).toHaveTextContent("synced");
      });

      expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
        "false",
      );
    });

    // #967 root/independent review, finding 1 (identity half): the
    // post-replay call to `refreshPendingSaveFailed` rechecks the identity
    // `runAccountSync` captured before replay against a fresh `getUser()`
    // after its own journal read resolves — a session change spanning
    // exactly that window must not let the result apply.
    it("a session change mid-read for the failure-flag pass does not apply its result, even though the write genuinely failed", async () => {
      const day = "2026-09-12";
      const userA = PERSISTED_AREA.user_id;
      const userB = "99999999-9999-4999-8999-999999999999";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      // The write genuinely, durably fails this pass — ground truth for
      // the journal itself, independent of what the identity check does.
      mockSyncJournaledReviewEntry.mockRejectedValue(
        new Error("server rejected the review"),
      );

      // Two A hydration reads precede replay. Its own read sees A; the
      // post-read pending-save check sees B. The later readback sees A.
      mockGetUser
        .mockReset()
        .mockResolvedValueOnce({ data: { user: { id: userA } }, error: null })
        .mockResolvedValueOnce({ data: { user: { id: userA } }, error: null })
        .mockResolvedValueOnce({ data: { user: { id: userA } }, error: null })
        .mockResolvedValueOnce({ data: { user: { id: userB } }, error: null })
        .mockResolvedValue({ data: { user: { id: userA } }, error: null });

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      await waitFor(async () => {
        const pending = await listPendingWrites("review");
        expect(pending[0]?.last_attempt_failed).toBe(true);
      });
      await waitFor(() => {
        expect(screen.getByTestId("sync-account")).toHaveTextContent("synced");
      });

      // The mismatched pass's own result must never have applied.
      expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
        "false",
      );
    });

    // #967 root/independent review, finding 1 (generation half): a newer
    // read starting anywhere invalidates an older one's eventual
    // completion, even when the older one started FIRST but resolves LAST.
    it("a newer failed-write read wins over an older, slower pre-failure read that resolves after it", async () => {
      const day = "2026-09-13";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      // This pass's own replay attempt genuinely fails the write.
      mockSyncJournaledReviewEntry.mockRejectedValue(
        new Error("server rejected the review"),
      );

      // Intercept ONLY the very first no-arg `listPendingWrites()` call —
      // structurally, that is the unconditional "sync on mount" effect's
      // own `refreshJournalledDurableState()` call, which starts almost
      // immediately and does not depend on replay; `refreshPendingSaveFailed`
      // (the NEWER read, by construction — it only starts once replay has
      // resolved) reaches its own `listPendingWrites()` call several awaits
      // later. Held open here, so it is the one that resolves LAST.
      let releaseOlderRead!: (
        value: Awaited<ReturnType<typeof listPendingWrites>>,
      ) => void;
      let olderReadIntercepted = false;
      mockListPendingWrites.mockImplementation((entity) => {
        if (entity === undefined && !olderReadIntercepted) {
          olderReadIntercepted = true;
          return new Promise((resolve) => {
            releaseOlderRead = resolve;
          });
        }
        return listPendingWritesActual(entity);
      });

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      // The newer read (`refreshPendingSaveFailed`, gated behind replay)
      // completes normally and applies `true`.
      await waitFor(() => {
        expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
          "true",
        );
      });

      // NOW resolve the older, slower read — with the STALE snapshot it
      // actually captured: the write BEFORE this pass's replay failed it.
      releaseOlderRead([
        {
          entity: "review",
          client_write_id: "stale-pre-failure-snapshot",
          payload: {
            review_type: "daily",
            period_start: day,
            period_end: day,
          },
          created_at: new Date().toISOString(),
          // deliberately no `last_attempt_failed` — the state as it was
          // before this pass's replay ran.
        },
      ] as unknown as Awaited<ReturnType<typeof listPendingWrites>>);

      // Give the now-resolved older read a tick to (wrongly, if the
      // generation guard were missing) apply.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
        "true",
      );
      // #967 typed failure category: the same generation guard covers this
      // field too — the stale, pre-failure snapshot (with no
      // `last_attempt_failure_kind` at all) must not overwrite the newer
      // read's own result.
      expect(screen.getByTestId("pending-save-failure-kind")).toHaveTextContent(
        "unknown",
      );
    });

    // #967 root/independent review, finding 1 (generation half, mirrored
    // for recovery): the same guard must not let a stale "still failed"
    // read resurrect the flag after a newer, confirmed successful drain.
    it("an older, slower failed-write read does not resurrect a stale failure after a newer successful drain resolves first", async () => {
      const day = "2026-09-14";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });

      // FIRST mount: the write genuinely fails once — establishes real,
      // durable `last_attempt_failed: true` ground truth in the journal.
      mockSyncJournaledReviewEntry.mockRejectedValueOnce(
        new Error("server rejected the review"),
      );
      const first = render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      await waitFor(() => {
        expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
          "true",
        );
      });
      first.unmount();

      // SECOND mount: this pass's OWN replay attempt succeeds, draining the
      // write for real. The OLDER read (the unconditional mount effect,
      // structurally the first no-arg call — see the test above) is held
      // open so it captures the STILL-true pre-drain snapshot, while the
      // NEWER read (`refreshPendingSaveFailed`, gated behind replay)
      // resolves normally, ahead of it, with the correct `false`.
      mockSyncJournaledReviewEntry.mockResolvedValue({
        provider: "supabase",
      });

      let releaseOlderRead!: (
        value: Awaited<ReturnType<typeof listPendingWrites>>,
      ) => void;
      let olderReadIntercepted = false;
      mockListPendingWrites.mockImplementation((entity) => {
        if (entity === undefined && !olderReadIntercepted) {
          olderReadIntercepted = true;
          return new Promise((resolve) => {
            releaseOlderRead = resolve;
          });
        }
        return listPendingWritesActual(entity);
      });

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      // The newer read applies the correct `false` — the successful drain.
      await waitFor(async () => {
        const pending = await listPendingWritesActual("review");
        expect(pending).toHaveLength(0);
      });
      await waitFor(() => {
        expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
          "false",
        );
      });

      // NOW resolve the older, slower read with the STALE still-failed
      // snapshot it actually captured on this mount — it started FIRST but
      // is completing LAST.
      releaseOlderRead([
        {
          entity: "review",
          client_write_id: "stale-still-failed-snapshot",
          payload: {
            review_type: "daily",
            period_start: day,
            period_end: day,
          },
          created_at: new Date().toISOString(),
          last_attempt_failed: true,
          last_attempt_failed_at: new Date().toISOString(),
        },
      ] as unknown as Awaited<ReturnType<typeof listPendingWrites>>);

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
        "false",
      );
      // #967 provider/journal review, omission 1: the same generation guard
      // must reject the stale category too — recovery already cleared it to
      // absent, and the stale (legacy-shaped, no kind field) snapshot must
      // not resurrect one.
      expect(screen.getByTestId("pending-save-failure-kind")).toHaveTextContent(
        "",
      );
    });

    // #967 root/independent review, finding 4 (the "insufficient" half): a
    // failed refresh must preserve a previously ESTABLISHED true value, not
    // just leave an initially-false one alone (already covered above).
    //
    // #967 provider/journal review, omission 2: also preserve a previously
    // CONFIRMED VISIBLE typed category — the first mount fails with a
    // genuine known `PersistenceWriteError` (not a plain `Error`) so both
    // `pendingSaveFailed` and `pendingSaveFailureKind` have real, non-default
    // values before the read failure hits.
    it("a failed refresh preserves a previously established TRUE failure state and its known category, not just an initially false/absent one", async () => {
      const day = "2026-09-15";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });

      // FIRST mount: establishes real, durable `true` AND a real, durable
      // known category.
      mockSyncJournaledReviewEntry.mockRejectedValueOnce(
        new PersistenceWriteError(
          "Google calendar RPC is not supported.",
          "server-capability-missing",
        ),
      );
      const first = render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      await waitFor(() => {
        expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
          "true",
        );
      });
      await waitFor(() => {
        expect(
          screen.getByTestId("pending-save-failure-kind"),
        ).toHaveTextContent("server-capability-missing");
      });
      first.unmount();

      // SECOND mount: hold ITS OWN recovery attempt open so
      // `refreshPendingSaveFailed` (the later read) has not run yet when
      // every SUBSEQUENT journal read is switched to fail.
      let resolveSecondAttempt!: (value: { provider: "supabase" }) => void;
      mockSyncJournaledReviewEntry.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSecondAttempt = resolve;
        }),
      );

      let rejectSubsequentReads = false;
      mockListPendingWrites.mockImplementation((entity) => {
        if (rejectSubsequentReads) {
          return Promise.reject(new Error("indexeddb read failed"));
        }
        return listPendingWritesActual(entity);
      });

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      // The mount's own unconditional (identity-free) read confirms the
      // still-genuinely-failed journal BEFORE this pass's own recovery
      // attempt has resolved — the same checkpoint the remount test above
      // uses.
      await waitFor(() => {
        expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
          "true",
        );
      });
      await waitFor(() => {
        expect(
          screen.getByTestId("pending-save-failure-kind"),
        ).toHaveTextContent("server-capability-missing");
      });

      // From THIS point on, every further journal read fails —
      // specifically, `refreshPendingSaveFailed`'s own read, which has not
      // run yet: it is still gated behind the held-open replay attempt.
      rejectSubsequentReads = true;

      // Release recovery — replay succeeds and removes the entry for real,
      // but `refreshPendingSaveFailed`'s own re-read of the (now genuinely
      // empty) journal fails, so it cannot apply the new, correct `false`.
      resolveSecondAttempt({ provider: "supabase" });

      await waitFor(async () => {
        const pending = await listPendingWritesActual("review");
        expect(pending).toHaveLength(0);
      });
      // The failed refresh must not have cleared the previously TRUE state
      // or the previously visible known category.
      expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
        "true",
      );
      expect(screen.getByTestId("pending-save-failure-kind")).toHaveTextContent(
        "server-capability-missing",
      );
    });

    // #967 root/independent review, finding 2's own required test: the
    // failure-only refresh must not touch any of the four legacy journal
    // arrays, even as some of their own entries actually drain this pass.
    it.each([false, true])(
      "keeps the delivered win visible after the journal's own notification (old read last %s)",
      async (last) => {
        const heldDay = "2026-09-17";
        await journalReviewWrite({
          workflowAreaId: null,
          persistedAreaId: null,
          reviewType: "daily",
          periodStart: heldDay,
          periodEnd: heldDay,
          summaryJson: {},
        });
        const win = {
          source_task_id: PRESYNCED_TASK_ID,
          title: "Finished a checklist",
          occurred_at: "2026-09-16T00:00:00.000Z",
        };
        await journalWinWrite({
          workflowTaskId: PRESYNCED_TASK_ID,
          persistedTaskId: PRESYNCED_TASK_ID,
          persistedAreaId: PERSISTED_AREA.id,
          title: win.title,
          detail: null,
          occurredAt: win.occurred_at,
        });
        mockListAreas.mockResolvedValue({
          provider: "supabase",
          areas: [PERSISTED_AREA],
        });
        mockSyncJournaledReviewEntry.mockRejectedValue(new Error("Offline"));
        let delivered = false;
        mockListWinRecords.mockImplementation(async () => ({
          provider: "supabase",
          winRecords: delivered ? [win] : [],
        }));
        let releaseOld!: () => void;
        if (last) {
          mockListWinRecords.mockImplementationOnce(async () => {
            await new Promise<void>((resolve) => {
              releaseOld = resolve;
            });
            return { provider: "supabase", winRecords: [] };
          });
        }
        mockSyncJournaledWin.mockImplementation(async () => {
          delivered = true;
          return { provider: "supabase" };
        });
        render(
          <WorkflowProvider>
            <Harness />
          </WorkflowProvider>,
        );
        await waitFor(() =>
          expect(observedWorkflow.areasReadbackSettled).toBe(true),
        );
        expect(await listPendingWrites("win")).toEqual([]);
        // Wait for the journal's own notification. A synthetic focus event
        // would let this pass if the delivery stopped notifying this tab.
        await waitFor(() =>
          expect(observedWorkflow.journalledLoggedWins).toHaveLength(0),
        );
        expect(observedWorkflow.journalledClosedDays).toContain(heldDay);
        expect(observedWorkflow.syncStatus.pendingSaveFailed).toBe(true);
        await waitFor(() =>
          expect(observedWorkflow.accountLoggedWins).toMatchObject([
            { taskId: PRESYNCED_TASK_ID, title: win.title },
          ]),
        );
        if (last) {
          await act(async () => {
            releaseOld();
          });
          expect(observedWorkflow.accountLoggedWins).toMatchObject([
            { taskId: PRESYNCED_TASK_ID, title: win.title },
          ]);
        }
        expect(mockSyncJournaledWin).toHaveBeenCalledTimes(1);
      },
    );

    it("the failure-only post-replay refresh preserves all four legacy journal arrays, even as some of their own entries actually drain", async () => {
      // Isolate this refresh from full reads scheduled by a journal change.
      // The test above exercises the real subscription and account handoff.
      vi.mocked(subscribePendingWriteChanges).mockImplementationOnce(
        () => () => {},
      );
      const closedDay = "2026-09-16";
      const failedDay = "2026-09-17";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: closedDay,
        periodEnd: closedDay,
        summaryJson: {},
      });
      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: failedDay,
        periodEnd: failedDay,
        summaryJson: {},
      });
      await journalWinWrite({
        workflowTaskId: PRESYNCED_TASK_ID,
        persistedTaskId: PRESYNCED_TASK_ID,
        persistedAreaId: PERSISTED_AREA.id,
        title: "Shipped the onboarding flow",
        detail: null,
        occurredAt: "2026-09-16T00:00:00.000Z",
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      // closedDay's review, and the win, both succeed and drain this pass;
      // failedDay's review rejects, marking IT (and only it) failed.
      mockSyncJournaledReviewEntry.mockImplementation(
        (_client: unknown, payload: { period_start?: string }) =>
          payload.period_start === failedDay
            ? Promise.reject(new Error("server rejected the review"))
            : Promise.resolve({ provider: "supabase" }),
      );
      mockSyncJournaledWin.mockResolvedValue({ provider: "supabase" });

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      // Wait for the whole pass to settle: closedDay's review and the win
      // both actually drained; failedDay's review is the only one left.
      await waitFor(async () => {
        const reviews = await listPendingWrites("review");
        expect(reviews).toHaveLength(1);
        expect(reviews[0]?.payload).toMatchObject({
          period_start: failedDay,
        });
      });
      await waitFor(async () => {
        const wins = await listPendingWrites("win");
        expect(wins).toHaveLength(0);
      });
      // Barrier: the WHOLE account pass has settled, not just the journal.
      // "synced" alone is not that signal — the pre-replay readback
      // (`syncPersistedWorkflowRows` inside `runAccountSync`) already sets
      // it before replay even starts, so waiting on it let this assertion
      // race `refreshPendingSaveFailed` (journal read + identity check) and
      // fail under load. `areasReadbackSettled` flips in `runAccountSync`'s
      // `finally`, strictly after replay, the failure-only refresh and the
      // gated readback, so everything below is checked after the refresh it
      // is about has actually run.
      await waitFor(() => {
        expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
          "true",
        );
      });
      expect(screen.getByTestId("sync-account")).toHaveTextContent("synced");
      expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
        "true",
      );

      // The failure-only refresh must not have touched any of the four
      // legacy arrays — closedDay's drain (a real, successful send) stays
      // invisible to them until a confirmed account readback authorizes
      // the full refresh, exactly as before this slice. `journalled-
      // completed-session-days` and `journalled-rollup-keys` were never
      // seeded in this test (no execution-session or rollup write), so
      // their "unchanged" proof here is necessarily the weaker "still
      // empty" — the closed-days and wins assertions are the load-bearing
      // proof that a real drain does not leak into these arrays early.
      expect(screen.getByTestId("journalled-closed-days")).toHaveTextContent(
        closedDay,
      );
      expect(screen.getByTestId("journalled-logged-wins")).toHaveTextContent(
        PRESYNCED_TASK_ID,
      );
      expect(
        screen.getByTestId("journalled-completed-session-days"),
      ).toHaveTextContent("");
      expect(screen.getByTestId("journalled-rollup-keys")).toHaveTextContent(
        "",
      );
    });
  });

  // #967 typed failure category: `syncStatus.pendingSaveFailureKind` is a
  // SAFE AGGREGATE across only the CURRENTLY FAILED journal rows (see its
  // doc in `workflowContext/types.ts` and `WorkflowContext.tsx`'s
  // `derivePendingSaveFailureAggregate`) — computed by the SAME
  // `refreshJournalledDurableState`/`refreshPendingSaveFailed` reads proven
  // above for `pendingSaveFailed`, under the exact same generation/identity
  // guards, not a new read or watcher.
  describe("pendingSaveFailureKind (#967 typed failure category)", () => {
    it("retains a real invalid review, sends unrelated valid work, and tracks later mixed and recoverable failures", async () => {
      const original = await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: "2026-09-17",
        periodEnd: "2026-09-16",
        summaryJson: { summary: "Synthetic retained review" },
      });
      await journalWinWrite({
        workflowTaskId: PRESYNCED_TASK_ID,
        persistedTaskId: PRESYNCED_TASK_ID,
        persistedAreaId: PERSISTED_AREA.id,
        title: "Synthetic valid win",
        detail: null,
        occurredAt: "2026-09-17T00:00:00.000Z",
      });
      const actual = await vi.importActual<
        typeof import("@/lib/data/workflow")
      >("@/lib/data/workflow");
      mockSyncJournaledReviewEntry.mockImplementation(
        actual.syncJournaledReviewEntry,
      );
      mockSyncJournaledWin.mockResolvedValue({ provider: "supabase" });
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      await waitFor(() =>
        expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
          "true",
        ),
      );
      expect(screen.getByTestId("pending-save-failure-kind")).toHaveTextContent(
        "invalid-write",
      );
      const retained = await listPendingWrites();
      expect(retained).toHaveLength(1);
      expect(retained[0]).toMatchObject({
        ...original,
        last_attempt_failed: true,
        last_attempt_failure_kind: "invalid-write",
      });
      expect(retained[0]).not.toHaveProperty("error");
      expect(retained[0]).not.toHaveProperty("issues");
      expect(mockSyncJournaledWin).toHaveBeenCalledTimes(1);

      await journalWinWrite({
        workflowTaskId: PRESYNCED_TASK_ID,
        persistedTaskId: PRESYNCED_TASK_ID,
        persistedAreaId: PERSISTED_AREA.id,
        title: "Synthetic second win",
        detail: null,
        occurredAt: "2026-09-18T00:00:00.000Z",
      });
      mockSyncJournaledWin.mockRejectedValue(
        new PersistenceWriteError(
          "Missing account capability",
          "server-capability-missing",
        ),
      );
      fireEvent.click(screen.getByText("Retry pending writes"));
      await waitFor(() =>
        expect(screen.getByTestId("retry-settled-count")).toHaveTextContent(
          "1",
        ),
      );
      expect(screen.getByTestId("pending-save-failure-kind")).toHaveTextContent(
        "unknown",
      );
      expect(await listPendingWrites()).toHaveLength(2);
      mockSyncJournaledWin.mockRejectedValue(new Error("Network unavailable"));
      fireEvent.click(screen.getByText("Retry pending writes"));
      await waitFor(() =>
        expect(screen.getByTestId("retry-settled-count")).toHaveTextContent(
          "2",
        ),
      );
      expect(screen.getByTestId("pending-save-failure-kind")).toHaveTextContent(
        "unknown",
      );
      expect(await listPendingWrites()).toHaveLength(2);

      mockSyncJournaledReviewEntry.mockRejectedValue(
        new Error("Network unavailable"),
      );
      mockSyncJournaledWin.mockResolvedValue({ provider: "supabase" });
      fireEvent.click(screen.getByText("Retry pending writes"));
      await waitFor(() =>
        expect(screen.getByTestId("retry-settled-count")).toHaveTextContent(
          "3",
        ),
      );
      expect(screen.getByTestId("pending-save-failure-kind")).toHaveTextContent(
        "invalid-write",
      );
      const latest = await listPendingWrites();
      expect(latest).toHaveLength(1);
      expect(latest[0]?.payload).toEqual(original.payload);
      // A network error on retry cannot disprove the earlier refusal.
      expect(latest[0]?.last_attempt_failure_kind).toBe("invalid-write");
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(4);
    });

    it("excludes unfailed rows from an invalid-write aggregate", async () => {
      const failed = {
        seq: 1,
        entity: "review",
        client_write_id: "invalid-review-snapshot",
        payload: {
          review_type: "daily",
          period_start: "2026-09-17",
          period_end: "2026-09-16",
        },
        created_at: "2026-09-17T00:00:00.000Z",
        last_attempt_failed: true,
        last_attempt_failure_kind: "invalid-write",
      } as Awaited<ReturnType<typeof listPendingWrites>>[number];
      const unfailed = {
        ...failed,
        seq: 2,
        client_write_id: "unattempted-review-snapshot",
        last_attempt_failed: false,
        last_attempt_failure_kind: undefined,
      };
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      mockListPendingWrites.mockImplementation((entity) =>
        entity === undefined || entity === "review"
          ? Promise.resolve([failed, unfailed])
          : listPendingWritesActual(entity),
      );
      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      await waitFor(() =>
        expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
          "true",
        ),
      );
      expect(screen.getByTestId("pending-save-failure-kind")).toHaveTextContent(
        "invalid-write",
      );
      expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
        "true",
      );
    });

    it.each([
      ["with only a number", {}, "true", "false"],
      [
        "that names its task",
        { parents: { persisted_task_id: "accept-key" } },
        "false",
        "true",
      ],
      ["whose task is queued beside them", { seq: 2 }, "false", "false"],
    ])(
      "finds an older build's failed minutes %s while signed out",
      async (_name, link, lost, unfound) => {
        const minutes = {
          seq: 1,
          entity: "execution_session",
          client_write_id: "minutes-of-an-older-build",
          payload: {
            workflow_task_id: "task-1",
            persisted_task_id: null,
            workflow_block_id: null,
            persisted_block_id: null,
            actual_minutes: 40,
          },
          created_at: "2026-09-17T00:00:00.000Z",
          last_attempt_failed: true,
          last_attempt_failure_kind: "unknown",
          ...link,
        } as Awaited<ReturnType<typeof listPendingWrites>>[number];
        const task = {
          seq: 1,
          entity: "task_draft_accept",
          client_write_id: "decision-of-an-older-build",
          payload: { workflow_task_id: "task-1" },
          created_at: "2026-09-17T00:00:00.000Z",
        } as Awaited<ReturnType<typeof listPendingWrites>>[number];
        const queued = minutes.seq === 2 ? [task, minutes] : [minutes];
        mockListPendingWrites.mockImplementation((entity) =>
          Promise.resolve(
            queued.filter(
              (row) => entity === undefined || row.entity === entity,
            ),
          ),
        );
        render(
          <WorkflowProvider>
            <Harness />
          </WorkflowProvider>,
        );
        await waitFor(() =>
          expect(screen.getByTestId("sync-signed-out")).toHaveTextContent(
            "true",
          ),
        );
        await waitFor(() =>
          expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
            "true",
          ),
        );
        // What the sign-in library reports on a page nobody is signed in to.
        await act(async () => {
          authListener.callback?.("INITIAL_SESSION", null);
        });
        await waitFor(() =>
          expect(screen.getByTestId("pending-unlinked-work")).toHaveTextContent(
            lost,
          ),
        );
        expect(screen.getByTestId("pending-unfound-work")).toHaveTextContent(
          unfound,
        );
      },
    );

    it("is server-capability-missing, and the shared notice goes calm with the app-update message, when the one failed row is a genuine known PersistenceWriteError", async () => {
      const day = "2026-09-17";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      mockSyncJournaledReviewEntry.mockRejectedValue(
        new PersistenceWriteError(
          "Google calendar RPC is not supported.",
          "server-capability-missing",
        ),
      );

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      await waitFor(() => {
        expect(
          screen.getByTestId("pending-save-failure-kind"),
        ).toHaveTextContent("server-capability-missing");
      });
      await waitFor(() => {
        expect(screen.getByTestId("notice-tone")).toHaveTextContent("calm");
      });
      expect(screen.getByTestId("notice-message")).toHaveTextContent(
        ACCOUNT_NEEDS_APP_UPDATE,
      );
    });

    it("is unknown, and the shared notice keeps the generic alarm, when the failed rows are mixed (one known, one not)", async () => {
      const day = "2026-09-18";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });
      await journalWinWrite({
        workflowTaskId: PRESYNCED_TASK_ID,
        persistedTaskId: PRESYNCED_TASK_ID,
        persistedAreaId: PERSISTED_AREA.id,
        title: "Shipped the onboarding flow",
        detail: null,
        occurredAt: "2026-09-18T00:00:00.000Z",
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      mockSyncJournaledReviewEntry.mockRejectedValue(
        new PersistenceWriteError(
          "Google calendar RPC is not supported.",
          "server-capability-missing",
        ),
      );
      mockSyncJournaledWin.mockRejectedValue(new Error("network unavailable"));

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      await waitFor(async () => {
        const pending = await listPendingWrites();
        expect(
          pending.filter((write) => write.last_attempt_failed),
        ).toHaveLength(2);
      });
      await waitFor(() => {
        expect(
          screen.getByTestId("pending-save-failure-kind"),
        ).toHaveTextContent("unknown");
      });
      await waitFor(() => {
        expect(screen.getByTestId("notice-tone")).toHaveTextContent("alarm");
      });
      expect(screen.getByTestId("notice-message")).toHaveTextContent(
        ACCOUNT_SAVE_FAILED,
      );
    });

    // Nonfailed rows must never participate in the aggregate. The replay
    // loop (`replayPendingWritesUnlocked`) is sequential and the provider's
    // own `refreshPendingSaveFailed`/`refreshJournalledDurableState` only
    // read the journal again once that whole pass has settled — so a
    // SUCCESSFUL sibling write (removed from the journal entirely once
    // synced) is the realistic, non-flaky way to prove a nonfailed row
    // cannot drag a genuinely known-only aggregate down to "unknown": by
    // the time the aggregate is read, only the failed row remains at all.
    it("a successful sibling write does not affect the aggregate from a genuinely known failure", async () => {
      const failedDay = "2026-09-22";
      const succeededDay = "2026-09-23";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: failedDay,
        periodEnd: failedDay,
        summaryJson: {},
      });
      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: succeededDay,
        periodEnd: succeededDay,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      // `failedDay`'s attempt genuinely rejects with a known kind;
      // `succeededDay`'s attempt is an ordinary success — removed from the
      // journal once synced, never itself failed evidence of any kind.
      mockSyncJournaledReviewEntry.mockImplementation(
        (_client: unknown, payload: { period_start?: string }) =>
          payload.period_start === failedDay
            ? Promise.reject(
                new PersistenceWriteError(
                  "Google calendar RPC is not supported.",
                  "server-capability-missing",
                ),
              )
            : Promise.resolve({ provider: "supabase" }),
      );

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      await waitFor(async () => {
        const pending = await listPendingWrites("review");
        expect(pending).toHaveLength(1);
        expect(pending[0]?.payload.period_start).toBe(failedDay);
        expect(pending[0]?.last_attempt_failed).toBe(true);
      });

      await waitFor(() => {
        expect(
          screen.getByTestId("pending-save-failure-kind"),
        ).toHaveTextContent("server-capability-missing");
      });
    });

    it("clears back to absent once a known failure is successfully retried", async () => {
      const day = "2026-09-19";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      mockSyncJournaledReviewEntry.mockRejectedValueOnce(
        new PersistenceWriteError(
          "Google calendar RPC is not supported.",
          "server-capability-missing",
        ),
      );

      const { unmount } = render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      await waitFor(() => {
        expect(
          screen.getByTestId("pending-save-failure-kind"),
        ).toHaveTextContent("server-capability-missing");
      });

      unmount();
      mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      await waitFor(async () => {
        const pending = await listPendingWrites("review");
        expect(pending).toHaveLength(0);
      });
      await waitFor(() => {
        expect(
          screen.getByTestId("pending-save-failure-kind"),
        ).toHaveTextContent("");
      });
    });

    // #967 root/independent review, finding 1 (identity half), applied to
    // the new field: the same mismatched-identity window that discards a
    // stale `pendingSaveFailed` result must discard its category too — a
    // wrong-identity read must never stamp a category derived from someone
    // else's journal onto this session's status.
    it("a session change mid-read never applies a stale category, even though the write genuinely failed with a known kind", async () => {
      const day = "2026-09-21";
      const userA = PERSISTED_AREA.user_id;
      const userB = "88888888-8888-4888-8888-888888888888";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      mockSyncJournaledReviewEntry.mockRejectedValue(
        new PersistenceWriteError(
          "Google calendar RPC is not supported.",
          "server-capability-missing",
        ),
      );

      mockGetUser
        .mockReset()
        .mockResolvedValueOnce({ data: { user: { id: userA } }, error: null })
        .mockResolvedValueOnce({ data: { user: { id: userA } }, error: null })
        .mockResolvedValueOnce({ data: { user: { id: userA } }, error: null })
        .mockResolvedValueOnce({ data: { user: { id: userB } }, error: null })
        .mockResolvedValue({ data: { user: { id: userA } }, error: null });

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      await waitFor(async () => {
        const pending = await listPendingWrites("review");
        expect(pending[0]?.last_attempt_failure_kind).toBe(
          "server-capability-missing",
        );
      });
      await waitFor(() => {
        expect(screen.getByTestId("sync-account")).toHaveTextContent("synced");
      });

      expect(screen.getByTestId("pending-save-failure-kind")).toHaveTextContent(
        "",
      );
    });

    // #967 provider/journal review, omission 3: a raw, already-failed
    // journal row with no `last_attempt_failure_kind` at all (a legacy row,
    // predating this field) or an invalid stored value (never something
    // `markPendingWriteAttemptFailed` itself would write, but the aggregate
    // must not trust the stored value blindly) must both normalize to
    // `"unknown"` at the provider aggregate — not merely at the downstream
    // notice, which is proven separately in `deviceSaveNotice.test.ts`.
    it.each([
      ["a legacy row with the field entirely absent", undefined],
      ["a row with an invalid stored value", "PGRST202"],
    ])(
      "normalizes %s to unknown at the aggregate",
      async (_label, storedKind) => {
        mockListAreas.mockResolvedValue({
          provider: "supabase",
          areas: [PERSISTED_AREA],
        });
        mockListExecutionReviewItems.mockResolvedValue({
          provider: "supabase",
          tasks: [],
          blocks: [],
          sessions: [],
          reviewEntries: [],
        });

        // Bypass the real journal-write path entirely — this is a row shape
        // the current code never itself produces, so it is injected directly
        // at the read seam, the same technique the generation-race tests
        // above use for their own synthetic stale snapshots. Scoped to
        // "review" and the unconditional no-arg call only — every other
        // entity keeps reading the real (empty) journal, so this synthetic
        // row never leaks into an unrelated array's own filtering.
        const legacyOrInvalidRow = {
          entity: "review",
          client_write_id: "legacy-or-invalid-kind-row",
          payload: {
            review_type: "daily",
            period_start: "2026-09-24",
            period_end: "2026-09-24",
          },
          created_at: new Date().toISOString(),
          last_attempt_failed: true,
          last_attempt_failed_at: new Date().toISOString(),
          ...(storedKind === undefined
            ? {}
            : { last_attempt_failure_kind: storedKind }),
        } as unknown as Awaited<ReturnType<typeof listPendingWrites>>[number];
        mockListPendingWrites.mockImplementation((entity) =>
          entity === undefined || entity === "review"
            ? Promise.resolve([legacyOrInvalidRow])
            : listPendingWritesActual(entity),
        );

        render(
          <WorkflowProvider>
            <Harness />
          </WorkflowProvider>,
        );

        await waitFor(() => {
          expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
            "true",
          );
        });
        expect(
          screen.getByTestId("pending-save-failure-kind"),
        ).toHaveTextContent("unknown");
      },
    );
  });

  // #967 manual retry: `retryPendingAccountWrites` is a thin wrapper around
  // `runAccountSync({ replayAfter: true })` — the SAME ordered area/account
  // hydration, serialized drain, identity recheck, and closed-day handoff
  // the mount effect and the sign-in listener already run through (NOT
  // reconnect, which calls `replayJournaledWrites` directly). These tests
  // are about the WRAPPER reaching that pass correctly and respecting its
  // in-flight guard; the ordering/identity/failure-retention guarantees
  // themselves are already proven above (and are not re-proven here, per
  // scope).
  describe("retryPendingAccountWrites (#967 manual retry)", () => {
    it("reschedules a stale area retry before hydrating workflow and replaying queued writes", async () => {
      const day = "2026-10-25";
      const firstArea = {
        ...PERSISTED_AREA,
        color: "#abcdef",
      };
      const secondArea = {
        ...PERSISTED_AREA,
        id: "88888888-8888-4888-8888-888888888888",
        name: "Synthetic second area",
        slug: "synthetic-second-area",
      };
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      await waitFor(() =>
        expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
          "true",
        ),
      );

      // A successful cockpit recolor leaves its acknowledged field stamp
      // until a later account read covers the acknowledgment.
      act(() => {
        const receipt = observedWorkflow.updateAreaColor(
          "area-main-job",
          firstArea.color,
        );
        expect(observedWorkflow.acknowledgeAreaSave(receipt, firstArea)).toBe(
          true,
        );
      });
      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });
      expect(await listPendingWrites("review")).toHaveLength(1);
      const heldCursor = snapshotCursor(observedWorkflow.state);
      let releaseOldAreas!: (result: unknown) => void;
      let releaseFreshAreas!: (result: unknown) => void;
      mockListAreas
        .mockReturnValueOnce(
          new Promise((resolve) => {
            releaseOldAreas = resolve;
          }),
        )
        .mockReturnValueOnce(
          new Promise((resolve) => {
            releaseFreshAreas = resolve;
          }),
        );
      const workflowReads = mockListExecutionReviewItems.mock.calls.length;
      let retry!: Promise<void>;
      act(() => {
        retry = observedWorkflow.retryPendingAccountWrites();
      });
      await waitFor(() => expect(mockListAreas).toHaveBeenCalledTimes(2));
      act(() => {
        const receipt = observedWorkflow.addArea(
          secondArea.name,
          secondArea.color,
        )!;
        expect(observedWorkflow.acknowledgeAreaSave(receipt, secondArea)).toBe(
          true,
        );
        observedWorkflow.syncPersistedAreas([firstArea, secondArea], receipt);
      });
      expect(
        observedWorkflow.state.snapshotOwnership!.prunedThrough?.areas,
      ).toBeGreaterThan(heldCursor.revision);
      await act(async () => {
        releaseOldAreas({ provider: "supabase", areas: [PERSISTED_AREA] });
        await retry;
      });
      expect(
        observedWorkflow.state.areas.some((area) => area.id === secondArea.id),
      ).toBe(true);
      expect(
        observedWorkflow.state.areas.find((area) => area.id === "area-main-job")
          ?.color,
      ).toBe(firstArea.color);
      expect(observedWorkflow.workflowAreaIdByPersistedId[secondArea.id]).toBe(
        secondArea.id,
      );
      expect(mockListExecutionReviewItems).toHaveBeenCalledTimes(workflowReads);
      expect(mockSyncJournaledReviewEntry).not.toHaveBeenCalled();
      await waitFor(() => expect(mockListAreas).toHaveBeenCalledTimes(3));

      const accountTask = {
        ...acceptLatestDraft(
          captureWorkflow(workflowSeed(), "Fresh retry task"),
        ).tasks[0],
        id: PRESYNCED_TASK_ID,
        user_id: PERSISTED_AREA.user_id,
        area_id: PERSISTED_AREA.id,
      };
      let reviewSaved = false;
      mockSyncJournaledReviewEntry.mockImplementation(async () => {
        reviewSaved = true;
        return { provider: "supabase" };
      });
      mockListExecutionReviewItems.mockImplementation(async () => ({
        provider: "supabase",
        tasks: [accountTask],
        blocks: [],
        sessions: [],
        reviewEntries: reviewSaved
          ? [
              {
                id: "55555555-5555-4555-8555-555555555555",
                user_id: PERSISTED_AREA.user_id,
                area_id: null,
                review_type: "daily",
                period_start: day,
                period_end: day,
                summary_json: {},
                created_at: "2026-10-25T00:00:00.000Z",
              },
            ]
          : [],
      }));
      await act(async () =>
        releaseFreshAreas({
          provider: "supabase",
          areas: [firstArea, secondArea],
        }),
      );
      await waitFor(async () =>
        expect(await listPendingWrites("review")).toHaveLength(0),
      );
      await waitFor(() => {
        expect(observedWorkflow.state.tasks).toContainEqual(
          expect.objectContaining({
            id: accountTask.id,
            title: accountTask.title,
          }),
        );
        expect(observedWorkflow.accountClosedDays).toContain(day);
        expect(observedWorkflow.syncStatus.pendingLocalChanges).toBe(false);
        expect(observedWorkflow.syncStatus.account).toBe("synced");
      });
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
      expect(mockListAreas).toHaveBeenCalledTimes(3);
      expect(screen.getByTestId("notice-message")).toBeEmptyDOMElement();
    });

    it("drains a real failed pending write and clears its evidence, through the exact same pass a mount uses", async () => {
      const day = "2026-09-20";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      // The mount's own first attempt fails — real, durable evidence.
      mockSyncJournaledReviewEntry.mockRejectedValueOnce(
        new Error("server rejected the review"),
      );

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
          "true",
        );
      });
      await waitFor(async () => {
        const pending = await listPendingWrites("review");
        expect(pending).toHaveLength(1);
      });

      // A later attempt succeeds — clicking the retry action, not a remount.
      mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });
      fireEvent.click(screen.getByText("Retry pending writes"));

      await waitFor(async () => {
        const pending = await listPendingWrites("review");
        expect(pending).toHaveLength(0);
      });
      await waitFor(() => {
        expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
          "false",
        );
      });
    });

    it("retains the entry and the visible failure when the retried attempt rejects again, proving a genuine second handler attempt", async () => {
      const day = "2026-09-21";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      // Every attempt this test makes rejects — the mount's, and the retry's.
      mockSyncJournaledReviewEntry.mockRejectedValue(
        new Error("server rejected the review"),
      );

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      // The initial pass sets this flag in its finally block. A handler
      // call or an already-synced posture alone can precede completion.
      await waitFor(() => {
        expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
          "true",
        );
      });
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
      const pendingAfterMount = await listPendingWrites("review");
      expect(pendingAfterMount).toHaveLength(1);
      expect(pendingAfterMount[0]?.last_attempt_failed).toBe(true);

      fireEvent.click(screen.getByText("Retry pending writes"));

      // The actual proof this test exists for: a SECOND, genuine handler
      // attempt — not a no-op that would leave the call count at 1.
      await waitFor(() => {
        expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(2);
      });
      await waitFor(() => {
        expect(screen.getByTestId("retry-settled-count")).toHaveTextContent(
          "1",
        );
      });

      // The retried attempt failed again — the entry and its failure
      // evidence are retained, not invented from an early return.
      const pendingAfterRetry = await listPendingWrites("review");
      expect(pendingAfterRetry).toHaveLength(1);
      expect(pendingAfterRetry[0]?.last_attempt_failed).toBe(true);
      expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
        "true",
      );
    });

    it("queues one coalesced retry behind an active sync without concurrent hydration or duplicate delivery", async () => {
      const day = "2026-09-22";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      // Hold the mount pass's OWN handler call open — the pass is
      // genuinely in flight, blocked on this exact promise.
      let releaseMountAttempt!: (value: { provider: "supabase" }) => void;
      mockSyncJournaledReviewEntry.mockReturnValueOnce(
        new Promise((resolve) => {
          releaseMountAttempt = resolve;
        }),
      );

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      // Confirm the mount pass has actually started the handler call before
      // clicking retry — the in-flight guard is what this test is about,
      // not a race against the mount effect itself starting.
      await waitFor(() => {
        expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
      });
      const listAreasCallsBeforeRetry = mockListAreas.mock.calls.length;
      const listExecutionReviewItemsCallsBeforeRetry =
        mockListExecutionReviewItems.mock.calls.length;

      try {
        await act(async () => {
          fireEvent.click(screen.getByText("Retry pending writes"));
          fireEvent.click(screen.getByText("Retry pending writes"));
        });
        // The manual callers wait for a fresh pass after mount completes.
        // Neither caller may start concurrent hydration or another delivery.
        expect(screen.getByTestId("retry-settled-count")).toHaveTextContent(
          "0",
        );
        expect(mockListAreas.mock.calls.length).toBe(listAreasCallsBeforeRetry);
        expect(mockListExecutionReviewItems.mock.calls.length).toBe(
          listExecutionReviewItemsCallsBeforeRetry,
        );
        expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
      } finally {
        // Always release the shared journal tail, even if an assertion fails.
        releaseMountAttempt({ provider: "supabase" });
      }
      await waitFor(() => {
        expect(screen.getByTestId("retry-settled-count")).toHaveTextContent(
          "2",
        );
      });
      expect(mockListAreas.mock.calls.length).toBe(
        listAreasCallsBeforeRetry + 1,
      );
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
      await waitFor(async () => {
        const pending = await listPendingWrites("review");
        expect(pending).toHaveLength(0);
      });
    });

    it("a successful retry preserves the closed-day handoff — the account tier confirms before the device tier is allowed to clear", async () => {
      const day = "2026-09-23";

      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });

      seedSessionStorageWithPresyncedTask();

      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockListExecutionReviewItems.mockResolvedValueOnce({
        provider: "supabase",
        tasks: [
          {
            id: PRESYNCED_TASK_ID,
            user_id: PERSISTED_AREA.user_id,
            area_id: PERSISTED_AREA.id,
            project_id: null,
            source_capture_item_id: null,
            title: "Shipped the onboarding flow",
            description: null,
            status: "active",
            priority_score: null,
            priority_confidence: null,
            task_type: null,
            is_reversible: null,
            energy_type: null,
            estimated_minutes_low: null,
            estimated_minutes_high: null,
            due_at: null,
            definition_of_done: null,
            first_tiny_step: null,
            created_at: "2026-08-01T00:00:00.000Z",
            updated_at: "2026-08-01T00:00:00.000Z",
          },
        ],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      // The mount's own first attempt fails — real, durable evidence.
      mockSyncJournaledReviewEntry.mockRejectedValueOnce(
        new Error("server rejected the review"),
      );

      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("pending-save-failed")).toHaveTextContent(
          "true",
        );
      });

      // The retry starts a SECOND full pass — its own `syncPersistedWorkflowRows`
      // read needs the presynced task again (its own `mockResolvedValueOnce`,
      // exactly like the mount's first pass above), or the account's own
      // (unrelated, always-dispatched) whole-workflow merge would retire it
      // before the readback ever runs. The readback's own read (the default,
      // consumed after that) confirms the day by name.
      mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });
      mockListExecutionReviewItems.mockResolvedValueOnce({
        provider: "supabase",
        tasks: [
          {
            id: PRESYNCED_TASK_ID,
            user_id: PERSISTED_AREA.user_id,
            area_id: PERSISTED_AREA.id,
            project_id: null,
            source_capture_item_id: null,
            title: "Shipped the onboarding flow",
            description: null,
            status: "active",
            priority_score: null,
            priority_confidence: null,
            task_type: null,
            is_reversible: null,
            energy_type: null,
            estimated_minutes_low: null,
            estimated_minutes_high: null,
            due_at: null,
            definition_of_done: null,
            first_tiny_step: null,
            created_at: "2026-08-01T00:00:00.000Z",
            updated_at: "2026-08-01T00:00:00.000Z",
          },
        ],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [
          {
            id: "55555555-5555-4555-8555-555555555555",
            user_id: PERSISTED_AREA.user_id,
            area_id: null,
            review_type: "daily",
            period_start: day,
            period_end: day,
            summary_json: {},
            created_at: "2026-09-23T00:00:00.000Z",
          },
        ],
      });
      fireEvent.click(screen.getByText("Retry pending writes"));

      await waitFor(() => {
        expect(screen.getByTestId("account-closed-days")).toHaveTextContent(
          day,
        );
      });
      await waitFor(() => {
        expect(
          screen.getByTestId("journalled-closed-days"),
        ).not.toHaveTextContent(day);
      });
      // Unrelated task state, confirmed by the FIRST account read, survives
      // the whole retry pass.
      expect(screen.getByTestId("task-count")).toHaveTextContent("1");
    });
  });
});

// W3-16 finding 1: pending private work across sign-out and a different
// account on the same device. Sign-out (`AuthAffordance.handleSignOut`) only
// calls `auth.signOut()`. The provider's auth listener ignores events with no
// session, and pending-write journal entries carry no owner. So a capture
// account A could not deliver waits in the journal, and is replayed through
// account B's session once B signs in on this device.
//
// The provider sees sign-out only as the SIGNED_OUT event that
// `auth.signOut()` emits, so this test fires that event directly.
async function settleJournalReads(from: number) {
  // Follow the actual asynchronous journal reads started by this pass.
  // A drained queue alone precedes account readback and evidence refresh.
  await act(async () => {
    for (
      let index = from;
      index < mockListPendingWrites.mock.results.length;
      index += 1
    ) {
      const result = mockListPendingWrites.mock.results[index];
      if (result?.type === "return") {
        await Promise.allSettled([result.value]);
      }
    }
  });
}

describe("W3-16 #1: pending work never crosses to another account", () => {
  const ACCOUNT_B_USER = "88888888-8888-4888-8888-888888888888";
  const ACCOUNT_B_AREA = {
    ...PERSISTED_AREA,
    id: "99999999-9999-4999-8999-999999999999",
    user_id: ACCOUNT_B_USER,
  };
  const ACCOUNT_A_TEXT = "Call the landlord back";

  it("does not select an old account's newly saved area when its delayed list arrives after switching accounts", async () => {
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    const added = {
      ...PERSISTED_AREA,
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      name: "Synthetic delayed area",
      slug: "synthetic-delayed-area",
    };
    mockCreateArea.mockResolvedValue({ provider: "supabase", area: added });
    render(
      <WorkflowProvider>
        <Harness />
        <LifeOSCockpit initialStage="overview" />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
        "true",
      ),
    );
    let finishOldList!: (result: unknown) => void;
    mockListAreas.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOldList = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add area" }));
    const input = screen.getByRole("textbox", { name: "New area name" });
    fireEvent.change(input, { target: { value: added.name } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(finishOldList).toBeTypeOf("function"));
    mockGetUser.mockResolvedValue({
      data: { user: { id: ACCOUNT_B_USER } },
      error: null,
    });
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [ACCOUNT_B_AREA],
    });
    await act(async () => {
      authListener.callback?.("SIGNED_IN", { user: { id: ACCOUNT_B_USER } });
    });
    await waitFor(() =>
      expect(observedWorkflow.state.snapshotOwnership?.userId).toBe(
        ACCOUNT_B_USER,
      ),
    );
    await waitFor(() =>
      expect(
        Object.keys(observedWorkflow.workflowAreaIdByPersistedId),
      ).toContain(ACCOUNT_B_AREA.id),
    );
    act(() => {
      observedWorkflow.setSelectedAreaId(null);
    });
    await act(async () => {
      finishOldList({ provider: "supabase", areas: [PERSISTED_AREA, added] });
    });
    expect(observedWorkflow.selectedAreaId).toBeNull();
    expect(
      observedWorkflow.workflowAreaIdByPersistedId[added.id],
    ).toBeUndefined();
  });

  it("delivers both owned reviews once through A to B to A", async () => {
    const ownerA = PERSISTED_AREA.user_id;
    const deliveries: unknown[][] = [];
    const keys: string[] = [];
    let current = ownerA;
    for (const [owner, day] of [
      [ownerA, "2026-10-21"],
      [ACCOUNT_B_USER, "2026-10-22"],
    ] as const) {
      setDeviceAccount(owner);
      const queued = await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });
      expect(queued.owner_user_id).toBe(owner);
      keys.push(queued.client_write_id);
    }
    expect(keys[0]).not.toBe(keys[1]);
    setDeviceAccount(ownerA);
    mockSyncJournaledReviewEntry.mockImplementation(async (client, row) => {
      const deviceOwner = getDeviceAccount();
      const { data } = await client.auth.getUser();
      deliveries.push([
        deviceOwner,
        data.user.id,
        row.period_start,
        row.client_write_id,
      ]);
      return { provider: "supabase", userId: data.user.id };
    });
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(deliveries).toEqual([[ownerA, ownerA, "2026-10-21", keys[0]]]),
    );
    await waitFor(async () =>
      expect(
        (await listPendingWritesActual("review")).map((r) => r.owner_user_id),
      ).toEqual([ACCOUNT_B_USER]),
    );
    for (const area of [ACCOUNT_B_AREA, PERSISTED_AREA]) {
      current = area.user_id;
      mockGetUser.mockResolvedValue({
        data: { user: { id: current } },
        error: null,
      });
      mockListAreas.mockResolvedValue({ provider: "supabase", areas: [area] });
      await act(async () => {
        authListener.callback?.("SIGNED_IN", { user: { id: current } });
      });
      await waitFor(() =>
        expect(observedWorkflow.state.snapshotOwnership?.userId).toBe(current),
      );
      await act(async () => {
        await observedWorkflow.retryPendingAccountWrites();
      });
      await waitFor(async () =>
        expect(await listPendingWritesActual("review")).toHaveLength(0),
      );
    }
    expect(deliveries).toEqual([
      [ownerA, ownerA, "2026-10-21", keys[0]],
      [ACCOUNT_B_USER, ACCOUNT_B_USER, "2026-10-22", keys[1]],
    ]);
  });
  it("reconnect discovers a new account before its auth event, rehydrates it and delivers only its work", async () => {
    const dayA = "2026-10-21",
      dayB = "2026-10-22";
    for (const [owner, day] of [
      [PERSISTED_AREA.user_id, dayA],
      [ACCOUNT_B_USER, dayB],
    ] as const) {
      setDeviceAccount(owner);
      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });
    }
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    mockSyncJournaledReviewEntry.mockRejectedValue(
      new TypeError("Synthetic offline"),
    );
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
        "true",
      ),
    );
    expect(
      (await listPendingWritesActual("review"))
        .map((row) => row.owner_user_id)
        .sort(),
    ).toEqual([PERSISTED_AREA.user_id, ACCOUNT_B_USER].sort());
    mockGetUser.mockResolvedValue({
      data: { user: { id: ACCOUNT_B_USER } },
      error: null,
    });
    let finishAreas!: (result: unknown) => void;
    mockListAreas.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          finishAreas = resolve;
        }),
    );
    let finishWorkflow!: (value: unknown) => void;
    mockListCaptureItems.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWorkflow = resolve;
        }),
    );
    let workflowReleased = false;
    const earlyDeliveries: string[] = [];
    mockSyncJournaledReviewEntry
      .mockReset()
      .mockImplementation(async (_client, row) => {
        if (!workflowReleased) earlyDeliveries.push(row.period_start);
        return { provider: "supabase", userId: ACCOUNT_B_USER };
      });
    // No SIGNED_IN notification: the online pass must notice B itself.
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(mockListAreas).toHaveBeenCalled());
    expect(mockSyncJournaledReviewEntry).not.toHaveBeenCalled();
    const reconnectWhileHeld = async () => {
      const from = mockListPendingWrites.mock.results.length;
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await listPendingWritesActual("review");
      });
      await settleJournalReads(from);
      expect(mockSyncJournaledReviewEntry).not.toHaveBeenCalled();
    };
    await reconnectWhileHeld();
    await act(async () => {
      finishAreas({ provider: "supabase", areas: [ACCOUNT_B_AREA] });
    });
    await waitFor(() => expect(finishWorkflow).toBeTypeOf("function"));
    await reconnectWhileHeld();
    await act(async () => {
      workflowReleased = true;
      finishWorkflow({ provider: "supabase", captures: [] });
    });
    await waitFor(async () =>
      expect(
        (await listPendingWritesActual("review")).map(
          (row) => row.owner_user_id,
        ),
      ).toEqual([PERSISTED_AREA.user_id]),
    );
    expect(earlyDeliveries).toEqual([]);
    expect(
      mockSyncJournaledReviewEntry.mock.calls.map(
        (call) => (call[1] as { period_start: string }).period_start,
      ),
    ).toEqual([dayB]);
  });

  it("reconnect retains the trusted current owner when its identity lookup temporarily fails", async () => {
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
        "true",
      ),
    );
    const day = "2026-10-23";
    await journalReviewWrite({
      workflowAreaId: null,
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: day,
      periodEnd: day,
      summaryJson: {},
    });
    mockGetUser.mockResolvedValueOnce({
      data: { user: null },
      error: { message: "Synthetic offline" },
    });
    mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(async () =>
      expect(await listPendingWritesActual("review")).toHaveLength(0),
    );
    expect(mockSyncJournaledReviewEntry).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ period_start: day }),
    );
  });

  // A's undelivered capture is held on the device for A (see
  // `durability/deviceAccount.ts`), never replayed under B.
  it("a capture account A could not deliver is never sent through account B's session", async () => {
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    mockSyncJournaledCapture.mockRejectedValue(
      new TypeError("Failed to fetch"),
    );

    const firstMount = render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
        "true",
      ),
    );

    // Account A captures. The account write fails, so it waits on device.
    fireEvent.click(screen.getByText("Capture"));
    await waitFor(async () => {
      expect(await listPendingWrites("capture")).toHaveLength(1);
    });
    await waitFor(() => expect(mockSyncJournaledCapture).toHaveBeenCalled());

    // A signs out.
    expect(observedWorkflow.state.captureItems.length).toBeGreaterThan(0);
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
    mockListAreas.mockRejectedValue(SIGNED_OUT_ERROR());
    await act(async () => {
      authListener.callback?.("SIGNED_OUT", null);
      await Promise.resolve();
    });

    expect(observedWorkflow.state.captureItems).toEqual([]);
    expect(observedWorkflow.state.tasks).toEqual([]);
    expect(screen.getByTestId("capture-area")).toBeEmptyDOMElement();
    const detached = JSON.parse(
      window.sessionStorage.getItem(STORAGE_KEY) ?? "{}",
    );
    expect(detached.captureItems ?? []).toEqual([]);
    expect(detached.tasks ?? []).toEqual([]);
    expect(await listPendingWrites("capture")).toHaveLength(1);

    // B signs in on the same device, without a remount ...
    mockGetUser.mockResolvedValue({
      data: { user: { id: ACCOUNT_B_USER } },
      error: null,
    });
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [ACCOUNT_B_AREA],
    });
    mockSyncJournaledCapture.mockReset().mockResolvedValue({
      provider: "supabase",
      captureId: "77777777-7777-4777-8777-777777777777",
    });
    await act(async () => {
      authListener.callback?.("SIGNED_IN", {
        user: { id: ACCOUNT_B_USER },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // ... and then the page reloads as B.
    firstMount.unmount();
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
        "true",
      ),
    );
    // One explicit, fully settled replay pass as B: a deterministic
    // boundary, so the check below never races the mount's own replay.
    fireEvent.click(screen.getByText("Retry pending writes"));
    await waitFor(() =>
      expect(screen.getByTestId("retry-settled-count")).toHaveTextContent("1"),
    );

    const sentTexts = mockSyncJournaledCapture.mock.calls.map(
      (call) => (call[1] as { raw_text?: string }).raw_text,
    );
    expect(sentTexts).not.toContain(ACCOUNT_A_TEXT);
  });
});

// W3-16 finding 4: a daily close queued offline is delivered by the
// RECONNECT path (the `online` event). That path replays the journal and then
// refreshes device evidence directly. Unlike the account-sync path, it does
// not first confirm the day in the account. So the device tier can drop the
// day while the account tier does not hold it yet: a closed day reads open.
describe("W3-16 #4: reconnect keeps a closed day closed until the account confirms it", () => {
  const day = "2026-09-04";

  async function mountWithUndeliveredClose(otherDays: string[] = []) {
    for (const period of [day, ...otherDays])
      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: period,
        periodEnd: period,
        summaryJson: {},
      });
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    // Mount while the account write cannot get through.
    mockSyncJournaledReviewEntry.mockRejectedValue(
      new TypeError("Failed to fetch"),
    );

    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalled(),
    );
    await waitFor(() =>
      expect(screen.getByTestId("journalled-closed-days")).toHaveTextContent(
        day,
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
        "true",
      ),
    );
    expect(await listPendingWritesActual("review")).toHaveLength(
      1 + otherDays.length,
    );
    expect(screen.getByTestId("account-closed-days")).not.toHaveTextContent(
      day,
    );
  }

  async function reconnectAndDeliver() {
    mockSyncJournaledReviewEntry
      .mockReset()
      .mockResolvedValue({ provider: "supabase" });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
    });
    await waitFor(async () => {
      expect(await listPendingWritesActual("review")).toHaveLength(0);
    });
    expect(mockSyncJournaledReviewEntry).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ review_type: "daily", period_start: day }),
    );
  }

  function closedDayTiers() {
    return {
      journalled: screen.getByTestId("journalled-closed-days").textContent,
      account: screen.getByTestId("account-closed-days").textContent,
    };
  }

  it("peer journal notifications retain the owner's unconfirmed close and discard an older win snapshot", async () => {
    const peer = new EventTarget();
    class TestChannel {
      addEventListener = peer.addEventListener.bind(peer);
      removeEventListener = peer.removeEventListener.bind(peer);
      postMessage() {}
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", TestChannel);
    const signal = () =>
      peer.dispatchEvent(new MessageEvent("message", { data: null }));
    let release: (() => void) | undefined;
    try {
      setDeviceAccount(PERSISTED_AREA.user_id);
      await mountWithUndeliveredClose();
      await journalWinWrite({
        workflowTaskId: PRESYNCED_TASK_ID,
        persistedTaskId: PRESYNCED_TASK_ID,
        persistedAreaId: null,
        title: "Synthetic peer win",
        detail: null,
        occurredAt: day,
      });
      act(() => {
        signal();
      });
      await waitFor(() =>
        expect(screen.getByTestId("journalled-logged-wins")).toHaveTextContent(
          PRESYNCED_TASK_ID,
        ),
      );
      const snapshot = await listPendingWritesActual();
      mockListPendingWrites.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve(snapshot);
          }),
      );
      act(() => {
        signal();
      });
      await waitFor(() => expect(release).toBeTypeOf("function"));
      for (const write of snapshot)
        await markPendingWriteSynced(write.client_write_id);
      act(() => {
        signal();
      });
      await waitFor(() =>
        expect(
          screen.getByTestId("journalled-logged-wins"),
        ).toBeEmptyDOMElement(),
      );
      expect(closedDayTiers().account).not.toContain(day);
      expect(closedDayTiers().journalled).toContain(day);
      await act(async () => {
        release!();
      });
      expect(
        screen.getByTestId("journalled-logged-wins"),
      ).toBeEmptyDOMElement();
      expect(closedDayTiers().journalled).toContain(day);
    } finally {
      release?.();
      setDeviceAccount(undefined);
      vi.unstubAllGlobals();
    }
  });

  it.each(["delivered", "newer read failed", "A to B to A"] as const)(
    "a held read is the sole witness to an owned close: %s",
    async (scenario) => {
      const peer = new EventTarget();
      class TestChannel {
        addEventListener = peer.addEventListener.bind(peer);
        removeEventListener = peer.removeEventListener.bind(peer);
        postMessage() {}
        close() {}
      }
      vi.stubGlobal("BroadcastChannel", TestChannel);
      const signal = () =>
        peer.dispatchEvent(new MessageEvent("message", { data: null }));
      let release: (() => void) | undefined;
      const onlyHeld = "2026-09-05";
      try {
        setDeviceAccount(PERSISTED_AREA.user_id);
        await mountWithUndeliveredClose();
        // Only the older in-flight snapshot sees this second period.
        const [first] = await listPendingWritesActual("review");
        const observed = {
          ...first!,
          client_write_id: "held-close",
          payload: { ...first!.payload, period_start: onlyHeld },
        };
        mockListPendingWrites.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              release = () =>
                resolve([
                  observed,
                  {
                    entity: "win",
                    owner_user_id: PERSISTED_AREA.user_id,
                    payload: {
                      workflow_task_id: "held-win",
                      title: "Win",
                      occurred_at: day,
                    },
                  },
                ]);
            }),
        );
        act(() => {
          signal();
        });
        await waitFor(() => expect(release).toBeTypeOf("function"));
        // Peer notifications are coalesced. Dispatch alone does not start the
        // next read. Settle only that read while the sole witness stays held.
        const beforePeerRead = mockListPendingWrites.mock.results.length;
        if (scenario === "newer read failed") {
          mockListPendingWrites.mockRejectedValueOnce(new Error("Unavailable"));
        } else {
          mockListPendingWrites.mockResolvedValueOnce([]);
        }
        await act(async () => {
          signal();
        });
        await waitFor(() =>
          expect(mockListPendingWrites.mock.results.length).toBeGreaterThan(
            beforePeerRead,
          ),
        );
        await settleJournalReads(beforePeerRead);
        if (scenario === "A to B to A") {
          setDeviceAccount("synthetic-other-account");
          setDeviceAccount(PERSISTED_AREA.user_id);
        }
        await act(async () => {
          release!();
        });
        expect(closedDayTiers().journalled?.includes(onlyHeld)).toBe(
          scenario !== "A to B to A",
        );
        expect(
          screen
            .getByTestId("journalled-logged-wins")
            .textContent?.includes("held-win"),
        ).toBe(scenario === "newer read failed");
      } finally {
        release?.();
        setDeviceAccount(undefined);
        vi.unstubAllGlobals();
      }
    },
  );
  it.each([false, true])(
    "dequeues a duplicate close and tells its owner only about a different summary (different=%s)",
    async (different) => {
      await mountWithUndeliveredClose();
      mockSyncJournaledReviewEntry.mockResolvedValue({
        provider: "supabase",
        userId: PERSISTED_AREA.user_id,
        summaryComparison: different ? "different" : "same",
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [
          {
            user_id: PERSISTED_AREA.user_id,
            review_type: "daily",
            period_start: day,
            period_end: day,
            summary_json: different ? { wins: 2 } : {},
          },
        ],
      });
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(async () => {
        expect(await listPendingWritesActual("review")).toHaveLength(0);
        expect(closedDayTiers().account).toContain(day);
      });
      const notice = () => screen.getByTestId("notice-message");
      if (different) {
        await waitFor(() =>
          expect(notice()).toHaveTextContent(`different summary for ${day}`),
        );
      } else {
        expect(notice()).not.toHaveTextContent("different summary");
      }

      const nextOwner = "88888888-8888-4888-8888-888888888888";
      mockGetUser.mockResolvedValue({
        data: { user: { id: nextOwner } },
        error: null,
      });
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [{ ...PERSISTED_AREA, user_id: nextOwner }],
      });
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
      await act(async () => {
        authListener.callback?.("SIGNED_IN", { user: { id: nextOwner } });
      });
      expect(notice()).not.toHaveTextContent("different summary");
    },
  );

  // The reconnect path hands off device evidence only after the account
  // confirms the day (W3-16 #4).
  it("control: the account read holds the day, so the account tier takes it over on reconnect", async () => {
    await mountWithUndeliveredClose();
    mockListExecutionReviewItems.mockResolvedValue({
      provider: "supabase",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: [
        {
          id: "66666666-6666-4666-8666-666666666666",
          user_id: PERSISTED_AREA.user_id,
          review_type: "daily",
          period_start: day,
          period_end: day,
        },
      ],
    });

    await reconnectAndDeliver();

    await waitFor(() => {
      expect(closedDayTiers().account).toContain(day);
    });
    await waitFor(() => {
      expect(closedDayTiers().journalled).not.toContain(day);
    });
  });

  it("the account read omits the day: the day still reads closed after reconnect", async () => {
    await mountWithUndeliveredClose();
    // Every later account read answers without the day.
    mockListExecutionReviewItems.mockResolvedValue({
      provider: "supabase",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: [],
    });

    await reconnectAndDeliver();

    // The device tier must keep the day: the account never confirmed it.
    // A wait (not a one-off check) so the post-replay journal refresh has
    // run before the final read.
    await waitFor(() => {
      expect(closedDayTiers().journalled).not.toContain(day);
    }).catch(() => undefined);
    const tiers = closedDayTiers();
    expect(
      tiers.journalled?.includes(day) || tiers.account?.includes(day),
    ).toBe(true);
  });

  it("the account read fails: the day still reads closed after reconnect", async () => {
    await mountWithUndeliveredClose();
    mockListExecutionReviewItems.mockRejectedValue(
      new TypeError("Failed to fetch"),
    );

    await reconnectAndDeliver();

    await waitFor(() => {
      expect(closedDayTiers().journalled).not.toContain(day);
    }).catch(() => undefined);
    const tiers = closedDayTiers();
    expect(
      tiers.journalled?.includes(day) || tiers.account?.includes(day),
    ).toBe(true);
  });

  function accountReviewRead(confirmedDays: string[] = []) {
    return {
      provider: "supabase",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: confirmedDays.map((period) => ({
        id: "66666666-6666-4666-8666-666666666666",
        user_id: PERSISTED_AREA.user_id,
        review_type: "daily",
        period_start: period,
        period_end: period,
      })),
    };
  }

  async function settledReconnect(confirmedDays: string[], failRead = false) {
    const journalReadsBefore = mockListPendingWrites.mock.results.length;
    const accountReadsBefore = mockListExecutionReviewItems.mock.calls.length;
    let reachedReadback!: () => void;
    const readbackStarted = new Promise<void>((resolve) => {
      reachedReadback = resolve;
    });
    mockListExecutionReviewItems.mockImplementationOnce(async () => {
      reachedReadback();
      if (failRead) throw new TypeError("Failed to fetch");
      return accountReviewRead(confirmedDays);
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await readbackStarted;
    });
    await settleJournalReads(journalReadsBefore);
    expect(mockListExecutionReviewItems).toHaveBeenCalledTimes(
      accountReadsBefore + 1,
    );
  }

  it.each([false, true])(
    "W7-10: a second reconnect retains a drained close until confirmation (first read fails: %s)",
    async (failFirstRead) => {
      await mountWithUndeliveredClose();
      mockSyncJournaledReviewEntry
        .mockReset()
        .mockResolvedValue({ provider: "supabase" });

      await settledReconnect([], failFirstRead);
      expect(await listPendingWritesActual("review")).toHaveLength(0);
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
      expect(closedDayTiers().journalled).toContain(day);
      expect(closedDayTiers().account).not.toContain(day);

      // The journal is already empty. This read must still confirm day.
      await settledReconnect([]);
      expect(closedDayTiers().journalled).toContain(day);
      expect(closedDayTiers().account).not.toContain(day);
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);

      await settledReconnect([day]);
      expect(closedDayTiers().account).toContain(day);
      expect(closedDayTiers().journalled).not.toContain(day);
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
    },
  );

  it("W7-10: snapshot failure cannot discard the obligation on a later reconnect", async () => {
    await journalReviewWrite({
      workflowAreaId: null,
      persistedAreaId: null,
      reviewType: "daily",
      periodStart: day,
      periodEnd: day,
      summaryJson: {},
    });
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });
    let rejectSnapshot = true;
    mockListPendingWrites.mockImplementation((entity) => {
      if (entity === "review" && rejectSnapshot) {
        rejectSnapshot = false;
        return Promise.reject(new Error("snapshot unavailable"));
      }
      return listPendingWritesActual(entity);
    });
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
        "true",
      ),
    );
    expect(rejectSnapshot).toBe(false);
    expect(await listPendingWritesActual("review")).toHaveLength(0);
    expect(closedDayTiers().journalled).toContain(day);
    expect(closedDayTiers().account).not.toContain(day);

    await settledReconnect([]);
    expect(closedDayTiers().journalled).toContain(day);
    expect(closedDayTiers().account).not.toContain(day);
    await settledReconnect([day]);
    expect(closedDayTiers().account).toContain(day);
    expect(closedDayTiers().journalled).not.toContain(day);
    expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
  });

  it("W7-10: overlapping reconnects cannot release an older unconfirmed close", async () => {
    await mountWithUndeliveredClose();
    mockSyncJournaledReviewEntry
      .mockReset()
      .mockResolvedValue({ provider: "supabase" });
    let releaseFirstRead!: (
      value: ReturnType<typeof accountReviewRead>,
    ) => void;
    let reachedFirstRead!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => {
      reachedFirstRead = resolve;
    });
    mockListExecutionReviewItems.mockImplementationOnce(() => {
      reachedFirstRead();
      return new Promise<ReturnType<typeof accountReviewRead>>((resolve) => {
        releaseFirstRead = resolve;
      });
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await firstReadStarted;
    });
    expect(await listPendingWritesActual("review")).toHaveLength(0);

    await settledReconnect([]);
    expect(closedDayTiers().journalled).toContain(day);
    await act(async () => {
      releaseFirstRead(accountReviewRead());
    });
    await settleJournalReads(0);
    expect(closedDayTiers().journalled).toContain(day);

    await settledReconnect([day]);
    expect(closedDayTiers().account).toContain(day);
    expect(closedDayTiers().journalled).not.toContain(day);
    expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
  });

  it("W7-10: an older incomplete read cannot overwrite a newer confirming read", async () => {
    await mountWithUndeliveredClose();
    mockSyncJournaledReviewEntry
      .mockReset()
      .mockResolvedValue({ provider: "supabase" });
    let releaseOldRead!: (value: ReturnType<typeof accountReviewRead>) => void;
    let reachedOldRead!: () => void;
    const oldReadStarted = new Promise<void>((resolve) => {
      reachedOldRead = resolve;
    });
    mockListExecutionReviewItems.mockImplementationOnce(() => {
      reachedOldRead();
      return new Promise<ReturnType<typeof accountReviewRead>>((resolve) => {
        releaseOldRead = resolve;
      });
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await oldReadStarted;
    });
    await settledReconnect([day]);
    expect(closedDayTiers().account).toContain(day);
    expect(closedDayTiers().journalled).not.toContain(day);

    await act(async () => {
      releaseOldRead(accountReviewRead());
    });
    await settleJournalReads(0);
    expect(closedDayTiers().account).toContain(day);
    expect(closedDayTiers().journalled).not.toContain(day);
  });

  it("W7-10: partial confirmation releases only the confirmed day", async () => {
    const otherDay = "2026-09-05";
    await mountWithUndeliveredClose([otherDay]);
    mockSyncJournaledReviewEntry
      .mockReset()
      .mockResolvedValue({ provider: "supabase" });
    await settledReconnect([day]);
    expect(await listPendingWritesActual("review")).toHaveLength(0);
    expect(closedDayTiers().account).toContain(day);
    expect(closedDayTiers().journalled).not.toContain(day);
    expect(closedDayTiers().journalled).toContain(otherDay);

    await settledReconnect([day]);
    expect(closedDayTiers().journalled).toContain(otherDay);
    await settledReconnect([day, otherDay]);
    expect(closedDayTiers().journalled).not.toContain(otherDay);
    expect(closedDayTiers().account).toContain(otherDay);
    expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(2);
  });

  it.each(["before replay", "failed replay"])(
    "W7-16: A does not retain an unowned close delivered by B after %s",
    async (switchPoint) => {
      setDeviceAccount(null);
      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });
      expect(
        (await listPendingWritesActual("review"))[0]?.owner_user_id,
      ).toBeUndefined();
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      mockSyncJournaledReviewEntry.mockRejectedValue(
        new TypeError("Failed to fetch"),
      );
      let releaseSnapshot!: () => void;
      let snapshotStarted!: () => void;
      const snapshotReached = new Promise<void>((resolve) => {
        snapshotStarted = resolve;
      });
      if (switchPoint === "before replay") {
        const hold = new Promise<void>((resolve) => {
          releaseSnapshot = resolve;
        });
        let held = false;
        mockListPendingWrites.mockImplementation(async (entity) => {
          const pending = await listPendingWritesActual(entity);
          if (entity === "review" && !held) {
            held = true;
            snapshotStarted();
            await hold;
          }
          return pending;
        });
      }
      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      if (switchPoint === "before replay") {
        await act(async () => {
          await snapshotReached;
        });
        expect(mockSyncJournaledReviewEntry).not.toHaveBeenCalled();
      } else {
        await waitFor(() =>
          expect(
            screen.getByTestId("areas-readback-settled"),
          ).toHaveTextContent("true"),
        );
        expect(mockSyncJournaledReviewEntry).toHaveBeenCalled();
      }
      expect(closedDayTiers().journalled).toContain(day);
      expect(
        (await listPendingWritesActual("review"))[0]?.owner_user_id,
      ).toBeUndefined();

      const otherUser = "77777777-7777-4777-8777-777777777777";
      async function changeOwner(userId: string) {
        const readsBefore = mockListPendingWrites.mock.results.length;
        // B has no areas. Its successful read must not return an A-owned row.
        mockListAreas.mockResolvedValue({
          provider: "supabase",
          areas: userId === PERSISTED_AREA.user_id ? [PERSISTED_AREA] : [],
        });
        mockGetUser.mockResolvedValue({
          data: { user: { id: userId } },
          error: null,
        });
        await act(async () => {
          authListener.callback?.("USER_UPDATED", { user: { id: userId } });
        });
        await settleJournalReads(readsBefore);
      }
      await changeOwner(otherUser);
      if (switchPoint === "before replay") {
        await act(async () => {
          releaseSnapshot();
        });
        await waitFor(() =>
          expect(
            screen.getByTestId("areas-readback-settled"),
          ).toHaveTextContent("true"),
        );
      }
      mockSyncJournaledReviewEntry
        .mockReset()
        .mockResolvedValue({ provider: "supabase", userId: otherUser });
      const bRead = accountReviewRead([day]);
      bRead.reviewEntries = bRead.reviewEntries.map((entry) => ({
        ...entry,
        user_id: otherUser,
      }));
      mockListExecutionReviewItems.mockResolvedValue(bRead);
      const bReads = mockListPendingWrites.mock.results.length;
      fireEvent.click(screen.getByText("Retry pending writes"));
      await waitFor(() =>
        expect(screen.getByTestId("retry-settled-count")).toHaveTextContent(
          "1",
        ),
      );
      await settleJournalReads(bReads);
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
      expect(await listPendingWritesActual("review")).toHaveLength(0);
      expect(closedDayTiers().account).toContain(day);

      mockListExecutionReviewItems.mockResolvedValue(accountReviewRead());
      const priorCounter = screen.getByTestId("retry-settled-count");
      expect(priorCounter).toHaveTextContent("1");
      await changeOwner(PERSISTED_AREA.user_id);
      expect(priorCounter.isConnected).toBe(false);
      expect(screen.getByTestId("retry-settled-count")).toHaveTextContent("0");
      fireEvent.click(screen.getByText("Retry pending writes"));
      await waitFor(() => expect(retrySettlements).toHaveBeenCalledTimes(2));
      expect(screen.getByTestId("retry-settled-count")).toHaveTextContent("1");
      expect(await listPendingWritesActual("review")).toHaveLength(0);
      await settleJournalReads(0);
      expect(closedDayTiers().account).not.toContain(day);
      expect(closedDayTiers().journalled).not.toContain(day);
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["A", "B"])(
    "W7-16: a delayed receipt belongs to %s after the visible account changes to B",
    async (deliveredTo) => {
      setDeviceAccount(null);
      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      let acknowledge!: (value: {
        provider: "supabase";
        userId: string;
      }) => void;
      mockSyncJournaledReviewEntry.mockReturnValue(
        new Promise((resolve) => {
          acknowledge = resolve;
        }),
      );
      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      await waitFor(() =>
        expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1),
      );
      expect(
        (await listPendingWritesActual("review"))[0]?.owner_user_id,
      ).toBeUndefined();
      const otherUser = "77777777-7777-4777-8777-777777777777";
      async function changeOwner(userId: string) {
        const readsBefore = mockListPendingWrites.mock.results.length;
        // B has no areas. Its successful read must not return an A-owned row.
        mockListAreas.mockResolvedValue({
          provider: "supabase",
          areas: userId === PERSISTED_AREA.user_id ? [PERSISTED_AREA] : [],
        });
        mockGetUser.mockResolvedValue({
          data: { user: { id: userId } },
          error: null,
        });
        await act(async () => {
          authListener.callback?.("USER_UPDATED", { user: { id: userId } });
        });
        await settleJournalReads(readsBefore);
      }
      await changeOwner(otherUser);
      const receiptOwner =
        deliveredTo === "A" ? PERSISTED_AREA.user_id : otherUser;
      await act(async () => {
        acknowledge({ provider: "supabase", userId: receiptOwner });
      });
      await waitFor(() =>
        expect(screen.getByTestId("areas-readback-settled")).toHaveTextContent(
          "true",
        ),
      );
      expect(await listPendingWritesActual("review")).toHaveLength(0);

      fireEvent.click(screen.getByText("Retry pending writes"));
      await waitFor(() =>
        expect(screen.getByTestId("retry-settled-count")).toHaveTextContent(
          "1",
        ),
      );
      await settleJournalReads(0);
      expect(closedDayTiers().account).not.toContain(day);
      expect(closedDayTiers().journalled?.includes(day)).toBe(
        deliveredTo === "B",
      );
      const priorCounter = screen.getByTestId("retry-settled-count");
      expect(priorCounter).toHaveTextContent("1");
      await changeOwner(PERSISTED_AREA.user_id);
      expect(priorCounter.isConnected).toBe(false);
      expect(screen.getByTestId("retry-settled-count")).toHaveTextContent("0");
      fireEvent.click(screen.getByText("Retry pending writes"));
      await waitFor(() => expect(retrySettlements).toHaveBeenCalledTimes(2));
      expect(screen.getByTestId("retry-settled-count")).toHaveTextContent("1");
      expect(await listPendingWritesActual("review")).toHaveLength(0);
      await settleJournalReads(0);
      expect(closedDayTiers().account).not.toContain(day);
      expect(closedDayTiers().journalled?.includes(day)).toBe(
        deliveredTo === "A",
      );
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    "W7-10: owner refreshes hide another account's retained day and restore its owner's obligation (same-owner event: %s)",
    async (repeatSameOwnerEvent) => {
      await mountWithUndeliveredClose();
      mockSyncJournaledReviewEntry
        .mockReset()
        .mockResolvedValue({ provider: "supabase" });
      await settledReconnect([]);
      const otherUser = "77777777-7777-4777-8777-777777777777";
      async function changeVisibleOwner(userId: string, repeatEvent = false) {
        const readsBefore = mockListPendingWrites.mock.results.length;
        mockGetUser.mockResolvedValue({
          data: { user: { id: userId } },
          error: null,
        });
        let releaseVisibility!: () => void;
        if (repeatEvent) {
          const hold = new Promise<void>((resolve) => {
            releaseVisibility = resolve;
          });
          mockListPendingWrites.mockImplementationOnce(async (entity) => {
            const pending = await listPendingWritesActual(entity);
            await hold;
            return pending;
          });
        }
        await act(async () => {
          // This auth event changes device visibility without starting an
          // unrelated account hydration. It exercises the refresh bypass.
          authListener.callback?.("USER_UPDATED", { user: { id: userId } });
        });
        if (repeatEvent) {
          await act(async () => {
            authListener.callback?.("USER_UPDATED", { user: { id: userId } });
            releaseVisibility();
          });
        }
        await settleJournalReads(readsBefore);
      }
      await changeVisibleOwner(otherUser);
      expect(closedDayTiers().journalled).not.toContain(day);
      await changeVisibleOwner(PERSISTED_AREA.user_id, repeatSameOwnerEvent);
      expect(closedDayTiers().journalled).toContain(day);
      expect(closedDayTiers().account).not.toContain(day);
      await settledReconnect([day]);
      expect(closedDayTiers().account).toContain(day);
      expect(closedDayTiers().journalled).not.toContain(day);
      expect(mockSyncJournaledReviewEntry).toHaveBeenCalledTimes(1);
    },
  );
});

describe("the read after a delivery tells the truth about the account", () => {
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
  const queueCapture = async () => {
    const { journalCaptureWrite } =
      await import("@/lib/durability/durableWrites");
    await journalCaptureWrite({
      workflowCaptureId: "capture-311",
      workflowAreaId: null,
      persistedAreaId: null,
      rawText: "Plan next week",
      returnHook: null,
      clientCaptureId: "client-capture-311",
    });
    mockSyncJournaledCapture.mockResolvedValue({
      provider: "supabase",
      captureId: "77777777-7777-4777-8777-777777777777",
    });
  };
  const mount = () =>
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );

  it.each(["first load", "reconnect"])(
    "reports a failed read after a delivery instead of a synced account (%s)",
    async (path) => {
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      if (path === "first load") {
        await queueCapture();
        mockListCaptureItems
          .mockResolvedValueOnce({ provider: "supabase", captures: [] })
          .mockRejectedValueOnce(new TypeError("Failed to fetch"));
        mount();
      } else {
        mount();
        await waitFor(() =>
          expect(screen.getByTestId("sync-account")).toHaveTextContent(
            "synced",
          ),
        );
        await settle();
        await queueCapture();
        mockListCaptureItems.mockRejectedValueOnce(
          new TypeError("Failed to fetch"),
        );
        act(() => {
          window.dispatchEvent(new Event("online"));
        });
      }
      await waitFor(async () =>
        expect(await listPendingWritesActual("capture")).toHaveLength(0),
      );
      await settle();
      expect(screen.getByTestId("sync-account")).toHaveTextContent(
        "sync-error",
      );
      expect(screen.getByTestId("sync-message")).not.toBeEmptyDOMElement();

      // The next good pass clears the report.
      fireEvent.click(screen.getByText("Retry pending writes"));
      await waitFor(() =>
        expect(screen.getByTestId("sync-account")).toHaveTextContent("synced"),
      );
      expect(mockSyncJournaledCapture).toHaveBeenCalledTimes(1);
    },
  );

  it("does not call the account synced while part of the same pass is still on this device", async () => {
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
    mount();
    await waitFor(() =>
      expect(screen.getByTestId("sync-signed-out")).toHaveTextContent("true"),
    );
    await settle();
    mockSyncJournaledCapture.mockResolvedValue({
      provider: "supabase",
      captureId: "77777777-7777-4777-8777-777777777777",
    });
    await journalWinWrite({
      workflowTaskId: "task-311",
      persistedTaskId: PRESYNCED_TASK_ID,
      persistedAreaId: PERSISTED_AREA.id,
      title: "Planned the week",
      detail: null,
      occurredAt: "2026-08-01",
    });
    mockSyncJournaledWin.mockRejectedValue(new TypeError("Failed to fetch"));
    fireEvent.click(screen.getByText("Capture"));
    await waitFor(async () =>
      expect(await listPendingWritesActual("capture")).toHaveLength(1),
    );
    await settle();
    expect(screen.getByTestId("sync-account")).toHaveTextContent("local-only");
    mockGetUser.mockResolvedValue({
      data: { user: { id: PERSISTED_AREA.user_id } },
      error: null,
    });
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    await act(async () => {
      authListener.callback?.("SIGNED_IN", {
        user: { id: PERSISTED_AREA.user_id },
      });
    });
    await waitFor(async () =>
      expect(await listPendingWritesActual("capture")).toHaveLength(0),
    );
    await settle();
    expect(await listPendingWritesActual("win")).toHaveLength(1);
    expect(screen.getByTestId("sync-account")).toHaveTextContent("local-only");
    // The person IS signed in: the status must not send them to sign in again.
    expect(screen.getByTestId("sync-signed-out")).toHaveTextContent("false");
    expect(screen.getByTestId("sync-message")).not.toHaveTextContent(
      SIGNED_OUT_SAVING_ON_THIS_DEVICE,
    );
  });

  it.each([
    ["alone", false],
    ["next to an unconfirmed daily close", true],
  ])("shows a drop another tab queued (%s)", async (_name, withClose) => {
    const day = "2026-09-04";
    const task = {
      id: PRESYNCED_TASK_ID,
      user_id: PERSISTED_AREA.user_id,
      area_id: PERSISTED_AREA.id,
      project_id: null,
      source_capture_item_id: null,
      title: "Ship the onboarding flow",
      description: null,
      status: "active",
      priority_score: null,
      priority_confidence: null,
      task_type: null,
      is_reversible: null,
      energy_type: null,
      estimated_minutes_low: null,
      estimated_minutes_high: null,
      due_at: null,
      definition_of_done: null,
      first_tiny_step: null,
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    };
    const read = (status: string) =>
      mockListExecutionReviewItems.mockResolvedValue({
        provider: "supabase",
        tasks: [{ ...task, status }],
        blocks: [],
        sessions: [],
        reviewEntries: [],
      });
    read("active");
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    const { journalTaskDropWrite } =
      await import("@/lib/durability/durableWrites");
    await journalTaskDropWrite({
      workflowTaskId: PRESYNCED_TASK_ID,
      persistedTaskId: PRESYNCED_TASK_ID,
      supersedesClientWriteId: null,
    });
    if (withClose) {
      mockSyncJournaledReviewEntry.mockResolvedValue({ provider: "supabase" });
      await journalReviewWrite({
        workflowAreaId: null,
        persistedAreaId: null,
        reviewType: "daily",
        periodStart: day,
        periodEnd: day,
        summaryJson: {},
      });
    }
    const api = await import("@/lib/data/workflow");
    const drop = vi
      .spyOn(api, "applyTaskReviewTransition")
      .mockImplementation(async () => {
        read("dropped");
        return { provider: "supabase" } as Awaited<
          ReturnType<typeof api.applyTaskReviewTransition>
        >;
      });
    try {
      mount();
      await waitFor(() => expect(drop).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(
          observedWorkflow.state.tasks.find((row) => row.id === task.id)
            ?.status,
        ).toBe("dropped"),
      );
      await settle();
      expect(await listPendingWritesActual()).toHaveLength(0);
      // No account read ever named the day, so this device still holds it.
      if (withClose) {
        expect(screen.getByTestId("journalled-closed-days")).toHaveTextContent(
          day,
        );
        expect(screen.getByTestId("account-closed-days")).toBeEmptyDOMElement();
      }
    } finally {
      drop.mockRestore();
    }
  });

  // The page on screen did none of these: another tab queued them and this
  // page's opening pass delivers them. It must then show the account's rows.
  const START = "2026-09-04T14:00:00.000Z";
  const END = "2026-09-04T15:00:00.000Z";
  const LATER = "2026-09-04T17:00:00.000Z";
  const LATER_END = "2026-09-04T18:00:00.000Z";
  const PROPOSAL_ID = "55555555-5555-4555-8555-555555555555";
  const BLOCK_ID = "66666666-6666-4666-8666-666666666666";
  const SESSION_ID = "77777777-7777-4777-8777-777777777777";
  const owned = {
    user_id: PERSISTED_AREA.user_id,
    area_id: PERSISTED_AREA.id,
    task_id: PRESYNCED_TASK_ID,
    created_at: "2026-08-01T00:00:00.000Z",
  };
  const block = {
    ...owned,
    id: BLOCK_ID,
    proposal_id: null,
    google_event_id: null,
    start_at: START,
    end_at: END,
    status: "scheduled",
    updated_at: owned.created_at,
  };
  const proposal = {
    ...owned,
    id: PROPOSAL_ID,
    proposed_start: START,
    proposed_end: END,
    rationale_json: {},
    conflict_flag: false,
    conflict_details_json: null,
    status: "proposed",
  };
  const sessionRow = {
    ...owned,
    id: SESSION_ID,
    calendar_block_id: null,
    planned_minutes: null,
    actual_minutes: 25,
    paused_minutes: 0,
    distraction_minutes: 0,
    productivity_rating: null,
    energy_rating: null,
    outcome: "partial",
    cap_outcome: null,
    notes: null,
  };
  const task = {
    id: PRESYNCED_TASK_ID,
    user_id: PERSISTED_AREA.user_id,
    area_id: PERSISTED_AREA.id,
    project_id: null,
    source_capture_item_id: null,
    title: "Ship the onboarding flow",
    description: null,
    status: "active",
    priority_score: null,
    priority_confidence: null,
    task_type: null,
    is_reversible: null,
    energy_type: null,
    estimated_minutes_low: null,
    estimated_minutes_high: null,
    due_at: null,
    definition_of_done: null,
    first_tiny_step: null,
    created_at: "2026-08-01T00:00:00.000Z",
    updated_at: "2026-08-01T00:00:00.000Z",
  };
  type Rows = { blocks?: unknown[]; sessions?: unknown[]; times?: string[] };
  const account = ({ blocks = [], sessions = [], times }: Rows) => {
    mockListExecutionReviewItems.mockResolvedValue({
      provider: "supabase",
      tasks: [task],
      blocks,
      sessions,
      reviewEntries: [],
    });
    mockListPlanningItems.mockResolvedValue({
      provider: "supabase",
      proposals: times
        ? [{ ...proposal, proposed_start: times[0], proposed_end: times[1] }]
        : [],
    });
  };
  type Writes = typeof import("@/lib/durability/durableWrites");
  const observed = () => observedWorkflow.state;

  it.each([
    {
      kind: "placement",
      send: "placeTimeBlock" as const,
      answer: { provider: "supabase", block, proposal: null },
      before: {},
      after: { blocks: [block] },
      queue: (writes: Writes) =>
        writes.journalPlanPlacementWrite({
          workflowTaskId: PRESYNCED_TASK_ID,
          persistedTaskId: PRESYNCED_TASK_ID,
          workflowProposalId: null,
          persistedProposalId: null,
          workflowBlockId: "block-elsewhere",
          proposedStart: START,
          proposedEnd: END,
          rationale: null,
        }),
      seen: () => observed().calendarBlocks.map((row) => row.id),
      expected: [BLOCK_ID],
    },
    {
      kind: "undo",
      send: "unplanCalendarBlock" as const,
      answer: { provider: "supabase" },
      before: { blocks: [block] },
      after: {},
      queue: (writes: Writes) =>
        writes.journalPlanUnplacementWrite({
          workflowBlockId: BLOCK_ID,
          persistedBlockId: BLOCK_ID,
          supersedesClientWriteId: null,
        }),
      seen: () => observed().calendarBlocks.map((row) => row.id),
      expected: [],
    },
    {
      kind: "proposal move",
      send: "editTimeBlockProposal" as const,
      answer: { provider: "supabase" },
      before: { times: [START, END] },
      after: { times: [LATER, LATER_END] },
      queue: (writes: Writes) =>
        writes.journalProposalEditWrite({
          workflowProposalId: PROPOSAL_ID,
          persistedProposalId: PROPOSAL_ID,
          proposedStart: LATER,
          proposedEnd: LATER_END,
        }),
      seen: () =>
        observed().timeBlockProposals.map((row) =>
          Date.parse(row.proposed_start),
        ),
      expected: [Date.parse(LATER)],
    },
    {
      kind: "focus result",
      send: "syncJournaledExecutionSession" as const,
      answer: { provider: "supabase", sessionId: SESSION_ID },
      before: {},
      after: { sessions: [sessionRow] },
      queue: (writes: Writes) =>
        writes.journalExecutionSessionWrite({
          workflowTaskId: PRESYNCED_TASK_ID,
          persistedTaskId: PRESYNCED_TASK_ID,
          workflowBlockId: null,
          persistedBlockId: null,
          outcome: "partial",
          actualMinutes: 25,
          notes: null,
        }),
      seen: () => observed().executionSessions.map((row) => row.id),
      expected: [SESSION_ID],
    },
  ])(
    "shows a $kind another tab queued",
    async ({ send, answer, before, after, queue, seen, expected }) => {
      account(before);
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      await queue(await import("@/lib/durability/durableWrites"));
      const api = await import("@/lib/data/workflow");
      const sent = vi.spyOn(api, send).mockImplementation((async () => {
        account(after);
        return answer;
      }) as never);
      try {
        mount();
        await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(seen()).toEqual(expected));
        await settle();
        expect(await listPendingWritesActual()).toHaveLength(0);
      } finally {
        sent.mockRestore();
      }
    },
  );
});

import {
  listStoredTaskDrafts,
  reconcileStoredTaskDrafts,
  clearStoredTaskDrafts,
} from "@/lib/durability/draftStore";

import {
  readRunningSession,
  writeRunningSession,
  clearRunningSession,
} from "@/lib/execute/runningSession";
import { serializeTabSnapshot } from "@/lib/workflowContext/reducerCore";

it("upgrades an open owner-bound trial tab before a fresh tab reads its draft", async () => {
  await clearStoredTaskDrafts();
  mockListAreas.mockResolvedValue({
    provider: "supabase",
    areas: [PERSISTED_AREA],
  });
  const owner = PERSISTED_AREA.user_id;
  const seed = bindSnapshotAccount(
    captureWorkflow(workflowSeed(), "Schedule the synthetic review"),
    owner,
  );
  const draft = seed.taskDrafts[0]!;
  expect(draft.status).toBe("pending");
  // Trial snapshots have snapshotOwnership but no draftOwner stamp.
  window.sessionStorage.setItem(STORAGE_KEY, serializeTabSnapshot(seed));
  const first = render(
    <WorkflowProvider>
      <Harness />
    </WorkflowProvider>,
  );
  try {
    await waitFor(() => expect(getDeviceAccount()).toBe(owner));
    await waitFor(() =>
      expect(observedWorkflow.state.taskDrafts.map((d) => d.id)).toContain(
        draft.id,
      ),
    );
    await waitFor(async () =>
      expect((await listStoredTaskDrafts()).map((d) => d.id)).toContain(
        draft.id,
      ),
    );
    first.unmount();
    window.sessionStorage.clear();
    const fresh = render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    try {
      await waitFor(() =>
        expect(observedWorkflow.state.taskDrafts.map((d) => d.id)).toEqual([
          draft.id,
        ]),
      );
    } finally {
      fresh.unmount();
    }
  } finally {
    await clearStoredTaskDrafts();
  }
});

it("cannot save A's running clock as B during the switch", async () => {
  seedSessionStorageWithPresyncedTask();
  const owner = PERSISTED_AREA.user_id;
  const other = "99999999-9999-4999-8999-999999999999";
  const seed = bindSnapshotAccount(
    {
      ...workflowSeed(),
      ...JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!),
    },
    owner,
  );
  seed.tasks[0].first_tiny_step = "Open notes";
  window.sessionStorage.setItem(STORAGE_KEY, serializeTabSnapshot(seed));
  const view = render(
    <WorkflowProvider>
      <Harness />
    </WorkflowProvider>,
  );
  try {
    await waitFor(() =>
      expect(observedWorkflow.resolveSessionTaskId(PRESYNCED_TASK_ID)).toBe(
        PRESYNCED_TASK_ID,
      ),
    );
    const identity = {
      sessionId: "55555555-5555-4555-8555-555555555555",
      startedAtMs: Date.now(),
    };
    act(() => {
      expect(
        observedWorkflow.startTaskSession(PRESYNCED_TASK_ID, identity),
      ).toBe(true);
    });
    writeRunningSession({
      ...identity,
      activeTaskId: PRESYNCED_TASK_ID,
      running: true,
      remaining: 1200,
      total: 1500,
    });
    expect(readRunningSession()?.sessionId).toBe(identity.sessionId);
    expect(observedWorkflow.state.executionSessions).toHaveLength(1);
    mockGetUser.mockResolvedValue({
      data: { user: { id: other } },
      error: null,
    });
    await act(async () => {
      authListener.callback?.("SIGNED_IN", { user: { id: other } });
    });
    await waitFor(() => expect(getDeviceAccount()).toBe(other));
    expect(readRunningSession()?.activeTaskId).toBe(PRESYNCED_TASK_ID);
    expect(observedWorkflow.resolveSessionTaskId(PRESYNCED_TASK_ID)).toBeNull();
    await act(async () => {
      expect(await observedWorkflow.markSession("completed", 5)).toBe(
        "not-an-outcome",
      );
    });
    expect(observedWorkflow.state.executionSessions).toHaveLength(0);
  } finally {
    view.unmount();
    clearRunningSession();
  }
});

it.each(["normal", "typed", "blocked"] as const)(
  "protects a project, capture, area and stored draft through late identity (%s)",
  async (mode) => {
    const typed = mode === "typed";
    seedSessionStorageWithPresyncedTask();
    const owner = PERSISTED_AREA.user_id;
    const seed = bindSnapshotAccount(
      {
        ...workflowSeed(),
        ...JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!),
      },
      owner,
    );
    seed.areas[0].id = "area-private-late";
    seed.tasks[0].area_id = seed.areas[0].id;
    const work = trackSnapshotChanges(
      seed,
      captureWorkflow(seed, "Delayed private capture"),
    );
    work.taskDrafts = [];
    work.projects = [
      {
        id: "project-77",
        title: "Private project",
        user_id: owner,
        area_id: seed.areas[0].id,
        description: null,
        status: "active",
        created_at: seed.areas[0].created_at,
        updated_at: seed.areas[0].created_at,
      },
    ];
    // Exercise the earlier format whose only ownership marker is draftOwner.
    const primary = typed
      ? { ...work, draftOwner: owner, snapshotOwnership: undefined }
      : work;
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(primary));
    const oldUrl = location.href;
    history.replaceState(null, "", "/?area=area-private-late");
    const drafts = [
      {
        id: "prior-draft",
        user_id: "legacy-parser",
        capture_item_id: "prior-capture",
        area_id: seed.areas[0].id,
        title: "Private legacy draft",
        description: null,
        confidence: 0.8,
        estimated_minutes_low: 30,
        estimated_minutes_high: 60,
        first_tiny_step: "Open the calendar",
        breakdown: null,
        person_mentions: [],
        is_commitment: false,
        status: "pending",
        created_at: "2026-12-23T08:00:00.000Z",
      },
    ];
    await reconcileStoredTaskDrafts(drafts as typeof seed.taskDrafts, owner);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockGetUser.mockImplementation(async () => {
      await wait;
      return { data: { user: { id: owner } }, error: null };
    });
    function Preview() {
      const { state } = useWorkflow();
      return (
        <output data-testid="private-preview">
          {[...state.projects, ...state.taskDrafts]
            .map((row) => row.title)
            .join(" ")}
          {state.captureItems.map((row) => row.raw_text).join(" ")}
        </output>
      );
    }
    try {
      render(
        <WorkflowProvider>
          <Harness />
          <Preview />
        </WorkflowProvider>,
      );
      await waitFor(() => expect(mockGetUser).toHaveBeenCalled());
      expect(screen.getByTestId("private-preview").textContent).not.toContain(
        "Private project",
      );

      await act(async () => {
        await listStoredTaskDrafts();
      });
      expect(observedWorkflow.state.taskDrafts).toHaveLength(0);
      if (typed) {
        fireEvent.click(screen.getByText("Capture"));
        await waitFor(() =>
          expect(observedWorkflow.state.captureItems.length).toBeGreaterThan(0),
        );
      }
      if (mode === "blocked") {
        const write = Storage.prototype.setItem;
        let blocked = 0;
        const spy = vi
          .spyOn(Storage.prototype, "setItem")
          .mockImplementation(function (this: Storage, key, value) {
            if (this === window.sessionStorage && key === STORAGE_KEY) {
              blocked++;
              throw new DOMException("Full", "QuotaExceededError");
            }
            write.call(this, key, value);
          });
        try {
          await act(async () => release());
          await waitFor(() => expect(blocked).toBeGreaterThan(0));
          await waitFor(() =>
            expect(observedWorkflow.syncStatus.storage).toBe("blocked"),
          );
          expect(screen.getByTestId("private-preview")).toHaveTextContent(
            "Private project",
          );
          expect(screen.queryByText(/separate copy/i)).toBeNull();
          expect(window.sessionStorage.getItem(STORAGE_KEY)).toContain(
            "Private project",
          );
        } finally {
          spy.mockRestore();
        }
        return;
      }
      await act(async () => release());
      if (typed) {
        await waitFor(() =>
          expect(
            window.sessionStorage.getItem(STORAGE_KEY + ".held." + owner),
          ).toContain("Private project"),
        );
        expect(
          screen.getByText(/separate copy.*only while this tab is open/i),
        ).toBeTruthy();
        await act(async () => {
          authListener.callback?.("SIGNED_OUT", null);
        });
        expect(screen.queryByText(/separate copy/i)).toBeNull();
        return;
      }
      await waitFor(() =>
        expect(
          screen.getByText(
            /Private project.*Private legacy draft.*Delayed private capture/,
          ),
        ).toBeTruthy(),
      );
      expect(observedWorkflow.syncStatus.storage).not.toBe("blocked");
      expect(observedWorkflow.selectedAreaId).toBe("area-private-late");
      expect(location.search).toContain("area=area-private-late");
      await act(async () => {
        authListener.callback?.("SIGNED_OUT", null);
      });
      expect(observedWorkflow.state.projects).toHaveLength(0);
      expect(observedWorkflow.state.captureItems).toHaveLength(0);
      expect(
        window.sessionStorage.getItem(STORAGE_KEY + ".held." + owner),
      ).toContain("Private project");
    } finally {
      release();
      history.replaceState(null, "", oldUrl);
      await clearStoredTaskDrafts();
    }
  },
);

import { nextId } from "@/lib/workflow/shared";
it("keeps parked ids reserved across an unconfirmed initial session and return", async () => {
  seedSessionStorageWithPresyncedTask();
  const owner = PERSISTED_AREA.user_id;
  const snapshot = bindSnapshotAccount(
    {
      ...workflowSeed(),
      ...JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!),
    },
    owner,
  );
  snapshot.tasks[0].id = "task-1";
  snapshot.tasks[0].title = "Pending original";
  const pending = trackSnapshotChanges({ ...snapshot, tasks: [] }, snapshot);
  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(pending));
  mockGetUser.mockImplementation(() => new Promise(() => {}));
  render(
    <WorkflowProvider>
      <Harness />
    </WorkflowProvider>,
  );
  await waitFor(() => expect(mockGetUser).toHaveBeenCalled());
  await act(async () => {
    authListener.callback?.("INITIAL_SESSION", null);
  });
  expect(observedWorkflow.state.tasks).toHaveLength(0);
  expect(screen.getByTestId("notice-message").textContent).toMatch(
    /cannot confirm your account/,
  );
  expect(nextId("task")).not.toBe("task-1");
  fireEvent.click(screen.getByText("Capture"));
  await waitFor(() =>
    expect(observedWorkflow.state.captureItems.length).toBeGreaterThan(0),
  );
  await act(async () => {
    authListener.callback?.("SIGNED_IN", { user: { id: owner } });
  });
  expect(
    window.sessionStorage.getItem(STORAGE_KEY + ".held." + owner),
  ).toContain("Pending original");
});

it("resets active work and warns when the tab refuses to remove a backup", async () => {
  render(
    <WorkflowProvider>
      <Harness />
    </WorkflowProvider>,
  );
  await waitFor(() => expect(observedWorkflow.syncStatus.signedOut).toBe(true));
  act(() => observedWorkflow.submitCaptureText("Reset fixture", null));
  await waitFor(() =>
    expect(
      observedWorkflow.state.captureItems.some(
        (row) => row.raw_text === "Reset fixture",
      ),
    ).toBe(true),
  );
  await waitFor(() =>
    expect(observedWorkflow.syncStatus.message).toBe(
      savedOnThisDeviceBanner("Your capture"),
    ),
  );
  const key = STORAGE_KEY + ".held.synthetic";
  window.sessionStorage.setItem(key, "retained");
  const remove = Storage.prototype.removeItem;
  const spy = vi
    .spyOn(Storage.prototype, "removeItem")
    .mockImplementation(function (this: Storage, name) {
      if (this === window.sessionStorage && name === key)
        throw new DOMException("Blocked", "SecurityError");
      remove.call(this, name);
    });
  try {
    await act(async () => {
      await observedWorkflow.resetWorkflow();
    });
    expect(observedWorkflow.state.captureItems).toHaveLength(0);
    expect(observedWorkflow.syncStatus.storage).toBe("blocked");
    expect(window.sessionStorage.getItem(key)).toBe("retained");
  } finally {
    spy.mockRestore();
    window.sessionStorage.removeItem(key);
  }
});

it("pauses an offline capture on reconnect and sends its original key after verified readback", async () => {
  const { enqueueCapture, listPendingCaptures, clearQueue } =
    await import("@/lib/capture/offlineQueue");
  render(
    <WorkflowProvider>
      <Harness />
    </WorkflowProvider>,
  );
  await waitFor(() => expect(observedWorkflow.syncStatus.signedOut).toBe(true));
  const queued = await enqueueCapture({
    rawText: "Synthetic offline thought",
    areaId: null,
  });
  try {
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await listPendingCaptures();
      await listPendingCaptures();
    });
    expect(mockSyncQueuedCapture).not.toHaveBeenCalled();
    expect(await listPendingCaptures()).toEqual([queued]);
    await act(async () => {
      await observedWorkflow.refreshPersistedWorkflow();
    });
    await waitFor(() =>
      expect(observedWorkflow.syncStatus.signedOut).toBe(false),
    );
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(async () =>
      expect(await listPendingCaptures()).toHaveLength(0),
    );
    expect(mockSyncQueuedCapture).toHaveBeenCalledTimes(1);
    expect(mockSyncQueuedCapture.mock.calls[0][1].client_capture_id).toBe(
      queued.client_capture_id,
    );
  } finally {
    await clearQueue();
  }
});

it.each(["snapshot", "draftOwner", "quota"])(
  "keeps a %s owner's work separate on a local-only reload",
  async (format) => {
    await clearStoredTaskDrafts();
    const owner = PERSISTED_AREA.user_id;
    const work = bindSnapshotAccount(
      captureWorkflow(workflowSeed(), "Sort the private practice notes"),
      owner,
    );
    const snapshot =
      format === "draftOwner"
        ? { ...work, snapshotOwnership: undefined, draftOwner: owner }
        : work;
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
    const write = Storage.prototype.setItem;
    const storage = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, key, value) {
        if (format === "quota" && key.startsWith(STORAGE_KEY + ".held."))
          throw new DOMException("Full", "QuotaExceededError");
        write.call(this, key, value);
      });
    const client = mockCreateSupabaseBrowserClient();
    mockCreateSupabaseBrowserClient.mockReturnValue(null);
    const mount = () =>
      render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
    const guest = mount();
    try {
      await waitFor(() =>
        expect(screen.getByTestId("sync-account")).toHaveTextContent(
          "local-only",
        ),
      );
      await act(async () => {
        await listStoredTaskDrafts();
      });
      expect(observedWorkflow.state.taskDrafts).toEqual([]);
      expect(observedWorkflow.state.captureItems).toEqual([]);
      expect(await listStoredTaskDrafts()).toEqual([]);
      if (format === "quota") {
        expect(observedWorkflow.syncStatus.storage).toBe("blocked");
        expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe(
          JSON.stringify(snapshot),
        );
      }
      guest.unmount();
      storage.mockRestore();
      mockCreateSupabaseBrowserClient.mockReturnValue(client);
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [PERSISTED_AREA],
      });
      const returned = mount();
      try {
        await waitFor(() =>
          expect(observedWorkflow.state.taskDrafts.map((d) => d.id)).toContain(
            work.taskDrafts[0].id,
          ),
        );
        expect(getDeviceAccount()).toBe(owner);
      } finally {
        returned.unmount();
      }
    } finally {
      storage.mockRestore();
      guest.unmount();
      await clearStoredTaskDrafts();
    }
  },
);

it("keeps a skipped proposal through background reads until shown in a visible tab", async () => {
  const api = await import("@/lib/data/workflow");
  const { ProposalSkippedError } =
    await import("@/lib/workflow/droppedProposal");
  const { journalProposalCreateWrite } =
    await import("@/lib/durability/durableWrites");
  const { useNoticeShown } = await import("../app/components/useNoticeShown");
  function Notice() {
    const notice = resolveDeviceSaveNotice(useWorkflow().syncStatus);
    useNoticeShown(notice?.onShown);
    return <span data-testid="visible-notice">{notice?.message}</span>;
  }

  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const create = vi
    .spyOn(api, "createTimeBlockProposal")
    .mockRejectedValue(new ProposalSkippedError("dropped"));
  try {
    mockListAreas.mockResolvedValue({
      provider: "supabase",
      areas: [PERSISTED_AREA],
    });
    await journalProposalCreateWrite({
      workflow_task_id: PRESYNCED_TASK_ID,
      workflow_proposal_id: "proposal-9",
      persisted_task_id: PRESYNCED_TASK_ID,
      proposed_start: "2026-12-24T23:45:00Z",
      proposed_end: "2026-12-25T00:15:00Z",
      rationale: null,
    });
    render(
      <WorkflowProvider>
        <Harness />
        <Notice />
      </WorkflowProvider>,
    );
    const notice = () => screen.getByTestId("visible-notice");
    await waitFor(() => expect(create).toHaveBeenCalled());
    await waitFor(() => expect(notice()).toHaveTextContent("task was dropped"));
    const read = () =>
      act(async () => {
        await observedWorkflow.refreshPersistedWorkflow();
      });
    await read();
    expect(notice()).toHaveTextContent("task was dropped");
    hidden.mockReturnValue(false);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(notice()).toHaveTextContent("task was dropped");
    await read();
    expect(notice()).not.toHaveTextContent("task was dropped");
  } finally {
    hidden.mockRestore();
    create.mockRestore();
  }
});

it("keeps a trial owner's draft and clock private if the upgrade has no account client", async () => {
  await clearStoredTaskDrafts();
  const owner = PERSISTED_AREA.user_id;
  const seed = bindSnapshotAccount(
    captureWorkflow(workflowSeed(), "Check the paper model"),
    owner,
  );
  const draft = seed.taskDrafts[0]!;
  expect(draft.status).toBe("pending");
  window.sessionStorage.setItem(STORAGE_KEY, serializeTabSnapshot(seed));
  const clock = {
    activeTaskId: null,
    sessionId: "55555555-5555-4555-8555-555555555555",
    ownerUserId: owner,
    running: true,
    remaining: 420,
    total: 900,
    startedAtMs: Date.now(),
  };
  writeRunningSession(clock);
  const client = mockCreateSupabaseBrowserClient();
  mockCreateSupabaseBrowserClient.mockReturnValue(null);
  const first = render(
    <WorkflowProvider>
      <Harness />
    </WorkflowProvider>,
  );
  try {
    await waitFor(() =>
      expect(screen.getByTestId("sync-account")).toHaveTextContent(
        "local-only",
      ),
    );
    expect(observedWorkflow.state.taskDrafts).toEqual([]);
    expect(
      observedWorkflow.state.captureItems.map((row) => row.id),
    ).not.toContain(draft.capture_item_id);
    expect(await listStoredTaskDrafts()).toEqual([]);
    expect(readRunningSession()?.sessionId).toBe(clock.sessionId);
    const held = window.sessionStorage.getItem(STORAGE_KEY + ".held." + owner);
    expect(JSON.parse(held ?? "null")?.taskDrafts).toContainEqual(draft);
    first.unmount();

    // Reopen the same upgraded tab with a different account first. The
    // original owner must be able to recover the edit and the same timer.
    mockCreateSupabaseBrowserClient.mockReturnValue(client);
    for (const visitor of ["88888888-8888-4888-8888-888888888888", owner]) {
      mockGetUser.mockResolvedValue({
        data: { user: { id: visitor } },
        error: null,
      });
      mockListAreas.mockResolvedValue({
        provider: "supabase",
        areas: [{ ...PERSISTED_AREA, user_id: visitor }],
      });
      const next = render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      try {
        await waitFor(() => expect(getDeviceAccount()).toBe(visitor));
        await waitFor(() =>
          expect(observedWorkflow.sessionReadComplete).toBe(true),
        );
        if (visitor === owner) {
          await waitFor(() =>
            expect(observedWorkflow.state.taskDrafts).toContainEqual(draft),
          );
          await waitFor(async () =>
            expect(await listStoredTaskDrafts()).toContainEqual(draft),
          );
        } else {
          expect(observedWorkflow.state.taskDrafts).toEqual([]);
          expect(await listStoredTaskDrafts()).toEqual([]);
        }
        expect(readRunningSession()).toMatchObject({
          sessionId: clock.sessionId,
          ownerUserId: owner,
          running: true,
        });
      } finally {
        next.unmount();
      }
    }
  } finally {
    first.unmount();
    clearRunningSession();
    await clearStoredTaskDrafts();
  }
});

it("keeps the old Capture note private and returns it only to its original owner", async () => {
  const owner = PERSISTED_AREA.user_id;
  const guest = "88888888-8888-4888-8888-888888888888";
  const note = "Check the blue paper";
  const legacy = "lifeos.moments.captureDraft";
  const old = bindSnapshotAccount(
    captureWorkflow(workflowSeed(), "Check the green paper"),
    owner,
  );
  window.sessionStorage.setItem(STORAGE_KEY, serializeTabSnapshot(old));
  window.sessionStorage.setItem(legacy, note);
  const client = mockCreateSupabaseBrowserClient();
  try {
    for (const visitor of [null, guest, owner, guest, owner]) {
      mockCreateSupabaseBrowserClient.mockReturnValue(visitor ? client : null);
      if (visitor) {
        mockGetUser.mockResolvedValue({
          data: { user: { id: visitor } },
          error: null,
        });
        mockListAreas.mockResolvedValue({
          provider: "supabase",
          areas: [{ ...PERSISTED_AREA, user_id: visitor }],
        });
      }
      const view = render(
        <WorkflowProvider>
          <Harness />
        </WorkflowProvider>,
      );
      try {
        if (visitor)
          await waitFor(() => expect(getDeviceAccount()).toBe(visitor));
        else await act(async () => {});
        const key = observedWorkflow.captureDraftKey;
        expect(key).toBeTruthy();
        if (!key) throw new Error("No capture key");
        const text = window.sessionStorage.getItem(key);
        if (visitor === owner) expect(text).toBe(note);
        else {
          expect(text).not.toBe(note);
          window.sessionStorage.setItem(key, "Different paper");
        }
      } finally {
        view.unmount();
      }
    }
  } finally {
    mockCreateSupabaseBrowserClient.mockReturnValue(client);
    window.sessionStorage.clear();
    await clearStoredTaskDrafts();
  }
});

it("uses a local Capture note when the area read cannot confirm the previous account", async () => {
  const owner = PERSISTED_AREA.user_id;
  const key = "lifeos.moments.captureDraft";
  const privateKey = key + ".owner." + owner;
  window.sessionStorage.setItem(
    STORAGE_KEY,
    serializeTabSnapshot(bindSnapshotAccount(workflowSeed(), owner)),
  );
  window.sessionStorage.setItem(key, "A private note");
  render(
    <WorkflowProvider>
      <Harness />
    </WorkflowProvider>,
  );
  await waitFor(() => expect(observedWorkflow.syncStatus.signedOut).toBe(true));
  expect(observedWorkflow.captureDraftKey).toBe(key + ".local");
  expect(window.sessionStorage.getItem(privateKey)).toBe("A private note");
  window.sessionStorage.setItem(key + ".local", "An unassigned thought");
  mockListAreas.mockResolvedValue({
    provider: "supabase",
    areas: [PERSISTED_AREA],
  });
  await act(async () => {
    await observedWorkflow.retryPendingAccountWrites();
  });
  await waitFor(() =>
    expect(observedWorkflow.captureDraftKey).toBe(privateKey),
  );
  expect(window.sessionStorage.getItem(privateKey)).toBe("A private note");
  expect(window.sessionStorage.getItem(key + ".local")).toBe(
    "An unassigned thought",
  );
});

it("keeps both shared parts across a late account check and a Capture remount", async () => {
  const { renderToday, resetTodayMomentsMountTracking } =
    await import("./helpers/todayMomentsHarness");
  const owner = PERSISTED_AREA.user_id;
  const key = "lifeos.moments.captureDraft";
  window.sessionStorage.setItem(
    STORAGE_KEY,
    serializeTabSnapshot(bindSnapshotAccount(workflowSeed(), owner)),
  );
  window.sessionStorage.setItem(key, "Partly written thought");
  const url =
    "/?shared_text=Checklist&shared_text=https%3A%2F%2Fexample.org%2Fone";
  window.history.replaceState(null, "", url);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  mockGetUser.mockImplementation(async () => {
    await gate;
    return { data: { user: { id: owner } }, error: null };
  });
  mockListAreas.mockResolvedValue({
    provider: "supabase",
    areas: [PERSISTED_AREA],
  });
  const view = renderToday({ initialMoment: "start" });
  try {
    await waitFor(() => expect(mockGetUser).toHaveBeenCalled());
    expect(screen.queryByTestId("capture-overlay-textarea")).toBeNull();
    await act(async () => {
      release();
      await gate;
    });
    const expected =
      "Partly written thought\n\nChecklist\nhttps://example.org/one";
    await waitFor(() =>
      expect(screen.getByTestId("capture-overlay-textarea")).toHaveValue(
        expected,
      ),
    );
    expect(window.sessionStorage.getItem(key + ".owner." + owner)).toBe(
      expected,
    );
    expect(location.search).not.toContain("shared_text");
  } finally {
    release();
    view.unmount();
    resetTodayMomentsMountTracking();
  }
});

it("keeps an unknown Capture owner isolated on a failed identity read", async () => {
  mockGetUser.mockRejectedValue(new Error("Unable to reach account"));
  const owner = PERSISTED_AREA.user_id;
  const key = "lifeos.moments.captureDraft";
  window.sessionStorage.setItem(
    STORAGE_KEY,
    serializeTabSnapshot(bindSnapshotAccount(workflowSeed(), owner)),
  );
  window.sessionStorage.setItem(key, "Unconfirmed owner's thought");
  render(
    <WorkflowProvider>
      <Harness />
    </WorkflowProvider>,
  );
  await waitFor(() => expect(observedWorkflow.areasReadbackSettled).toBe(true));
  expect(observedWorkflow.captureDraftKey).toBe(key + ".local");
  expect(window.sessionStorage.getItem(key + ".owner." + owner)).toBe(
    "Unconfirmed owner's thought",
  );
});

it("drops a draft from a tab predating the journal without inventing a write", async () => {
  const work = acceptLatestDraft(
    captureWorkflow(workflowSeed(), "Draw a green triangle"),
  );
  const task = work.tasks[0];
  const proposal = {
    id: "proposal-17",
    user_id: task.user_id,
    area_id: task.area_id,
    task_id: task.id,
    proposed_start: "2027-02-04T14:00:00.000Z",
    proposed_end: "2027-02-04T15:00:00.000Z",
    created_at: "2027-02-04T11:00:00.000Z",
    rationale: "Before the update",
    conflict_flag: false,
    status: "proposed",
  };
  window.sessionStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ ...work, timeBlockProposals: [proposal] }),
  );
  const client = mockCreateSupabaseBrowserClient();
  mockCreateSupabaseBrowserClient.mockReturnValue(null);
  const view = render(
    <WorkflowProvider>
      <Harness />
    </WorkflowProvider>,
  );
  try {
    await waitFor(() =>
      expect(observedWorkflow.state.timeBlockProposals[0]?.id).toBe(
        proposal.id,
      ),
    );
    expect(await listPendingWritesActual("proposal_create")).toEqual([]);
    await act(async () => {
      expect(await observedWorkflow.rejectLocalProposal(proposal.id)).toBe(
        true,
      );
    });
    expect(observedWorkflow.state.timeBlockProposals[0].status).toBe(
      "rejected",
    );
    expect(await listPendingWritesActual("proposal_create")).toEqual([]);
    expect(await listPendingWritesActual("proposal_reject")).toEqual([]);
  } finally {
    view.unmount();
    mockCreateSupabaseBrowserClient.mockReturnValue(client);
  }
});

it.each(["allow", "refuse", "read failure"])(
  "keeps a local rejection consistent with the queue after a device operation (%s)",
  async (result) => {
    const work = acceptLatestDraft(
      captureWorkflow(workflowSeed(), "Fold a crane"),
    );
    const task = work.tasks[0];
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...work, timeBlockProposals: [] }),
    );
    const client = mockCreateSupabaseBrowserClient();
    mockCreateSupabaseBrowserClient.mockReturnValue(null);
    const view = render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    try {
      await waitFor(() =>
        expect(observedWorkflow.state.tasks[0]?.id).toBe(task.id),
      );
      await act(async () => {
        expect(
          await observedWorkflow.createLocalProposalForTask({
            taskId: task.id,
            proposedStart: "2027-02-04T14:00:00.000Z",
            proposedEnd: "2027-02-04T15:00:00.000Z",
            rationale: "A quiet hour",
          }),
        ).toBe(true);
      });
      const proposal = observedWorkflow.state.timeBlockProposals[0];
      const queued = () => listPendingWritesActual("proposal_create");
      await waitFor(async () =>
        expect(await queued()).toMatchObject([
          { payload: { workflow_proposal_id: proposal.id } },
        ]),
      );
      const before = await queued();
      const refuse = result !== "allow";
      const get = IDBIndex.prototype.get;
      let refusedRead = false;
      const failedLookup =
        result === "read failure"
          ? vi.spyOn(IDBIndex.prototype, "get").mockImplementation(function (
              this: IDBIndex,
              id: IDBValidKey | IDBKeyRange,
            ) {
              if (id === before[0].client_write_id) {
                refusedRead = true;
                throw new DOMException("Cannot read", "UnknownError");
              }
              return get.call(this, id);
            })
          : null;
      const blocked =
        result === "refuse"
          ? vi
              .spyOn(IDBObjectStore.prototype, "delete")
              .mockImplementationOnce(() => {
                throw new DOMException("Full", "QuotaExceededError");
              })
          : null;
      try {
        await act(async () => {
          expect(await observedWorkflow.rejectLocalProposal(proposal.id)).toBe(
            !refuse,
          );
        });
        if (failedLookup) expect(refusedRead).toBe(true);
        if (blocked) expect(blocked).toHaveBeenCalled();
        expect(await queued()).toEqual(refuse ? before : []);
        expect(observedWorkflow.state.timeBlockProposals[0].status).toBe(
          refuse ? proposal.status : "rejected",
        );
      } finally {
        failedLookup?.mockRestore();
        blocked?.mockRestore();
      }
    } finally {
      view.unmount();
      mockCreateSupabaseBrowserClient.mockReturnValue(client);
    }
  },
);

it.each([false, true])(
  "confirms a demo rejection only after the tab write (quota %s)",
  async (quota) => {
    mockCreateSupabaseBrowserClient.mockReturnValue(null);
    const { proposeLatestActiveTask, editLatestProposal } =
      await import("./helpers/workflowReachability");
    const seed = acceptLatestDraft(
      captureWorkflow(workflowSeed(), "Organise the sample notebooks"),
    );
    const work = editLatestProposal(
      seed.timeBlockProposals.some((p) => p.status === "proposed")
        ? seed
        : proposeLatestActiveTask(seed),
    );
    const proposal = work.timeBlockProposals.find(
      (p) => p.status === "edited",
    )!;
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(work));
    render(
      <WorkflowProvider>
        <Harness />
      </WorkflowProvider>,
    );
    await waitFor(() =>
      expect(observedWorkflow.state.timeBlockProposals).toContainEqual(
        expect.objectContaining({ id: proposal.id, status: "edited" }),
      ),
    );
    const write = Storage.prototype.setItem;
    const receipt = savedOnThisDeviceBanner("Your rejected proposal");
    let attempt = false;
    const storage = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, key, value) {
        if (key === STORAGE_KEY && value.includes('"status":"rejected"')) {
          attempt = true;
          if (quota) throw new DOMException("Full", "QuotaExceededError");
        }
        write.call(this, key, value);
      });
    try {
      await act(async () => {
        await observedWorkflow.rejectLocalProposal(proposal.id);
      });
      expect(attempt).toBe(true);
      const stored = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!);
      expect(stored.timeBlockProposals).toContainEqual(
        expect.objectContaining({
          id: proposal.id,
          status: quota ? "edited" : "rejected",
        }),
      );
      if (quota) {
        expect(observedWorkflow.syncStatus.storage).toBe("blocked");
        expect(observedWorkflow.syncStatus.message).not.toBe(receipt);
      } else {
        expect(observedWorkflow.syncStatus.message).toBe(receipt);
      }
    } finally {
      storage.mockRestore();
    }
  },
);
