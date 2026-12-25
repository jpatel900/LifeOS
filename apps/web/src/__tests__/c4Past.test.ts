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
import { getWipSlotHolders } from "@/lib/workflow/wip";
import { buildStartVM } from "@/app/components/moments/momentsViewModel/start";
import { pinPlanningDay } from "@/__tests__/helpers/pinPlanningDay";

pinPlanningDay();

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
it("recovers three expired slots in hour order and returns only the skipped task tomorrow", () => {
  let state = createInitialWorkflowState();
  const ids: string[] = [];
  for (const hour of [9, 10, 11]) {
    state = submitCapture(state, {
      rawText: `Prepare the sample notes for meeting ${hour}.`,
      areaId: "area-main-job",
    });
    state = acceptDraft(state, state.taskDrafts[0].id);
    ids.push(state.tasks[0].id);
    state = planTaskAtHour(state, state.tasks[0].id, hour);
  }
  const now = new Date();
  now.setHours(14, 0, 0, 0);
  const next = () => buildStartVM(state, { now }).firstMove?.taskId;
  expect(getWipSlotHolders(state)).toHaveLength(3);
  expect(selectNeedsDecision(state, "area-main-job", now)).toHaveLength(3);
  expect(next()).toBe(ids[0]);
  state = markCurrentSession(startExecutionSession(state, ids[0]), "completed");
  expect(next()).toBe(ids[1]);
  state = markCurrentSession(startExecutionSession(state, ids[1]), "skipped");
  expect(next()).toBe(ids[2]);
  state = deferTask(state, ids[2]);
  expect(next()).toBeUndefined();
  expect(getWipSlotHolders(state).map((holder) => holder.task_id)).toEqual([
    ids[1],
  ]);
  now.setDate(now.getDate() + 1);
  now.setHours(8);
  expect(next()).toBe(ids[1]);
});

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

it("offers a partial again after hours but keeps a skipped Google task off Start", () => {
  for (const outcome of ["partial", "skipped"] as const) {
    const state = schedule(true);
    const block = state.calendarBlocks[0]!;
    if (outcome === "skipped") block.google_event_id = "synthetic";
    const result = markCurrentSession(
      startExecutionSession(state, block.task_id!),
      outcome,
    );
    const now = new Date();
    now.setHours(20, 0, 0, 0);
    expect(
      buildStartVM(result, { now }).firstMove?.taskId === block.task_id,
    ).toBe(outcome === "partial");
  }
});

it("offers the same task at 15:00 after skipping its morning block", () => {
  let state = schedule(true);
  const taskId = state.tasks[0]!.id;
  state = markCurrentSession(startExecutionSession(state, taskId), "skipped");
  state = planTaskAtHour(state, taskId, 15);
  const now = new Date();
  now.setHours(15, 0, 0, 0);
  expect(
    state.calendarBlocks.some(
      (b) =>
        b.task_id === taskId &&
        b.status === "scheduled" &&
        new Date(b.start_at).getHours() === 15,
    ),
  ).toBe(true);
  expect(buildStartVM(state, { now }).firstMove?.taskId).toBe(taskId);
});
