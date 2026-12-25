import { deviceTaskMinutes } from "../planning/taskMinutes";
import { isSameCalendarDay } from "./planStatus";
import { findLiveSession } from "./liveSession";
export { findLiveSession } from "./liveSession";
import type { Phase2MockExecutionSession } from "../types";
import {
  WIP_ENFORCEMENT_LIMIT,
  nextId,
  nowIso,
  type WorkflowState,
} from "./shared";
import { getWipSlotHolders, withWipRefusal } from "./wip";

/**
 * Statuses a task can be in when the user presses "Start now".
 *
 * #737 C1 card 1 / audit P0#2: this used to be `"scheduled"` ALONE, so
 * pressing "Start now" on the Start moment's "oldest active commitment" — a
 * task with no block, status `"active"` — silently returned the state
 * unchanged. The clock still ran, the end sheet still opened, `Save` still
 * said "Session complete", and nothing was ever recorded anywhere.
 *
 * The server was never the blocker: `start_execution_session`
 * (`supabase/migrations/20260630180000_add_cockpit_persistence_transition_functions.sql`)
 * already accepts `p_calendar_block_id => null` and derives planned minutes
 * from the task estimate. The refusal was purely this line.
 */
const STARTABLE_TASK_STATUSES = ["scheduled", "active"];

type CalendarBlock = WorkflowState["calendarBlocks"][number];

/**
 * #1096 (design A): the block of a session that ended skipped, missed or
 * partial.
 *
 * An ordinary block is marked `missed`. A block that is on Google Calendar is
 * the only thing in LifeOS that points at its event, and every guard that
 * keeps the event from being left behind (put off, carry forward and drop are
 * refused; Review offers "Cancel Google event"; a second Google event is
 * refused) only looks at OPEN blocks. So while it is open it goes back to
 * `scheduled` and keeps its event id, the same rule "Stuck" follows; a
 * Google-backed block that is already closed is left as it is. The account
 * applies the identical rule (migration 20261018140000), so the next sync
 * agrees with this device.
 */
function blockAfterUnfinishedSession(block: CalendarBlock): CalendarBlock {
  if (!block.google_event_id) {
    return { ...block, status: "missed" };
  }
  return block.status === "scheduled" || block.status === "running"
    ? { ...block, status: "scheduled" }
    : block;
}

export function startExecutionSession(
  state: WorkflowState,
  taskId: string,
  identity?: { sessionId: string; startedAtMs: number },
): WorkflowState {
  if (findLiveSession(state)) return state;
  const localId = identity && `focus-${identity.sessionId}`;
  if (localId && state.executionSessions.some((row) => row.id === localId)) {
    return state;
  }
  const task = state.tasks.find(
    (item) =>
      item.id === taskId && STARTABLE_TASK_STATUSES.includes(item.status),
  );
  if (!task) {
    return state;
  }
  const holdersWithoutThisTask = getWipSlotHolders(state).filter(
    (holder) => holder.task_id !== taskId,
  );
  if (holdersWithoutThisTask.length >= WIP_ENFORCEMENT_LIMIT) {
    return withWipRefusal(state, task, "execute_start");
  }

  const block =
    state.calendarBlocks.find(
      (item) =>
        item.task_id === taskId &&
        isSameCalendarDay(
          item.start_at,
          new Date(identity?.startedAtMs ?? Date.now()),
        ) &&
        ["scheduled", "running"].includes(item.status),
    ) ?? null;
  const session: Phase2MockExecutionSession = {
    id: localId ?? nextId("session"),
    user_id: task.user_id,
    area_id: task.area_id ?? "area-main-job",
    task_id: task.id,
    calendar_block_id: block?.id ?? null,
    // Match the account's rounded elapsed minutes, including edited blocks.
    planned_minutes: block
      ? Math.max(
          0,
          Math.round(
            (Date.parse(block.end_at) - Date.parse(block.start_at)) / 60_000,
          ),
        )
      : deviceTaskMinutes(task),
    actual_minutes: null,
    paused_minutes: 0,
    distraction_minutes: 0,
    productivity_rating: null,
    status: "running",
    // Not "partial". A session that has only just started has no verdict, and
    // saying otherwise is the exact lie audit P0#1 recorded in the database.
    outcome: "in_progress",
    cap_outcome: null,
    notes: null,
    // #737 C1 re-score GAP 4: stamped when the session starts, so the Close
    // moment can tell today's blockless session from last week's. Same field
    // the account row carries (`execution_sessions.created_at`), and stamped
    // with the same `nowIso()` the other reducers in this layer already use
    // for `updated_at`.
    created_at: identity
      ? new Date(identity.startedAtMs).toISOString()
      : nowIso(),
  };

  return {
    ...state,
    calendarBlocks: state.calendarBlocks.map((item) =>
      item.id === block?.id ? { ...item, status: "running" } : item,
    ),
    executionSessions: [session, ...state.executionSessions],
    reviewLog: [`Started session: ${task.title}`, ...state.reviewLog],
  };
}

