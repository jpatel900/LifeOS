import { it, expect } from "vitest";
import {
  createInitialWorkflowState,
  submitCapture,
  acceptDraft,
  planTaskAtHour,
  startExecutionSession,
  markCurrentSession,
} from "@/lib/workflow";
import { buildStartVM } from "@/app/components/moments/momentsViewModel/start";

function schedule() {
  let state = createInitialWorkflowState();
  for (const [title, hour] of [
    ["Old appointment", 9],
    ["Next appointment", 15],
  ] as const) {
    state = submitCapture(state, { rawText: title, areaId: "area-main-job" });
    state = acceptDraft(state, state.taskDrafts[0].id);
    state = planTaskAtHour(state, state.tasks[0].id, hour);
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
it("Skip does not immediately suggest the same task again", () => {
  let state = schedule();
  const id = state.calendarBlocks[0].task_id!;
  state = markCurrentSession(startExecutionSession(state, id), "skipped");
  const now = new Date();
  now.setHours(15, 0, 0, 0);
  const vm = buildStartVM(state, { now });
  expect(vm.firstMove).toBeNull();
  expect(vm.blocks[1].state).toBe("past");
  expect(vm.focusItems).toHaveLength(0);
});
