"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  Check,
  ChevronDown,
  Download,
  HeartPulse,
  RefreshCw,
  TriangleAlert,
  Users,
  Wrench,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useWorkflow } from "@/lib/WorkflowContext";
import { buildCockpitViewModel } from "@/lib/cockpit/viewModel";
import {
  ACCOUNT_SAVED_WORK_NEEDS_REPAIR,
  resolveDeviceSaveNotice,
  resolvePendingWriteRecoveryAction,
  resolveUnfoundWorkNotice,
  resolveUnlinkedWorkNotice,
} from "@/lib/deviceSaveNotice";
import { downloadPendingWriteRecoveryCopy } from "@/lib/durability/pendingWriteRecovery";
import {
  getHealthDashboard,
  type HealthDashboardCheck,
} from "@/lib/data/health";
import { createSupabaseBrowserClient } from "@/lib/supabase/browser";
import { readPurposeGaugeSamples } from "@/lib/data/purposeGaugeSamples";
import type { MirrorPurposeSample } from "@/lib/mirror/mirrorTrendKernel";
import { MirrorPanel } from "../cockpit/MirrorPanel";
import {
  HEALTH_CHECK_PRESENTATION,
  HEALTH_GROUPS,
  type HealthGroupId,
} from "../cockpit/HealthView";
import { MomentSheet } from "./MomentSheet";
import { HIT_TARGET_MIN } from "./hitTarget";

/**
 * Final UX Loop C2-S4 (#687) — the Health surface, ported.
 *
 * ## What this slice actually changes for the person using it
 *
 * Until now the moments home's ONE route to Health was `SideRail`'s "View area
 * health →", wired in `TodayMoments` to a router push at the legacy health
 * route — a jump clean OUT of the moments shell into the old cockpit. That is
 * the exact shape Target Card 2 forbids twice over: a screen that renders the
 * old design, and a Back button that leaves the moments shell instead of
 * stepping a moment. Health now opens as a sheet at `?sheet=health`, so it is
 * in the address bar, survives a refresh, and Back closes it.
 *
 * ## Closed means closed: nothing runs, nothing subscribes, nothing computes
 *
 * `TodayMoments` mounts every sheet on every home render — `open` is a prop,
 * not a mount condition. So the outer component here does nothing but decide,
 * and ALL the work lives in `OpenHealthSheet`, which only exists while Health
 * is open. Two things follow, and both are load-bearing:
 *
 *  1. **The system check is asked-only.** `HealthView` runs its check in a
 *     mount effect, right for a screen you navigate to. Inherited as-is it
 *     would have fired the whole probe suite — four deliberate 400s and a
 *     `health_checks` write — on every visit to the home, for every user,
 *     asked for or not. Here, mounting IS opening, so the same mount effect is
 *     exactly right. This is FR-047's own I0/asked-only doctrine
 *     (`MirrorPanel.tsx`: "it never pushes, interjects, or notifies") applied
 *     to the surface that hosts it.
 *
 *  2. **A closed Health costs nothing.** No `useWorkflow` subscription, no
 *     `buildCockpitViewModel`. That is not a micro-optimisation: `now` ticks
 *     on this shell, so a view model built in the closed sheet's body would be
 *     rebuilt every second, forever, for a surface nobody opened. Measured on
 *     this branch — the first cut of this file did exactly that, and it was
 *     enough extra per-tick work to tip `signed-in-account-truth`'s criterion 2
 *     (the focus-session write) from passing to failing under a full-file run,
 *     while passing in isolation. The split removed it.
 *
 * `PlanSheet` and `ReviewSheet` still carry the older always-computing shape;
 * bringing them to this one is separable follow-up work, noted on the PR.
 *
 * The behaviour a person sees is identical to the legacy screen: arrive at
 * Health, the check has already run.
 *
 * ## The four 400s are the probe working, not a fault
 *
 * `lib/data/health.ts`'s `transitionRpcProbes` calls four transition RPCs with
 * a dummy id precisely so that a "not found" 400 proves the RPC exists and is
 * reachable under the caller's own RLS. Ported unchanged — silencing them
 * would turn a working liveness check into a decorative one. What that costs
 * the test tier, and why the answer is a spec-scoped allowlist rather than a
 * wider guard, is documented in `tests/e2e/health-port-truth.spec.ts`.
 *
 * ## Nothing about the checks themselves is re-implemented
 *
 * The check data, the plain-language name of every check, the three groups and
 * the five FR-047 Mirror gauges are all IMPORTED. `HEALTH_CHECK_PRESENTATION`
 * is kept honest by `src/__tests__/healthPage.test.tsx`'s coverage assertion —
 * a second copy here would be a second thing for that guard to fall behind, in
 * the same way the inbound and outbound sheet lists drifted before
 * `sheetValues.ts` made them one list.
 *
 * NOTE for C2-S6: this file imports two things from `../cockpit/` (the
 * presentation maps above, and `MirrorPanel`). Retiring the cockpit means
 * moving those two, not deleting them. `PlanSheet` carries the same kind of
 * edge on `../cockpit/shared`.
 */

