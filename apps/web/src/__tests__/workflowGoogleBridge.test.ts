import { describe, expect, it } from "vitest";
import {
  acceptProposal,
  applyGoogleCalendarCancelResult,
  applyGoogleCalendarWriteResult,
  rejectProposal,
  unplanTask,
  updateProposal,
} from "@/lib/workflow";
import {
  deviceCalendarTaskRefusal,
  isBlockOfProposal,
} from "@/lib/planning/calendarTask";
import { workflowReducer } from "@/lib/workflowContext/reducerCore";
import { trackSnapshotChanges } from "@/lib/workflowContext/snapshotOwnership";
import {
  acceptLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "./helpers/workflowReachability";

const GOOGLE_EVENT_ID = `lifeos${"a1b2c3d4".repeat(4)}`;

function stateWithOpenProposal() {
  return acceptLatestDraft(
    captureWorkflow(workflowSeed(), "Prepare sponsor recap for Friday"),
  );
}

describe("applyGoogleCalendarWriteResult", () => {
  it.each(["done", "dropped", "archived"] as const)(
    "does not reopen or place a task now marked %s on a late reply",
    (status) => {
      const state = stateWithOpenProposal();
      const proposal = state.timeBlockProposals[0]!;
      state.tasks.find((task) => task.id === proposal.task_id)!.status = status;

      expect(
        applyGoogleCalendarWriteResult(state, proposal.id, GOOGLE_EVENT_ID),
      ).toBe(state);
    },
  );

  // What a partial session leaves: a closed block and a "scheduled" task.
  function stateAfterPartialSession() {
    const placed = stateWithOpenProposal();
    const first = placed.timeBlockProposals[0]!;
    const worked = acceptProposal(placed, first.id);
    worked.calendarBlocks[0]!.status = "missed";
    const again = { ...first, id: "proposal-again" };
    worked.timeBlockProposals.unshift(again);
    return { state: worked, old: worked.calendarBlocks[0]!, again };
  }

  it("places the new time after a session that ended unfinished", () => {
    const { state, again } = stateAfterPartialSession();
    const next = applyGoogleCalendarWriteResult(
      state,
      again.id,
      GOOGLE_EVENT_ID,
    );
    expect(next.calendarBlocks[0]).toMatchObject({
      proposal_id: again.id,
      google_event_id: GOOGLE_EVENT_ID,
    });
  });

  it.each(["its own id", "the id from before the refresh"])(
    "does not add a second time when an unsent block names the task by %s",
    (name) => {
      const { state, old, again } = stateAfterPartialSession();
      old.status = "scheduled";
      if (name === "the id from before the refresh") {
        state.accountIdByLocalId.tasks[old.task_id!] = "account-task";
        state.tasks[0]!.id = "account-task";
        again.task_id = "account-task";
      }
      expect(
        applyGoogleCalendarWriteResult(state, again.id, GOOGLE_EVENT_ID),
      ).toBe(state);
    },
  );

  it("knows an unsent block after a refresh gave only its proposal an account id", () => {
    const accountTask = "550e8400-e29b-41d4-a716-446655440301";
    const accountProposal = "550e8400-e29b-41d4-a716-446655440201";
    const initial = stateWithOpenProposal();
    const proposal = initial.timeBlockProposals[0]!;
    const task = initial.tasks.find((item) => item.id === proposal.task_id)!;
    const placed = trackSnapshotChanges(
      initial,
      acceptProposal(initial, proposal.id),
    );
    const block = placed.calendarBlocks[0]!;
    // The account has the task and the proposal. The placement still waits.
    const read = workflowReducer(placed, {
      type: "syncPersistedWorkflow",
      payload: {
        captures: [],
        tasks: [{ ...task, id: accountTask }],
        proposals: [{ ...proposal, id: accountProposal, task_id: accountTask }],
        blocks: [],
        sessions: [],
        reviewLog: [],
        idAliases: {
          captures: new Map(),
          tasks: new Map([[task.id, accountTask]]),
          proposals: new Map([[proposal.id, accountProposal]]),
          blocks: new Map(),
          sessions: new Map(),
        },
      },
    });
    expect(read.calendarBlocks).toEqual([
      expect.objectContaining({ id: block.id, proposal_id: proposal.id }),
    ]);
    const row = read.timeBlockProposals.find(
      (item) => item.id === accountProposal,
    )!;
    expect(
      deviceCalendarTaskRefusal(
        read,
        read.tasks.find((item) => item.id === accountTask),
        row,
      ),
    ).toBeNull();

    const next = applyGoogleCalendarWriteResult(read, row.id, GOOGLE_EVENT_ID);
    expect(next.calendarBlocks).toEqual([
      expect.objectContaining({
        id: block.id,
        google_event_id: GOOGLE_EVENT_ID,
      }),
    ]);
  });

  it("never takes a block of one task for a proposal of another", () => {
    const one = stateWithOpenProposal();
    const two = acceptLatestDraft(captureWorkflow(one, "Call the dentist"));
    expect(two.timeBlockProposals).toHaveLength(2);
    const placed = two.timeBlockProposals.reduce(
      (state, { id }) => acceptProposal(state, id),
      two,
    );
    // Only the first proposal has its account id. Both blocks are unsent.
    const [first, second] = placed.timeBlockProposals;
    const oldId = first!.id;
    first!.id = "550e8400-e29b-41d4-a716-446655440201";
    placed.accountIdByLocalId.proposals[oldId] = first!.id;
    expect(placed.calendarBlocks).toHaveLength(2);
    for (const block of placed.calendarBlocks) {
      const owner = block.task_id === first!.task_id ? first! : second!;
      const other = owner === first ? second! : first!;
      expect(isBlockOfProposal(placed, block, owner.id)).toBe(true);
      expect(isBlockOfProposal(placed, block, other.id)).toBe(false);
    }
  });

  it("places the new time after the older event was deleted in Google", () => {
    // The server has closed the old block. This device has not read that yet.
    const { state, old, again } = stateAfterPartialSession();
    old.status = "scheduled";
    old.google_event_id = `lifeos${"0".repeat(32)}`;
    const next = applyGoogleCalendarWriteResult(
      state,
      again.id,
      GOOGLE_EVENT_ID,
    );
    expect(next.calendarBlocks[0]).toMatchObject({
      proposal_id: again.id,
      google_event_id: GOOGLE_EVENT_ID,
    });
  });

  it("does not create a block for a task deleted while waiting", () => {
    const state = stateWithOpenProposal();
    const proposal = state.timeBlockProposals[0]!;
    state.tasks = state.tasks.filter((task) => task.id !== proposal.task_id);
    expect(
      applyGoogleCalendarWriteResult(state, proposal.id, GOOGLE_EVENT_ID),
    ).toBe(state);
  });

  it("attaches to a running rail block exactly once, even with two replies", () => {
    const initial = stateWithOpenProposal();
    const id = initial.timeBlockProposals[0]!.id;
    const state = acceptProposal(initial, id);
    const local = state.calendarBlocks.find((item) => item.proposal_id === id)!;
    local.status = "running";
    const next = applyGoogleCalendarWriteResult(state, id, GOOGLE_EVENT_ID);

    expect(
      next.calendarBlocks.filter((item) => item.proposal_id === id),
    ).toEqual([
      expect.objectContaining({
        id: local.id,
        status: "running",
        google_event_id: GOOGLE_EVENT_ID,
      }),
    ]);
    expect(applyGoogleCalendarWriteResult(next, id, GOOGLE_EVENT_ID)).toBe(
      next,
    );
    expect(applyGoogleCalendarWriteResult(next, id, "different-event")).toBe(
      next,
    );
  });

  it.each(["done", "dropped", "archived"] as const)(
    "ignores a late rail reply after the task becomes %s",
    (status) => {
      const initial = stateWithOpenProposal();
      const proposal = initial.timeBlockProposals[0]!;
      const state = acceptProposal(initial, proposal.id);
      state.tasks.find((item) => item.id === proposal.task_id)!.status = status;
      expect(
        applyGoogleCalendarWriteResult(state, proposal.id, GOOGLE_EVENT_ID),
      ).toBe(state);
    },
  );

  it.each([
    "block only",
    "block and proposal",
    "another proposal",
    "cancelled",
  ])("ignores a late reply after a rail change (%s)", (change) => {
    const initial = stateWithOpenProposal();
    const id = initial.timeBlockProposals[0]!.id;
    const state = acceptProposal(initial, id);
    const proposal = state.timeBlockProposals.find((item) => item.id === id)!;
    const approved = { ...proposal };
    const local = state.calendarBlocks.find((item) => item.proposal_id === id)!;
    if (change === "cancelled") local.status = "cancelled";
    else if (change === "another proposal") local.proposal_id = "another";
    else {
      local.end_at = new Date(Date.parse(local.end_at) + 60000).toISOString();
      if (change === "block and proposal") proposal.proposed_end = local.end_at;
    }
    expect(
      applyGoogleCalendarWriteResult(state, id, GOOGLE_EVENT_ID, approved),
    ).toBe(state);
  });

  it("accepts the proposal and creates a scheduled block carrying the Google event id", () => {
    const state = stateWithOpenProposal();
    const proposal = state.timeBlockProposals[0];

    const next = applyGoogleCalendarWriteResult(
      state,
      proposal.id,
      GOOGLE_EVENT_ID,
    );

    const nextProposal = next.timeBlockProposals.find(
      (item) => item.id === proposal.id,
    );
    const block = next.calendarBlocks.find(
      (item) => item.proposal_id === proposal.id,
    );
    const task = next.tasks.find((item) => item.id === proposal.task_id);

    expect(nextProposal?.status).toBe("accepted");
    expect(block?.google_event_id).toBe(GOOGLE_EVENT_ID);
    expect(block?.status).toBe("scheduled");
    expect(task?.status).toBe("scheduled");
  });

  it("attaches the Google event id to the existing block when the proposal was accepted locally first", () => {
    let state = stateWithOpenProposal();
    const proposal = state.timeBlockProposals[0];
    state = acceptProposal(state, proposal.id);
    const localBlock = state.calendarBlocks.find(
      (item) => item.proposal_id === proposal.id,
    );
    expect(localBlock?.google_event_id).toBeNull();

    const next = applyGoogleCalendarWriteResult(
      state,
      proposal.id,
      GOOGLE_EVENT_ID,
    );

    const blocks = next.calendarBlocks.filter(
      (item) => item.proposal_id === proposal.id,
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0].id).toBe(localBlock?.id);
    expect(blocks[0].google_event_id).toBe(GOOGLE_EVENT_ID);
  });

  it("keeps an unplanned block off the rail when a successful answer reaches the tab late", () => {
    const state = stateWithOpenProposal();
    const proposal = state.timeBlockProposals[0];
    const placed = acceptProposal(state, proposal.id);
    const block = placed.calendarBlocks.find(
      (item) => item.proposal_id === proposal.id,
    )!;
    const current = unplanTask(placed, block.id);
    expect(
      current.calendarBlocks.find((item) => item.id === block.id)?.status,
    ).toBe("cancelled");
    expect(
      applyGoogleCalendarWriteResult(current, proposal.id, GOOGLE_EVENT_ID),
    ).toBe(current);
  });

  it("does not apply an earlier answer to a newly edited time", () => {
    const state = stateWithOpenProposal();
    const proposal = state.timeBlockProposals[0];
    const edited = updateProposal(state, proposal.id, {
      proposed_start: "2099-01-01T10:00:00Z",
      proposed_end: "2099-01-01T11:00:00Z",
      rationale: "A later time",
    });
    expect(edited.timeBlockProposals[0].status).toBe("edited");
    expect(
      applyGoogleCalendarWriteResult(
        edited,
        proposal.id,
        GOOGLE_EVENT_ID,
        proposal,
      ),
    ).toBe(edited);
  });

  it("treats a repeat answer as a receipt, even after the block was cancelled", () => {
    const state = stateWithOpenProposal();
    const proposal = state.timeBlockProposals[0];
    const placed = applyGoogleCalendarWriteResult(
      state,
      proposal.id,
      GOOGLE_EVENT_ID,
    );
    expect(
      applyGoogleCalendarWriteResult(placed, proposal.id, GOOGLE_EVENT_ID),
    ).toBe(placed);
    const cancelled = applyGoogleCalendarCancelResult(
      placed,
      placed.calendarBlocks[0].id,
    );
    expect(
      applyGoogleCalendarWriteResult(cancelled, proposal.id, GOOGLE_EVENT_ID),
    ).toBe(cancelled);
  });

  it("leaves state unchanged for rejected or unknown proposals", () => {
    let state = stateWithOpenProposal();
    const proposal = state.timeBlockProposals[0];
    state = rejectProposal(state, proposal.id);

    expect(
      applyGoogleCalendarWriteResult(state, proposal.id, GOOGLE_EVENT_ID),
    ).toBe(state);
    expect(
      applyGoogleCalendarWriteResult(
        state,
        "proposal-missing",
        GOOGLE_EVENT_ID,
      ),
    ).toBe(state);
  });
});

