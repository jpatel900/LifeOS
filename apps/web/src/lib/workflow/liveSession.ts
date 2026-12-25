import type { Phase2MockExecutionSession } from "../types";
import type { WorkflowState } from "./shared";

/**
 * The one session the user is actually in, if any.
 *
 * Callers used to reach for `state.executionSessions[0]`. That is the newest
 * row, which after `syncPersistedWorkflow` (ordered `created_at desc`) is
 * whatever the account returned last — not necessarily a live session. With
 * P0#2 fixed, blockless starts create sessions too, so an index-based lookup
 * would have upgraded "writes nothing" into "writes the outcome onto the
 * wrong session".
 *
 * WHY `outcome === "in_progress"` AND NOT `status === "running"`
 * --------------------------------------------------------------
 * Because status is not a discriminator here — it is DERIVED. Every session
 * the old `start_execution_session` abandoned sits in real databases as
 * `outcome:'partial' + actual_minutes:null`, and `sessionStatusFromOutcome`
 * (`lib/data/workflowPersistedNormalization.ts`) reads exactly that pair back
 * as status `"running"`. Those ghosts arrive from the account on every
 * rehydrate, and `mergePersistedRows` puts them AHEAD of the local live
 * session (persisted rows first, local rows appended). A status-based search
 * would therefore find last Tuesday's abandoned session and file today's
 * chosen outcome — and today's journalled account write — against ITS task.
 *
 * `in_progress` cannot be forged by a ghost: it is device-only and
 * `execution_sessions_outcome_check` refuses it, so no row that came from the
 * account can ever carry it. Paused sessions keep it too (`markCurrentSession`
 * leaves the outcome alone for a pause, because pausing is not a verdict), so
 * they stay findable.
 */
export function findLiveSession(
  state: WorkflowState,
): Phase2MockExecutionSession | null {
  return (
    state.executionSessions.find(
      (session) => session.outcome === "in_progress",
    ) ?? null
  );
}
