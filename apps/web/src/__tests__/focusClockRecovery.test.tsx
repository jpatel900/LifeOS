// A focus clock outlives its tab, so the page that restores it can know less
// than the device or the account does. These tests drive the real provider,
// the real journal and the real Flow hook over a synthetic account.
import "fake-indexeddb/auto";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useFlowFocusSession } from "@/app/components/moments/useFlowFocusSession";
import type { StartVM } from "@/app/components/moments/momentsViewModel";
import { WorkflowProvider, useWorkflow } from "@/lib/WorkflowContext";
import {
  clearPendingWrites,
  listPendingWrites,
} from "@/lib/durability/pendingWriteJournal";
import { journalTaskDraftAcceptWrite } from "@/lib/durability/durableWrites";
import { setDeviceAccount } from "@/lib/durability/deviceAccount";
import { moveClockToAccountTask } from "@/lib/execute/clockTask";
import { STORAGE_KEY } from "@/lib/workflowContext/reducerCore";
import {
  bindSnapshotAccount,
  trackSnapshotChanges,
} from "@/lib/workflowContext/snapshotOwnership";
import { captureWorkflow, workflowSeed } from "./helpers/workflowReachability";
import {
  RUNNING_SESSION_KEY,
  readRunningSession,
  writeRunningSession,
} from "@/lib/execute/runningSession";

const USER_A = "22222222-2222-4222-8222-222222222222";
const USER_B = "33333333-3333-4333-8333-333333333333";
const CLOCK = "44444444-4444-4444-8444-444444444444";
const TASK = "550e8400-e29b-41d4-a716-446655440201";
const LOCAL_TASK = "task-9";

const area = (userId: string) => ({
  id: "11111111-1111-4111-8111-111111111111",
  user_id: userId,
  name: "Main Job",
  slug: "main-job",
  description: null,
  color: "#4c80cd",
  icon: "briefcase",
  sort_order: 0,
  is_active: true,
  created_at: "2026-08-01T00:00:00.000Z",
  updated_at: "2026-08-01T00:00:00.000Z",
});
const accountTask = (userId = USER_A) => ({
  id: TASK,
  user_id: userId,
  area_id: area(userId).id,
  project_id: null,
  source_capture_item_id: null,
  title: "Prepare the agenda",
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
  first_tiny_step: "Open the list",
  created_at: "2026-08-01T00:00:00.000Z",
  updated_at: "2026-08-01T00:00:00.000Z",
});

