import type { Phase2MockTask } from "@/lib/types";
import type { WorkflowState } from "./shared";
import { findLiveSession } from "./liveSession";

/**
 * Final UX Loop C2-S2 — one definition of "this still needs placing".
 *
 * ## Why this module exists
 *
 * The same rule was written out three times: `pipelineCounts.ts`'s Plan badge,
 * `lib/cockpit/viewModel.ts`'s Plan chip, and the ported Plan surface's own
 * "To place" list. Three copies of one rule is how a badge and the list it
 * points at end up disagreeing — exactly the defect class C1's
 * `captureStatus.ts` was built to end for capture, and this is its Plan twin.
 *
 * The divergence was real, not theoretical. In the `KNOWN_ISSUES` row 11 state
 * (a stale `accept_time_block_proposal` left `calendar_blocks` at `scheduled`
 * while the linked task stayed `active` — pinned by
 * `__tests__/cockpitScheduledTaskStatusJoin.test.ts`) the badge counted the
 * task as placed and the list offered it as unplaced, side by side on the same
 * screen: the moments home's Pipeline rail sits directly beside the open Plan
 * sheet.
 *
 * ## The rule
 *
 * Something needs placing when it is a do-today task in this area that
 * has no open placement today or later. Yesterday remains in history.
 */

export function isSameCalendarDay(value: string, now: Date): boolean {
  const date = new Date(value);
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  );
}

/** Block statuses that still hold a time for a task. */
export const OPEN_BLOCK_STATUSES = ["scheduled", "running"];

/** A block from this moment on still counts. An earlier day is history. */
export function openPlacementSince(now: Date): Date {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return midnight;
}

export function needsPlacement(
  state: WorkflowState,
  task: Phase2MockTask,
  now: Date,
): boolean {
  if (task.status !== "active" && task.status !== "scheduled") return false;
  if (findLiveSession(state)?.task_id === task.id) return false;
  const since = openPlacementSince(now).getTime();
  return !state.calendarBlocks.some(
    (block) =>
      block.task_id === task.id &&
      OPEN_BLOCK_STATUSES.includes(block.status) &&
      new Date(block.start_at).getTime() >= since,
  );
}

// An expired hour is still a placement. Offer the task for a late start
// and a Review decision without creating another block in Plan.
export function canStartLate(
  state: WorkflowState,
  task: Phase2MockTask,
  now: Date,
): boolean {
  if (
    !["active", "scheduled"].includes(task.status) ||
    findLiveSession(state)?.task_id === task.id
  )
    return false;
  let expired = false;
  for (const block of state.calendarBlocks) {
    if (
      block.task_id !== task.id ||
      !["scheduled", "running"].includes(block.status)
    )
      continue;
    if (new Date(block.end_at) > now) return false;
    if (
      block.status === "scheduled" &&
      isSameCalendarDay(block.start_at, now) &&
      new Date(block.end_at) <= now
    )
      expired = true;
  }
  return expired;
}

/**
 * Every task still waiting for an hour, in one area.
 *
 * A new surface answering "what is left to place?" must call this, or the
 * agreement guard in `planStatus.test.ts` silently stops covering it.
 */
export function selectTasksToPlace(
  state: WorkflowState,
  areaId: string | null,
  now: Date,
): Phase2MockTask[] {
  if (!areaId) return [];
  return state.tasks.filter(
    (task) => task.area_id === areaId && needsPlacement(state, task, now),
  );
}
