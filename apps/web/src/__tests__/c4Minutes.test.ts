import { it, expect } from "vitest";
import {
  createInitialWorkflowState,
  submitCapture,
  acceptDraft,
  planTaskAtHour,
  startExecutionSession,
} from "@/lib/workflow";
import { buildStartVM } from "@/app/components/moments/momentsViewModel/start";
function accepted() {
  const state = submitCapture(createInitialWorkflowState(), {
    rawText: "Review one draft",
    areaId: "area-main-job",
  });
  return acceptDraft(state, state.taskDrafts[0].id);
}
for (const [high, low, saved, minutes] of [
  [60, 30, 15, 60],
  [null, 30, 15, 30],
  [null, null, 60, 60],
  [null, null, undefined, 45],
] as const) {
  it(`Start uses high ${high}, low ${low}, saved ${saved} in that order`, () => {
    const state = accepted();
    state.tasks[0].estimated_minutes_high = high;
    state.tasks[0].estimated_minutes_low = low;
    const options = { now: new Date(), sessionMinutes: saved };
    const start = buildStartVM(state, options);
    expect(start.firstMove?.estMinutes).toBe(minutes);
    expect(start.focusItems[0].estMinutes).toBe(minutes);
  });
}
it("drafted block and Plan both use the same high estimate", () => {
  const state = accepted();
  const proposal = state.timeBlockProposals[0];
  const block = planTaskAtHour(state, state.tasks[0].id, 10).calendarBlocks[0];
  expect(
    (Date.parse(proposal.proposed_end) - Date.parse(proposal.proposed_start)) /
      60000,
  ).toBe(60);
  expect((Date.parse(block.end_at) - Date.parse(block.start_at)) / 60000).toBe(
    60,
  );
});
it("planned minutes use the low estimate when the high one is absent", () => {
  const state = accepted();
  state.tasks[0].estimated_minutes_high = null;
  expect(
    startExecutionSession(state, state.tasks[0].id).executionSessions[0]
      .planned_minutes,
  ).toBe(30);
});
