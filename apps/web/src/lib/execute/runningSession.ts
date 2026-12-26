/**
 * #737 C1 card 1 / card 6 — the running focus session, held on the device.
 *
 * ## Why this exists
 *
 * The audit's P0#1 harm was that a focus session was easy to lose and left a
 * record behind that the user never chose. Card 6 states the shape of the
 * fix: "navigation never ends a session; leaving shows a persistent 'session
 * running' affordance to return."
 *
 * Before this, the running session lived only in `useFlowFocusSession`'s
 * `useState`. That survives a moment switch (it is a conditional render, not
 * an unmount) but dies on a reload, a crash, or a closed tab — with nothing
 * anywhere to say a session had been running.
 *
 * ## What this is NOT
 *
 * It is not a record. A running session has no outcome yet, so nothing about
 * it belongs in `execution_sessions` — that row is created once, from the end
 * sheet's chosen outcome, through the pending-writes journal. This module
 * holds only enough to put the user back where they were.
 *
 * `localStorage`, not `sessionStorage`: the whole point is surviving the tab.
 *
 * ## Clock handling
 *
 * `remaining` is stored alongside `saved_at_ms`, and a running session
 * recomputes `remaining` from the wall clock on read. Storing a decremented
 * counter alone would resume a session at the value it had when the tab
 * closed, which would be a lie about time — the same class of bug
 * `useFocusSession`'s drift-free anchor was written to end.
 *
 * ## And it expires, so the ghost cannot come back here
 *
 * The whole point of card 1 is that an abandoned session does not haunt the
 * user. Restoring ANY record found would just move the database phantom onto
 * the device: a session started yesterday and never ended would show
 * "still running · 00:00 left" on every moment, forever, until they opened
 * Flow and filed an outcome for work they finished in their head a day ago.
 * A record older than `STALE_AFTER_MS` is dropped on page load, unrecorded —
 * which is correct, because no outcome was ever chosen for it.
 */

// A pre-upgrade session can still name the device task after the clock
// and task list have switched to its account ID. Never equate two misses.
export function sameClockTask(
  rowId: string | null,
  taskId: string,
  resolve: (id: string) => string | null,
) {
  if (!rowId) return false;
  if (rowId === taskId) return true;
  const canonical = resolve(rowId);
  return (
    canonical !== null &&
    (canonical === taskId || canonical === resolve(taskId))
  );
}

export const RUNNING_SESSION_KEY = "lifeos.running-session";

/**
 * How long a device record of a running session stays restorable.
 *
 * Twelve hours: comfortably longer than any real focus session (including one
 * paused over a lunch break), and short enough that yesterday's abandoned
 * session is gone by morning.
 */
export const STALE_AFTER_MS = 12 * 60 * 60 * 1000;

/** Device record of a session in progress. Snake_case: it is stored data. */
export interface StoredRunningSession {
  session_id?: string;
  /** The account that started it. Absent when signed out or from an older build. */
  owner_user_id?: string;
  /** Exact name of the decision that creates the task, see `Phase2MockTask`. */
  accept_write_id?: string;
  task_id: string | null;
  running: boolean;
  /** Seconds left when the record was written. */
  remaining: number;
  /** Total seconds the session was set to run for, including extensions. */
  total: number;
  saved_at_ms: number;
  /** When the session was first started — the expiry clock. */
  started_at_ms: number;
}

/** The in-memory shape the Flow moment works in. */
export interface RunningSessionState {
  sessionId?: string;
  ownerUserId?: string;
  acceptWriteId?: string;
  startedAtMs?: number;
  activeTaskId: string | null;
  running: boolean;
  remaining: number;
  total: number;
}

function isStoredRunningSession(value: unknown): value is StoredRunningSession {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    (record.task_id === null || typeof record.task_id === "string") &&
    typeof record.running === "boolean" &&
    typeof record.remaining === "number" &&
    typeof record.total === "number" &&
    typeof record.saved_at_ms === "number" &&
    typeof record.started_at_ms === "number" &&
    Number.isFinite(new Date(record.started_at_ms).getTime()) &&
    (record.owner_user_id === undefined ||
      typeof record.owner_user_id === "string") &&
    (record.accept_write_id === undefined ||
      typeof record.accept_write_id === "string") &&
    (record.session_id === undefined ||
      (typeof record.session_id === "string" &&
        /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(
          record.session_id,
        )))
  );
}

