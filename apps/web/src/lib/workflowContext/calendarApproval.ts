// WorkflowContext domain module — Google Calendar approval bridge.
//
// Extracted from lib/WorkflowContext.tsx (issue #590 slice 4, mechanical
// split only — no logic/behavior changes). Binding invariant: no external
// calendar write happens without explicit UI approval — every call here is
// reached only from an explicit `approveProposalGoogleWrite` /
// `cancelGoogleCalendarBlock` context action, never a background effect.
import { listReceipts } from "../durability/deliveryReceipts";
import { accountBlockIdIn, accountProposalIdIn } from "./accountIds";
import type { MutableRefObject } from "react";
import {
  applyGoogleCalendarCancelResult,
  applyGoogleCalendarWriteResult,
  type WorkflowState,
} from "../workflow";
import { createSupabaseBrowserClient } from "../supabase/browser";
import {
  BLOCK_NOT_IN_ACCOUNT_FOR_GOOGLE,
  GOOGLE_CALENDAR_UNAVAILABLE_HERE,
  GOOGLE_CANCEL_UNCONFIRMED,
  GOOGLE_EVENT_UNCONFIRMED,
  PROPOSAL_NOT_IN_ACCOUNT_FOR_GOOGLE,
} from "../statusVocabulary";
import { isLifeOsOwnedGoogleEventIdShape } from "../cockpit/googleCalendarBridge";
import type { MinimalSupabaseClient } from "../data/workflow";
import type { ApplyWorkflowState } from "./applyWorkflowState";
import type {
  GoogleCalendarBridgeResult,
  GoogleCalendarWriteRoutePayload,
} from "./types";

export interface CalendarApprovalDeps {
  stateRef: MutableRefObject<WorkflowState>;
  persistedProposalIdByLocalIdRef: MutableRefObject<Map<string, string>>;
  persistedBlockIdByLocalIdRef: MutableRefObject<Map<string, string>>;
  /**
   * #844 — the ONE record point for "this local row became this account row".
   * Writes the per-mount ref AND the reducer's durable alias map, so the
   * twinship survives a reload.
   */
  recordAccountAlias: (
    family: "blocks",
    localId: string,
    accountId: string,
  ) => void;
  applyWorkflowState: ApplyWorkflowState;
  syncPersistedWorkflowRows: (
    client: MinimalSupabaseClient | null,
  ) => Promise<void>;
  markPersistedLoadFailure: (error: unknown) => void;
}

// Only the server's own words can say what happened. A gateway can answer
// with no JSON, or with an error that is not text.
function readRouteError(payload: GoogleCalendarWriteRoutePayload | null) {
  const error: unknown = payload?.error;
  return typeof error === "string" && error.trim() ? error : null;
}

