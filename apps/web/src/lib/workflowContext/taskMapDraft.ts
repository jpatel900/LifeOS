// WorkflowContext domain module — task-map draft actions.
//
// Extracted from lib/WorkflowContext.tsx (issue #590 slice 4, mechanical
// split only — no logic/behavior/dependency-array changes). Unlike the other
// domain modules, this one WAS a contiguous run of `useCallback` hooks in the
// provider body (requestTaskMapDraftAction, dismissTaskMapDraftAction,
// approveTaskMapDraftAction, toggleTaskMapNodeCompletionAction). Wrapping a
// contiguous hook run in one custom hook preserves the flattened hook-call
// order exactly (React only tracks the total per-render hook sequence, not
// which function each call is textually nested in), so this is called from
// WorkflowProvider at the same relative position the four useCallbacks used
// to occupy, unconditionally, every render.
import { accountTaskIdIn } from "./accountIds";
import {
  useCallback,
  useRef,
  type Dispatch,
  type MutableRefObject,
} from "react";
import type { Area } from "@lifeos/schemas";
import { requestTaskMapDraft as fetchTaskMapDraft } from "../ai/taskMapDraftClient";
import { validateTaskMapForPersistence } from "../taskmap/persistence";
import type { TaskMapGraph } from "../taskmap/graph";
import type { RevisionSignal } from "../taskmap/revision";
import {
  approveTaskMap,
  rejectTaskMapSuggestionFireAndForget,
  setTaskMapNodeCompletion,
} from "../data/workflow";
import { createSupabaseBrowserClient } from "../supabase/browser";
import { savedOnThisDeviceBanner } from "../statusVocabulary";
import type { WorkflowState } from "../workflow";
import { persistedAreaIdForWorkflowId, workflowReducer } from "./reducerCore";
import type { WorkflowAction } from "./reducerCore";
import { snapshotCursor, snapshotReceipt } from "./snapshotOwnership";
import { createOrderedWrites } from "./orderedWrites";
import type { MinimalSupabaseClient } from "../data/workflow";
import { SAFE_TASK_MAP_FAILURE_MESSAGE, type TaskMapDraftState } from "./types";

export interface TaskMapDraftActionsDeps {
  dispatch: Dispatch<WorkflowAction>;
  taskMapDraftRef: MutableRefObject<TaskMapDraftState>;
  setTaskMapDraft: (next: TaskMapDraftState) => void;
  stateRef: MutableRefObject<WorkflowState>;
  isActive?: () => boolean;
  persistedAreasRef: MutableRefObject<Area[]>;
  persistedTaskIdByLocalIdRef: MutableRefObject<Map<string, string>>;
  /**
   * Ask the account for the task by its key. A map write is not queued. `key`
   * is read when the person acts: a refresh can take the row off the page.
   */
  askAccountTaskId: (
    client: MinimalSupabaseClient,
    localId: string,
    key: string | undefined,
  ) => Promise<string | null>;
  markLocalOnly: (message: string) => void;
  syncPersistedWorkflowRows: (
    client: MinimalSupabaseClient | null,
  ) => Promise<void>;
}

