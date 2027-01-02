import {
  type CalendarBlock,
  type ExternalWriteEvent,
  ExternalWriteEventSchema,
  type TimeBlockProposal,
} from "@lifeos/schemas";
import {
  getGoogleCalendarStoredConnectionForAccessToken,
  type GoogleCalendarStoredConnection,
} from "@/lib/googleCalendar/server";
import {
  buildDeterministicGoogleEventId,
  getGoogleCalendarEventForConnection,
  isSameCalendarInstant,
  matchesApprovedGoogleEvent,
} from "@/lib/googleCalendar/events";
import {
  getCalendarBlockForProposalForAccessToken,
  getTimeBlockProposalForAccessToken,
  recordGoogleCalendarPlacementForAccessToken,
} from "@/lib/planning/server";
import {
  requireSupabaseServiceRoleClient,
  requireSupabaseServerUser,
} from "@/lib/supabase/server";
import {
  isClosedLocalBlock,
  isEligibleProposalStatus,
} from "@/lib/planning/calendarTask";
import { EXTERNAL_WRITE_RECONCILIATION_PENDING_AFTER_MS } from "@/lib/externalWrites/calendarApproval";
import { updateExternalWriteEventResultForAccessToken } from "./server";

export { EXTERNAL_WRITE_RECONCILIATION_PENDING_AFTER_MS };

const externalWriteEventColumns =
  "id,user_id,area_id,provider,operation,target_type,target_id,request_summary_json,result_summary_json,result_status,error_message,created_at";

export interface ExternalWriteReconciliationResult {
  checked: number;
  failed: number;
  leftPending: number;
  succeeded: number;
}

function getSupabaseMessage(error: unknown) {
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }

  return "Supabase request failed.";
}

function parseRows(data: unknown): ExternalWriteEvent[] {
  return ExternalWriteEventSchema.array().parse(data ?? []);
}

function isOriginalCalendar(
  audit: ExternalWriteEvent,
  connection: GoogleCalendarStoredConnection,
) {
  const claim = audit.request_summary_json;
  return (
    claim !== null &&
    typeof claim === "object" &&
    !Array.isArray(claim) &&
    "calendar_id" in claim &&
    "claim_connection_id" in claim &&
    "claim_connected_at" in claim &&
    claim.calendar_id === connection.calendar_id &&
    claim.claim_connection_id === connection.id &&
    isSameCalendarInstant(claim.claim_connected_at, connection.connected_at) &&
    isSameCalendarInstant(
      connection.credential_verified_at,
      connection.connected_at,
    )
  );
}

async function readProposalEvent(accessToken: string, proposalId: string) {
  const [{ connection }, proposal] = await Promise.all([
    getGoogleCalendarStoredConnectionForAccessToken(accessToken),
    getTimeBlockProposalForAccessToken(accessToken, proposalId, {
      allowMissing: true,
    }),
  ]);
  if (!connection || connection.status !== "connected") return null;
  const expectedEventId = buildDeterministicGoogleEventId(proposalId);
  const remote = await getGoogleCalendarEventForConnection({
    connection,
    eventId: expectedEventId,
    supabaseAccessToken: accessToken,
  });
  return { connection, proposal, expectedEventId, remote };
}

