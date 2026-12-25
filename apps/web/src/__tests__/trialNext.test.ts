import { it, expect } from "vitest";
import {
  acceptDraft,
  createInitialWorkflowState,
  submitCapture,
  planTaskAtHour,
} from "@/lib/workflow";
import { buildStartVM } from "@/app/components/moments/momentsViewModel/start";
import { pinPlanningDay } from "@/__tests__/helpers/pinPlanningDay";

pinPlanningDay();

function pair() {
  let state = createInitialWorkflowState();
  for (const rawText of ["Prepare agenda.", "Check attendance."]) {
    state = submitCapture(state, { areaId: "area-main-job", rawText });
    state = acceptDraft(state, state.taskDrafts[0].id);
  }
  return state;
}
for (const scheduled of [false, true]) {
  it(`Not this advances the hero and focus head for a ${scheduled ? "scheduled" : "free"} task only this visit`, () => {
    let state = pair();
    if (scheduled) state = planTaskAtHour(state, state.tasks[0].id, 10);
    const now = new Date();
    now.setHours(9, 0, 0, 0);
    const before = JSON.stringify(state);
    const original = buildStartVM(state, { now });
    const first = original.firstMove!.taskId;
    const other = state.tasks.find((t) => t.id !== first)!;
    const options = { now, skippedTaskIds: new Set([first]) };
    const next = buildStartVM(state, options);
    expect(next.firstMove?.taskId).toBe(other.id);
    expect(next.focusItems[0].taskId).toBe(other.id);
    expect(next.blocks).toEqual(original.blocks);
    expect(buildStartVM(state, { now }).firstMove?.taskId).toBe(first);
    expect(JSON.stringify(state)).toBe(before);
  });
}
it("cycles back to the first task after all suggestions were passed over", () => {
  const state = pair();
  const options = {
    now: new Date(),
    skippedTaskIds: new Set(state.tasks.map((task) => task.id)),
  };
  expect(buildStartVM(state, options).firstMove?.taskId).toBe(
    buildStartVM(state, { now: options.now }).firstMove!.taskId,
  );
});

it("returns the hidden task when the other one is finished", () => {
  const state = pair();
  const now = new Date();
  const first = buildStartVM(state, { now }).firstMove!.taskId;
  const other = state.tasks.find((task) => task.id !== first)!;
  other.status = "done";
  const vm = buildStartVM(state, { now, skippedTaskIds: new Set([first]) });
  expect(vm.firstMove?.taskId).toBe(first);
  expect(vm.focusItems[0].taskId).toBe(first);
});
