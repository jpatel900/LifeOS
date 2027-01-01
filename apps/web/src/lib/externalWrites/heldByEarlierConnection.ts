import { z } from "zod";
import {
  buildDeterministicGoogleEventId,
  isSameCalendarInstant,
} from "@/lib/googleCalendar/events";
import type { requireSupabaseServiceRoleClient } from "@/lib/supabase/server";

type OwnedRows = {
  eq: (column: string, value: string) => OwnedRows;
  order: (column: string, options: { ascending: boolean }) => OwnedRows;
} & PromiseLike<{ data: unknown; error: unknown }>;

const AttemptsSchema = z.array(
  z.object({
    target_id: z.string().nullable(),
    request_summary_json: z.record(z.string(), z.unknown()),
    result_summary_json: z.record(z.string(), z.unknown()),
    result_status: z.string(),
  }),
);
const ProposalsSchema = z.array(z.object({ id: z.string() }));
const BlocksSchema = z.array(
  z.object({ google_event_id: z.string().nullable(), status: z.string() }),
);

export type EarlierConnectionHold = "finished" | "pending" | false;

/**
 * The claim transaction gives one conflict for two situations: an earlier
 * send is still being checked, or an earlier send used a calendar connection
 * that has since been replaced. Only the first one reliably ends by waiting.
 * "pending": the poller can still find the event if the same account was
 * connected again. "finished": nothing in LifeOS releases the task.
 *
 * This read repeats the rules of `claim_google_calendar_approval` to tell
 * them apart, so the person is not told to wait for nothing. It only chooses
 * words. It never releases an attempt.
 */
export async function readEarlierConnectionHold(
  client: ReturnType<typeof requireSupabaseServiceRoleClient>,
  claim: {
    userId: string;
    proposalId: string;
    taskId: string | null;
    connectionId: string;
    connectedAt: string | null;
    calendarId: string;
  },
): Promise<EarlierConnectionHold> {
  // The service role skips row security. Every read names the owner.
  const readOwned = async (
    table: string,
    columns: string,
    filters: Record<string, string>,
  ) => {
    const query = client.from(table) as unknown as {
      select: (columns: string) => OwnedRows;
    };
    let rows = query.select(columns).eq("user_id", claim.userId);
    for (const [column, value] of Object.entries(filters)) {
      rows = rows.eq(column, value);
    }
    const { data, error } = await rows.order("created_at", {
      ascending: false,
    });
    if (error) throw error;
    return data;
  };

  const earlier = AttemptsSchema.parse(
    await readOwned(
      "external_write_events",
      "target_id,request_summary_json,result_summary_json,result_status",
      {
        provider: "google_calendar",
        operation: "calendar.events.insert",
        target_type: "time_block_proposal",
      },
    ),
  ).filter(({ request_summary_json: request, ...attempt }) => {
    const refused =
      attempt.result_status === "failed" &&
      attempt.result_summary_json.provider_event_created === false;
    const sameConnection =
      request.calendar_id === claim.calendarId &&
      request.claim_connection_id === claim.connectionId &&
      isSameCalendarInstant(request.claim_connected_at, claim.connectedAt);
    return !refused && !sameConnection;
  });
  const isPending = (attempt: { result_status: string }) =>
    attempt.result_status === "pending";
  const own = earlier.filter(({ target_id }) => target_id === claim.proposalId);
  if (own.some((attempt) => !isPending(attempt))) return "finished";
  const ownHold = own.length ? "pending" : false;
  if (own.length === earlier.length || !claim.taskId) return ownHold;

  // Attempts older than the claim transaction do not name their task.
  const proposals = ProposalsSchema.parse(
    await readOwned("time_block_proposals", "id", { task_id: claim.taskId }),
  );
  const siblings = earlier.filter(
    ({ request_summary_json, target_id }) =>
      target_id !== claim.proposalId &&
      ("claim_task_id" in request_summary_json
        ? request_summary_json.claim_task_id === claim.taskId
        : proposals.some(({ id }) => id === target_id)),
  );
  const finished = siblings.filter((attempt) => !isPending(attempt));
  const pendingHold = siblings.some(isPending) ? "pending" : ownHold;
  if (!finished.length) return pendingHold;

  // A finished or missed Google block no longer reserves its task.
  const blocks = BlocksSchema.parse(
    await readOwned("calendar_blocks", "google_event_id,status", {
      task_id: claim.taskId,
    }),
  );
  const closedEvents = blocks
    .filter(({ status }) => status === "completed" || status === "missed")
    .map(({ google_event_id }) => google_event_id);
  return finished.some(
    ({ target_id }) =>
      !target_id ||
      !closedEvents.includes(buildDeterministicGoogleEventId(target_id)),
  )
    ? "finished"
    : pendingHold;
}
