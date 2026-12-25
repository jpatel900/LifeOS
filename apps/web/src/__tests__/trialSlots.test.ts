import { expect, it } from "vitest";
import { getWipSlotHolders } from "@/lib/workflow";
import { needsPlacement } from "@/lib/workflow/planStatus";
import {
  mergePersistedRows,
  mergePersistedCalendarBlocks,
} from "@/lib/workflowContext/reducerCore";
import {
  acceptLatestDraft,
  captureWorkflow,
  markLatestSession,
  planLatestActiveTask,
  startLatestScheduledTask,
  workflowSeed,
} from "./helpers/workflowReachability";

function yesterday() {
  const state = planLatestActiveTask(
    acceptLatestDraft(
      captureWorkflow(workflowSeed(), "Write the trial agenda."),
    ),
    10,
  );
  const block = state.calendarBlocks[0];
  const old = new Date();
  old.setDate(old.getDate() - 1);
  old.setHours(10, 0, 0, 0);
  block.start_at = old.toISOString();
  block.end_at = new Date(+old + 3600000).toISOString();
  return state;
}

it("frees Today after completing yesterday's returned task without closing its historical block", () => {
  const started = startLatestScheduledTask(yesterday());
  expect(started.executionSessions[0].calendar_block_id).toBeNull();
  expect(getWipSlotHolders(started)).toHaveLength(1);
  const done = markLatestSession(started, "completed");
  expect(done.tasks[0].status).toBe("done");
  expect(done.calendarBlocks[0].status).toBe("scheduled");
  expect(getWipSlotHolders(done)).toEqual([]);
});

it("does not reclaim the slot when the account still has the old block", () => {
  const done = markLatestSession(
    startLatestScheduledTask(yesterday()),
    "completed",
  );
  const task = { ...done.tasks[0], id: "11111111-1111-4111-8111-111111111111" };
  const aliases = new Map([[done.tasks[0].id, task.id]]);
  const block = {
    ...done.calendarBlocks[0],
    id: "22222222-2222-4222-8222-222222222222",
    task_id: task.id,
  };
  const readback = {
    ...done,
    tasks: mergePersistedRows([task], done.tasks, aliases),
    calendarBlocks: mergePersistedCalendarBlocks(
      [block],
      done.calendarBlocks,
      new Map(),
      aliases,
    ),
  };
  expect(readback.tasks).toEqual([task]);
  expect(readback.calendarBlocks).toEqual([block]);
  expect(getWipSlotHolders(readback)).toEqual([]);
});

it("retains an actual running session even if task status changed", () => {
  const running = startLatestScheduledTask(yesterday());
  running.tasks[0].status = "blocked";
  running.calendarBlocks = [];
  expect(getWipSlotHolders(running)).toHaveLength(1);
});

it("does not mistake an account partial without minutes for a live session", () => {
  const state = startLatestScheduledTask(yesterday());
  const task = state.tasks[0];
  const session = state.executionSessions[0];
  session.outcome = "partial";
  session.actual_minutes = null;
  session.status = "running";
  task.status = "active";
  expect(needsPlacement(state, task, new Date())).toBe(true);
  task.status = "done";
  expect(getWipSlotHolders(state)).toEqual([]);
});

it("keeps a paused session live after midnight", () => {
  const state = startLatestScheduledTask(yesterday());
  state.executionSessions[0].status = "paused";
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  expect(needsPlacement(state, state.tasks[0], tomorrow)).toBe(false);
  state.tasks[0].status = "blocked";
  expect(getWipSlotHolders(state)).toHaveLength(1);
});

it("keeps a session that crosses midnight out of To place", () => {
  const running = startLatestScheduledTask(yesterday());
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  expect(needsPlacement(running, running.tasks[0], tomorrow)).toBe(false);
});