type ViewCheck = {
  id: string;
  subsystem: string;
  status: "healthy" | "watch" | "critical";
  score: number;
  summary: string;
  details?: HealthDashboardCheck["details"];
};

/**
 * #688, ported: a live check whose only finding is "nobody is signed in" gets
 * a door, not just a description. Demo checks carry no `details`, so this is
 * false for them.
 */
function isSignedOutCheck(check: unknown): boolean {
  if (!check || typeof check !== "object") return false;
  const details = (check as HealthDashboardCheck).details;
  return Boolean(details && details.mode === "signed_out");
}

function presentationFor(id: string) {
  return (
    HEALTH_CHECK_PRESENTATION[id] ?? {
      group: "work" as HealthGroupId,
      label: "Another check",
    }
  );
}

function needsAttention(check: ViewCheck) {
  return check.status !== "healthy";
}

function attentionLine(count: number) {
  if (count === 0) return "All good.";
  return count === 1 ? "1 thing needs a look." : `${count} things need a look.`;
}

function formatDetailValue(value: unknown) {
  if (value === null) return "null";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "(none)";
  return String(value);
}

type LocalConcern = {
  id: string;
  label: string;
  details: string;
  recoveryAction?: ReturnType<typeof resolvePendingWriteRecoveryAction>;
};

export interface HealthSheetProps {
  open: boolean;
  onClose(): void;
  selectedAreaId: string | null;
  now: Date;
}

/**
 * The whole component is the gate. Deliberately hook-free: `open` flipping
 * MOUNTS and UNMOUNTS the body below, which is what makes the body's hook
 * order stable and lets its mount effect be the "you asked" signal.
 */
export function HealthSheet({ open, ...rest }: HealthSheetProps) {
  if (!open) return null;
  return <OpenHealthSheet {...rest} />;
}

