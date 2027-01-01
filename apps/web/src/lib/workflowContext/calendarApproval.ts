// WorkflowContext domain module — Google Calendar approval bridge.
//
// Extracted from lib/WorkflowContext.tsx (issue #590 slice 4, mechanical
// split only — no logic/behavior changes). Binding invariant: no external
// calendar write happens without explicit UI approval — every call here is
// reached only from an explicit `approveProposalGoogleWrite` /
// `cancelGoogleCalendarBlock` context action, never a background effect.
import { listReceipts } from "../durability/deliveryReceipts";
import {
  approvalTimeChanged,
  deviceCalendarTaskRefusal,
  isApprovalSavedOnDevice,
  isBlockOfProposal,
  isOpenCalendarBlock,
  TIME_CHANGED_MEANWHILE,
} from "../planning/calendarTask";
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
  GOOGLE_EVENT_ALREADY_SAVED,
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

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What this tab knows about one approval at one time. "retry": the event is on
 * Google and not saved here. "unclear": the answer to a send was lost. Each
 * time has its own entry, so a press at another time erases nothing.
 * A browser can switch this storage off.
 */
function tabMemory(proposalId: string, start: string, end: string) {
  const time = JSON.stringify([Date.parse(start), Date.parse(end)]);
  // A tab that stayed open through an update still has the name without a time.
  const names = (kind: "retry" | "unclear") => {
    const name = `lifeos.google-${kind}.${proposalId}`;
    return [`${name}.${time}`, name] as const;
  };
  return {
    holds(kind: "retry" | "unclear") {
      try {
        return names(kind).some(
          (name) => window.sessionStorage.getItem(name) === time,
        );
      } catch {
        return false;
      }
    },
    keep(kind: "retry" | "unclear") {
      try {
        forgetPastApprovals(window.sessionStorage);
        window.sessionStorage.setItem(names(kind)[0], time);
        return true;
      } catch {
        return false;
      }
    },
    forget(kind: "retry" | "unclear") {
      try {
        for (const name of names(kind))
          if (window.sessionStorage.getItem(name) === time)
            window.sessionStorage.removeItem(name);
      } catch {
        // Then the next approval of this time only reads Google.
      }
    },
  };
}

// Without an entry LifeOS sends nothing for a past time, so this is safe.
function forgetPastApprovals(storage: Storage) {
  for (const name of Object.keys(storage)) {
    if (!/^lifeos\.google-(retry|unclear)\./.test(name)) continue;
    const end = /^\[\d+,(\d+)\]$/.exec(storage.getItem(name) ?? "")?.[1];
    if (end && Number(end) < Date.now() - DAY_MS) storage.removeItem(name);
  }
}

/**
 * The same moment, written with the offset that this browser has now. The
 * server may not know the browser's time zone, and a stored time ends in "Z"
 * or "+00:00". It is the offset of now, because the server uses it to find
 * today. The start can lie behind a clock change.
 * Every digit after the second stays, because the server compares exactly.
 */
