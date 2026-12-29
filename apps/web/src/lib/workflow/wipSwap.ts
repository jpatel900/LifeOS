import {
  hasLaunchSequenceStep,
  WIP_ENFORCEMENT_LIMIT,
  nowIso,
  type WorkflowState,
} from "./shared";
import { acceptDraft, promoteBacklogTask } from "./triage";
import { acceptProposal } from "./planning";
import { startExecutionSession } from "./execution";
import { getWipSlotHolders } from "./wip";

// A refusal is a snapshot of an attempted action. Never offer it after
// the person has decided that draft, changed holders or freed a place.
export function waitingSwap(state: WorkflowState) {
  const refusal = state.wipRefusal;
  // Old snapshots are intentionally readable even if this optional notice
  // is incomplete. Never let a damaged notice hide the rest of the day.
  if (
    !refusal ||
    !Array.isArray(refusal.slot_holders) ||
    refusal.slot_holders.length !== WIP_ENFORCEMENT_LIMIT ||
    !["triage_accept_to_today", "plan_scheduling", "execute_start"].includes(
      refusal.activation_path,
    )
  )
    return null;
  const holders = getWipSlotHolders(state);
  if (
    holders.length < WIP_ENFORCEMENT_LIMIT ||
    !holders.every((h) =>
      refusal.slot_holders.some(
        (old) =>
          old?.task_id === h.task_id &&
          old.title === h.title &&
          old.status === h.status &&
          old.block_id === h.block_id,
      ),
    )
  )
    return null;
  const id = refusal.refused_task_id;
  if (holders.some((h) => h.task_id === id)) return null;
  const task = state.tasks.find((t) => t.id === id);
  if (refusal.activation_path === "triage_accept_to_today") {
    const item =
      task?.status === "backlog"
        ? task
        : state.taskDrafts.find((d) => d.id === id && d.status === "pending");
    return item &&
      item.title === refusal.refused_task_title &&
      hasLaunchSequenceStep(item.first_tiny_step)
      ? refusal
      : null;
  }
  if (
    !task ||
    task.title !== refusal.refused_task_title ||
    !["backlog", "active", "scheduled"].includes(task.status)
  )
    return null;
  return refusal;
}

function planFirstProposalForTask(
  state: WorkflowState,
  taskId: string,
): WorkflowState {
  const proposal = state.timeBlockProposals.find(
    (item) =>
      item.task_id === taskId && ["proposed", "edited"].includes(item.status),
  );
  return proposal ? acceptProposal(state, proposal.id) : state;
}

export function swapWipSlot(
  state: WorkflowState,
  slotTaskId: string,
): WorkflowState {
  const refusal = waitingSwap(state);
  if (!refusal?.slot_holders.some((holder) => holder.task_id === slotTaskId)) {
    return state;
  }

  const releasedTask = state.tasks.find((task) => task.id === slotTaskId);
  const releasedAt = nowIso();
  const releasedState: WorkflowState = {
    ...state,
    tasks: state.tasks.map((task) =>
      task.id === slotTaskId
        ? { ...task, status: "backlog", updated_at: releasedAt }
        : task,
    ),
    calendarBlocks: state.calendarBlocks.map((block) =>
      block.task_id === slotTaskId &&
      ["scheduled", "running"].includes(block.status)
        ? { ...block, status: "cancelled", updated_at: releasedAt }
        : block,
    ),
    executionSessions: state.executionSessions.map((session) =>
      session.task_id === slotTaskId && session.status === "running"
        ? { ...session, status: "stopped", outcome: "stopped" }
        : session,
    ),
    wipRefusal: null,
  };

  const admitted =
    refusal.activation_path === "triage_accept_to_today"
      ? state.tasks.some(
          (task) =>
            task.id === refusal.refused_task_id && task.status === "backlog",
        )
        ? promoteBacklogTask(releasedState, refusal.refused_task_id)
        : acceptDraft(releasedState, refusal.refused_task_id)
      : refusal.activation_path === "execute_start"
        ? startExecutionSession(releasedState, refusal.refused_task_id)
        : planFirstProposalForTask(releasedState, refusal.refused_task_id);

  if (admitted === releasedState || admitted.wipRefusal) return state;

  // The proposal may have expired while the person chose a slot. Leave
  // both tasks untouched unless the replacement actually took an hour.
  if (
    refusal.activation_path === "plan_scheduling" &&
    admitted.calendarBlocks.length <= releasedState.calendarBlocks.length
  ) {
    return state;
  }

  return {
    ...admitted,
    wipRefusal: null,
    reviewLog: [
      `WIP swap: released ${releasedTask?.title ?? slotTaskId} for ${refusal.refused_task_title}`,
      ...admitted.reviewLog,
    ],
  };
}
