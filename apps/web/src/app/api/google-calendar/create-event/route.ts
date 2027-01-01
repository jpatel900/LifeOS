import { NextResponse } from "next/server";
import { CreateGoogleCalendarEventInputSchema } from "@lifeos/schemas";
import {
  acknowledgeGoogleCalendarFirstWriteWarningForAccessToken,
  getGoogleCalendarStoredConnectionForAccessToken,
} from "@/lib/googleCalendar/server";
import { getGoogleCalendarConfig } from "@/lib/googleCalendar/config";
import {
  GoogleCalendarExistingEventMismatchError,
  GoogleCalendarInsertRejectedError,
  insertGoogleCalendarEventForConnection,
  isProposalEventGoneFromGoogle,
  isSameCalendarInstant,
  resolveGoogleCalendarWriteAccessToken,
} from "@/lib/googleCalendar/events";
import {
  EXTERNAL_WRITE_RECONCILIATION_PENDING_AFTER_MS,
  isClosedLocalBlock,
  isEligibleProposalStatus,
} from "@/lib/externalWrites/calendarApproval";
import {
  claimGoogleCalendarApprovalForAccessToken,
  type CalendarAbsenceAttempt,
  updateExternalWriteEventResultForAccessToken,
} from "@/lib/externalWrites/server";
import {
  getCalendarBlockForProposalForAccessToken,
  getTaskForAccessToken,
  getTimeBlockProposalForAccessToken,
  recordGoogleCalendarPlacementForAccessToken,
} from "@/lib/planning/server";
import {
  isGoogleCalendarRouteAuthFailure,
  isRequestValidationError,
  logGoogleCalendarRouteFailure,
} from "@/lib/googleCalendar/routeErrors";
import { GOOGLE_EVENT_UNCONFIRMED } from "@/lib/statusVocabulary";
import { requireSupabaseServerUser } from "@/lib/supabase/server";

function readBearerToken(request: Request) {
  const authorization = request.headers.get("authorization");

  if (!authorization) {
    return null;
  }

  const [scheme, value] = authorization.split(/\s+/, 2);
  if (scheme?.toLowerCase() !== "bearer" || !value?.trim()) {
    return null;
  }

  return value.trim();
}

function safeErrorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }

  return "Google Calendar event could not be created.";
}

function mapCreateEventFailure(error: unknown) {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "CALENDAR_APPROVAL_CONFLICT"
  ) {
    const held =
      "heldByEarlierConnection" in error
        ? error.heldByEarlierConnection
        : false;
    if (held === "finished" || held === "pending") {
      const lock =
        held === "finished"
          ? "This task stays locked for Google Calendar. It was approved before you last reconnected, so approving it again could add a second event."
          : "This task may stay locked for Google Calendar. It was approved before you last reconnected, and LifeOS hasn’t confirmed that event yet.";
      return {
        status: 409,
        error: `${lock} You can still plan this task in LifeOS. To have it in Google Calendar, check there first, then add it yourself.`,
      };
    }
    if (held === null) {
      return {
        status: 409,
        error:
          "LifeOS couldn’t check an earlier approval for this task, so nothing was sent to Google Calendar. Try again in a moment. You can still plan this task in LifeOS.",
      };
    }
    return {
      status: 409,
      error:
        "This time conflicts with an earlier approval or the saved details changed. To retry the same time, press “Approve Google event” in Plan. To switch, check the original Google Calendar and choose “Drop it” on the old draft if shown. Then reopen Plan an hour after the last attempt and approve the new time.",
    };
  }
  // W3-16 #2: approving again after "on Google, not saved here" found the
  // event moved or cancelled on Google. Nothing is recorded at the old time.
  if (error instanceof GoogleCalendarExistingEventMismatchError) {
    return {
      status: 409,
      error:
        "This event was moved or cancelled in Google Calendar after you approved it, so LifeOS did not save that time. Check the event in Google Calendar before you approve another time.",
    };
  }
  // #670: the raw message is only inspected to pick a status; the client
  // always gets fixed copy, and unexpected failures are logged server-side.
  const rawMessage = safeErrorMessage(error);

  if (
    isGoogleCalendarRouteAuthFailure(error) ||
    /sign in|jwt|auth/i.test(rawMessage)
  ) {
    return {
      status: 401,
      error: "Sign in before creating Google Calendar events.",
    };
  }

  if (
    isRequestValidationError(error) ||
    /proposal_id|approved/i.test(rawMessage)
  ) {
    return {
      status: 400,
      error:
        "Google Calendar write request was invalid. Review proposal approval and try again.",
    };
  }

  if (/already has a google calendar event|duplicate/i.test(rawMessage)) {
    return {
      status: 409,
      error:
        "This proposal already has a Google Calendar event. Duplicate event creation is blocked.",
    };
  }

  logGoogleCalendarRouteFailure("google-calendar/create-event", error);

  return {
    status: 502,
    error:
      "Google Calendar write failed. Local proposal data is unchanged. Review connection status and retry.",
  };
}