const mocks = vi.hoisted(() => ({
  user: "" as string,
  tasks: [] as unknown[],
  listExecution: vi.fn(),
  findTask: vi.fn(),
  syncAccept: vi.fn(),
  syncSession: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("@/lib/supabase/browser", () => {
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: () => mocks.findTask(),
  };
  const client = {
    auth: {
      getUser: async () => ({
        data: { user: mocks.user ? { id: mocks.user } : null },
        error: null,
      }),
      onAuthStateChange: () => ({
        data: { subscription: { unsubscribe: () => undefined } },
      }),
    },
    from: () => query,
  };
  return { createSupabaseBrowserClient: () => client };
});

vi.mock("@/lib/data/workflow", async () => ({
  ...(await vi.importActual<typeof import("@/lib/data/workflow")>(
    "@/lib/data/workflow",
  )),
  listAreas: async () => ({ provider: "supabase", areas: [area(mocks.user)] }),
  listCaptureItems: async () => ({ provider: "supabase", captures: [] }),
  listPlanningItems: async () => ({ provider: "supabase", proposals: [] }),
  listExecutionReviewItems: mocks.listExecution,
  listWinRecords: async () => ({ provider: "supabase", winRecords: [] }),
  listOverrideRecords: async () => ({
    provider: "supabase",
    overrideRecords: [],
  }),
  listDurationProfiles: async () => ({
    provider: "supabase",
    durationProfiles: [],
  }),
  listSuggestionRecords: async () => ({
    provider: "supabase",
    suggestionRecords: [],
  }),
  syncJournaledTaskDraftAccept: mocks.syncAccept,
  syncJournaledExecutionSession: mocks.syncSession,
}));

let workflow: ReturnType<typeof useWorkflow>;
let flow: ReturnType<typeof useFlowFocusSession>;
const showToast = vi.fn();
const noop = () => undefined;
const startVM = { firstMove: null } as unknown as StartVM;
const now = new Date();

function Flow() {
  flow = useFlowFocusSession({
    ...workflow,
    signedOut: !!workflow.syncStatus.signedOut,
    sheetActive: false,
    now,
    startVM,
    fallbackFocusMinutes: 25,
    showToast,
    setMoment: noop,
  });
  return (
    <span data-testid="clock-task">{flow.session.activeTaskId ?? ""}</span>
  );
}
function Page({ onFlow }: { onFlow: boolean }) {
  workflow = useWorkflow();
  return onFlow ? <Flow /> : null;
}
const page = (onFlow: boolean) => (
  <WorkflowProvider>
    <Page onFlow={onFlow} />
  </WorkflowProvider>
);

const clock = (
  activeTaskId: string,
  extra: { ownerUserId?: string; acceptWriteId?: string } = {},
) =>
  writeRunningSession({
    sessionId: CLOCK,
    activeTaskId,
    running: true,
    total: 1500,
    remaining: 1300,
    startedAtMs: Date.now(),
    ...extra,
  });
const savedClock = () => readRunningSession(Date.now, "active");
const queueAccept = (workflowTaskId = LOCAL_TASK) =>
  journalTaskDraftAcceptWrite({
    workflowDraftId: "draft-9",
    workflowTaskId,
    workflowAreaId: "area-main-job",
    persistedAreaId: area(USER_A).id,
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
    firstTinyStep: "Open the list",
    isCommitment: false,
    personMentions: [],
    taskStatus: "active",
    acceptedAt: "2026-05-08T13:00:00.000Z",
    workflowProposalId: null,
    proposedStart: null,
    proposedEnd: null,
    rationale: null,
  });

/** Every check, read and effect a page can start has had time to finish. */
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
/** Open a page, let its account read finish, then go to Flow. */
async function openFlowAfterRead(prepare?: () => void | Promise<void>) {
  const view = render(page(false));
  await waitFor(() => expect(workflow.sessionReadComplete).toBe(true));
  await settle();
  await act(async () => {
    await prepare?.();
  });
  view.rerender(page(true));
  await settle();
  return view;
}
const discarded = /could not be restored/i;

beforeEach(async () => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  setDeviceAccount(undefined);
  mocks.user = USER_A;
  mocks.tasks = [];
  mocks.listExecution.mockReset().mockImplementation(async () => ({
    provider: "supabase",
    tasks: mocks.tasks,
    blocks: [],
    sessions: [],
    reviewEntries: [],
  }));
  mocks.findTask.mockReset().mockImplementation(async () => ({
    data: mocks.tasks[0] ?? null,
    error: null,
  }));
  mocks.syncAccept.mockReset().mockRejectedValue(new Error("offline"));
  mocks.syncSession.mockReset().mockRejectedValue(new Error("offline"));
  showToast.mockReset();
  await clearPendingWrites();
});
afterEach(async () => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  await clearPendingWrites();
});

it("keeps a clock whose decision was queued by another tab after this page's last read", async () => {
  await openFlowAfterRead(async () => {
    await queueAccept();
    clock(LOCAL_TASK);
  });
  expect(savedClock()?.sessionId).toBe(CLOCK);
  expect(showToast).not.toHaveBeenCalledWith(expect.stringMatching(discarded));
});

it("resumes a clock whose task reached the account after this page's last read", async () => {
  let openingReads = 0;
  await openFlowAfterRead(() => {
    openingReads = mocks.listExecution.mock.calls.length;
    mocks.tasks = [accountTask()];
    clock(TASK);
  });
  await waitFor(() =>
    expect(workflow.state.executionSessions).toEqual([
      expect.objectContaining({
        id: `focus-${CLOCK}`,
        task_id: TASK,
        outcome: "in_progress",
      }),
    ]),
  );
  expect(savedClock()?.sessionId).toBe(CLOCK);
  await settle();
  // One refresh: the check never becomes a loop.
  expect(mocks.listExecution).toHaveBeenCalledTimes(openingReads + 1);
  expect(mocks.findTask).toHaveBeenCalledTimes(1);
});

it.each(["refused", "lost"])(
  "keeps a clock when the account cannot be asked (%s)",
  async (mode) => {
    mocks.findTask.mockImplementation(async () => {
      if (mode === "lost") throw new TypeError("Failed to fetch");
      return { data: null, error: { message: "Temporary problem" } };
    });
    await openFlowAfterRead(() => clock(TASK));
    expect(savedClock()?.sessionId).toBe(CLOCK);
    expect(showToast).not.toHaveBeenCalledWith(
      expect.stringMatching(discarded),
    );
    expect(mocks.findTask).toHaveBeenCalledTimes(1);
  },
);