/**
 * A session is worth remembering only if it has a task or a clock. An empty
 * record is indistinguishable from no session and would light up the "session
 * running" affordance over nothing.
 */
export function hasRunningSession(state: RunningSessionState): boolean {
  return state.activeTaskId !== null || state.total > 0;
}

export function readRunningSession(
  now: () => number = Date.now,
  purpose: "restore" | "active" = "restore",
): RunningSessionState | null {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(RUNNING_SESSION_KEY);
  } catch {
    // Blocked storage (private mode, quota). No device memory, no restore.
    return null;
  }
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isStoredRunningSession(parsed)) return null;

  // Only a new mount asks whether to offer an abandoned clock. An open
  // tab still needs the identity to pause, extend or finish its own work.
  if (purpose === "restore" && now() - parsed.started_at_ms >= STALE_AFTER_MS) {
    // Another tab may still be finishing this exact clock. Ignore it here.
    return null;
  }

  // A running clock kept running while the tab was gone. Charge the elapsed
  // time rather than resuming where it was paused by the tab closing.
  const elapsedSeconds = parsed.running
    ? Math.max(0, Math.floor((now() - parsed.saved_at_ms) / 1000))
    : 0;
  const remaining = Math.max(0, parsed.remaining - elapsedSeconds);

  const restored: RunningSessionState = {
    sessionId: parsed.session_id,
    ...(parsed.owner_user_id ? { ownerUserId: parsed.owner_user_id } : {}),
    ...(parsed.accept_write_id
      ? { acceptWriteId: parsed.accept_write_id }
      : {}),
    startedAtMs: parsed.started_at_ms,
    activeTaskId: parsed.task_id,
    running: parsed.running,
    remaining,
    total: parsed.total,
  };

  return hasRunningSession(restored) ? restored : null;
}

export function writeRunningSession(
  state: RunningSessionState,
  now: () => number = Date.now,
): void {
  try {
    if (!hasRunningSession(state)) {
      window.localStorage.removeItem(RUNNING_SESSION_KEY);
      return;
    }
    const previous = readStored();
    // Pausing, extending and renaming never change whose clock it is, or
    // which decision its task came from.
    const same =
      state.sessionId && previous?.session_id === state.sessionId
        ? previous
        : null;
    const owner = state.ownerUserId ?? same?.owner_user_id;
    const accept = state.acceptWriteId ?? same?.accept_write_id;
    const record: StoredRunningSession = {
      session_id: state.sessionId,
      ...(owner ? { owner_user_id: owner } : {}),
      ...(accept ? { accept_write_id: accept } : {}),
      task_id: state.activeTaskId,
      running: state.running,
      remaining: state.remaining,
      total: state.total,
      saved_at_ms: now(),
      // Pauses, extensions and changes to the task alias keep the original
      // start. Older callers without an explicit start inherit the record's.
      started_at_ms: state.startedAtMs ?? previous?.started_at_ms ?? now(),
    };
    window.localStorage.setItem(RUNNING_SESSION_KEY, JSON.stringify(record));
  } catch {
    // Blocked storage: the session still runs in this tab, it just cannot be
    // recovered from another one. Nothing here may claim otherwise.
  }
}

/**
 * The record already on the device, if any. Read raw rather than through
 * `readRunningSession`, which applies the expiry its start time feeds.
 */
function readStored(): StoredRunningSession | null {
  try {
    const raw = window.localStorage.getItem(RUNNING_SESSION_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isStoredRunningSession(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function clearRunningSession(): void {
  try {
    window.localStorage.removeItem(RUNNING_SESSION_KEY);
  } catch {
    // Nothing to do — see writeRunningSession.
  }
}
