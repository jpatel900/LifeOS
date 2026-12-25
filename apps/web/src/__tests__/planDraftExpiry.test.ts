import { expect, it, vi } from "vitest";
import {
  acceptProposal,
  createLocalProposalFromTask,
  deferTask,
  swapWipSlot,
  updateProposal,
} from "@/lib/workflow";
import {
  acceptLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "./helpers/workflowReachability";

it("does not release a Today slot when the refused proposal expires before a swap", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-08-03T08:00:00"));
    let state = acceptLatestDraft(
      captureWorkflow(workflowSeed(), "Prepare the report."),
    );
    const task = state.tasks[0].id;
    state = createLocalProposalFromTask(state, task, {
      proposed_start: new Date("2026-08-03T09:00:00").toISOString(),
      proposed_end: new Date("2026-08-03T09:45:00").toISOString(),
      rationale: "Before lunch.",
    });
    const id = state.timeBlockProposals[0].id;
    state = deferTask(state, task);
    for (const name of ["Agenda", "Slides", "Minutes"]) {
      state = acceptLatestDraft(captureWorkflow(state, name));
    }
    const full = acceptProposal(state, id);
    expect(full.wipRefusal?.activation_path).toBe("plan_scheduling");
    const release = full.wipRefusal!.slot_holders[0].task_id;
    expect(swapWipSlot(full, release).calendarBlocks).toHaveLength(1);
    vi.setSystemTime(new Date("2026-08-03T14:00:00"));
    expect(swapWipSlot(full, release)).toBe(full);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["a previous hour", "2026-08-03T13:00:00", "2026-08-03T09:45:00"],
  [
    "yesterday, even before the same hour",
    "2026-08-04T08:00:00",
    "2026-08-03T09:45:00",
  ],
  ["the exact end of this block", "2026-08-03T09:45:00", "2026-08-03T09:45:00"],
  [
    "a long draft starting in a closed hour",
    "2026-08-03T10:00:00",
    "2026-08-03T10:30:00",
  ],
])("keeps the draft pending and the task unplaced for %s", (_, when, end) => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-08-03T08:00:00"));
    const active = acceptLatestDraft(
      captureWorkflow(workflowSeed(), "Check the roster."),
    );
    const draft = createLocalProposalFromTask(active, active.tasks[0].id, {
      proposed_start: new Date("2026-08-03T09:00:00").toISOString(),
      proposed_end: new Date(end).toISOString(),
      rationale: "Drafted this morning.",
    });
    const id = draft.timeBlockProposals[0].id;
    vi.setSystemTime(new Date("2026-08-03T09:30:00"));
    expect(acceptProposal(draft, id).calendarBlocks).toHaveLength(1);
    vi.setSystemTime(new Date(when));
    expect(acceptProposal(draft, id)).toBe(draft);
    expect(draft.calendarBlocks).toHaveLength(0);
    expect(draft.timeBlockProposals[0].status).toBe("proposed");
    expect(draft.tasks[0].status).toBe("active");

    const start = new Date(when);
    start.setHours(15, 0, 0, 0);
    const edited = updateProposal(draft, id, {
      proposed_start: start.toISOString(),
      proposed_end: new Date(+start + 45 * 60000).toISOString(),
      rationale: "Moved to this afternoon.",
    });
    const accepted = acceptProposal(edited, id);
    expect(accepted.calendarBlocks).toHaveLength(1);
    expect(accepted.calendarBlocks[0].start_at).toBe(start.toISOString());
    expect(accepted.timeBlockProposals[0].status).toBe("accepted");
  } finally {
    vi.useRealTimers();
  }
});