function OpenHealthSheet({
  onClose,
  selectedAreaId,
  now,
}: Omit<HealthSheetProps, "open">) {
  const { state, syncStatus, retryPendingAccountWrites } = useWorkflow();

  // The shipped derivation, not a second one — same reason PlanSheet and
  // ReviewSheet use it. Only `agingSummary` and the demo `healthChecks` are
  // read from it here.
  const vm = useMemo(
    () => buildCockpitViewModel(state, selectedAreaId, true, { now }),
    [state, selectedAreaId, now],
  );

  const [pulse, setPulse] = useState(false);
  // The one pending pulse-off timer, and whether the sheet is still mounted.
  // A check can settle after the sheet closed; neither may start or leave a
  // timer that fires once the sheet is gone.
  const pulseTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(false);
  const [checks, setChecks] = useState<
    Array<(typeof vm.healthChecks)[number] | HealthDashboardCheck>
  >(vm.healthChecks);
  const [message, setMessage] = useState<string | null>(null);
  const [purposeSamples, setPurposeSamples] = useState<MirrorPurposeSample[]>(
    [],
  );
  // #967 manual retry: busy-only local state. Success/failure is never
  // decided here — `syncStatus.pendingSaveFailed` (read fresh every render)
  // is the only truth; this just disables the button and swaps its label
  // while the existing `retryPendingAccountWrites` pass is in flight.
  const [isRetryingPendingAccountWrites, setIsRetryingPendingAccountWrites] =
    useState(false);
  const preparingRecoveryCopyRef = useRef(false);
  const [isPreparingRecoveryCopy, setIsPreparingRecoveryCopy] = useState(false);
  const [recoveryCopyMessage, setRecoveryCopyMessage] = useState<string | null>(
    null,
  );

  async function handleDownloadRecoveryCopy() {
    // Guard before React can render the disabled button: two immediate clicks
    // must still start only one local read and one download.
    if (preparingRecoveryCopyRef.current) return;
    preparingRecoveryCopyRef.current = true;
    setIsPreparingRecoveryCopy(true);
    setRecoveryCopyMessage(null);
    try {
      const result = await downloadPendingWriteRecoveryCopy();
      if (mountedRef.current) {
        setRecoveryCopyMessage(
          result === "empty"
            ? "There are no saved changes to copy here."
            : "Download started. The originals are still on this device.",
        );
      }
    } catch {
      if (mountedRef.current) {
        setRecoveryCopyMessage(
          "The copy could not be prepared. Your saved changes are unchanged.",
        );
      }
    } finally {
      preparingRecoveryCopyRef.current = false;
      if (mountedRef.current) setIsPreparingRecoveryCopy(false);
    }
  }

  async function handleRetryPendingAccountWrites() {
    setIsRetryingPendingAccountWrites(true);
    try {
      await retryPendingAccountWrites();
    } catch {
      // Best-effort, same as every other best-effort call in this file: the
      // concern's own truth (`syncStatus.pendingSaveFailed`) decides whether
      // this worked, never this promise's settlement.
    } finally {
      setIsRetryingPendingAccountWrites(false);
    }
  }

  async function runSystemCheck() {
    setPulse(true);
    setMessage(null);
    try {
      const client = createSupabaseBrowserClient();
      if (!client) {
        // #692, ported verbatim: the person is told where their work went,
        // not which mode the code took.
        setMessage("Checked. Your work is kept on this device.");
        return;
      }
      const result = await getHealthDashboard(client);
      setChecks(result.checks);
      setMessage(
        result.persistence === "persisted"
          ? "Checked. A record of this check was saved to your account."
          : (result.persistenceMessage ??
              (result.provider === "mock"
                ? "Checked. Your work is kept on this device."
                : "Checked. No record of this check was saved.")),
      );
    } catch {
      setMessage("The check could not finish. Close this and open it again.");
    } finally {
      if (mountedRef.current) {
        if (pulseTimerRef.current !== null) {
          window.clearTimeout(pulseTimerRef.current);
        }
        pulseTimerRef.current = window.setTimeout(() => {
          pulseTimerRef.current = null;
          setPulse(false);
        }, 1400);
      }
    }
  }

  // Mounting IS opening — see this file's doc comment. A home render never
  // reaches here, so this effect cannot fire unasked.
  useEffect(() => {
    let cancelled = false;
    mountedRef.current = true;
    void runSystemCheck();
    void readPurposeGaugeSamples(createSupabaseBrowserClient()).then(
      (samples) => {
        if (!cancelled) setPurposeSamples(samples);
      },
    );
    return () => {
      cancelled = true;
      mountedRef.current = false;
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
        pulseTimerRef.current = null;
      }
    };
  }, []);

  const viewChecks = checks as ViewCheck[];
  const saveNotice =
    syncStatus.pendingSaveFailed && resolveDeviceSaveNotice(syncStatus);

  const unlinkedNotice = resolveUnlinkedWorkNotice(syncStatus);

  const localConcerns: Array<LocalConcern> = [];
  // One concern, not two, when that work is all there is to say.
  if (saveNotice && saveNotice.message !== unlinkedNotice)
    localConcerns.push({
      id: "health-save-concern",
      label: "Saving your work",
      details: saveNotice.message,
      recoveryAction: resolvePendingWriteRecoveryAction(syncStatus),
    });
  if (
    syncStatus.pendingInvalidWork &&
    syncStatus.storage !== "blocked" &&
    (!saveNotice || saveNotice.message !== ACCOUNT_SAVED_WORK_NEEDS_REPAIR)
  )
    localConcerns.push({
      id: "health-invalid-concern",
      label: "Changes kept on this device",
      details: ACCOUNT_SAVED_WORK_NEEDS_REPAIR,
      recoveryAction: "download",
    });
  if (unlinkedNotice)
    localConcerns.push({
      id: "health-unlinked-concern",
      label: "Work without its task",
      details: unlinkedNotice,
      recoveryAction: "download",
    });
  const unfoundNotice = resolveUnfoundWorkNotice(syncStatus);
  if (unfoundNotice)
    localConcerns.push({
      id: "health-unfound-concern",
      label: "Work saved while signed out",
      details: unfoundNotice,
      recoveryAction: "download",
    });

  const critical = viewChecks.filter(
    (check) => check.status === "critical",
  ).length;
  const watch = viewChecks.filter((check) => check.status === "watch").length;
  const healthy = viewChecks.filter(
    (check) => check.status === "healthy",
  ).length;
  const localConcernCount = localConcerns.length;
  const attention = critical + watch + localConcernCount;
  const score = Math.round(
    viewChecks.reduce((sum, check) => sum + check.score, 0) /
      Math.max(viewChecks.length, 1),
  );

  // #692 glance layer, ported unchanged in meaning: the headline answers "is
  // everything working" and the line under it answers "does anything need me".
  // The 0-100 score stays in the developer layer, where it was moved because
  // it has no meaning the reader can act on.
  const headline =
    attention === 0
      ? "Everything is working"
      : attention === 1
        ? "1 thing needs a look"
        : `${attention} things need a look`;
  const visibleNeedsYou = viewChecks
    .filter(needsAttention)
    .map((check) => presentationFor(check.id).label);
  const needsYou =
    attention === 0
      ? "Nothing needs you right now."
      : `Needs a look: ${[
          ...visibleNeedsYou,
          ...localConcerns.map((concern) => concern.label),
        ].join(", ")}.`;

  const groups = HEALTH_GROUPS.map((group) => {
    const groupChecks = viewChecks.filter(
      (check) => presentationFor(check.id).group === group.id,
    );
    const groupConcerns =
      group.id === "work" ? localConcerns : ([] as Array<LocalConcern>);
    return {
      ...group,
      checks: groupChecks,
      concerns: groupConcerns,
      attention:
        groupChecks.filter(needsAttention).length + groupConcerns.length,
    };
  }).filter((group) => group.checks.length > 0 || group.concerns.length > 0);

  const agingAttention =
    vm.agingSummary.agingWaitingOnCount + vm.agingSummary.staleCommitmentCount;

  return (
    <MomentSheet
      // This body only exists while Health is open, so the shell is always on.
      open
      title="How LifeOS is doing"
      onClose={onClose}
      width="wide"
    >
      <div className="grid gap-6" data-testid="health-sheet">
        {/* GLANCE layer — one calm read, at the top of the sheet where the eye
            lands. The legacy screen put this in a sticky left column of a
            two-column page; a sheet is one column, so it becomes the first
            band instead. */}
        <div className="grid justify-items-center gap-0 text-center">
          <button
            type="button"
            onClick={() => {
              void runSystemCheck();
            }}
            aria-label={`Check the system again. ${headline}. ${needsYou}`}
            style={{
              boxShadow:
                "0 0 0 6px color-mix(in oklch, var(--grn-fg) 14%, transparent)",
            }}
            className={cn(
              "grid size-40 place-items-center rounded-full border bg-[var(--sf)] sm:size-48",
              attention === 0
                ? "border-[var(--grn-rng)] text-[var(--grn-fg)]"
                : "border-[var(--amb-rng)] text-[var(--amb-fg)]",
              pulse && "animate-pulse",
            )}
            data-testid="health-sheet-glance"
          >
            <HeartPulse size={56} />
          </button>
          <h3
            className="moments-card-title mt-5"
            data-testid="health-sheet-headline"
          >
            {headline}
          </h3>
          <p
            className="mt-2 max-w-[28ch] text-sm text-muted-foreground"
            data-testid="health-sheet-needs-you"
          >
            {needsYou}
          </p>
        </div>

        {/* DETAIL layer — grouped, opened on demand. Every check is reachable;
            nothing is truncated. */}
        <div className="grid gap-3">
          {groups.map((group) => (
            <details
              key={group.id}
              className="group rounded-2xl border border-border bg-muted/30 p-4"
              data-testid={`health-sheet-group-${group.id}`}
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 [&::-webkit-details-marker]:hidden">
                <span className="flex min-w-0 flex-col text-left">
                  <span className="font-bold">{group.label}</span>
                  <span className="mt-1 text-sm text-muted-foreground">
                    {attentionLine(group.attention)}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  {group.attention === 0 ? (
                    <Check className="text-[var(--grn-fg)]" size={20} />
                  ) : (
                    <TriangleAlert className="text-[var(--amb-fg)]" size={20} />
                  )}
                  <ChevronDown
                    aria-hidden
                    size={18}
                    className="text-muted-foreground transition-transform group-open:rotate-180 motion-reduce:transition-none"
                  />
                </span>
              </summary>
              <div className="mt-3 grid gap-3 border-t border-border pt-3">
                {group.checks.map((check) => (
                  <div key={check.id}>
                    <p className="text-sm font-semibold">
                      {presentationFor(check.id).label}
                    </p>
                    <p className="mt-0.5 text-sm text-muted-foreground">
                      {check.summary}
                    </p>
                    {/* #688's sign-in door, ported. The `next` now points at
                        this sheet's own URL rather than `/health`, so signing
                        in returns the person to where they actually were. */}
                    {isSignedOutCheck(check) ? (
                      <Link
                        href="/login?next=%2F%3Fsheet%3Dhealth"
                        className="mt-1 inline-flex text-sm font-semibold underline underline-offset-2"
                        data-testid={`health-sheet-signin-link-${check.id}`}
                      >
                        Sign in
                      </Link>
                    ) : null}
                  </div>
                ))}
                {group.concerns.map((concern) => (
                  <div key={concern.id}>
                    <p className="text-sm font-semibold">{concern.label}</p>
                    <p className="mt-0.5 text-sm text-muted-foreground">
                      {concern.details}
                    </p>
                    {concern.recoveryAction === "retry" ? (
                      <button
                        type="button"
                        onClick={() => {
                          void handleRetryPendingAccountWrites();
                        }}
                        disabled={isRetryingPendingAccountWrites}
                        className={cn(
                          HIT_TARGET_MIN,
                          "mt-2 inline-flex touch-manipulation items-center justify-center gap-2 rounded-full bg-[var(--btn)] px-5 font-bold text-[var(--btn-fg)] disabled:cursor-not-allowed disabled:opacity-50",
                        )}
                        data-testid="health-sheet-retry-save"
                      >
                        <RefreshCw size={18} aria-hidden />
                        {isRetryingPendingAccountWrites
                          ? "Trying to save..."
                          : "Try saving again"}
                      </button>
                    ) : null}
                    {/* The copy includes all visible queued work. Offer it once. */}
                    {concern.recoveryAction === "download" &&
                    concern ===
                      group.concerns.find(
                        (item) => item.recoveryAction === "download",
                      ) ? (
                      <>
                        <p
                          id="health-save-copy-details"
                          className="mt-2 text-sm text-muted-foreground"
                        >
                          Keep a copy of these saved changes. The originals stay
                          on this device.
                        </p>
                        <button
                          type="button"
                          onClick={() => {
                            void handleDownloadRecoveryCopy();
                          }}
                          disabled={isPreparingRecoveryCopy}
                          aria-describedby="health-save-copy-details"
                          className={cn(
                            HIT_TARGET_MIN,
                            "mt-2 inline-flex touch-manipulation items-center justify-center gap-2 rounded-full bg-[var(--btn)] px-5 font-bold text-[var(--btn-fg)] disabled:cursor-not-allowed disabled:opacity-50",
                          )}
                          data-testid="health-sheet-download-copy"
                        >
                          <Download size={18} aria-hidden />
                          {isPreparingRecoveryCopy
                            ? "Preparing copy..."
                            : "Download a copy"}
                        </button>
                        <p
                          role="status"
                          aria-live="polite"
                          className="mt-2 text-sm text-muted-foreground"
                        >
                          {recoveryCopyMessage}
                        </p>
                      </>
                    ) : null}
                  </div>
                ))}
              </div>
            </details>
          ))}

          <div
            data-testid="health-sheet-aging-signals"
            className="rounded-2xl border border-border bg-muted/30 p-4"
          >
            <div className="flex items-center justify-between">
              <span className="font-bold">People &amp; commitments</span>
              <Users
                className={
                  agingAttention === 0
                    ? "text-[var(--grn-fg)]"
                    : "text-[var(--amb-fg)]"
                }
                size={20}
              />
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {agingAttention === 0
                ? "Nothing has been waiting on someone else for too long."
                : `${vm.agingSummary.agingWaitingOnCount} waiting on someone else · ${
                    vm.agingSummary.staleCommitmentCount
                  } promise${
                    vm.agingSummary.staleCommitmentCount === 1 ? "" : "s"
                  } going quiet`}
            </p>
          </div>

          <div>
            <button
              type="button"
              onClick={() => {
                void runSystemCheck();
              }}
              className={cn(
                HIT_TARGET_MIN,
                "inline-flex touch-manipulation items-center justify-center gap-2 rounded-full bg-[var(--btn)] px-5 font-bold text-[var(--btn-fg)]",
              )}
              data-testid="health-sheet-check-again"
            >
              <RefreshCw size={18} aria-hidden />
              Check again
            </button>
          </div>
          {message ? (
            <p
              className="text-sm text-muted-foreground"
              data-testid="health-sheet-message"
            >
              {message}
            </p>
          ) : null}

          {/* FR-047 — the same panel, imported. Observation-only, asked-only. */}
          <MirrorPanel samples={purposeSamples} />

          {/* DEVELOPER layer (#692 / NFR-006): the only place technical names,
              raw statuses, scores and the `details` payload may appear. The
              dashed border marks it as diagnostic rather than ordinary user
              copy. */}
          <details
            className="rounded-[var(--surface-radius-sm)] border border-dashed border-border bg-muted/30 p-4 text-muted-foreground"
            data-testid="health-sheet-developer-details"
          >
            <summary className="flex cursor-pointer list-none items-center gap-2 font-semibold text-foreground [&::-webkit-details-marker]:hidden">
              <Wrench aria-hidden size={16} className="text-muted-foreground" />
              Developer details
            </summary>
            <p className="mt-2 text-xs">
              Technical names and raw values, for someone debugging LifeOS. You
              do not need any of this for normal use.
            </p>
            <p className="mono mt-2 text-xs">
              overall score {score}/100 · {healthy} healthy · {watch} watch ·{" "}
              {critical} critical
            </p>
            <div className="mt-3 grid gap-2">
              {viewChecks.map((check) => (
                <div
                  key={check.id}
                  className="rounded-[var(--surface-radius-sm)] border border-border p-3"
                >
                  <p className="mono text-xs text-foreground">
                    {check.subsystem} · {check.status} · {check.score}
                  </p>
                  <p className="mt-1 text-sm">{check.summary}</p>
                  {check.details ? (
                    <dl className="mono mt-2 grid gap-1 text-xs">
                      {Object.entries(check.details)
                        .filter(([key]) => key !== "summary")
                        .map(([key, value]) => (
                          <div key={key} className="flex gap-2">
                            <dt className="shrink-0">{key}</dt>
                            <dd className="min-w-0 break-words">
                              {formatDetailValue(value)}
                            </dd>
                          </div>
                        ))}
                    </dl>
                  ) : null}
                </div>
              ))}
            </div>
          </details>
        </div>
      </div>
    </MomentSheet>
  );
}
