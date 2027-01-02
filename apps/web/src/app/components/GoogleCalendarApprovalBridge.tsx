"use client";

import { useEffect, useState } from "react";
import type { Phase2TimeBlockProposal } from "@lifeos/schemas";
import { isLifeOsOwnedGoogleEventIdShape } from "@/lib/cockpit/googleCalendarBridge";
import {
  deviceCalendarTaskRefusal,
  isBlockOfProposal,
  isOpenCalendarBlock,
} from "@/lib/planning/calendarTask";
import {
  GOOGLE_CALENDAR_NOT_SET_UP,
  GOOGLE_CALENDAR_UNAVAILABLE_HERE,
} from "@/lib/statusVocabulary";
import { createSupabaseBrowserClient } from "@/lib/supabase/browser";
import type { Phase2MockCalendarBlock, Phase2MockTask } from "@/lib/types";
import { useWorkflow } from "@/lib/WorkflowContext";
import { useCalendarCancellationWarning } from "./useCalendarCancellationWarning";
import { cn } from "@/lib/utils";
import { proposalDayPrefix } from "./cockpit/shared";

interface GoogleCalendarApprovalBridgeProps {
  /** null is the Plan sheet's All areas view. */
  cancelAreaId: string | null;
  onCalendarWarning?(message: string): void;
  proposals: { proposal: Phase2TimeBlockProposal; task: Phase2MockTask }[];
  planned: { block: Phase2MockCalendarBlock; task: Phase2MockTask }[];
}

type BridgeAvailability =
  | { status: "checking" }
  | { status: "ready" }
  | { status: "blocked"; reason: string };

interface BridgeNotice {
  tone: "confirm" | "problem";
  message: string;
  proposalId?: string;
}

function formatBlockTime(startAt: string) {
  return new Date(startAt).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}

