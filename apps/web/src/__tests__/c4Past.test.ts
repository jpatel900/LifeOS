import { it, expect } from "vitest";
import {
  createInitialWorkflowState,
  submitCapture,
  acceptDraft,
  planTaskAtHour,
  startExecutionSession,
  markCurrentSession,
  deferTask,
  dropTask,
} from "@/lib/workflow";
import { selectNeedsDecision } from "@/lib/workflow/reviewStatus";
import { buildStartVM } from "@/app/components/moments/momentsViewModel/start";

function schedule(onlyOne = false) {
  let state = createInitialWorkflowState();
  for (const [title, hour] of [
    ["Old appointment", 9],
    ["Next appointment", 15],
  ] as const) {
    state = submitCapture(state, { rawText: title, areaId: "area-main-job" });
    state = acceptDraft(state, state.taskDrafts[0].id);
    state = planTaskAtHour(state, state.tasks[0].id, hour);
    if (onlyOne) break;
  }
  return state;
}
it("an ended block yields to a real upcoming block", () => {
  const state = schedule();
  const now = new Date();
  now.setHours(14, 0, 0, 0);
  const vm = buildStartVM(state, { now });
  expect(vm.firstMove?.taskId).toBe(state.calendarBlocks[0].task_id);
  expect(vm.blocks[0].state).toBe("past");
});
it("offers the unstarted 09:00 task at 14:00 even outside the rail", () => {
  const state = schedule(true);
  const now = new Date();
  now.setHours(14, 0, 0, 0);
  const id = state.tasks[0].id;
  expect(buildStartVM(state, { now }).firstMove?.taskId).toBe(id);
  const start = new Date(now);
  start.setHours(6);
  state.calendarBlocks[0].start_at = start.toISOString();
  state.calendarBlocks[0].end_at = new Date(+start + 3600000).toISOString();
  expect(buildStartVM(state, { now }).firstMove?.taskId).toBe(id);
});

it("allows putting off or dropping an expired placement on the same day", () => {
  const state = schedule(true);
  const now = new Date();
  now.setHours(14, 0, 0, 0);
  const task = state.tasks[0];
  const rows = selectNeedsDecision(state, task.area_id, now);
  expect(rows.map((row) => row.task.id)).toEqual([task.id]);
  expect(deferTask(state, rows[0].task.id).tasks[0].status).toBe("backlog");
  expect(dropTask(state, rows[0].task.id).tasks[0].status).toBe("dropped");
});

it("Skip excludes only the missed block, not another unstarted task", () => {
  let state = schedule();
  const id = state.calendarBlocks[0].task_id!;
  state = markCurrentSession(startExecutionSession(state, id), "skipped");
  const now = new Date();
  now.setHours(15, 0, 0, 0);
  const vm = buildStartVM(state, { now });
  expect(vm.firstMove?.taskId).toBe(state.calendarBlocks[1].task_id);
  expect(vm.blocks[1].state).toBe("past");
  expect(vm.focusItems.map((item) => item.taskId)).not.toContain(id);
});
