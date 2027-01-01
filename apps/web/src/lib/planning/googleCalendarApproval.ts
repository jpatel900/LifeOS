import {
  CalendarBlockSchema,
  TaskSchema,
  TimeBlockProposalSchema,
} from "@lifeos/schemas";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { z } from "zod";
import { isSameCalendarInstant } from "@/lib/googleCalendar/events";
import {
  ALREADY_ON_GOOGLE,
  calendarTaskRefusal,
  isApprovalSaved,
} from "./calendarTask";

const blockColumns =
  "id,proposal_id,task_id,status,google_event_id,start_at,end_at";
const blockSchema = CalendarBlockSchema.pick({
  id: true,
  proposal_id: true,
  task_id: true,
  status: true,
  google_event_id: true,
  start_at: true,
  end_at: true,
});

// Read the proposal's own block even if it has closed or lost its task link.
// The second relationship covers all open times for the task in the same read.
const approvalSchema = TimeBlockProposalSchema.pick({
  id: true,
  task_id: true,
  status: true,
  proposed_start: true,
  proposed_end: true,
}).extend({
  proposal_blocks: blockSchema
    .array()
    .max(1)
    .or(blockSchema.nullable())
    .transform((value) => (Array.isArray(value) ? value[0] : value)),
  task: TaskSchema.pick({ id: true, title: true, status: true })
    .extend({
      calendar_blocks: blockSchema.array(),
    })
    .nullable(),
});

/** Carries the database's own code for a plan that closed or changed. */
export class CalendarTaskConflict extends Error {
  readonly code = "PCA01";
}

/**
 * The account already holds this proposal's own event, at its time and still
 * on the plan. Someone who asks again, after a lost answer or in an older tab,
 * has nothing left to approve. Nobody has asked Google about it.
 */
export class CalendarEventAlreadySaved extends CalendarTaskConflict {
  readonly block: z.infer<typeof blockSchema>;

  constructor(block: z.infer<typeof blockSchema>) {
    super(ALREADY_ON_GOOGLE);
    this.block = block;
  }
}

export async function readGoogleCalendarApproval(
  client: SupabaseClient,
  proposalId: string,
  phase: "beforeClaim" | "beforeGoogle" | "beforePlacement",
  since: Date,
) {
  const { data, error } = await client
    .from("time_block_proposals")
    .select(
      `id,task_id,status,proposed_start,proposed_end,
       proposal_blocks:calendar_blocks!calendar_blocks_proposal_fk(${blockColumns}),
       task:tasks!time_block_proposals_task_fk(
         id,title,status,calendar_blocks!calendar_blocks_task_fk(${blockColumns})
       )`,
    )
    .eq("id", proposalId)
    .in("task.calendar_blocks.status", ["scheduled", "running"])
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data)
    throw new CalendarTaskConflict("This proposal is no longer available.");

  const parsed = approvalSchema.safeParse(data);
  if (!parsed.success) throw new Error("Could not check the saved plan.");
  const proposal = parsed.data;
  const task = proposal.task;
  if (!task || task.id !== proposal.task_id)
    throw new CalendarTaskConflict("This task is no longer available.");

  const own = proposal.proposal_blocks;
  const refusal = calendarTaskRefusal(
    task,
    proposal,
    own ? [own, ...task.calendar_blocks] : task.calendar_blocks,
    {
      allowAbsenceCheck: phase === "beforeClaim",
      since,
      sameInstant: isSameCalendarInstant,
    },
  );
  if (
    own &&
    isApprovalSaved(task, proposal, own, proposal.id, isSameCalendarInstant)
  )
    throw new CalendarEventAlreadySaved(own);
  if (refusal) throw new CalendarTaskConflict(refusal);

  return { ...proposal, task, blockId: own?.id };
}