export function markCurrentSession(
  state: WorkflowState,
  status: Phase2MockExecutionSession["status"],
  options: {
    actualMinutes?: number;
    notes?: string | null;
    capOutcome?: Phase2MockExecutionSession["cap_outcome"];
  } = {},
): WorkflowState {
  const current = findLiveSession(state);
  if (!current) {
    return state;
  }

  const taskId =
    current.task_id &&
    (state.accountIdByLocalId.tasks[current.task_id] ?? current.task_id);
  const outcome =
    status === "completed"
      ? "completed"
      : status === "missed"
        ? "skipped"
        : status === "distracted"
          ? "distracted"
          : status === "stuck"
            ? "blocked"
            : status === "partial"
              ? "partial"
              : status === "skipped"
                ? "skipped"
                : current.outcome;

  return {
    ...state,
    executionSessions: state.executionSessions.map((session) =>
      session.id === current.id
        ? {
            ...session,
            status,
            outcome,
            cap_outcome: options.capOutcome ?? session.cap_outcome ?? null,
            actual_minutes:
              status === "paused"
                ? session.actual_minutes
                : status === "completed" ||
                    status === "missed" ||
                    status === "stuck" ||
                    status === "stopped" ||
                    status === "distracted" ||
                    status === "partial" ||
                    status === "skipped"
                  ? (options.actualMinutes ?? session.actual_minutes ?? 0)
                  : session.actual_minutes,
            distraction_minutes:
              status === "distracted" ? 10 : session.distraction_minutes,
            paused_minutes: status === "paused" ? 5 : session.paused_minutes,
            productivity_rating:
              status === "completed" ? 4 : session.productivity_rating,
            notes:
              options.notes !== undefined
                ? options.notes
                : status === "stuck"
                  ? "Need a smaller next step."
                  : session.notes,
          }
        : session,
    ),
    calendarBlocks: state.calendarBlocks.map((block) =>
      block.id === current.calendar_block_id && status === "completed"
        ? { ...block, status: "completed" }
        : block.id === current.calendar_block_id &&
            status === "stuck" &&
            block.status === "running"
          ? { ...block, status: "scheduled" }
          : block.id === current.calendar_block_id &&
              (status === "missed" ||
                status === "partial" ||
                status === "skipped")
            ? blockAfterUnfinishedSession(block)
            : block,
    ),
    tasks: state.tasks.map((task) =>
      (task.id === taskId || task.id === current.task_id) &&
      status === "completed"
        ? { ...task, status: "done" }
        : (task.id === taskId || task.id === current.task_id) &&
            status === "stuck"
          ? { ...task, status: "blocked" }
          : task,
    ),
    reviewLog: [`Session marked ${status}`, ...state.reviewLog],
  };
}

// A clockless row has no chosen outcome. Release its block without creating
// a session record or guessing how many minutes were worked.
export function releaseMissingClock(
  state: WorkflowState,
  sessionId?: string,
  taskId?: string | null,
): WorkflowState {
  const orphaned = state.executionSessions.filter(
    (row) =>
      row.outcome === "in_progress" &&
      !(
        taskId &&
        (row.id.startsWith("focus-")
          ? row.id === "focus-" + sessionId
          : row.task_id === taskId)
      ),
  );
  if (!orphaned.length) return state;
  return {
    ...state,
    executionSessions: state.executionSessions.filter(
      (row) => !orphaned.includes(row),
    ),
    calendarBlocks: state.calendarBlocks.map((block) =>
      block.status === "running" &&
      orphaned.some((row) => row.calendar_block_id === block.id)
        ? { ...block, status: "scheduled" }
        : block,
    ),
  };
}
