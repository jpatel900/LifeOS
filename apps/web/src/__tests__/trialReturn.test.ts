import { composeTelegramBrief } from "@/lib/brief/telegram";
import { formatClock } from "@/app/components/moments/formatTime";
import { it, expect } from "vitest";
import {
  planTaskAtHour,
  createLocalProposalFromTask,
  startExecutionSession,
} from "@/lib/workflow";
import { selectTasksToPlace } from "@/lib/workflow/planStatus";
import {
  acceptLatestDraft,
  buildWorkflowCockpitViewModel,
  captureWorkflow,
  GOLDEN_AREA_ID as areaId,
  planLatestActiveTask,
  workflowSeed,
} from "./helpers/workflowReachability";
import { buildStartVM } from "@/app/components/moments/momentsViewModel/start";
import {
  buildPlanRail,
  firstOpenHour,
} from "@/app/components/moments/planRail";

it("does not attach a fresh start to yesterday's hour", () => {
  const state = placed();
  const block = state.calendarBlocks[0];
  block.start_at = morning(block.start_at, -1).toISOString();
  block.end_at = new Date(+new Date(block.start_at) + 3600000).toISOString();
  expect(
    startExecutionSession(state, state.tasks[0].id).executionSessions[0]
      .calendar_block_id,
  ).toBeNull();
});
it("can draft a fresh hour for a returned task", () => {
  const state = placed();
  const block = state.calendarBlocks[0];
  block.start_at = morning(block.start_at, -1).toISOString();
  block.end_at = new Date(+new Date(block.start_at) + 3600000).toISOString();
  const next = createLocalProposalFromTask(state, state.tasks[0].id, {
    proposed_start: new Date().toISOString(),
    proposed_end: new Date(Date.now() + 3600000).toISOString(),
    rationale: "Try again today.",
  });
  expect(next.timeBlockProposals[0].status).toBe("proposed");
});
it("does not draft a past hour", () => {
  expect(firstOpenHour([], new Date(2026, 11, 24, 19))).toBeNull();
  expect(firstOpenHour([], new Date(2026, 11, 24, 12, 10))).toBe(12);
});
function placed() {
  const captured = captureWorkflow(workflowSeed(), "Write the trial agenda.");
  const state = planLatestActiveTask(acceptLatestDraft(captured), 10);
  expect(state.tasks[0].status).toBe("scheduled");
  return state;
}
it("includes the returned task in the 11 UTC Telegram brief at 16:30 in India", () => {
  const state = placed();
  const block = state.calendarBlocks[0]!;
  block.start_at = "2026-12-21T04:30:00.000Z";
  block.end_at = "2026-12-21T05:30:00.000Z";
  const now = new Date("2026-12-24T11:00:00.000Z");
  expect(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
    }).format(now),
  ).toBe("16:30");
  const vm = buildStartVM(state, { now });
  const text = composeTelegramBrief({
    greeting: vm.greeting,
    daySynthesis: vm.daySynthesis,
    firstMoveTitle: vm.firstMove?.title ?? null,
    todayBlocks: vm.blocks.map((b) => ({
      title: b.title,
      startLabel: formatClock(b.startAt),
    })),
    waitingOn: vm.waitingOn.map((w) => ({
      title: w.title,
      daysWaiting: w.daysWaiting,
    })),
  });
  expect(vm.blocks).toHaveLength(0);
  expect(text).toContain("First move: " + state.tasks[0]!.title);
});
function morning(start: string, days: number) {
  const now = new Date(start);
  now.setDate(now.getDate() + days);
  now.setHours(9, 0, 0, 0);
  return now;
}
for (const days of [1, 2]) {
  it(`returns an unstarted task to Start after ${days} days without rewriting it`, () => {
    const state = placed();
    const before = JSON.stringify(state);
    const now = morning(state.calendarBlocks[0].start_at, days);
    expect(
      buildStartVM(state, { now, selectedAreaId: areaId }).firstMove?.taskId,
    ).toBe(state.tasks[0].id);
    expect(JSON.stringify(state)).toBe(before);
  });
  it(`returns the task to Plan after ${days} days`, () => {
    const state = placed();
    const now = morning(state.calendarBlocks[0].start_at, days);
    expect(selectTasksToPlace(state, areaId, now)).toEqual(state.tasks);
    expect(
      buildWorkflowCockpitViewModel(state, areaId, true, { now }).counts.plan,
    ).toBe(1);
  });
}
it("keeps yesterday off today's rail", () => {
  const state = placed();
  const now = morning(state.calendarBlocks[0].start_at, 1);
  expect(
    buildWorkflowCockpitViewModel(state, areaId, true, { now }).planned,
  ).toHaveLength(0);
});
it("does not bring back a task with an additional future block", () => {
  const state = placed();
  const block = state.calendarBlocks[0];
  const now = morning(block.start_at, 1);
  const future = morning(block.start_at, 2);
  state.calendarBlocks.push({
    ...block,
    id: "later",
    start_at: future.toISOString(),
    end_at: new Date(+future + 3600000).toISOString(),
  });
  expect(selectTasksToPlace(state, areaId, now)).toEqual([]);
  expect(buildStartVM(state, { now }).firstMove).toBeNull();
  expect(
    buildWorkflowCockpitViewModel(state, areaId, true, { now }).planned,
  ).toHaveLength(0);
});
it("allows explicit re-placement without destroying yesterday's record", () => {
  const state = placed();
  const block = state.calendarBlocks[0];
  block.start_at = morning(block.start_at, -1).toISOString();
  block.end_at = new Date(+new Date(block.start_at) + 3600000).toISOString();
  const again = planTaskAtHour(state, state.tasks[0].id, 11);
  expect(again.calendarBlocks).toHaveLength(2);
  expect(again.calendarBlocks).toContainEqual(block);
  expect(planTaskAtHour(again, state.tasks[0].id, 12)).toBe(again);
});
it("does not offer ended hours", () => {
  const state = placed();
  const now = new Date(2026, 11, 24, 19);
  const input = {
    placements: [],
    proposalHours: [],
    taskToPlace: state.tasks[0],
    candidateCount: 1,
    now,
  };
  expect(
    buildPlanRail(input).filter((row) => row.action.kind === "place"),
  ).toHaveLength(0);
});