it("still clears a clock whose task is in neither the queue nor the account", async () => {
  await openFlowAfterRead(() => clock(TASK, { ownerUserId: USER_A }));
  await waitFor(() =>
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(discarded)),
  );
  expect(window.localStorage.getItem(RUNNING_SESSION_KEY)).toBeNull();
  expect(flow.session.activeTaskId).toBeNull();
});

it("leaves the clock another tab started while the old one was being checked", async () => {
  let answer!: (value: unknown) => void;
  mocks.findTask.mockReturnValue(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  await openFlowAfterRead(() => clock(TASK));
  const newer = "66666666-6666-4666-8666-666666666666";
  writeRunningSession({
    sessionId: newer,
    activeTaskId: TASK,
    running: true,
    total: 600,
    remaining: 600,
    startedAtMs: Date.now(),
  });
  await act(async () => answer({ data: null, error: null }));
  await settle();
  expect(savedClock()?.sessionId).toBe(newer);
});

it.each(["its decision is queued", "the account changes"])(
  "keeps the clock when %s during the check",
  async (mode) => {
    let answer!: (value: unknown) => void;
    mocks.findTask.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    await openFlowAfterRead(() => clock(TASK, { ownerUserId: USER_A }));
    expect(mocks.findTask).toHaveBeenCalledTimes(1);
    if (mode === "the account changes") setDeviceAccount(USER_B);
    else await queueAccept(TASK);
    await act(async () => answer({ data: null, error: null }));
    await settle();
    expect(savedClock()?.sessionId).toBe(CLOCK);
  },
);

it("follows a clock another tab renamed to its account task", async () => {
  await queueAccept();
  clock(LOCAL_TASK);
  render(page(true));
  await settle();
  expect(screen.getByTestId("clock-task")).toHaveTextContent(LOCAL_TASK);

  // The other tab delivered the decision and renamed the shared clock.
  await clearPendingWrites();
  mocks.tasks = [accountTask()];
  clock(TASK);
  await act(async () => {
    window.dispatchEvent(
      new StorageEvent("storage", { key: RUNNING_SESSION_KEY }),
    );
    window.dispatchEvent(new Event("online"));
  });
  await settle();
  await waitFor(() =>
    expect(screen.getByTestId("clock-task")).toHaveTextContent(TASK),
  );
  expect(savedClock()?.sessionId).toBe(CLOCK);
});

it("keeps account A's clock while account B is signed in and A's decision is queued", async () => {
  setDeviceAccount(USER_A);
  await queueAccept();
  clock(LOCAL_TASK);
  setDeviceAccount(undefined);
  mocks.user = USER_B;
  render(page(true));
  await settle();
  expect(savedClock()?.sessionId).toBe(CLOCK);
  expect(mocks.syncAccept).not.toHaveBeenCalled();
  expect(await listPendingWrites("task_draft_accept")).toHaveLength(1);
});

it("never clears account A's clock because account B does not know its task", async () => {
  clock(TASK, { ownerUserId: USER_A });
  mocks.user = USER_B;
  render(page(true));
  await settle();
  expect(savedClock()?.sessionId).toBe(CLOCK);
  // B's list cannot answer for A, so B's account is not even asked.
  expect(mocks.findTask).not.toHaveBeenCalled();
});

it("never runs account A's clock on account B's task", async () => {
  clock(TASK, { ownerUserId: USER_A });
  mocks.user = USER_B;
  mocks.tasks = [accountTask(USER_B)];
  render(page(true));
  await settle();
  expect(workflow.state.executionSessions).toEqual([]);
  expect(savedClock()?.sessionId).toBe(CLOCK);
});

it("keeps an older clock with no owner when this account does not know its task", async () => {
  // It may be another account's: only its age can end it.
  await openFlowAfterRead(() => clock(TASK));
  expect(mocks.findTask).toHaveBeenCalledTimes(1);
  expect(savedClock()?.sessionId).toBe(CLOCK);
});

it("does not let account B pause or extend account A's clock", async () => {
  clock(TASK, { ownerUserId: USER_A });
  mocks.user = USER_B;
  render(page(true));
  await settle();
  const before = window.localStorage.getItem(RUNNING_SESSION_KEY);
  act(() => flow.pauseFocus());
  act(() => flow.extendFocus(15));
  expect(window.localStorage.getItem(RUNNING_SESSION_KEY)).toBe(before);
});

it("still lets a signed-out person pause the clock on this device", async () => {
  clock(TASK, { ownerUserId: USER_A });
  mocks.user = "";
  render(page(true));
  await settle();
  act(() => flow.pauseFocus());
  expect(savedClock()).toMatchObject({ running: false, ownerUserId: USER_A });
});

it("does not rename account A's clock to account B's task with the same number", async () => {
  setDeviceAccount(USER_B);
  await queueAccept();
  setDeviceAccount(undefined);
  clock(LOCAL_TASK, { ownerUserId: USER_A });
  mocks.user = USER_B;
  mocks.syncAccept.mockImplementation(async () => {
    mocks.tasks = [accountTask(USER_B)];
    return {
      provider: "supabase",
      task: accountTask(USER_B),
      proposal: null,
      deduplicated: false,
    };
  });
  render(page(true));
  await waitFor(() =>
    expect(workflow.state.tasks.map((task) => task.id)).toContain(TASK),
  );
  await settle();
  expect(workflow.resolveSessionTaskId(LOCAL_TASK)).toBe(TASK);
  expect(savedClock()).toMatchObject({
    activeTaskId: LOCAL_TASK,
    ownerUserId: USER_A,
  });
});

it("remembers which account started a clock", async () => {
  mocks.tasks = [accountTask()];
  await openFlowAfterRead();
  act(() =>
    flow.handleStartMove({
      title: "Prepare the agenda",
      why: "",
      areaLabel: "Main Job",
      estMinutes: 25,
      taskId: TASK,
    }),
  );
  expect(savedClock()).toMatchObject({ activeTaskId: TASK });
  expect(
    JSON.parse(window.localStorage.getItem(RUNNING_SESSION_KEY)!),
  ).toMatchObject({ owner_user_id: USER_A });
  // Rewrites of the same clock keep the owner they were given.
  const { ownerUserId: _owner, ...rest } = savedClock()!;
  writeRunningSession(rest);
  expect(savedClock()).toMatchObject({ ownerUserId: USER_A });
});

/**
 * This page accepts a task offline, another tab delivers it, and this page is
 * not told: its own memory still has only the device number.
 */
async function acceptHereDeliverElsewhere() {
  // Model an actual offline capture. An empty account read legitimately
  // retires untracked demo rows before Flow can accept their draft.
  const seed = bindSnapshotAccount(workflowSeed(), USER_A);
  const captured = trackSnapshotChanges(
    seed,
    captureWorkflow(seed, "Prepare the agenda"),
  );
  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(captured));
  const view = await openFlowAfterRead();
  expect(workflow.state.taskDrafts[0]?.id).toBe(captured.taskDrafts[0]!.id);
  let taskId: string | null = null;
  await act(async () => {
    taskId = workflow.acceptTaskDraft(workflow.state.taskDrafts[0]!.id);
  });
  await settle();
  expect(taskId).not.toBeNull();
  expect(await listPendingWrites("task_draft_accept")).toHaveLength(1);

  vi.resetModules();
  const elsewhere = {
    ...(await import("@/lib/durability/durableWrites")),
    ...(await import("@/lib/durability/deviceAccount")),
  };
  elsewhere.setDeviceAccount(USER_A);
  await elsewhere.replayDurableWrites({
    syncTaskDraftAccept: async () => ({
      provider: "supabase",
      userId: USER_A,
      persistedTaskId: TASK,
      persistedProposalId: null,
    }),
  } as unknown as Parameters<typeof elsewhere.replayDurableWrites>[0]);
  expect(await listPendingWrites("task_draft_accept")).toHaveLength(0);
  mocks.tasks = [accountTask()];
  return { view, taskId: taskId! as string };
}
const startClock = (taskId: string) =>
  act(async () => {
    flow.handleStartMove({
      title: "Prepare the agenda",
      why: "",
      areaLabel: "Main Job",
      estMinutes: 25,
      taskId,
    });
  });
