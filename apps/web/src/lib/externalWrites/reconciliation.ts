import type { ExternalWriteEvent } from "@lifeos/schemas";
import { ExternalWriteEventSchema } from "@lifeos/schemas";
import { getGoogleCalendarStoredConnectionForAccessToken } from "@/lib/googleCalendar/server";
import {
  getGoogleCalendarEventForConnection,
  isSameCalendarInstant,
  matchesApprovedGoogleEvent,
} from "@/lib/googleCalendar/events";
import {
  getTimeBlockProposalForAccessToken,
  recordGoogleCalendarPlacementForAccessToken,
} from "@/lib/planning/server";
import {
  requireSupabaseServiceRoleClient,
  requireSupabaseServerUser,
} from "@/lib/supabase/server";
import {
  EXTERNAL_WRITE_FAILURE_INCIDENT_THRESHOLD,
  EXTERNAL_WRITE_FAILURE_INCIDENT_WINDOW_MS,
  updateExternalWriteEventResultForAccessToken,
} from "./server";

export const EXTERNAL_WRITE_RECONCILIATION_PENDING_AFTER_MS = 60 * 60 * 1000;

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

function buildDeterministicGoogleEventId(proposalId: string) {
  return `lifeos${proposalId.replace(/-/g, "").toLowerCase()}`;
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
    .lte("created_at", cutoffIso)
    .order("created_at", { ascending: true });

  if (error) throw new Error(getSupabaseMessage(error));

  return parseRows(data).filter(
    (row) =>
      row.provider === "google_calendar" &&
      row.operation === "calendar.events.insert" &&
      row.target_type === "time_block_proposal" &&
      row.target_id,
  );
}

export async function reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
  accessToken: string,
  options: { now?: () => Date } = {},
): Promise<ExternalWriteReconciliationResult> {
  const { user } = await requireSupabaseServerUser(accessToken);
  const cutoffIso = new Date(
    (options.now ?? (() => new Date()))().getTime() -
      EXTERNAL_WRITE_RECONCILIATION_PENDING_AFTER_MS,
  ).toISOString();
  const pendingRows = await readStalePendingExternalWrites(user.id, cutoffIso);
  const result: ExternalWriteReconciliationResult = {
    checked: pendingRows.length,
    failed: 0,
    leftPending: 0,
    succeeded: 0,
  };

  for (const audit of pendingRows) {
    const proposalId = audit.target_id;
    if (!proposalId) continue;

    try {
      const [{ connection }, proposal] = await Promise.all([
        getGoogleCalendarStoredConnectionForAccessToken(accessToken),
        getTimeBlockProposalForAccessToken(accessToken, proposalId),
      ]);

      if (!connection || connection.status !== "connected") {
        result.leftPending += 1;
        continue;
      }

      const expectedEventId = buildDeterministicGoogleEventId(proposalId);
      const remote = await getGoogleCalendarEventForConnection({
        connection,
        eventId: expectedEventId,
        supabaseAccessToken: accessToken,
      });

      // "primary" may now be a different account. A matching private
      // marker proves this insert even if the original claim was lost.
      if (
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
        // Calendar hunt #1: heal with the same one-transaction placement the
        // create-event route uses, so the task is scheduled as well.
        const placement = await recordGoogleCalendarPlacementForAccessToken(
          accessToken,
          proposal.id,
          expectedEventId,
        );
        const healedBlock = placement.block;

        await updateExternalWriteEventResultForAccessToken(
          accessToken,
          audit.id,
          {
            errorMessage: null,
            resultStatus: "succeeded",
            resultSummary: {
              calendar_block_id: healedBlock.id,
              google_event_id_stored: true,
              provider_event_id_present: true,
              reconciled: true,
            },
          },
        );
        result.succeeded += 1;
      } else {
        // A miss releases a stale insert only on the exact calendar that
        // claimed it. A later time still needs a fresh Google absence check.
        const removed = !remote.exists || remote.status === "cancelled";
        const claim = audit.request_summary_json;
        if (
          !removed ||
          !connection.connected_at ||
          !claim ||
          typeof claim !== "object" ||
          Array.isArray(claim) ||
          !("calendar_id" in claim) ||
          !("claim_connection_id" in claim) ||
          !("claim_connected_at" in claim) ||
          claim.calendar_id !== connection.calendar_id ||
          claim.claim_connection_id !== connection.id ||
          !isSameCalendarInstant(
            claim.claim_connected_at,
            connection.connected_at,
          )
        ) {
          result.leftPending += 1;
          continue;
        }
        await updateExternalWriteEventResultForAccessToken(
          accessToken,
          audit.id,
          {
            errorMessage:
              "Google Calendar reconciliation did not find the remote event.",
            resultStatus: "failed",
            resultSummary: {
              google_event_id_stored: false,
              provider_event_id_present: false,
              reconciled: true,
            },
          },
        );
        result.failed += 1;
      }
    } catch {
      result.leftPending += 1;
    }
  }

  return result;
}