describe("applyGoogleCalendarCancelResult", () => {
  it("cancels the block and releases the task back to the plannable pool", () => {
    let state = stateWithOpenProposal();
    const proposal = state.timeBlockProposals[0];
    state = applyGoogleCalendarWriteResult(state, proposal.id, GOOGLE_EVENT_ID);
    const block = state.calendarBlocks.find(
      (item) => item.proposal_id === proposal.id,
    );

    const next = applyGoogleCalendarCancelResult(state, block!.id);

    const nextBlock = next.calendarBlocks.find((item) => item.id === block!.id);
    const task = next.tasks.find((item) => item.id === proposal.task_id);
    expect(nextBlock?.status).toBe("cancelled");
    expect(task?.status).toBe("active");
  });

  it("leaves state unchanged for blocks without a Google event id", () => {
    let state = stateWithOpenProposal();
    const proposal = state.timeBlockProposals[0];
    state = acceptProposal(state, proposal.id);
    const localBlock = state.calendarBlocks.find(
      (item) => item.proposal_id === proposal.id,
    );

    expect(applyGoogleCalendarCancelResult(state, localBlock!.id)).toBe(state);
  });

  it("leaves state unchanged when the block is already cancelled", () => {
    let state = stateWithOpenProposal();
    const proposal = state.timeBlockProposals[0];
    state = applyGoogleCalendarWriteResult(state, proposal.id, GOOGLE_EVENT_ID);
    const block = state.calendarBlocks.find(
      (item) => item.proposal_id === proposal.id,
    );
    state = applyGoogleCalendarCancelResult(state, block!.id);

    expect(applyGoogleCalendarCancelResult(state, block!.id)).toBe(state);
  });
});