const accountKeepsSessions = () =>
  mocks.syncSession.mockResolvedValue({
    provider: "supabase",
    sessionId: "88888888-8888-4888-8888-888888888888",
  });

it("sends minutes to the account task although another tab delivered it", async () => {
  const { taskId } = await acceptHereDeliverElsewhere();
  expect(workflow.resolveSessionTaskId(taskId)).toBeNull();
  const key = workflow.state.tasks.find(
    (task) => task.id === taskId,
  )!.accept_write_id;
  expect(key).toBeTruthy();
  await act(async () => {
    await workflow.confirmWin({ taskId, title: "Prepared the agenda" });
  });
  await startClock(taskId);
  await act(async () => {
    await flow.handleEndSessionSave("partial", 25, null);
  });
  await settle();
  // Offline still: the queued minutes already carry the account's task.
  // They, and the win, name the decision itself and not only its number.
  const [minutes] = await listPendingWrites("execution_session");
  expect(minutes?.payload).toMatchObject({
    persisted_task_id: TASK,
    actual_minutes: 25,
  });
  const [win] = await listPendingWrites("win");
  expect(win?.payload.persisted_task_id).toBe(TASK);
  for (const row of [minutes, win])
    expect(row?.parents).toEqual({ persisted_task_id: key });

  accountKeepsSessions();
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await waitFor(async () =>
    expect(await listPendingWrites("execution_session")).toHaveLength(0),
  );
  expect(mocks.syncSession).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ task_id: TASK, actual_minutes: 25 }),
  );
});