export function GoogleCalendarApprovalBridge({
  proposals,
  planned,
  cancelAreaId,
  onCalendarWarning,
}: GoogleCalendarApprovalBridgeProps) {
  const { show, warning } = useCalendarCancellationWarning();
  const { state, approveProposalGoogleWrite, cancelGoogleCalendarBlock } =
    useWorkflow();
  const [availability, setAvailability] = useState<BridgeAvailability>({
    status: "checking",
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<BridgeNotice | null>(null);
  const [pendingWarning, setPendingWarning] = useState<{
    proposalId: string;
    message: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;

    function conclude(next: BridgeAvailability) {
      if (!cancelled) {
        setAvailability(next);
      }
    }

    async function loadAvailability() {
      const client = createSupabaseBrowserClient();

      if (
        !client ||
        !client.auth ||
        typeof client.auth.getSession !== "function"
      ) {
        conclude({
          status: "blocked",
          reason: GOOGLE_CALENDAR_UNAVAILABLE_HERE,
        });
        return;
      }

      const { data, error } = await client.auth.getSession();
      if (error || !data.session?.access_token) {
        conclude({
          status: "blocked",
          reason:
            "Sign in to approve Google Calendar writes. Local planning keeps working.",
        });
        return;
      }

      try {
        const response = await fetch("/api/google-calendar/connection", {
          headers: { Authorization: `Bearer ${data.session.access_token}` },
        });
        const payload = (await response.json().catch(() => null)) as {
          ok?: boolean;
          configured?: boolean;
          status?: string;
          error?: string;
        } | null;

        if (!response.ok || !payload?.ok) {
          conclude({
            status: "blocked",
            reason: payload?.error ?? GOOGLE_CALENDAR_NOT_SET_UP,
          });
          return;
        }

        if (payload.configured === false) {
          conclude({
            status: "blocked",
            reason: GOOGLE_CALENDAR_NOT_SET_UP,
          });
          return;
        }

        if (payload.status !== "connected") {
          conclude({
            status: "blocked",
            reason:
              "Connect Google Calendar in settings before approving writes. Local planning keeps working.",
          });
          return;
        }

        conclude({ status: "ready" });
      } catch {
        conclude({
          status: "blocked",
          reason:
            "Google Calendar status could not load. Local planning keeps working.",
        });
      }
    }

    void loadAvailability();

    return () => {
      cancelled = true;
    };
  }, []);

  // Today's rail limits what can be placed or approved. An open Google
  // event still needs its cancellation control after that day passes.
  const eligibleBlocks = state.calendarBlocks.filter(
    (block) =>
      (cancelAreaId === null || block.area_id === cancelAreaId) &&
      (block.status === "scheduled" || block.status === "running") &&
      isLifeOsOwnedGoogleEventIdShape(block.google_event_id),
  );
  // Calendar hunt #8 (owner decision, option B): a block put on the hour
  // rail is already accepted, so it never showed up as a proposal here and
  // could never reach Google. A rail block with no Google event gets the
  // same explicit approval step, through its own proposal.
  // Check other days too. The rail shows only today's placements.
  const approvals: {
    proposalId: string;
    title: string;
    startAt: string;
    label: string;
    refusal: string | null;
  }[] = [
    ...proposals.map(({ proposal, task }) => ({
      proposalId: proposal.id,
      title: task.title,
      startAt: proposal.proposed_start,
      label: "local proposal",
      refusal: deviceCalendarTaskRefusal(state, task, proposal),
    })),
    ...planned
      .filter(
        (item) =>
          !item.block.google_event_id &&
          isOpenCalendarBlock(item.block) &&
          Boolean(item.block.proposal_id) &&
          !proposals.some(({ proposal }) =>
            isBlockOfProposal(state, item.block, proposal.id),
          ),
      )
      .map(({ block, task }) => {
        const proposal = state.timeBlockProposals.find((item) =>
          isBlockOfProposal(state, block, item.id),
        );
        return {
          proposalId: proposal?.id ?? block.proposal_id!,
          title: task.title,
          startAt: block.start_at,
          label: "on your plan",
          refusal: proposal
            ? deviceCalendarTaskRefusal(state, task, proposal)
            : "This proposal is no longer available.",
        };
      }),
  ];
  const writable = availability.status === "ready";
  const problem =
    notice?.tone === "problem" ? (
      <p
        role="alert"
        id={notice.proposalId ? `google-error-${notice.proposalId}` : undefined}
        className="rounded-2xl bg-[var(--amb-sf)] px-4 py-3 text-sm font-semibold text-[var(--amb-fg)]"
      >
        {notice.message}
      </p>
    ) : null;
  const disabledReason =
    availability.status === "blocked"
      ? availability.reason
      : availability.status === "checking"
        ? "Checking Google Calendar availability."
        : null;

  async function handleApprove(proposalId: string, acknowledge: boolean) {
    setBusyId(proposalId);
    setNotice(null);
    const result = await approveProposalGoogleWrite(proposalId, {
      acknowledgeFirstWriteWarning: acknowledge,
    });
    setBusyId(null);

    if (result.outcome === "first-write-warning") {
      setPendingWarning({ proposalId, message: result.message });
      return;
    }

    setPendingWarning(null);
    setNotice({
      proposalId,
      tone: result.outcome === "created" ? "confirm" : "problem",
      message: result.message,
    });
  }

  async function handleCancel(blockId: string) {
    setBusyId(blockId);
    setNotice(null);
    const result = await cancelGoogleCalendarBlock(blockId);
    setBusyId(null);
    if (result.eventNotFound) {
      (onCalendarWarning ?? show)(result.message);
      return;
    }
    setNotice({
      tone: result.outcome === "cancelled" ? "confirm" : "problem",
      message: result.message,
    });
  }

  return (
    <div className="mt-4 grid gap-3" data-testid="google-approval-bridge">
      <h3 className="font-bold">Google approvals</h3>
      {disabledReason ? (
        <p className="text-sm text-[var(--mut)]">{disabledReason}</p>
      ) : null}
      {approvals.length === 0 && eligibleBlocks.length === 0 ? (
        <p className="text-sm text-[var(--mut)]">
          No proposals or LifeOS-created events are waiting for a Google
          decision.
        </p>
      ) : null}
      {approvals.map(({ proposalId, title, startAt, label, refusal }) => (
        <div
          key={proposalId}
          className="rounded-2xl border border-[var(--ln)] bg-[var(--sf2)] p-4"
        >
          <p className="font-bold">{title}</p>
          <p className="mono mt-1 text-sm text-[var(--fnt)]">
            {proposalDayPrefix(startAt)}
            {formatBlockTime(startAt)} · {label}
          </p>
          {refusal ? (
            <p
              id={`google-refusal-${proposalId}`}
              className="mt-2 text-sm text-[var(--mut)]"
            >
              {refusal}
            </p>
          ) : null}
          {notice?.proposalId === proposalId ? problem : null}
          {!refusal && pendingWarning?.proposalId === proposalId ? (
            <div className="mt-3 grid gap-2">
              <p className="text-sm font-semibold text-[var(--amb-fg)]">
                {pendingWarning.message}
              </p>
              <button
                type="button"
                disabled={busyId !== null}
                onClick={() => void handleApprove(proposalId, true)}
                className="min-h-[44px] touch-manipulation rounded-full bg-[var(--amb-sf)] px-4 text-sm font-bold text-[var(--amb-fg)]"
              >
                Acknowledge and create Google event
              </button>
            </div>
          ) : (
            <button
              type="button"
              aria-label={`Approve Google event for ${title}`}
              aria-describedby={
                refusal
                  ? `google-refusal-${proposalId}`
                  : problem && notice?.proposalId === proposalId
                    ? `google-error-${proposalId}`
                    : undefined
              }
              disabled={!!refusal || !writable || busyId !== null}
              onClick={() => void handleApprove(proposalId, false)}
              className={cn(
                "mt-3 min-h-[44px] touch-manipulation rounded-full px-4 text-sm font-bold",
                !refusal && writable && busyId === null
                  ? "bg-[var(--acc)] text-[var(--on-acc)]"
                  : "cursor-not-allowed bg-[var(--sf3)] text-[var(--fnt)]",
              )}
            >
              {busyId === proposalId ? "Approving" : "Approve Google event"}
            </button>
          )}
        </div>
      ))}
      {eligibleBlocks.map((block) => {
        const title =
          state.tasks.find((task) => task.id === block.task_id)?.title ??
          "Calendar block";
        return (
          <div
            key={block.id}
            className="rounded-2xl border border-[var(--ln)] bg-[var(--sf2)] p-4"
          >
            <p className="font-bold">{title}</p>
            <p
              id={`google-cancel-time-${block.id}`}
              className="mono mt-1 text-sm text-[var(--fnt)]"
            >
              {new Date(block.start_at).toLocaleString([], {
                dateStyle: "medium",
                timeStyle: "short",
              })}{" "}
              · on Google Calendar
            </p>
            <button
              type="button"
              aria-label={`Cancel Google event for ${title}`}
              aria-describedby={`google-cancel-time-${block.id}`}
              disabled={!writable || busyId !== null}
              onClick={() => void handleCancel(block.id)}
              className={cn(
                "mt-3 min-h-[44px] touch-manipulation rounded-full border px-4 text-sm font-semibold",
                writable && busyId === null
                  ? "border-[var(--ln2)] text-[var(--mut)]"
                  : "cursor-not-allowed border-[var(--ln)] text-[var(--fnt)]",
              )}
            >
              {busyId === block.id ? "Cancelling" : "Cancel Google event"}
            </button>
          </div>
        );
      })}
      {warning}
      {notice?.tone === "confirm" ? (
        <p
          role="status"
          aria-live="polite"
          className="rounded-2xl bg-[var(--grn-sf)] px-4 py-3 text-sm font-semibold text-[var(--grn-fg)]"
        >
          {notice.message}
        </p>
      ) : null}
      {approvals.some((item) => item.proposalId === notice?.proposalId)
        ? null
        : problem}
    </div>
  );
}
