import type { CalendarBlock, Task, TimeBlockProposal } from "@lifeos/schemas";
import {
  OPEN_BLOCK_STATUSES,
  openPlacementSince,
} from "../workflow/planStatus";
import type { WorkflowState } from "../workflow/shared";
import { buildDeterministicGoogleEventId } from "../googleCalendar/eventId";

type ApprovalTime = Pick<
  TimeBlockProposal,
  "id" | "task_id" | "status" | "proposed_start" | "proposed_end"
>;
type ApprovalBlock = Pick<
  CalendarBlock,
  | "proposal_id"
  | "task_id"
  | "status"
  | "google_event_id"
  | "start_at"
  | "end_at"
>;

export const OLDER_GOOGLE_EVENT =
  "This task already has an event on Google Calendar. Press “Cancel Google event” for it, then approve again.";

/** Only for a time that is still on the plan. */
export const ALREADY_ON_GOOGLE =
  "This proposal already has a Google Calendar event.";

export const TIME_CHANGED_MEANWHILE =
  "This time changed while you were approving it. Check it in Plan, then press “Approve Google event” again.";

const TIME_NOT_ON_PLAN =
  "This time is no longer on your plan. Choose a new time in Plan, then press “Approve Google event”.";

export function approvalTimeChanged(
  approved: ApprovalTime,
  current: ApprovalTime,
) {
  return (
    approved.task_id !== current.task_id ||
    Date.parse(approved.proposed_start) !==
      Date.parse(current.proposed_start) ||
    Date.parse(approved.proposed_end) !== Date.parse(current.proposed_end)
  );
}

export function isOpenCalendarBlock(block: Pick<CalendarBlock, "status">) {
  return OPEN_BLOCK_STATUSES.includes(block.status);
}

/** Taking a block off the rail closes the block, not its accepted proposal. */
export function isClosedLocalBlock(
  block: Pick<CalendarBlock, "status" | "google_event_id"> | null,
) {
  return block?.google_event_id === null && !isOpenCalendarBlock(block);
}

export function isEligibleProposalStatus(status: TimeBlockProposal["status"]) {
  return status === "proposed" || status === "edited" || status === "accepted";
}

function closedTaskRefusal(
  task: Pick<Task, "id" | "status"> | null | undefined,
  proposal: ApprovalTime,
) {
  if (!task || task.id !== proposal.task_id)
    return "This task is no longer available.";
  if (task.status === "done")
    return "This task is already finished. To plan more work on it, add a new task.";
  if (task.status === "dropped") return "This task was dropped.";
  if (task.status === "archived") return "This task was archived.";
  if (task.status !== "active" && task.status !== "scheduled")
    return "This task is not on today’s list. If you put it off, press “Move to today” in Plan first.";
  return null;
}

const sameMoment = (a: string, b: string) => Date.parse(a) === Date.parse(b);

/**
 * LifeOS has saved this approval's own event, at this time, and it is still on
 * the plan. It does not say that the event is still in Google Calendar.
 */
export function isApprovalSaved(
  task: Pick<Task, "id" | "status"> | null | undefined,
  proposal: ApprovalTime,
  own: ApprovalBlock,
  accountProposalId: string,
  sameInstant = sameMoment,
) {
  return (
    !closedTaskRefusal(task, proposal) &&
    isOpenCalendarBlock(own) &&
    own.proposal_id === proposal.id &&
    own.task_id === proposal.task_id &&
    sameInstant(own.start_at, proposal.proposed_start) &&
    sameInstant(own.end_at, proposal.proposed_end) &&
    own.google_event_id === buildDeterministicGoogleEventId(accountProposalId)
  );
}

/**
 * A proposal can outlive its task or the decision to give it a time.
 * An earlier send can still be unclear, so no text may say that nothing was
 * sent. The page also shows these beside a button that is switched off.
 */