// Only this attempt is known not to have created an event. Earlier attempts
// still require their own evidence before another time can be approved.
async function closeUnsentAttempt(
  accessToken: string,
  auditId: string,
  errorMessage: string,
) {
  await updateExternalWriteEventResultForAccessToken(accessToken, auditId, {
    errorMessage,
    resultStatus: "failed",
    resultSummary: {
      google_event_id_stored: false,
      provider_event_created: false,
    },
  }).catch(() => null);
}

export async function POST(request: Request) {
  if (!getGoogleCalendarConfig()) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "Google Calendar isn't set up on LifeOS yet, so events can't be created right now.",
      },
      { status: 503 },
    );
  }

  const accessToken = readBearerToken(request);

  if (!accessToken) {
    return NextResponse.json(
      {
        ok: false,
        error: "Sign in before creating Google Calendar events.",
      },
      { status: 401 },
    );
  }

  let auditEventId: string | null = null;
  let awaitingInsert = false;

  try {
    const { user } = await requireSupabaseServerUser(accessToken);
    const body = await request.json().catch(() => null);
    const input = CreateGoogleCalendarEventInputSchema.parse(body);
    const { connection } =
      await getGoogleCalendarStoredConnectionForAccessToken(accessToken);

    if (!connection || connection.status !== "connected") {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Connect Google Calendar before creating Google Calendar events.",
        },
        { status: 409 },
      );
    }

    if (!connection.encrypted_refresh_token) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Reconnect Google Calendar before creating events. Its saved access is no longer available.",
        },
        { status: 409 },
      );
    }

    if (
      !connection.connected_at ||
      !connection.credential_verified_at ||
      !isSameCalendarInstant(
        connection.credential_verified_at,
        connection.connected_at,
      )
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Reconnect Google Calendar to verify this connection before creating events. Local planning remains available.",
        },
        { status: 409 },
      );
    }

    if (
      !connection.first_write_warning_acknowledged_at &&
      !input.acknowledge_first_write_warning
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Acknowledge the first Google Calendar write warning before creating the first event.",
          first_write_warning_required: true,
        },
        { status: 428 },
      );
    }

    const proposal = await getTimeBlockProposalForAccessToken(
      accessToken,
      input.proposal_id,
    );

    if (!isEligibleProposalStatus(proposal.status)) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Only proposed, edited, or accepted local proposals can create Google Calendar events.",
        },
        { status: 409 },
      );
    }

    // Calendar hunt #4: Google gets exactly the time the person approved.
    // A local "Move later" that has not reached the account yet would
    // otherwise send the account's older time.
    if (
      !isSameCalendarInstant(input.approved_start, proposal.proposed_start) ||
      !isSameCalendarInstant(input.approved_end, proposal.proposed_end)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "The time you approved isn't saved to your account yet. Wait a moment for it to reach your account, then approve again.",
        },
        { status: 409 },
      );
    }

    const recoverOnly = request.headers.get("X-LifeOS-Recover-Only") === "1";
    if (!recoverOnly && !(Date.parse(proposal.proposed_start) > Date.now())) {
      return NextResponse.json(
        {
          ok: false,
          error: "Choose a future time before adding this to Google Calendar.",
        },
        { status: 409 },
      );
    }

    const existingBlock = await getCalendarBlockForProposalForAccessToken(
      accessToken,
      proposal.id,
    );

    if (isClosedLocalBlock(existingBlock)) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "This time is no longer on your plan. Choose a new time in Plan, then press “Approve Google event”.",
        },
        { status: 409 },
      );
    }

    if (existingBlock?.google_event_id) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "This proposal already has a Google Calendar event. Duplicate event creation is blocked.",
        },
        { status: 409 },
      );
    }

    // The atomic claim owns sibling exclusion and stale-block recovery.
    // An early local-block check would hide provider absence from that path.

    const task = proposal.task_id
      ? await getTaskForAccessToken(accessToken, proposal.task_id)
      : null;
    if (task && ["done", "dropped", "archived"].includes(task.status)) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "This task is closed. Reopen it before approving a calendar event.",
        },
        { status: 409 },
      );
    }
    const title = task?.title ?? "LifeOS time block";

    if (
      !connection.first_write_warning_acknowledged_at &&
      input.acknowledge_first_write_warning
    ) {
      await acknowledgeGoogleCalendarFirstWriteWarningForAccessToken(
        accessToken,
        user.id,
      );
    }

    // Resolve Google access BEFORE the durable claim. A refresh failure means
    // no request reached Google, so it must not leave a reservation that
    // blocks this task after the person reconnects.
    const providerAccessToken = await resolveGoogleCalendarWriteAccessToken({
      connection,
      supabaseAccessToken: accessToken,
    });

    const claim = {
      proposalId: proposal.id,
      taskId: proposal.task_id,
      proposedStart: proposal.proposed_start,
      proposedEnd: proposal.proposed_end,
      connectionId: connection.id,
      connectedAt: connection.connected_at,
      calendarId: connection.calendar_id,
      requestSummary: {
        calendar_id: connection.calendar_id,
        first_write_warning_acknowledged:
          Boolean(connection.first_write_warning_acknowledged_at) ||
          input.acknowledge_first_write_warning,
        proposal_id: proposal.id,
        proposed_end: proposal.proposed_end,
        proposed_start: proposal.proposed_start,
        timezone: input.timezone,
        title_source: task ? "task.title" : "fallback",
      },
      userId: user.id,
    };
    const claimStarted = performance.now();
    let auditEvent;
    try {
      auditEvent = await claimGoogleCalendarApprovalForAccessToken(
        accessToken,
        claim,
      );
    } catch (error) {
      // A finished sibling attempt still reserves this task. Ask Google: if
      // every originating event is gone, ask the RPC to revalidate the exact
      // checked attempts. Any newer pending or finished attempt still blocks.
      const checkable =
        error &&
        typeof error === "object" &&
        "checkableAttempts" in error &&
        Array.isArray(error.checkableAttempts)
          ? (error.checkableAttempts as CalendarAbsenceAttempt[])
          : [];
      if (!checkable.length) throw error;
      // "primary" alone does not identify a Google account. Require every
      // attempt to originate from this exact connection generation/calendar.
      if (
        checkable.some(
          (attempt) =>
            attempt.connectionId !== connection.id ||
            attempt.calendarId !== connection.calendar_id ||
            !connection.connected_at ||
            !isSameCalendarInstant(
              attempt.connectedAt,
              connection.connected_at,
            ),
        )
      )
        throw Object.assign(error as Error, {
          heldByEarlierConnection: "finished",
        });
      for (const siblingId of new Set(
        checkable.map((attempt) => attempt.proposalId),
      )) {
        const gone = await isProposalEventGoneFromGoogle({
          connection,
          proposalId: siblingId,
          providerAccessToken,
          supabaseAccessToken: accessToken,
        });
        if (!gone) {
          return NextResponse.json(
            {
              ok: false,
              error:
                "Check the original Google Calendar. If the earlier event is still there and you want to change times, cancel that event first. Then press “Approve Google event” for the new time in Plan.",
            },
            { status: 409 },
          );
        }
      }
      auditEvent = await claimGoogleCalendarApprovalForAccessToken(
        accessToken,
        {
          ...claim,
          absentAttemptIds: checkable.map((attempt) => attempt.auditId),
        },
      );
    }
    auditEventId = auditEvent.id;

    // A stalled claim reply can arrive after reconciliation has released it.
    // Never start a POST that late, or after the approved start has passed.
    if (
      !recoverOnly &&
      (performance.now() - claimStarted >=
        EXTERNAL_WRITE_RECONCILIATION_PENDING_AFTER_MS ||
        Date.parse(proposal.proposed_start) <= Date.now())
    ) {
      const error =
        "This approval took too long. Reopen Plan, choose a future time and press “Approve Google event” again.";
      await closeUnsentAttempt(accessToken, auditEventId, error);
      return NextResponse.json({ ok: false, error }, { status: 409 });
    }

    awaitingInsert = !recoverOnly;
    const insertResult = await insertGoogleCalendarEventForConnection({
      recoverOnly,
      connection,
      description:
        "Created by LifeOS from an explicitly approved local time-block proposal.",
      proposalId: proposal.id,
      proposedEnd: proposal.proposed_end,
      proposedStart: proposal.proposed_start,
      providerAccessToken,
      supabaseAccessToken: accessToken,
      timezone: input.timezone,
      title,
    });
    awaitingInsert = false;

    // Calendar hunt #6: from here on the Google write HAS happened. Nothing
    // below may log it as failed or tell the person their calendar is
    // unchanged. Approving again is safe: the event id is derived from the
    // proposal, so Google answers with the same event instead of a second.
    let placement;
    try {
      // Calendar hunt #1: the account half lands in ONE transaction with the
      // same semantics as placing a block — block stored with its event id,
      // proposal accepted, the task's other pending proposals superseded,
      // and the task scheduled.
      placement = await recordGoogleCalendarPlacementForAccessToken(
        accessToken,
        proposal.id,
        insertResult.googleEventId,
      );
    } catch (error) {
      const closed =
        error instanceof Error && "code" in error && error.code === "PCA01";
      await updateExternalWriteEventResultForAccessToken(
        accessToken,
        auditEvent.id,
        {
          errorMessage: null,
          resultStatus: "succeeded",
          resultSummary: {
            follow_up: closed ? "proposal_closed" : "account_record_failed",
            google_event_etag: insertResult.googleEventEtag,
            google_event_id_stored: false,
            google_event_snapshot: insertResult.eventSnapshot,
            provider_event_id_present: true,
          },
        },
      ).catch(() => null);

      return NextResponse.json(
        {
          ok: false,
          google_event_created: true,
          error: closed
            ? "The event was created after this plan closed. Please check Google Calendar and remove it there if you no longer need it."
            : "The event is on your Google Calendar, but LifeOS couldn't finish saving it here. Approve it again to finish — that won't add a second event.",
        },
        { status: closed ? 409 : 502 },
      );
    }

    const block = placement.block;
    const updatedProposal = placement.proposal;
    // The audit row must say succeeded; a failure in its own follow-up work
    // (the incident rule) must not turn a finished write into an error.
    const audit = await updateExternalWriteEventResultForAccessToken(
      accessToken,
      auditEvent.id,
      {
        errorMessage: null,
        resultStatus: "succeeded",
        resultSummary: {
          calendar_block_id: block.id,
          google_event_etag: insertResult.googleEventEtag,
          google_event_id_stored: true,
          google_event_snapshot: insertResult.eventSnapshot,
          provider_event_id_present: true,
        },
      },
    ).catch(() => null);

    return NextResponse.json({
      ok: true,
      audit,
      block,
      google_event_id: insertResult.googleEventId,
      proposal: updatedProposal,
      task: placement.task,
    });
  } catch (error) {
    const failure = mapCreateEventFailure(error);

    // The pending claim is already durable. A lost response, timeout, 5xx
    // or inconclusive recovery read cannot establish that Google refused it.
    const gone =
      error instanceof GoogleCalendarExistingEventMismatchError && error.gone;
    if (
      auditEventId &&
      (error instanceof GoogleCalendarInsertRejectedError || gone)
    ) {
      await closeUnsentAttempt(accessToken, auditEventId, failure.error);
    } else if (
      auditEventId &&
      awaitingInsert &&
      !(error instanceof GoogleCalendarExistingEventMismatchError)
    ) {
      await updateExternalWriteEventResultForAccessToken(
        accessToken,
        auditEventId,
        {
          errorMessage: "Google Calendar did not confirm the write.",
          resultStatus: "pending",
          resultSummary: { provider_reply_uncertain: true },
        },
      ).catch(() => null);
    }

    return NextResponse.json(
      {
        ok: false,
        ...(gone ? { google_event_gone: true } : {}),
        error:
          auditEventId &&
          failure.status === 502 &&
          !(error instanceof GoogleCalendarInsertRejectedError)
            ? GOOGLE_EVENT_UNCONFIRMED
            : failure.error,
      },
      { status: failure.status },
    );
  }
}