function withOffsetOfNow(moment: string) {
  const east = -new Date(Date.now()).getTimezoneOffset();
  const local = new Date(Date.parse(moment) + east * 60_000)
    .toISOString()
    .slice(0, 19);
  const fraction = /\.\d+/.exec(moment)?.[0] ?? "";
  const two = (value: number) => String(value).padStart(2, "0");
  const away = Math.abs(east);
  return `${local}${fraction}${east < 0 ? "-" : "+"}${two(Math.floor(away / 60))}:${two(away % 60)}`;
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

    // A refresh can give the row, and its task, their account ids. The old
    // number can then name another row, so the account id is looked up first.
    const findApproved = (latest: WorkflowState) => {
      const rows = latest.timeBlockProposals;
      const saved = rows.find((item) => item.id === persistedProposalId);
      if (saved)
        return {
          row: saved,
          approved: { ...proposal, task_id: saved.task_id },
        };
      const local = rows.find((item) => item.id === proposalId);
      const accountId = accountProposalIdIn(
        latest,
        proposalId,
        persistedProposalIdByLocalIdRef.current,
      );
      return local && (accountId ?? persistedProposalId) === persistedProposalId
        ? { row: local, approved: proposal }
        : undefined;
    };

    // If that row is still here, a local move or closure during sign-in wins.
    const latest = stateRef.current;
    const current = latest === state ? undefined : findApproved(latest);
    if (current) {
      const task = latest.tasks.find((item) => item.id === current.row.task_id);
      const refusal = deviceCalendarTaskRefusal(latest, task, current.row);
      const moved = approvalTimeChanged(current.approved, current.row);
      // That refresh can also bring the event of an approval whose answer was
      // lost, or of another tab. Then it is saved, and already on the page.
      if (
        !moved &&
        isApprovalSavedOnDevice(latest, task, current.row, persistedProposalId)
      )
        return { outcome: "created", message: GOOGLE_EVENT_ALREADY_SAVED };
      if (refusal || moved) {
        return {
          outcome: "failed",
          message: refusal ?? TIME_CHANGED_MEANWHILE,
        };
      }
    }

    // A receipt permits a read-only provider check, never a new Google event.
    // Keep it only in this tab and only for the exact approved time.
    const memory = tabMemory(
      persistedProposalId,
      proposal.proposed_start,
      proposal.proposed_end,
    );
    // The same for a send whose answer is still unclear. Before the start the
    // same time can be sent again, because Google keeps one event for it.
    // After the start LifeOS may only look whether that send arrived.
    const wasUnclear = memory.holds("unclear");
    const startPassed = !(Date.parse(proposal.proposed_start) > Date.now());
    const recoverOnly = memory.holds("retry") || (startPassed && wasUnclear);
    // Without a receipt a past first attempt must remain blocked.
    if (!recoverOnly && startPassed)
      return {
        outcome: "failed",
        message: "Choose a future time before adding this to Google Calendar.",
      };
    // Written before the send, so a reload in the middle does not lose it.
    if (!recoverOnly) memory.keep("unclear");
    const sent = await postGoogleCalendarRoute(
      "/api/google-calendar/create-event",
      session.accessToken,
      {
        proposal_id: persistedProposalId,
        approved: true,
        acknowledge_first_write_warning: Boolean(
          options?.acknowledgeFirstWriteWarning,
        ),
        // "UTC" would be a claim. Without a name the server uses the offset.
        timezone:
          Intl.DateTimeFormat().resolvedOptions().timeZone || "Etc/Unknown",
        // Calendar hunt #4: the time on screen is the time approved.
        approved_start: withOffsetOfNow(proposal.proposed_start),
        approved_end: proposal.proposed_end,
      },
      GOOGLE_EVENT_UNCONFIRMED,
      recoverOnly,
    );
    if (!sent.ok) {
      return sent.result;
    }

    const { response, payload } = sent;
    const done =
      response.ok &&
      payload?.ok === true &&
      typeof payload.google_event_id === "string";
    const refused =
      payload?.ok === false &&
      payload.google_event_unconfirmed !== true &&
      readRouteError(payload) !== null;
    // A clear refusal is about this attempt only. It says nothing about an
    // earlier one that is still unclear.
    if (done || (refused && !wasUnclear)) memory.forget("unclear");
    if (payload?.google_event_created === true) {
      if (!memory.keep("retry"))
        return {
          outcome: "failed",
          message:
            "The event is in Google Calendar. LifeOS could not save it or remember the retry. Open the event in Google Calendar to remove it.",
        };
    } else if (
      recoverOnly &&
      response.status === 409 &&
      payload?.google_event_gone === true &&
      Date.parse(proposal.proposed_start) > Date.now()
    ) {
      // Only a later explicit approval can create anything.
      memory.forget("retry");
    } else if (done) {
      memory.forget("retry");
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
    const answered = findApproved(previous);
    const next = answered
      ? applyGoogleCalendarWriteResult(
          previous,
          answered.row.id,
          payload.google_event_id,
          answered.approved,
        )
      : previous;
    // An old server can still answer success after this device closed or
    // moved the task. Do not hydrate or refresh over that newer decision.
    // A row that left the page holds no decision, so the refresh brings it.
    // A refresh can also be faster than this answer. Then nothing was refused.
    const alreadyShown = previous.calendarBlocks.some(
      (block) =>
        answered !== undefined &&
        isBlockOfProposal(previous, block, answered.row.id) &&
        block.google_event_id === payload.google_event_id &&
        isOpenCalendarBlock(block),
    );
    if (answered && next === previous && previous !== state && !alreadyShown) {
      return {
        outcome: "created",
        message: payload.google_event_already_saved
          ? GOOGLE_EVENT_ALREADY_SAVED
          : "The event is on Google Calendar and LifeOS kept your latest plan.",
      };
    }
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
      message: payload.google_event_already_saved
        ? GOOGLE_EVENT_ALREADY_SAVED
        : "Google Calendar event created from your approved proposal.",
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
