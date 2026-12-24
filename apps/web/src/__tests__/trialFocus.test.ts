import { expect, it, vi } from "vitest";
import { mergePersistedSessions } from "@/lib/workflowContext/reducerCore";
import { selectNeedsDecision } from "@/lib/workflow/reviewStatus";
import {
  workflowSeed,
  captureWorkflow,
  acceptLatestDraft,
  planLatestActiveTask,
} from "./helpers/workflowReachability";
function fixture() {
  const state = acceptLatestDraft(
    captureWorkflow(workflowSeed(), "Write the plan"),
  );
  const task = state.tasks[0]!;
  const partial = {
    id: "session-222",
    user_id: task.user_id,
    area_id: task.area_id,
    task_id: task.id,
    calendar_block_id: null,
    actual_minutes: 15,
    planned_minutes: 25,
    status: "paused" as const,
    outcome: "partial" as const,
    created_at: "2026-12-23T08:00:00Z",
  };
  state.executionSessions = [partial];
  return { state, task, partial };
}
it("retains a new live row next to an account partial for the same unplanned task", () => {
  const { partial } = fixture();
  const live = {
    ...partial,
    id: "session-333",
    outcome: "in_progress" as const,
    status: "running" as const,
    actual_minutes: null,
  };
  const echo = vi.fn();
  expect(
    mergePersistedSessions(
      [partial],
      [live],
      new Map(),
      new Map(),
      new Map(),
      echo,
    ),
  ).toContain(live);
  expect(echo).not.toHaveBeenCalled();
});
it("does not ask about an old partial after completion", () => {
  const { state, task } = fixture();
  task.status = "done";
  expect(selectNeedsDecision(state, task.area_id)).toEqual([]);
});
it("leaves a newly placed partial out of Review", () => {
  const { state, task } = fixture();
  const placed = planLatestActiveTask(state, 9);
  expect(
    selectNeedsDecision(
      placed,
      task.area_id,
      new Date(Date.parse(placed.calendarBlocks[0]!.start_at) - 60000),
    ),
  ).toEqual([]);
});
it("uses the latest verdict even when the older partial arrived first", () => {
  const { state, task, partial } = fixture();
  state.executionSessions.push({
    ...partial,
    id: "session-444",
    created_at: "2026-12-24T09:00:00Z",
    status: "completed",
    outcome: "completed",
  });
  expect(selectNeedsDecision(state, task.area_id).map((i) => i.reason)).toEqual(
    ["open"],
  );
});