export function useTaskMapDraftActions(deps: TaskMapDraftActionsDeps) {
  const {
    dispatch,
    taskMapDraftRef,
    setTaskMapDraft,
    stateRef,
    persistedAreasRef,
    persistedTaskIdByLocalIdRef,
    askAccountTaskId,
    markLocalOnly,
    syncPersistedWorkflowRows,
  } = deps;

  // W3-16 #9: monotonically increasing request id. Each request takes the
  // next id; dismissing bumps it too, so a dismissed request can never match.
  // `phase` + `taskId` alone cannot tell two requests for the SAME task
  // apart (dismiss, then ask again). Kept in a ref, not in TaskMapDraftState,
  // so the draft shapes consumers read stay unchanged.
  const latestRequestIdRef = useRef(0);

  // Map writes replace the whole graph. Keep account writes in user-action
  // order, while applying every optimistic edit immediately. Receipts alone
  // cannot prevent a slower older request from overwriting a newer saved graph.
  const mapWrites = useRef(createOrderedWrites()).current;
  // A write that must first ask for its task holds back the ones after it, as
  // a refresh can give the same task its account id meanwhile.
  const asking = useRef<Promise<unknown> | null>(null);
  const persistMapWrite = useCallback(
    async (
      known: string | null,
      ask: () => Promise<string | null>,
      stillCurrent: () => boolean,
      write: (taskId: string) => Promise<void>,
    ) => {
      let taskId = known;
      if (!taskId || asking.current) {
        const turn = Promise.resolve(asking.current).then(() => known ?? ask());
        const settled = turn.catch(() => null);
        asking.current = settled;
        taskId = await settled;
        if (asking.current === settled) asking.current = null;
      }
      if (!taskId) throw new Error("The account does not know this task.");
      const id = taskId;
      return mapWrites(id, async () => {
        if (stillCurrent()) await write(id);
      });
    },
    [mapWrites],
  );

  // #590 slice 4: these dep arrays are copied verbatim from the original
  // inline useCallback hooks in WorkflowContext.tsx (mechanical extraction —
  // no dependency-array changes allowed). eslint's exhaustive-deps can no
  // longer statically prove `dispatch`/refs/`setTaskMapDraft` are
  // React-stable once they arrive via a destructured `deps` parameter
  // instead of a direct `useRef`/`useState`/`useReducer` call in this
  // function — they still are (refs never change identity across renders,
  // `dispatch` from `useReducer` and `setState` setters are stable by React
  // contract), so the warnings below are suppressed rather than the deps
  // arrays widened.

  // FR-031 slice 5: on-demand task-map draft generation (NFR-001/NFR-005 —
  // only ever called from an explicit user action, never a background
  // effect). Keyed to `taskId` so a stale draft from a previously focused
  // task never renders against the wrong task.
  const requestTaskMapDraftAction = useCallback(
    async (
      taskId: string,
      options?: { revisionSignals?: RevisionSignal[] },
    ) => {
      const persistedTaskId = accountTaskIdIn(
        stateRef.current,
        taskId,
        persistedTaskIdByLocalIdRef.current,
      );
      const stateTaskId = stateRef.current.tasks.some(
        (item) => item.id === persistedTaskId,
      )
        ? persistedTaskId!
        : taskId;
      const task = stateRef.current.tasks.find(
        (item) => item.id === stateTaskId,
      );
      if (!task) return;

      // FR-031 slice F5 (#679): a tapped evidence offer becomes a revision
      // request — same on-demand pipeline, its own policy id server-side.
      const origin =
        options?.revisionSignals && options.revisionSignals.length > 0
          ? ("revision" as const)
          : undefined;

      const requestId = ++latestRequestIdRef.current;

      const setDraft = (next: TaskMapDraftState) => {
        taskMapDraftRef.current = next;
        setTaskMapDraft(next);
      };

      setDraft({ phase: "pending", taskId, ...(origin ? { origin } : {}) });

      // Best-effort bearer token; the route requires one and 401s (as an
      // ordinary ok:false) without it, so a missing/expired session degrades
      // to the usual failed-draft notice rather than throwing.
      let authorization: string | undefined;
      try {
        const authClient = createSupabaseBrowserClient();
        if (authClient) {
          const { data } = await authClient.auth.getSession();
          const accessToken = data.session?.access_token?.trim();
          if (accessToken) {
            authorization = `Bearer ${accessToken}`;
          }
        }
      } catch {
        // Tracing/auth is best-effort; fall through to an unauthenticated call.
      }

      const persistedAreaId = task.area_id
        ? persistedAreaIdForWorkflowId(task.area_id, persistedAreasRef.current)
        : null;

      // FR-031 slice 8: an already-approved map turns this generation call
      // into a regeneration — send the current map (nodes/edges/completion)
      // as data alongside the request so the prompt can offer it as context
      // (contextAssembly.ts). The client already holds the approved graph
      // locally; no extra read is needed.
      let currentMap: NonNullable<
        Parameters<typeof fetchTaskMapDraft>[0]["currentMap"]
      > | null = null;
      if (task.map_status === "approved" && task.progression_map) {
        const validatedCurrent = validateTaskMapForPersistence(
          task.progression_map,
        );
        if (validatedCurrent.ok) {
          currentMap = {
            nodes: validatedCurrent.graph.nodes.map((node) => ({
              id: node.id,
              title: node.title,
              role: node.role,
              done: node.done === true || Boolean(node.completed_at),
              red_reason: node.red_reason ?? null,
              red_condition: node.red_condition ?? null,
              // FR-031 slice F5 (#679): carry the approved estimate and
              // opening-move flag back to the prompt (#685 AGENT-TODO).
              estimated_minutes: node.estimated_minutes ?? null,
              two_minute_move: node.two_minute_move === true,
            })),
            edges: validatedCurrent.graph.edges.map((edge) => ({
              from: edge.from,
              to: edge.to,
            })),
          };
        }
      }

      const result = await fetchTaskMapDraft({
        taskId: persistedTaskId ?? taskId,
        areaId: persistedAreaId,
        title: task.title,
        description: task.description ?? null,
        definitionOfDone: task.definition_of_done ?? null,
        firstTinyStep: task.first_tiny_step ?? null,
        authorization,
        currentMap,
        // A revision without a current approved map degrades to a plain
        // draft request (the route rejects evidence without currentMap).
        revision:
          origin === "revision" && currentMap && options?.revisionSignals
            ? {
                signals: options.revisionSignals.map((signal) => ({
                  kind: signal.kind,
                  detail: signal.detail,
                })),
              }
            : null,
      });

      // Ignore a stale response: this request was dismissed or superseded by
      // a newer one (even for the same task), or the focused task changed.
      if (
        requestId !== latestRequestIdRef.current ||
        taskMapDraftRef.current.phase !== "pending" ||
        taskMapDraftRef.current.taskId !== taskId
      ) {
        return;
      }

      if (!result.ok) {
        setDraft({
          phase: "failed",
          taskId,
          message: SAFE_TASK_MAP_FAILURE_MESSAGE,
        });
        return;
      }

      setDraft({
        phase: "ready",
        taskId,
        draft: result.draft,
        suggestionRecordId: result.suggestionRecordId,
        ...(origin && currentMap ? { origin } : {}),
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see note above the `deps` destructure
    [],
  );

  const dismissTaskMapDraftAction = useCallback(() => {
    const current = taskMapDraftRef.current;

    // FR-031 slice F5 (#679): rejecting an evidence-triggered revision
    // proposal resolves its pending suggestion_records row to "rejected"
    // (fire-and-forget, fully contained). Nothing else is written — the
    // approved map bytes are untouched, and ordinary drafts/regens keep
    // their slice-5 dismiss (no resolution write) unchanged.
    if (
      current.phase === "ready" &&
      current.origin === "revision" &&
      current.suggestionRecordId
    ) {
      const client = createSupabaseBrowserClient();
      if (client) {
        rejectTaskMapSuggestionFireAndForget(
          client,
          current.suggestionRecordId,
          new Date().toISOString(),
        );
      }
    }

    // Invalidate any in-flight request so its late answer cannot land.
    latestRequestIdRef.current += 1;
    taskMapDraftRef.current = { phase: "idle" };
    setTaskMapDraft({ phase: "idle" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see note above
  }, []);

  // FR-031 slice 5 one-pass approve (ADR 0002 D1). The local reducer patch
  // flips the UI from the v0 rail to `TaskMapView` immediately; Supabase
  // persistence (via `approveTaskMap`, which re-validates before writing)
  // is best-effort, mirroring `confirmWin`/`confirmRollup`'s markLocalOnly
  // fallback — a sync failure never loses the owner's approval decision.
  const approveTaskMapDraftAction = useCallback(
    async (
      taskId: string,
      graph: TaskMapGraph & { schema_version: "1.0" | "1.1" },
    ) => {
      const validated = validateTaskMapForPersistence(graph);
      if (!validated.ok) {
        markLocalOnly("Map couldn't be saved as edited; nothing changed.");
        return;
      }
      const validatedGraph = validated.graph as TaskMapGraph & {
        schema_version: string;
      };

      const priorDraft = taskMapDraftRef.current;
      const aiDraftSource =
        priorDraft.phase === "ready" && priorDraft.taskId === taskId
          ? priorDraft
          : null;

      const persistedTaskId = accountTaskIdIn(
        stateRef.current,
        taskId,
        persistedTaskIdByLocalIdRef.current,
      );
      const stateTaskId = stateRef.current.tasks.some(
        (item) => item.id === persistedTaskId,
      )
        ? persistedTaskId!
        : taskId;

      const previous = stateRef.current;
      const key = previous.tasks.find(
        ({ id }) => id === taskId,
      )?.accept_write_id;
      const next = workflowReducer(previous, {
        type: "approveTaskMapLocal",
        taskId: stateTaskId,
        graph: validatedGraph,
      });
      stateRef.current = next;
      dispatch({ type: "hydrate", state: next });
      const receipt = snapshotReceipt(next, "tasks", stateTaskId, [
        "progression_map",
        "map_status",
        "map_schema_version",
        "first_tiny_step",
      ]);
      const stillCurrent = () =>
        snapshotCursor(stateRef.current).epoch === receipt.epoch &&
        (deps.isActive?.() ?? true);
      taskMapDraftRef.current = { phase: "idle" };
      setTaskMapDraft({ phase: "idle" });

      const client = createSupabaseBrowserClient();

      if (!client) {
        markLocalOnly(savedOnThisDeviceBanner("Your approved map"));
        return;
      }

      const task = previous.tasks.find((item) => item.id === stateTaskId);
      const persistedAreaId = task?.area_id
        ? persistedAreaIdForWorkflowId(task.area_id, persistedAreasRef.current)
        : null;

      // Use the explicit pre-mutation graph for the same carry-forward rule
      // as the local transition; stateRef now holds the new graph immediately.
      const previousGraph =
        task?.map_status === "approved" && task.progression_map
          ? task.progression_map
          : null;

      try {
        const ask = () => askAccountTaskId(client, taskId, key);
        await persistMapWrite(
          persistedTaskId,
          ask,
          stillCurrent,
          async (id) => {
            const result = await approveTaskMap(client, {
              task_id: id,
              area_id: persistedAreaId,
              graph: validatedGraph,
              ai_draft: aiDraftSource
                ? {
                    nodes: aiDraftSource.draft.nodes,
                    edges: aiDraftSource.draft.edges,
                  }
                : null,
              suggestion_record_id: aiDraftSource?.suggestionRecordId ?? null,
              previous_graph: previousGraph,
            });
            if (!stillCurrent()) return;
            if (result?.provider === "supabase")
              dispatch({ type: "acknowledgeSnapshot", receipt });
            await syncPersistedWorkflowRows(client);
          },
        );
      } catch {
        if (stillCurrent())
          markLocalOnly(savedOnThisDeviceBanner("Your approved map"));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see note above the `deps` destructure
    [markLocalOnly, syncPersistedWorkflowRows, persistMapWrite],
  );

  // FR-031 slice 6 — reversible node-completion toggle on an approved map.
  // Same local-first pattern as `approveTaskMapDraftAction`: the reducer
  // patch flips the UI immediately (and safely no-ops for a red/unknown
  // node or a task with no approved map — `toggleTaskMapNodeCompletionLocal`
  // guards all of that), and the Supabase persist is best-effort with the
  // same markLocalOnly fallback.
  const toggleTaskMapNodeCompletionAction = useCallback(
    async (taskId: string, nodeId: string) => {
      const nowIso = new Date().toISOString();

      const previous = stateRef.current;
      const key = previous.tasks.find(
        ({ id }) => id === taskId,
      )?.accept_write_id;
      const next = workflowReducer(previous, {
        type: "toggleTaskMapNodeCompletionLocal",
        taskId,
        nodeId,
        nowIso,
      });
      stateRef.current = next;
      dispatch({ type: "hydrate", state: next });
      const receipt = snapshotReceipt(next, "tasks", taskId, [
        "progression_map",
      ]);
      const stillCurrent = () =>
        snapshotCursor(stateRef.current).epoch === receipt.epoch &&
        (deps.isActive?.() ?? true);

      const client = createSupabaseBrowserClient();
      const persistedTaskId = accountTaskIdIn(
        stateRef.current,
        taskId,
        persistedTaskIdByLocalIdRef.current,
      );

      if (!client) {
        markLocalOnly(savedOnThisDeviceBanner("Your map progress"));
        return;
      }

      const task = previous.tasks.find((item) => item.id === taskId);
      if (!task?.progression_map) {
        return;
      }

      try {
        const ask = () => askAccountTaskId(client, taskId, key);
        await persistMapWrite(
          persistedTaskId,
          ask,
          stillCurrent,
          async (id) => {
            const result = await setTaskMapNodeCompletion(client, {
              task_id: id,
              node_id: nodeId,
              graph: task.progression_map,
              now: nowIso,
            });
            if (!stillCurrent()) return;
            if (result?.provider === "supabase")
              dispatch({ type: "acknowledgeSnapshot", receipt });
            await syncPersistedWorkflowRows(client);
          },
        );
      } catch {
        if (stillCurrent())
          markLocalOnly(savedOnThisDeviceBanner("Your map progress"));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see note above the `deps` destructure
    [markLocalOnly, syncPersistedWorkflowRows, persistMapWrite],
  );

  return {
    requestTaskMapDraftAction,
    dismissTaskMapDraftAction,
    approveTaskMapDraftAction,
    toggleTaskMapNodeCompletionAction,
  };
}

export type TaskMapDraftActions = ReturnType<typeof useTaskMapDraftActions>;