async function releaseReason(
  accessToken: string,
  audit: ExternalWriteEvent,
  observation: NonNullable<Awaited<ReturnType<typeof readProposalEvent>>>,
  now: number,
) {
  const { connection, proposal, expectedEventId, remote } = observation;
  if (!isOriginalCalendar(audit, connection)) return null;
  if (!proposal) {
    // A deleted proposal can no longer be retried. Only a durable claim
    // identifies its original task. A query error never reaches this branch.
    const claim = audit.request_summary_json;
    if (
      !claim ||
      typeof claim !== "object" ||
      !("proposal_id" in claim) ||
      claim.proposal_id !== audit.target_id ||
      !("claim_task_id" in claim) ||
      typeof claim.claim_task_id !== "string"
    )
      return null;
  }
  // Like recovery-only reads, distinguish a 410 or the exact tombstone
  // from a 404. A moved, unknown or unrelated live event always blocks.
  if (remote.exists) {
    return remote.status === "cancelled" &&
      remote.googleEventId === expectedEventId
      ? "cancelled"
      : null;
  }
  if (remote.notFound === false) return "cancelled";
  if (
    !proposal ||
    !isEligibleProposalStatus(proposal.status) ||
    Date.parse(proposal.proposed_start) <= now
  ) {
    return "not_retryable";
  }
  // The account save can succeed before the audit save fails. The route
  // refuses to retry an already linked proposal even if Google now says 404.
  const block = await getCalendarBlockForProposalForAccessToken(
    accessToken,
    proposal.id,
  );
  return block?.google_event_id === expectedEventId || isClosedLocalBlock(block)
    ? "not_retryable"
    : null;
}

function matchesPlacement(
  block: CalendarBlock,
  proposal: TimeBlockProposal,
  eventId: string,
) {
  if (
    block.user_id !== proposal.user_id ||
    block.area_id !== proposal.area_id ||
    block.proposal_id !== proposal.id ||
    block.task_id !== proposal.task_id ||
    !isSameCalendarInstant(block.start_at, proposal.proposed_start) ||
    !isSameCalendarInstant(block.end_at, proposal.proposed_end) ||
    block.status === "cancelled"
  ) {
    return false;
  }
  if (block.google_event_id !== null) return block.google_event_id === eventId;
  return block.status === "scheduled" || block.status === "running";
}

/** Null means the account refused because the task or its time has closed. */
async function placeUnlessClosed(
  accessToken: string,
  proposalId: string,
  eventId: string,
) {
  try {
    const placement = await recordGoogleCalendarPlacementForAccessToken(
      accessToken,
      proposalId,
      eventId,
    );
    return placement.block;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "PCA01") {
      return null;
    }
    throw error;
  }
}

async function readStalePendingExternalWrites(
  userId: string,
  cutoffIso: string,
) {
  const client = requireSupabaseServiceRoleClient();
  type PendingQueryChain = {
    eq: (column: string, value: string) => PendingQueryChain;
    lte: (
      column: string,
      value: string,
    ) => {
      order: (
        column: string,
        options: { ascending: boolean },
      ) => Promise<{ data: unknown; error: unknown }>;
    };
  };
  const query = client.from("external_write_events") as unknown as {
    select: (columns: string) => PendingQueryChain;
  };

  const { data, error } = await query
    .select(externalWriteEventColumns)
    .eq("user_id", userId)
    .eq("result_status", "pending")
    .eq("provider", "google_calendar")
    .eq("operation", "calendar.events.insert")
    .eq("target_type", "time_block_proposal")
    .lte("created_at", cutoffIso)
    .order("created_at", { ascending: true });

  if (error) throw new Error(getSupabaseMessage(error));

  return parseRows(data).filter((row) => row.target_id);
}

