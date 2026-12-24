import { expect, it, vi } from "vitest";
import { pinPlanningDay } from "./helpers/pinPlanningDay";
import { mergePersistedSessions } from "@/lib/workflowContext/reducerCore";
import { selectNeedsDecision } from "@/lib/workflow/reviewStatus";
import {
  workflowSeed,
  captureWorkflow,
  acceptLatestDraft,
  planLatestActiveTask,
} from "./helpers/workflowReachability";

pinPlanningDay();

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

import {
  startExecutionSession,
  markCurrentSession,
} from "@/lib/workflow/execution";
import { carryForwardTask } from "@/lib/workflow/review";
import {
  loadStoredStateFromSession,
  serializeTabSnapshot,
  STORAGE_KEY,
} from "@/lib/workflowContext/reducerCore";
import { sameClockTask } from "@/lib/execute/runningSession";
it("reloads one legacy local task session and finishes its verified account task at the original start", () => {
  const { state, task } = fixture();
  state.executionSessions = [];
  const account = "11111111-1111-4111-8111-111111111111";
  const started = startExecutionSession(state, task.id);
  const original = started.executionSessions[0]!;
  started.accountIdByLocalId.tasks[task.id] = account;
  started.tasks = started.tasks.map((t) =>
    t.id === task.id ? { ...t, id: account } : t,
  );
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(started));
    const restored = loadStoredStateFromSession().state!;
    const resolve = (id: string) =>
      restored.accountIdByLocalId.tasks[id] ?? null;
    expect(sameClockTask(original.task_id, account, resolve)).toBe(true);
    expect(sameClockTask("unknown", "other", resolve)).toBe(false);
    const saved = markCurrentSession(restored, "completed", {
      actualMinutes: 7,
    });
    expect(saved.executionSessions).toHaveLength(1);
    expect(saved.executionSessions[0]).toMatchObject({
      id: original.id,
      created_at: original.created_at,
      actual_minutes: 7,
      outcome: "completed",
    });
    expect(saved.tasks.find((t) => t.id === account)?.status).toBe("done");
  } finally {
    window.sessionStorage.removeItem(STORAGE_KEY);
  }
});
function placedTrial() {
  const { state } = fixture();
  state.executionSessions = [];
  return planLatestActiveTask(state, 9);
}
it("keeps a placed Stuck task in Review", () => {
  const state = placedTrial(),
    task = state.tasks[0]!;
  const stuck = markCurrentSession(
    startExecutionSession(state, task.id),
    "stuck",
  );
  expect(selectNeedsDecision(stuck, task.area_id)[0]?.reason).toBe("stuck");
});
it("refuses a fourth carry or start without removing the block", () => {
  const state = placedTrial(),
    task = state.tasks[0]!;
  state.tasks = [
    ...[1, 2, 3].map((n) => ({
      ...task,
      id: "holder-" + n,
      status: "active" as const,
    })),
    task,
  ];
  const denied = startExecutionSession(state, task.id);
  expect(denied.executionSessions).toHaveLength(0);
  expect(denied.calendarBlocks).toEqual(state.calendarBlocks);
  task.status = "blocked";
  expect(carryForwardTask(state, task.id).wipRefusal?.refused_task_id).toBe(
    task.id,
  );
});
it("requires finishing the first clock before a second start", () => {
  const { state, task } = fixture();
  state.tasks.push({ ...task, id: "other" });
  const first = startExecutionSession(state, task.id);
  expect(startExecutionSession(first, "other")).toBe(first);
  const next = startExecutionSession(
    markCurrentSession(first, "partial", { actualMinutes: 7 }),
    "other",
  );
  const done = markCurrentSession(next, "completed");
  expect(
    done.executionSessions.find((row) => row.task_id === task.id)
      ?.actual_minutes,
  ).toBe(7);
  expect(
    selectNeedsDecision(done, task.area_id).some(
      (row) => row.task.id === task.id,
    ),
  ).toBe(true);
});
it.each(["partial", "skipped"] as const)(
  "loads the whole tab after %s",
  (status) => {
    const state = placedTrial();
    const ended = markCurrentSession(
      startExecutionSession(state, state.tasks[0]!.id),
      status,
    );
    try {
      const wire = serializeTabSnapshot(ended);
      expect(JSON.parse(wire).executionSessions[0]).toMatchObject({
        status: "stopped",
        outcome: status,
      });
      window.sessionStorage.setItem(STORAGE_KEY, wire);
      expect(
        loadStoredStateFromSession().state?.executionSessions[0],
      ).toMatchObject({ status, outcome: status });
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(ended));
      expect(
        loadStoredStateFromSession().state?.executionSessions[0]?.status,
      ).toBe(status);
    } finally {
      window.sessionStorage.removeItem(STORAGE_KEY);
    }
  },
);

import { releaseMissingClock } from "@/lib/workflow/execution";
it("releases a clockless row without inventing a verdict or removing its placement", () => {
  const state = placedTrial();
  const task = state.tasks[0]!;
  const live = startExecutionSession(state, task.id, {
    sessionId: "sample",
    startedAtMs: Date.now(),
  });
  expect(releaseMissingClock(live, "sample", task.id)).toBe(live);
  const released = releaseMissingClock(live);
  expect(released.executionSessions).toEqual([]);
  expect(released.calendarBlocks[0]?.status).toBe("scheduled");
  expect(
    startExecutionSession(released, task.id).executionSessions,
  ).toHaveLength(1);
});