it("resumes a clock started after another tab delivered its task and this tab closed", async () => {
  const { view, taskId } = await acceptHereDeliverElsewhere();
  await startClock(taskId);
  expect(savedClock()?.activeTaskId).toBe(taskId);
  const sessionId = savedClock()!.sessionId;
  view.unmount();
  window.sessionStorage.clear();

  await openFlowAfterRead();
  await waitFor(() =>
    expect(screen.getByTestId("clock-task")).toHaveTextContent(TASK),
  );
  expect(savedClock()).toMatchObject({
    sessionId,
    activeTaskId: TASK,
    ownerUserId: USER_A,
  });
  expect(showToast).not.toHaveBeenCalledWith(expect.stringMatching(discarded));
});

it("keeps a named clock with no owner when this account does not have its task", async () => {
  await openFlowAfterRead(() =>
    clock(LOCAL_TASK, { acceptWriteId: "accepted-by-someone" }),
  );
  expect(mocks.findTask).toHaveBeenCalled();
  expect(savedClock()?.sessionId).toBe(CLOCK);
});

it("follows a named clock only to the task of its own decision", async () => {
  const own = await queueAccept();
  clock(LOCAL_TASK, { acceptWriteId: "another-decision" });
  await moveClockToAccountTask(own, TASK, USER_A);
  expect(savedClock()?.activeTaskId).toBe(LOCAL_TASK);
  clock(LOCAL_TASK, { acceptWriteId: own.client_write_id });
  await moveClockToAccountTask(own, TASK, USER_A);
  expect(savedClock()).toMatchObject({
    activeTaskId: TASK,
    ownerUserId: USER_A,
  });
});

it("never attaches a restored taskless clock to today's suggested task", async () => {
  writeRunningSession({
    sessionId: CLOCK,
    activeTaskId: null,
    running: true,
    total: 1500,
    remaining: 1300,
    startedAtMs: Date.now(),
  });
  const before = startVM.firstMove;
  const url = window.location.href;
  try {
    window.history.replaceState(null, "", "/?moment=flow&end=1");
    Object.assign(startVM, { firstMove: { taskId: LOCAL_TASK } });
    render(page(true));
    await waitFor(() => expect(flow.session.total).toBe(1500));
    expect(flow.endSessionOpen).toBe(false);
    expect(new URLSearchParams(window.location.search).has("end")).toBe(false);
    expect(flow.railTaskId).toBeNull();
    expect(flow.focusedTask).toBeNull();
    expect(flow.hasActiveSession).toBe(true);
    act(() => flow.finishFocus());
    expect(flow.endSessionOpen).toBe(false);
    expect(savedClock()?.sessionId).toBe(CLOCK);
    act(() => flow.finishFocus("stop-taskless"));
    expect(flow.hasActiveSession).toBe(false);
    expect(savedClock()).toBeNull();
    expect(mocks.syncSession).not.toHaveBeenCalled();
  } finally {
    Object.assign(startVM, { firstMove: before });
    window.history.replaceState(null, "", url);
  }
});

it("keeps a held timer out of Return and the end link during an upgrade", async () => {
  const url = window.location.href;
  try {
    window.history.replaceState(null, "", "/?moment=flow&end=1");
    clock(TASK, { ownerUserId: USER_A });
    mocks.user = USER_B;
    mocks.tasks = [accountTask(USER_B)];
    render(page(true));
    await settle();
    await waitFor(() => expect(flow.session.sessionId).toBe(CLOCK));
    expect(flow.hasActiveSession).toBe(false);
    expect(flow.endSessionOpen).toBe(false);
    expect(new URLSearchParams(window.location.search).has("end")).toBe(false);
    act(() => flow.finishFocus());
    expect(flow.endSessionOpen).toBe(false);
    await act(async () => {
      await flow.handleEndSessionSave("partial", 25, null);
    });
    expect(savedClock()?.ownerUserId).toBe(USER_A);
    expect(mocks.syncSession).not.toHaveBeenCalled();
  } finally {
    window.history.replaceState(null, "", url);
  }
});
