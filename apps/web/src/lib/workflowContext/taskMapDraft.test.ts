import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Dispatch } from "react";
import {
  acceptLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "@/__tests__/helpers/workflowReachability";
import type { TaskMapDraftRequestResult } from "../ai/taskMapDraftClient";
import { clearReceipts, keepReceipt } from "../durability/deliveryReceipts";
import { workflowReducer, type WorkflowAction } from "./reducerCore";
import type { TaskMapDraftState } from "./types";
import { useTaskMapDraftActions } from "./taskMapDraft";
import { hasSnapshotWork, snapshotCursor } from "./snapshotOwnership";
import { toggleNodeCompletion } from "../taskmap/collapse";
import type { TaskMapGraph } from "../taskmap/graph";

const requestTaskMapDraftMock = vi.hoisted(() => vi.fn());
const approveTaskMapMock = vi.hoisted(() => vi.fn());
const askTaskMock = vi.hoisted(() => vi.fn());
const setTaskMapNodeCompletionMock = vi.hoisted(() => vi.fn());
const createSupabaseBrowserClientMock = vi.hoisted(() => vi.fn());

vi.mock("../ai/taskMapDraftClient", () => ({
  requestTaskMapDraft: requestTaskMapDraftMock,
}));

vi.mock("../data/workflow", () => ({
  approveTaskMap: approveTaskMapMock,
  rejectTaskMapSuggestionFireAndForget: vi.fn(),
  setTaskMapNodeCompletion: setTaskMapNodeCompletionMock,
}));

vi.mock("../supabase/browser", () => ({
  createSupabaseBrowserClient: createSupabaseBrowserClientMock,
}));

const PERSISTED_TASK_ID = "22222222-2222-4222-8222-222222222222";

const DRAFT = {
  schema_version: "1.0" as const,
  nodes: [
    { id: "first", title: "Open the document", role: "required" as const },
  ],
  edges: [],
};

function aliasKnownLocalTaskState() {
  let state = workflowSeed();
  state = captureWorkflow(state, "Finish the synthetic report.");
  state = acceptLatestDraft(state);
  const localTask = state.tasks.at(-1);
  if (!localTask) throw new Error("No accepted task was reachable.");
  // A delivery is remembered by the decision's own key, too.
  void keepReceipt({
    key: localTask.accept_write_id!,
    parent: "task_draft_accept",
    ids: { taskId: PERSISTED_TASK_ID },
    owner: null,
    not_for: [],
    delivered_at: new Date().toISOString(),
  });
  const next = workflowReducer(state, {
    type: "recordAccountId",
    family: "tasks",
    localId: localTask.id,
    accountId: PERSISTED_TASK_ID,
  });
  return { state: next, localTaskId: localTask.id };
}

function retiredLocalTaskState() {
  const { state, localTaskId } = aliasKnownLocalTaskState();
  const localTask = state.tasks.find((task) => task.id === localTaskId);
  if (!localTask)
    throw new Error("The local task was not retained before sync.");
  const next = workflowReducer(state, {
    type: "syncPersistedWorkflow",
    payload: {
      captures: [],
      tasks: [{ ...localTask, id: PERSISTED_TASK_ID }],
      proposals: [],
      blocks: [],
      sessions: [],
      reviewLog: [],
      idAliases: {
        captures: new Map(),
        tasks: new Map(),
        proposals: new Map(),
        blocks: new Map(),
        sessions: new Map(),
      },
    },
  });
  return { state: next, localTaskId };
}

function taskAliasRef(state: ReturnType<typeof workflowSeed>) {
  return {
    current: new Map(Object.entries(state.accountIdByLocalId.tasks)),
  };
}

describe("useTaskMapDraftActions (#687)", () => {
  beforeEach(() => {
    requestTaskMapDraftMock.mockReset();
    approveTaskMapMock.mockReset();
    askTaskMock.mockReset();
    setTaskMapNodeCompletionMock.mockReset();
    createSupabaseBrowserClientMock.mockReset();
    createSupabaseBrowserClientMock.mockReturnValue(null);
  });

  it("an earlier approval receipt keeps a later unsaved completion", async () => {
    const retired = retiredLocalTaskState();
    const stateRef = { current: retired.state };
    const dispatch = (action: WorkflowAction) => {
      stateRef.current = workflowReducer(stateRef.current, action);
    };
    let deliver!: (value: unknown) => void;
    approveTaskMapMock.mockReturnValueOnce(
      new Promise((resolve) => {
        deliver = resolve;
      }),
    );
    setTaskMapNodeCompletionMock.mockRejectedValueOnce(
      new Error("Completion offline"),
    );
    createSupabaseBrowserClientMock.mockReturnValue({});
    const { result } = renderHook(() =>
      useTaskMapDraftActions({
        dispatch,
        taskMapDraftRef: { current: { phase: "idle" } },
        setTaskMapDraft: vi.fn(),
        stateRef,
        persistedAreasRef: { current: [] },
        askAccountTaskId: askTaskMock,
        persistedTaskIdByLocalIdRef: taskAliasRef(retired.state),
        markLocalOnly: vi.fn(),
        syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
      }),
    );
    let approval!: Promise<void>;
    act(() => {
      approval = result.current.approveTaskMapDraftAction(
        PERSISTED_TASK_ID,
        DRAFT,
      );
    });
    let completion!: Promise<void>;
    act(() => {
      completion = result.current.toggleTaskMapNodeCompletionAction(
        PERSISTED_TASK_ID,
        "first",
      );
    });
    const completed = stateRef.current.tasks[0].progression_map;
    await act(async () => {
      deliver({ provider: "supabase" });
      await Promise.all([approval, completion]);
    });
    expect(stateRef.current.tasks[0].progression_map).toEqual(completed);
    expect(hasSnapshotWork(stateRef.current)).toBe(true);
    expect(approveTaskMapMock).toHaveBeenCalledTimes(1);
    expect(setTaskMapNodeCompletionMock).toHaveBeenCalledTimes(1);
  });

  it("serializes successful map writes so a slower earlier toggle cannot overwrite newer intent", async () => {
    const retired = retiredLocalTaskState();
    const prepared = workflowReducer(retired.state, {
      type: "approveTaskMapLocal",
      taskId: PERSISTED_TASK_ID,
      graph: DRAFT,
    });
    // This fixture represents a previously delivered task and approved map.
    prepared.snapshotOwnership = {
      version: 1,
      epoch: 0,
      revision: 0,
      rows: {},
    };
    const stateRef = { current: prepared };
    const dispatch = (action: WorkflowAction) => {
      stateRef.current = workflowReducer(stateRef.current, action);
    };
    let storedGraph = prepared.tasks[0].progression_map as TaskMapGraph;
    const deliveries: Array<() => void> = [];
    setTaskMapNodeCompletionMock.mockImplementation(async (_client, input) => {
      await new Promise<void>((resolve) => deliveries.push(resolve));
      storedGraph = toggleNodeCompletion(input.graph, input.node_id, input.now);
      return { provider: "supabase" };
    });
    createSupabaseBrowserClientMock.mockReturnValue({});
    const sync = vi.fn(async () => {
      const cursor = snapshotCursor(stateRef.current);
      dispatch({
        type: "syncPersistedWorkflow",
        cursor,
        payload: {
          captures: [],
          tasks: [{ ...prepared.tasks[0], progression_map: storedGraph }],
          proposals: [],
          blocks: [],
          sessions: [],
          reviewLog: [],
          idAliases: {
            captures: new Map(),
            tasks: new Map(),
            proposals: new Map(),
            blocks: new Map(),
            sessions: new Map(),
          },
        },
      });
    });
    const { result } = renderHook(() =>
      useTaskMapDraftActions({
        dispatch,
        taskMapDraftRef: { current: { phase: "idle" } },
        setTaskMapDraft: vi.fn(),
        stateRef,
        persistedAreasRef: { current: [] },
        askAccountTaskId: askTaskMock,
        persistedTaskIdByLocalIdRef: taskAliasRef(prepared),
        markLocalOnly: vi.fn(),
        syncPersistedWorkflowRows: sync,
      }),
    );
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = result.current.toggleTaskMapNodeCompletionAction(
        PERSISTED_TASK_ID,
        "first",
      );
      second = result.current.toggleTaskMapNodeCompletionAction(
        PERSISTED_TASK_ID,
        "first",
      );
    });
    const latest = stateRef.current.tasks[0].progression_map;
    expect(hasSnapshotWork(stateRef.current)).toBe(true);
    expect(setTaskMapNodeCompletionMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      deliveries[0]();
      await first;
    });
    expect(stateRef.current.tasks[0].progression_map).toEqual(latest);
    expect(hasSnapshotWork(stateRef.current)).toBe(true);
    expect(setTaskMapNodeCompletionMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      deliveries[1]();
      await second;
    });
    expect(storedGraph).toEqual(latest);
    expect(stateRef.current.tasks[0].progression_map).toEqual(latest);
    expect(hasSnapshotWork(stateRef.current)).toBe(false);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  describe("a task that only the account knows by its key", () => {
    const WRONG = "33333333-3333-4333-8333-333333333333";

    /** After a reload: no receipt, and a number that names another task. */
    function reloaded() {
      const { state, localTaskId } = aliasKnownLocalTaskState();
      void clearReceipts();
      const local = state.tasks.find(({ id }) => id === localTaskId)!;
      const map = { map_status: "approved", progression_map: DRAFT } as const;
      const stateRef = {
        current: { ...state, tasks: [{ ...local, ...map }] } as typeof state,
      };
      const markLocalOnly = vi.fn();
      createSupabaseBrowserClientMock.mockReturnValue({});
      const { result } = renderHook(() =>
        useTaskMapDraftActions({
          dispatch: vi.fn(),
          taskMapDraftRef: { current: { phase: "idle" } },
          setTaskMapDraft: vi.fn(),
          stateRef,
          persistedAreasRef: { current: [] },
          persistedTaskIdByLocalIdRef: {
            current: new Map([[localTaskId, WRONG]]),
          },
          askAccountTaskId: askTaskMock,
          markLocalOnly,
          syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
        }),
      );
      const actions = result.current;
      return {
        stateRef,
        localTaskId,
        key: local.accept_write_id,
        markLocalOnly,
        toggle: (id: string) =>
          actions.toggleTaskMapNodeCompletionAction(id, "first"),
        approve: (id: string) => actions.approveTaskMapDraftAction(id, DRAFT),
      };
    }
    const sentTo = () =>
      [approveTaskMapMock, setTaskMapNodeCompletionMock].flatMap((mock) =>
        mock.mock.calls.map(([, input]) => input.task_id),
      );

    it.each(["approve", "toggle"] as const)(
      "sends its map to that task (%s)",
      async (action) => {
        askTaskMock.mockResolvedValue(PERSISTED_TASK_ID);
        const page = reloaded();
        await act(() => page[action](page.localTaskId));
        expect(askTaskMock).toHaveBeenCalledWith(
          expect.anything(),
          page.localTaskId,
          page.key,
        );
        expect(sentTo()).toEqual([PERSISTED_TASK_ID]);
        expect(page.markLocalOnly).not.toHaveBeenCalled();
      },
    );

    it.each(["approve", "toggle"] as const)(
      "sends nothing and says so when the account does not answer (%s)",
      async (action) => {
        const page = reloaded();
        askTaskMock.mockResolvedValueOnce(null);
        await act(() => page[action](page.localTaskId));
        askTaskMock.mockRejectedValueOnce(new Error("offline"));
        await act(() => page[action](page.localTaskId));
        expect(sentTo()).toEqual([]);
        expect(page.markLocalOnly).toHaveBeenCalledTimes(2);
      },
    );

    it("keeps two changes in order when a refresh lands while the first asks", async () => {
      let answer!: (id: string) => void;
      askTaskMock.mockReturnValueOnce(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      const page = reloaded();
      let both!: Promise<unknown>;
      await act(async () => {
        const first = page.toggle(page.localTaskId);
        page.stateRef.current = {
          ...page.stateRef.current,
          tasks: page.stateRef.current.tasks.map((task) => ({
            ...task,
            id: PERSISTED_TASK_ID,
            accept_write_id: undefined,
          })),
        };
        both = Promise.all([first, page.toggle(PERSISTED_TASK_ID)]);
      });
      expect(sentTo()).toEqual([]);
      await act(async () => {
        answer(PERSISTED_TASK_ID);
        await both;
      });
      expect(sentTo()).toEqual([PERSISTED_TASK_ID, PERSISTED_TASK_ID]);
      // The first was made on the open map, the second on the finished one.
      const done = setTaskMapNodeCompletionMock.mock.calls.map(
        ([, input]) => !!input.graph.nodes[0].completed_at,
      );
      expect(done).toEqual([false, true]);
    });
  });

  it("does not refresh or restore an approval after reset", async () => {
    const retired = retiredLocalTaskState();
    const stateRef = { current: retired.state };
    const dispatch = (action: WorkflowAction) => {
      stateRef.current = workflowReducer(stateRef.current, action);
    };
    let deliver!: (value: unknown) => void;
    approveTaskMapMock.mockReturnValueOnce(
      new Promise((resolve) => {
        deliver = resolve;
      }),
    );
    createSupabaseBrowserClientMock.mockReturnValue({});
    const sync = vi.fn();
    const { result } = renderHook(() =>
      useTaskMapDraftActions({
        dispatch,
        taskMapDraftRef: { current: { phase: "idle" } },
        setTaskMapDraft: vi.fn(),
        stateRef,
        persistedAreasRef: { current: [] },
        askAccountTaskId: askTaskMock,
        persistedTaskIdByLocalIdRef: taskAliasRef(retired.state),
        markLocalOnly: vi.fn(),
        syncPersistedWorkflowRows: sync,
      }),
    );
    let approval!: Promise<void>;
    act(() => {
      approval = result.current.approveTaskMapDraftAction(
        PERSISTED_TASK_ID,
        DRAFT,
      );
    });
    const queued = result.current.toggleTaskMapNodeCompletionAction(
      PERSISTED_TASK_ID,
      "first",
    );
    dispatch({ type: "reset" });
    await act(async () => {
      deliver({ provider: "supabase" });
      await Promise.all([approval, queued]);
    });
    expect(stateRef.current.tasks).toEqual([]);
    expect(hasSnapshotWork(stateRef.current)).toBe(false);
    expect(sync).not.toHaveBeenCalled();
    expect(setTaskMapNodeCompletionMock).not.toHaveBeenCalled();
  });

  it("starts and completes the offered local task's map after account reconciliation retired that local row", async () => {
    let resolveRequest: (result: TaskMapDraftRequestResult) => void;
    requestTaskMapDraftMock.mockImplementation(
      () =>
        new Promise<TaskMapDraftRequestResult>((resolve) => {
          resolveRequest = resolve;
        }),
    );

    const taskMapDraftRef: { current: TaskMapDraftState } = {
      current: { phase: "idle" },
    };
    const retired = retiredLocalTaskState();
    const stateRef = { current: retired.state };
    const { localTaskId } = retired;
    const setTaskMapDraft = vi.fn();

    expect(stateRef.current.tasks.map((task) => task.id)).toEqual([
      PERSISTED_TASK_ID,
    ]);
    expect(stateRef.current.tasks.some((task) => task.id === localTaskId)).toBe(
      false,
    );

    const { result } = renderHook(() =>
      useTaskMapDraftActions({
        dispatch: vi.fn() as unknown as Dispatch<WorkflowAction>,
        taskMapDraftRef,
        setTaskMapDraft,
        stateRef,
        persistedAreasRef: { current: [] },
        askAccountTaskId: askTaskMock,
        persistedTaskIdByLocalIdRef: taskAliasRef(stateRef.current),
        markLocalOnly: vi.fn(),
        syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
      }),
    );

    let request: Promise<void>;
    act(() => {
      request = result.current.requestTaskMapDraftAction(localTaskId);
    });

    expect(taskMapDraftRef.current).toEqual({
      phase: "pending",
      taskId: localTaskId,
    });
    expect(requestTaskMapDraftMock).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: PERSISTED_TASK_ID,
        title: stateRef.current.tasks[0]?.title,
      }),
    );

    await act(async () => {
      resolveRequest!({ ok: true, draft: DRAFT, suggestionRecordId: null });
      await request!;
    });

    expect(taskMapDraftRef.current).toEqual({
      phase: "ready",
      taskId: localTaskId,
      draft: DRAFT,
      suggestionRecordId: null,
    });
  });

  it("starts and completes the canonical account task as the fixture control", async () => {
    let resolveRequest: (result: TaskMapDraftRequestResult) => void;
    requestTaskMapDraftMock.mockImplementation(
      () =>
        new Promise<TaskMapDraftRequestResult>((resolve) => {
          resolveRequest = resolve;
        }),
    );

    const taskMapDraftRef: { current: TaskMapDraftState } = {
      current: { phase: "idle" },
    };
    const retired = retiredLocalTaskState();
    const stateRef = { current: retired.state };

    const { result } = renderHook(() =>
      useTaskMapDraftActions({
        dispatch: vi.fn() as unknown as Dispatch<WorkflowAction>,
        taskMapDraftRef,
        setTaskMapDraft: vi.fn(),
        stateRef,
        persistedAreasRef: { current: [] },
        askAccountTaskId: askTaskMock,
        persistedTaskIdByLocalIdRef: taskAliasRef(stateRef.current),
        markLocalOnly: vi.fn(),
        syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
      }),
    );

    let request: Promise<void>;
    act(() => {
      request = result.current.requestTaskMapDraftAction(PERSISTED_TASK_ID);
    });

    expect(taskMapDraftRef.current).toEqual({
      phase: "pending",
      taskId: PERSISTED_TASK_ID,
    });
    expect(requestTaskMapDraftMock).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: PERSISTED_TASK_ID }),
    );

    await act(async () => {
      resolveRequest!({ ok: true, draft: DRAFT, suggestionRecordId: null });
      await request!;
    });

    expect(taskMapDraftRef.current).toEqual({
      phase: "ready",
      taskId: PERSISTED_TASK_ID,
      draft: DRAFT,
      suggestionRecordId: null,
    });
  });

  it("uses the alias for the request while the local row still owns state", async () => {
    requestTaskMapDraftMock.mockResolvedValue({
      ok: false,
      error: "safe",
      degrade: "breakdown_rail",
    });
    const local = aliasKnownLocalTaskState();
    const taskMapDraftRef: { current: TaskMapDraftState } = {
      current: { phase: "idle" },
    };
    const { result } = renderHook(() =>
      useTaskMapDraftActions({
        dispatch: vi.fn() as unknown as Dispatch<WorkflowAction>,
        taskMapDraftRef,
        setTaskMapDraft: vi.fn(),
        stateRef: { current: local.state },
        persistedAreasRef: { current: [] },
        askAccountTaskId: askTaskMock,
        persistedTaskIdByLocalIdRef: taskAliasRef(local.state),
        markLocalOnly: vi.fn(),
        syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
      }),
    );

    await act(async () => {
      await result.current.requestTaskMapDraftAction(local.localTaskId);
    });

    expect(requestTaskMapDraftMock).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: PERSISTED_TASK_ID }),
    );
    expect(taskMapDraftRef.current).toEqual({
      phase: "failed",
      taskId: local.localTaskId,
      message: "Couldn't draft a map right now. Staying on the step list.",
    });
  });

  it("ignores a resolved alias request when a later offered task owns the draft state", async () => {
    let resolveRequest: (result: TaskMapDraftRequestResult) => void;
    requestTaskMapDraftMock.mockImplementation(
      () =>
        new Promise<TaskMapDraftRequestResult>((resolve) => {
          resolveRequest = resolve;
        }),
    );
    const retired = retiredLocalTaskState();
    const taskMapDraftRef: { current: TaskMapDraftState } = {
      current: { phase: "idle" },
    };
    const setTaskMapDraft = vi.fn();
    const { result } = renderHook(() =>
      useTaskMapDraftActions({
        dispatch: vi.fn() as unknown as Dispatch<WorkflowAction>,
        taskMapDraftRef,
        setTaskMapDraft,
        stateRef: { current: retired.state },
        persistedAreasRef: { current: [] },
        askAccountTaskId: askTaskMock,
        persistedTaskIdByLocalIdRef: taskAliasRef(retired.state),
        markLocalOnly: vi.fn(),
        syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
      }),
    );

    let request: Promise<void>;
    act(() => {
      request = result.current.requestTaskMapDraftAction(retired.localTaskId);
    });
    taskMapDraftRef.current = { phase: "pending", taskId: "task-later" };

    await act(async () => {
      resolveRequest!({ ok: true, draft: DRAFT, suggestionRecordId: null });
      await request!;
    });

    expect(taskMapDraftRef.current).toEqual({
      phase: "pending",
      taskId: "task-later",
    });
    expect(setTaskMapDraft).not.toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: "ready" }),
    );
  });

  it("approves an offered local draft against its canonical state and persisted task", async () => {
    const client = {};
    const dispatch = vi.fn();
    const syncPersistedWorkflowRows = vi.fn().mockResolvedValue(undefined);
    const retired = retiredLocalTaskState();
    createSupabaseBrowserClientMock.mockReturnValue(client);
    approveTaskMapMock.mockResolvedValue(undefined);
    const taskMapDraftRef: { current: TaskMapDraftState } = {
      current: {
        phase: "ready",
        taskId: retired.localTaskId,
        draft: DRAFT,
        suggestionRecordId: "suggestion-1",
      },
    };
    const { result } = renderHook(() =>
      useTaskMapDraftActions({
        dispatch: dispatch as unknown as Dispatch<WorkflowAction>,
        taskMapDraftRef,
        setTaskMapDraft: vi.fn(),
        stateRef: { current: retired.state },
        persistedAreasRef: { current: [] },
        askAccountTaskId: askTaskMock,
        persistedTaskIdByLocalIdRef: taskAliasRef(retired.state),
        markLocalOnly: vi.fn(),
        syncPersistedWorkflowRows,
      }),
    );

    await act(async () => {
      await result.current.approveTaskMapDraftAction(
        retired.localTaskId,
        DRAFT,
      );
    });

    const applied = dispatch.mock.calls[0][0] as WorkflowAction;
    expect(applied.type).toBe("hydrate");
    if (applied.type !== "hydrate") throw new Error("Expected applied state");
    expect(
      applied.state.tasks.find((task) => task.id === PERSISTED_TASK_ID),
    ).toMatchObject({ map_status: "approved", progression_map: DRAFT });
    expect(approveTaskMapMock).toHaveBeenCalledWith(
      client,
      expect.objectContaining({
        task_id: PERSISTED_TASK_ID,
        ai_draft: { nodes: DRAFT.nodes, edges: DRAFT.edges },
        suggestion_record_id: "suggestion-1",
        previous_graph: null,
      }),
    );
    expect(syncPersistedWorkflowRows).toHaveBeenCalledWith(client);
  });

  it("keeps approval on the local row until reconciliation replaces it", async () => {
    const client = {};
    const dispatch = vi.fn();
    const local = aliasKnownLocalTaskState();
    createSupabaseBrowserClientMock.mockReturnValue(client);
    approveTaskMapMock.mockResolvedValue(undefined);
    const taskMapDraftRef: { current: TaskMapDraftState } = {
      current: {
        phase: "ready",
        taskId: local.localTaskId,
        draft: DRAFT,
        suggestionRecordId: null,
      },
    };
    const { result } = renderHook(() =>
      useTaskMapDraftActions({
        dispatch: dispatch as unknown as Dispatch<WorkflowAction>,
        taskMapDraftRef,
        setTaskMapDraft: vi.fn(),
        stateRef: { current: local.state },
        persistedAreasRef: { current: [] },
        askAccountTaskId: askTaskMock,
        persistedTaskIdByLocalIdRef: taskAliasRef(local.state),
        markLocalOnly: vi.fn(),
        syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
      }),
    );

    await act(async () => {
      await result.current.approveTaskMapDraftAction(local.localTaskId, DRAFT);
    });

    const applied = dispatch.mock.calls[0][0] as WorkflowAction;
    expect(applied.type).toBe("hydrate");
    if (applied.type !== "hydrate") throw new Error("Expected applied state");
    expect(
      applied.state.tasks.find((task) => task.id === local.localTaskId),
    ).toMatchObject({ map_status: "approved", progression_map: DRAFT });
    expect(approveTaskMapMock).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ task_id: PERSISTED_TASK_ID }),
    );
  });
});