export function createCalendarApproval(deps: CalendarApprovalDeps) {
  const {
    stateRef,
    persistedProposalIdByLocalIdRef,
    persistedBlockIdByLocalIdRef,
    recordAccountAlias,
    applyWorkflowState,
    syncPersistedWorkflowRows,
    markPersistedLoadFailure,
  } = deps;

  async function getGoogleBridgeAccessToken(): Promise<
    | { ok: true; accessToken: string }
    | { ok: false; result: GoogleCalendarBridgeResult }
  > {
    const client = createSupabaseBrowserClient();

    if (
      !client ||
      !client.auth ||
      typeof client.auth.getSession !== "function"
    ) {
      return {
        ok: false,
        result: {
          outcome: "unavailable",
          message: GOOGLE_CALENDAR_UNAVAILABLE_HERE,
        },
      };
    }

    const { data, error } = await client.auth.getSession();

    if (error || !data.session?.access_token) {
      return {
        ok: false,
        result: {
          outcome: "unavailable",
          message:
            "Sign in before approving Google Calendar changes. Local planning keeps working.",
        },
      };
    }

    // A row is found by what was delivered under its key. Right after a reload
    // this tab may not have read that back yet.
    await listReceipts();
    return { ok: true, accessToken: data.session.access_token };
  }

  async function postGoogleCalendarRoute(
    path: string,
    accessToken: string,
    body: Record<string, unknown>,
    unconfirmedMessage: string,
    recoverOnly = false,
  ): Promise<
    | {
        ok: true;
        response: Response;
        payload: GoogleCalendarWriteRoutePayload | null;
      }
    | { ok: false; result: GoogleCalendarBridgeResult }
  > {
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          ...(recoverOnly ? { "X-LifeOS-Recover-Only": "1" } : {}),
        },
        body: JSON.stringify(body),
      });
      const payload = (await response
        .json()
        .catch(() => null)) as GoogleCalendarWriteRoutePayload | null;
      return { ok: true, response, payload };
    } catch {
      // The request may have left before the connection dropped.
      return {
        ok: false,
        result: { outcome: "failed", message: unconfirmedMessage },
      };
    }
  }

  async function approveProposalGoogleWrite(
    proposalId: string,
    options?: { acknowledgeFirstWriteWarning?: boolean },
  ): Promise<GoogleCalendarBridgeResult> {
    const proposal = stateRef.current.timeBlockProposals.find(
      (item) => item.id === proposalId,
    );
    if (!proposal) {
      return {
        outcome: "failed",
        message: "This proposal is no longer part of the local plan.",
      };
    }

    // The row as it was approved: a refresh can take it, and its key, away.
    const state = stateRef.current;
    const session = await getGoogleBridgeAccessToken();
    if (!session.ok) {
      return session.result;
    }

    const persistedProposalId = accountProposalIdIn(
      state,
      proposalId,
      persistedProposalIdByLocalIdRef.current,
    );
    if (!persistedProposalId) {
      return {
        outcome: "unavailable",
        message: PROPOSAL_NOT_IN_ACCOUNT_FOR_GOOGLE,
      };
    }

    // A receipt permits a read-only provider check, never a new Google event.
    // Keep it only in this tab and only for the exact approved time.
    const receipt = "lifeos.google-retry." + persistedProposalId;
    const approvedTime = JSON.stringify([
      Date.parse(proposal.proposed_start),
      Date.parse(proposal.proposed_end),
    ]);
    let recoverOnly = false;
    try {
      recoverOnly = window.sessionStorage.getItem(receipt) === approvedTime;
    } catch {
      // Without a receipt a past first attempt must remain blocked.
    }
    if (!recoverOnly && !(Date.parse(proposal.proposed_start) > Date.now()))
      return {
        outcome: "failed",
        message: "Choose a future time before adding this to Google Calendar.",
      };
    const sent = await postGoogleCalendarRoute(
      "/api/google-calendar/create-event",
      session.accessToken,
      {
        proposal_id: persistedProposalId,
        approved: true,
        acknowledge_first_write_warning: Boolean(
          options?.acknowledgeFirstWriteWarning,
        ),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        // Calendar hunt #4: the time on screen is the time approved.
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      },
      GOOGLE_EVENT_UNCONFIRMED,
      recoverOnly,
    );
    if (!sent.ok) {
      return sent.result;
    }

    const { response, payload } = sent;
    if (payload?.google_event_created === true) {
      try {
        window.sessionStorage.setItem(receipt, approvedTime);
      } catch {
        return {
          outcome: "failed",
          message:
            "The event is in Google Calendar. LifeOS could not save it or remember the retry. Open the event in Google Calendar to remove it.",
        };
      }
    } else if (
      recoverOnly &&
      response.status === 409 &&
      payload?.google_event_gone === true &&
      Date.parse(proposal.proposed_start) > Date.now()
    ) {
      // Only a later explicit approval can create anything. A delayed answer
      // must not erase a receipt for a different time.
      try {
        if (window.sessionStorage.getItem(receipt) === approvedTime) {
          window.sessionStorage.removeItem(receipt);
        }
      } catch {
        // Keep recovery read-only when the tab store is unavailable.
      }
    } else if (payload?.ok && response.ok) {
      try {
        window.sessionStorage.removeItem(receipt);
      } catch {
        /* optional tab storage */
      }
    }

    if (response.status === 428 && payload?.first_write_warning_required) {
      return {
        outcome: "first-write-warning",
        message:
          payload.error ??
          "Acknowledge the first Google Calendar write warning before creating the first event.",
      };
    }

    if (
      !response.ok ||
      !payload?.ok ||
      typeof payload.google_event_id !== "string"
    ) {
      return {
        outcome: "failed",
        message: readRouteError(payload) ?? GOOGLE_EVENT_UNCONFIRMED,
      };
    }

    const previous = stateRef.current;
    const next = applyGoogleCalendarWriteResult(
      previous,
      proposalId,
      payload.google_event_id,
      proposal,
    );
    const localBlock =
      next.calendarBlocks.find(
        (block) =>
          !previous.calendarBlocks.some((item) => item.id === block.id),
      ) ?? null;
    applyWorkflowState(next);

    if (localBlock && typeof payload.block?.id === "string") {
      recordAccountAlias("blocks", localBlock.id, payload.block.id);
    }

    void syncPersistedWorkflowRows(createSupabaseBrowserClient()).catch(
      (error) => {
        markPersistedLoadFailure(error);
      },
    );

    return {
      outcome: "created",
      message: "Google Calendar event created from your approved proposal.",
    };
  }

  async function cancelGoogleCalendarBlock(
    blockId: string,
  ): Promise<GoogleCalendarBridgeResult> {
    const block = stateRef.current.calendarBlocks.find(
      (item) => item.id === blockId,
    );
    if (!block || !isLifeOsOwnedGoogleEventIdShape(block.google_event_id)) {
      return {
        outcome: "failed",
        message:
          "Only calendar events created by LifeOS can be cancelled from the cockpit.",
      };
    }

    // The row as it was approved: a refresh can take it, and its key, away.
    const state = stateRef.current;
    const session = await getGoogleBridgeAccessToken();
    if (!session.ok) {
      return session.result;
    }

    const persistedBlockId = accountBlockIdIn(
      state,
      blockId,
      persistedBlockIdByLocalIdRef.current,
    );
    if (!persistedBlockId) {
      return {
        outcome: "unavailable",
        message: BLOCK_NOT_IN_ACCOUNT_FOR_GOOGLE,
      };
    }

    const sent = await postGoogleCalendarRoute(
      "/api/google-calendar/cancel-event",
      session.accessToken,
      {
        calendar_block_id: persistedBlockId,
        approved: true,
      },
      GOOGLE_CANCEL_UNCONFIRMED,
    );
    if (!sent.ok) {
      return sent.result;
    }

    const { response, payload } = sent;

    if (!response.ok || !payload?.ok) {
      return {
        outcome: "failed",
        eventNotFound: payload?.event_not_found,
        message: readRouteError(payload) ?? GOOGLE_CANCEL_UNCONFIRMED,
      };
    }

    const next = applyGoogleCalendarCancelResult(stateRef.current, blockId);
    applyWorkflowState(next);

    void syncPersistedWorkflowRows(createSupabaseBrowserClient()).catch(
      (error) => {
        markPersistedLoadFailure(error);
      },
    );

    return {
      outcome: "cancelled",
      eventNotFound: payload.event_not_found,
      message: payload.event_not_found
        ? (payload.message ??
          "LifeOS couldn't find this event on the connected calendar.")
        : payload.event_already_gone
          ? "The Google event was already gone. The local block is now cancelled."
          : "Google Calendar event cancelled.",
    };
  }

  return {
    approveProposalGoogleWrite,
    cancelGoogleCalendarBlock,
  };
}

export type CalendarApprovalOps = ReturnType<typeof createCalendarApproval>;