export function calendarTaskRefusal(
  task: Pick<Task, "id" | "status"> | null | undefined,
  proposal: ApprovalTime,
  blocks: readonly ApprovalBlock[],
  {
    allowAbsenceCheck = false,
    since = openPlacementSince(new Date()),
    sameInstant = sameMoment,
  } = {},
) {
  const closed = closedTaskRefusal(task, proposal);
  if (!task || closed) return closed;

  const own = blocks.find((block) => block.proposal_id === proposal.id);
  // A cancelled or finished block keeps the id of its event.
  if (own && own.google_event_id !== null)
    return isOpenCalendarBlock(own) ? ALREADY_ON_GOOGLE : TIME_NOT_ON_PLAN;
  if (!isEligibleProposalStatus(proposal.status))
    return "This proposal is no longer available.";
  const pending = proposal.status !== "accepted";

  // Plan offers unfinished work again after its day has passed. That old
  // time stays in history. A Google event counts on any day.
  const otherTimes = blocks.filter(
    (block) =>
      block.task_id === task.id &&
      block.proposal_id !== proposal.id &&
      isOpenCalendarBlock(block),
  );
  const isHistory = (block: ApprovalBlock) =>
    block.google_event_id === null &&
    Date.parse(block.start_at) < since.getTime();
  // The task's own "scheduled" proves nothing: it stays after a session that
  // ended unfinished and after "Cancel Google event". Only an open block counts.

  // The person may have deleted the older event in Google. Only the claim can
  // find that out, and it then closes the old block. Until it has asked, an
  // older Google time is no reason to refuse. Afterwards none may remain.
  const blocking = otherTimes.filter(
    (block) =>
      !isHistory(block) && !(allowAbsenceCheck && block.google_event_id),
  );
  if (blocking.length)
    return blocking.every((block) => block.google_event_id)
      ? OLDER_GOOGLE_EVENT
      : "This task already has a time.";

  // Calendar hunt #8: an accepted rail placement gets an event on that
  // exact block. A missing or retired block must never turn into a new one.
  if (!own) return pending ? null : TIME_NOT_ON_PLAN;
  if (!isOpenCalendarBlock(own) || pending || own.task_id !== task.id)
    return TIME_NOT_ON_PLAN;
  if (
    !sameInstant(own.start_at, proposal.proposed_start) ||
    !sameInstant(own.end_at, proposal.proposed_end)
  ) {
    return "This block moved, so check the time before approving again.";
  }
  return null;
}

/**
 * A refresh can bring a proposal under its account id before its block is in
 * the account. That block still names the proposal by its old id.
 */
export function isBlockOfProposal(
  state: Pick<WorkflowState, "accountIdByLocalId">,
  block: Pick<CalendarBlock, "proposal_id">,
  proposalId: string,
) {
  const accountId = (id: string) =>
    state.accountIdByLocalId.proposals[id] ?? id;
  return (
    Boolean(block.proposal_id) &&
    accountId(block.proposal_id!) === accountId(proposalId)
  );
}

type DeviceRows = Pick<WorkflowState, "calendarBlocks" | "accountIdByLocalId">;

/**
 * A refresh gives a task its account id, but a block that was not sent yet
 * still names the task by its old one. Here all rows use one name.
 */
function underOneName(
  state: DeviceRows,
  task: Pick<Task, "id" | "status"> | null | undefined,
  proposal: ApprovalTime,
) {
  const accountTaskId = (id: string) =>
    state.accountIdByLocalId.tasks[id] ?? id;
  return {
    task: task && { ...task, id: accountTaskId(task.id) },
    proposal: {
      ...proposal,
      task_id: proposal.task_id && accountTaskId(proposal.task_id),
    },
    blocks: state.calendarBlocks.map((block) => ({
      ...block,
      proposal_id: isBlockOfProposal(state, block, proposal.id)
        ? proposal.id
        : block.proposal_id,
      task_id: block.task_id && accountTaskId(block.task_id),
    })),
  };
}

/**
 * The same rule on the device.
 * Only the server can ask Google, so an older Google time never refuses here.
 */
export function deviceCalendarTaskRefusal(
  state: DeviceRows,
  task: Pick<Task, "id" | "status"> | null | undefined,
  proposal: ApprovalTime,
) {
  const rows = underOneName(state, task, proposal);
  return calendarTaskRefusal(rows.task, rows.proposal, rows.blocks, {
    allowAbsenceCheck: true,
  });
}

export function isApprovalSavedOnDevice(
  state: DeviceRows,
  task: Pick<Task, "id" | "status"> | null | undefined,
  proposal: ApprovalTime,
  accountProposalId: string,
) {
  const rows = underOneName(state, task, proposal);
  return rows.blocks.some((block) =>
    isApprovalSaved(rows.task, rows.proposal, block, accountProposalId),
  );
}