// W3-16 finding 9: the stale-response guard compares only `phase` and
// `taskId`. A request that was dismissed and then re-asked for the SAME task
// looks identical to the newer one, so whichever response settles first
// wins. The guard is per-request, so only the newest request may write.
describe("useTaskMapDraftActions: same-task dismiss and reopen (W3-16 #9)", () => {
  const OLD_DRAFT = {
    schema_version: "1.0" as const,
    nodes: [
      { id: "old", title: "Stale dismissed step", role: "required" as const },
    ],
    edges: [],
  };
  const NEW_DRAFT = {
    schema_version: "1.0" as const,
    nodes: [
      { id: "new", title: "Fresh requested step", role: "required" as const },
    ],
    edges: [],
  };

  beforeEach(() => {
    requestTaskMapDraftMock.mockReset();
    createSupabaseBrowserClientMock.mockReset();
    createSupabaseBrowserClientMock.mockReturnValue(null);
  });

  function gatedRequests() {
    const resolvers: Array<(result: TaskMapDraftRequestResult) => void> = [];
    requestTaskMapDraftMock.mockImplementation(
      () =>
        new Promise<TaskMapDraftRequestResult>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    return resolvers;
  }

  function renderDraftHook() {
    const alias = aliasKnownLocalTaskState();
    const taskMapDraftRef: { current: TaskMapDraftState } = {
      current: { phase: "idle" },
    };
    const { result } = renderHook(() =>
      useTaskMapDraftActions({
        dispatch: vi.fn() as unknown as Dispatch<WorkflowAction>,
        taskMapDraftRef,
        setTaskMapDraft: vi.fn(),
        stateRef: { current: alias.state },
        persistedAreasRef: { current: [] },
        askAccountTaskId: askTaskMock,
        persistedTaskIdByLocalIdRef: taskAliasRef(alias.state),
        markLocalOnly: vi.fn(),
        syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
      }),
    );
    return { result, taskMapDraftRef, taskId: alias.localTaskId };
  }

  it("control: a dismissed request that settles with nothing newer leaves the draft idle", async () => {
    const resolvers = gatedRequests();
    const { result, taskMapDraftRef, taskId } = renderDraftHook();

    let first: Promise<void>;
    act(() => {
      first = result.current.requestTaskMapDraftAction(taskId);
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.dismissTaskMapDraftAction();
    });

    await act(async () => {
      resolvers[0]!({
        ok: true,
        draft: OLD_DRAFT,
        suggestionRecordId: "old-suggestion",
      });
      await first!;
    });

    expect(taskMapDraftRef.current).toEqual({ phase: "idle" });
  });

  it("only the newer request fills the draft when the dismissed one settles first", async () => {
    const resolvers = gatedRequests();
    const { result, taskMapDraftRef, taskId } = renderDraftHook();

    let first: Promise<void>;
    act(() => {
      first = result.current.requestTaskMapDraftAction(taskId);
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.dismissTaskMapDraftAction();
    });
    let second: Promise<void>;
    act(() => {
      second = result.current.requestTaskMapDraftAction(taskId);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(resolvers).toHaveLength(2);

    // The dismissed request settles first ...
    await act(async () => {
      resolvers[0]!({
        ok: true,
        draft: OLD_DRAFT,
        suggestionRecordId: "old-suggestion",
      });
      await first!;
    });
    // ... and must not occupy the draft the newer request owns.
    expect(taskMapDraftRef.current).toEqual({ phase: "pending", taskId });

    await act(async () => {
      resolvers[1]!({
        ok: true,
        draft: NEW_DRAFT,
        suggestionRecordId: "new-suggestion",
      });
      await second!;
    });

    expect(taskMapDraftRef.current).toEqual({
      phase: "ready",
      taskId,
      draft: NEW_DRAFT,
      suggestionRecordId: "new-suggestion",
    });
  });

  it("a late failure from the dismissed request does not fail the newer request", async () => {
    const resolvers = gatedRequests();
    const { result, taskMapDraftRef, taskId } = renderDraftHook();

    let first: Promise<void>;
    act(() => {
      first = result.current.requestTaskMapDraftAction(taskId);
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.dismissTaskMapDraftAction();
    });
    act(() => {
      void result.current.requestTaskMapDraftAction(taskId);
    });
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      resolvers[0]!({
        ok: false,
        error: "provider timed out",
        degrade: "breakdown_rail",
      });
      await first!;
    });

    expect(taskMapDraftRef.current).toEqual({ phase: "pending", taskId });
  });
});