export async function reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
  accessToken: string,
  options: { now?: () => Date } = {},
): Promise<ExternalWriteReconciliationResult> {
  const { user } = await requireSupabaseServerUser(accessToken);
  const now = options.now ? options.now().getTime() : Date.now();
  const cutoffIso = new Date(
    now - EXTERNAL_WRITE_RECONCILIATION_PENDING_AFTER_MS,
  ).toISOString();
  const pendingRows = await readStalePendingExternalWrites(user.id, cutoffIso);
  const result: ExternalWriteReconciliationResult = {
    checked: pendingRows.length,
    failed: 0,
    leftPending: 0,
    succeeded: 0,
  };

  // Retries use the same Google ID. Share one read within this poll only.
  // Each audit still has its own interval, origin and result transition.
  const reads = new Map<string, ReturnType<typeof readProposalEvent>>();
  for (const audit of pendingRows) {
    const proposalId = audit.target_id;
    if (!proposalId) continue;

    try {
      let read = reads.get(proposalId);
      if (!read) {
        read = readProposalEvent(accessToken, proposalId);
        reads.set(proposalId, read);
      }
      const observation = await read;
      if (!observation) {
        result.leftPending += 1;
        continue;
      }
      const { proposal, expectedEventId, remote } = observation;

      // "primary" may now be a different account. A matching private
      // marker proves this insert even if the original claim was lost.
      if (
        proposal &&
        remote.exists &&
        remote.status !== "cancelled" &&
        remote.lifeosProposalId === proposal.id
      ) {
        // Legacy rows can lack the original claim entirely. Always check
        // Google's interval against the proposal, and require both endpoints
        // from the audit if it recorded a claim or either endpoint.
        const request = audit.request_summary_json;
        const hasIntervalOrClaim =
          request &&
          typeof request === "object" &&
          ("claim_connection_id" in request ||
            "claim_connected_at" in request ||
            "proposed_start" in request ||
            "proposed_end" in request);
        if (
          (hasIntervalOrClaim &&
            (!("proposed_start" in request) ||
              !("proposed_end" in request) ||
              !isSameCalendarInstant(
                request.proposed_start,
                proposal.proposed_start,
              ) ||
              !isSameCalendarInstant(
                request.proposed_end,
                proposal.proposed_end,
              ))) ||
          remote.googleEventId !== expectedEventId ||
          !matchesApprovedGoogleEvent(
            remote.eventSnapshot,
            proposalId,
            proposal.proposed_start,
            proposal.proposed_end,
          )
        ) {
          result.leftPending += 1;
          continue;
        }
        // An explicit retry may already have saved this placement. Replaying
        // the placement transaction would set its task back to scheduled.
        const block = await getCalendarBlockForProposalForAccessToken(
          accessToken,
          proposal.id,
        );
        const closedBlock = isClosedLocalBlock(block);
        if (
          block &&
          !closedBlock &&
          !matchesPlacement(block, proposal, expectedEventId)
        ) {
          result.leftPending += 1;
          continue;
        }
        // A live event can arrive after the person replaced or rejected
        // the proposal, or finished or unplanned its time. Record Google's
        // success without restoring that time. A later approval can now
        // explain that the old event still exists.
        let linkedBlock = block?.google_event_id ? block : null;
        if (
          !linkedBlock &&
          !closedBlock &&
          isEligibleProposalStatus(proposal.status)
        ) {
          linkedBlock = await placeUnlessClosed(
            accessToken,
            proposal.id,
            expectedEventId,
          );
        }

        const saved = await updateExternalWriteEventResultForAccessToken(
          accessToken,
          audit.id,
          {
            errorMessage: null,
            resultStatus: "succeeded",
            resultSummary: {
              ...(linkedBlock
                ? { calendar_block_id: linkedBlock.id }
                : { follow_up: "proposal_closed" }),
              google_event_id_stored: Boolean(linkedBlock),
              provider_event_id_present: true,
              reconciled: true,
            },
          },
        );
        if (saved.result_status === "succeeded") result.succeeded += 1;
        else result.leftPending += 1;
      } else {
        const reason = await releaseReason(
          accessToken,
          audit,
          observation,
          now,
        );
        if (!reason) {
          result.leftPending += 1;
          continue;
        }
        // This is checkable, never proof that the POST was refused. A new
        // approval must query Google again, then re-claim with exact IDs.
        const saved = await updateExternalWriteEventResultForAccessToken(
          accessToken,
          audit.id,
          {
            errorMessage: "Google Calendar did not show the approved event.",
            resultStatus: "failed",
            resultSummary: {
              // A failed audit save can leave a linked block. The negative
              // Google read tells us nothing about that local link.
              provider_event_id_present: false,
              reconciled: true,
              release_reason: reason,
            },
          },
        );
        if (saved.result_status === "failed") result.failed += 1;
        else result.leftPending += 1;
      }
    } catch {
      result.leftPending += 1;
    }
  }

  return result;
}
