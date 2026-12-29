"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { useWorkflow } from "@/lib/WorkflowContext";
import { Button } from "@/components/ui/button";
import { MomentSheet } from "./MomentSheet";
import { scopeAreaId } from "./pipelineCounts";
import { TaskMapDraftReview } from "./TaskMapDraftReview";
import { UnsortedCaptures } from "./UnsortedCaptures";
import { HIT_TARGET_MIN } from "./hitTarget";
import {
  captureIsInAreaScope,
  countUnsortedCapturesInScope,
  currentCaptureId,
} from "@/lib/workflow/captureStatus";
import {
  AI_SORTING_OFF_SORTED_HERE,
  AI_SORTING_UNAVAILABLE_SORTED_HERE,
} from "@/lib/statusVocabulary";
import { hasLaunchSequenceStep } from "@/lib/workflow/shared";
import { canAdmitWipTask } from "@/lib/workflow/wip";

/**
 * Bug hunt #11: why "Do today" could not put this draft on today, in plain
 * words.
 */
function doTodayRefusalMessage(
  state: Parameters<typeof canAdmitWipTask>[0],
  firstTinyStep: string | null | undefined,
): string {
  if (!hasLaunchSequenceStep(firstTinyStep)) {
    return "This needs a first move before it can go on today. Accept it to the backlog and add a first move there.";
  }
  if (!canAdmitWipTask(state)) {
    return "Today is full. Finish or put off a task first, or accept this to the backlog.";
  }
  return "This couldn't go on today. Try again, or accept it to the backlog.";
}
import { momentKeyLabel } from "@/lib/keys/keymap";

/**
 * Moments pass P5 — packet: PipelineOverview + demoted-surface sheets.
 *
 * Thin summary sheet for the Triage stage, opened from the Start moment's
 * Pipeline rail (UX-INV-5: at most 2 interactions from Today — D-3 (#483)
 * made this a single click on the rail's Triage node, since the rail is no
 * longer behind a collapsed disclosure). Lists pending capture drafts,
 * area-scoped the same way the pipeline badge counts them: when no area
 * is selected ("All areas"), both the badge and this list include every area.
 *
 * U-audit P0-2 (#552): each row now surfaces the parse's substance (area
 * dot + name, task type, first move, estimate range when present) instead
 * of just the raw captured title, and gained a "Do today" primary action.
 * "Do today" wires to `acceptTaskDraft` — the exact same `useWorkflow()`
 * action LifeOSCockpit's `TriageView` wires to `onToday`
 * (`acceptTaskDraft: (draftId) => acceptTaskDraftWithPersistence(draftId,
 * "active")` in WorkflowContext) — no new state transition invented.
 * Accept-to-backlog / reject use the existing `backlogTaskDraft` /
 * `rejectTaskDraft` actions, the same ones TriageView wires to
 * `onBacklog`/`onDrop`. `definition_of_done` is intentionally never
 * rendered here: it lives on the post-accept `Task` row, not on the
 * pre-accept `Phase2TaskDraft` this sheet lists, so "DoD when present" is
 * vacuously satisfied at this stage. Anything beyond this summary
 * (splitting, merging, editing, person-link review) stays in the full
 * Triage stage shell until P7; the "Open full view" link goes to the
 * existing `/triage` route (no new route added).
 *
 * FR-031 slice F3 (#664): "Do today" now also surfaces a one-tap "Map it"
 * offer for the task it just created — `acceptTaskDraft` returns the new
 * task's id, and the offer reuses the existing `requestTaskMapDraft` action
 * plus the same `TaskMapDraftReview` one-pass-approve surface the Flow
 * moment's manual "Draft map" button already renders
 * (`TaskMapSection.tsx`); no new draft/review plumbing. "Not now" only
 * clears local `useState` — it never calls `requestTaskMapDraft`, so
 * declining costs nothing and leaves no trace (NFR-001/NFR-005: generation
 * stays strictly on-demand, never background). The offer is local to this
 * sheet (cleared when it closes); the Flow moment's manual "Draft map"
 * button is untouched.
 *
 * #703 (owner-ratified 2026-07-19): this sheet gained the **Sort** action —
 * the app's parse trigger, relocated here from the capture pop-up. Capture is
 * now a pure raw save, so this is where a stored thought becomes a task
 * draft. Sort calls the shared `sortCaptureIntoDrafts`, which drives the
 * EXISTING `parseCaptureIntoDrafts` / `/api/parse-capture` path — reused, not
 * reimplemented, so untrusted capture text keeps travelling through the same
 * NS-INV-1 context-assembly authority path and INV-8 delimiting is inherited
 * rather than re-established (proved by
 * `lib/ai/triageSortContainment.test.tsx`). It runs only on a tap: never on
 * open, never on a timer, never in the background (NFR-001/NFR-005).
 */

export interface TriageSheetProps {
  open: boolean;
  selectedAreaId: string | null;
  onClose(): void;
  onCapture?(): void;
}

export function TriageSheet({
  open,
  selectedAreaId,
  onClose,
  onCapture,
}: TriageSheetProps) {
  const {
    state,
    syncStatus,
    captureParse,
    acceptTaskDraft,
    draftDecisionNotice,
    backlogTaskDraft,
    rejectTaskDraft,
    taskMapDraft,
    requestTaskMapDraft,
    dismissTaskMapDraft,
    approveTaskMapDraft,
  } = useWorkflow();

  // FR-031 slice F3 (#664): the one-tap "map it" offer for the task "Do
  // today" just created. Local UI state only — never persisted, never
  // reconstructed from the global `taskMapDraft` on its own, so closing the
  // sheet (see the effect below) cleanly forgets it. Holding the title
  // alongside the id lets the offer copy name the task without a re-lookup
  // once it's no longer in `pendingDrafts`.
  // Bug hunt #11: the draft whose "Do today" was just refused, and why.
  const [todayRefusal, setTodayRefusal] = useState<{
    draftId: string;
    message: string;
  } | null>(null);

  const [mapOffer, setMapOffer] = useState<{
    taskId: string;
    title: string;
  } | null>(null);

  // A closed sheet should never reopen onto a stale offer from a previous
  // visit. This only clears local UI state — an already-in-flight
  // `requestTaskMapDraft` call (if the owner tapped "Map it" then closed the
  // sheet before it resolved) keeps running; its result lands in the shared
  // `taskMapDraft` state and surfaces later wherever that task is next
  // focused (e.g. the Flow moment), same as any other on-demand draft.
  useEffect(() => {
    if (!open) {
      setMapOffer(null);
      setTodayRefusal(null);
    }
  }, [open]);

  // Match the pipeline scope: All areas and an unknown area both stay unscoped.
  const resolvedAreaId = scopeAreaId(state, selectedAreaId);

  const pendingDrafts = state.taskDrafts.filter(
    (draft) =>
      draft.status === "pending" &&
      (resolvedAreaId ? draft.area_id === resolvedAreaId : true),
  );

  // #689 (read path): raw captures used to be invisible here — the owner
  // captured a thought, followed "Decide now" into this sheet, and met
  // "Nothing waiting in triage". Every capture is persisted as a capture
  // item first (stageAndPersistRawCapture), and only a parse turns it into a
  // task draft — so until it is sorted the thought lives ONLY in
  // `captureItems`. Same area scoping as the pipeline "Capture" badge
  // (new and triage_required, excluding captures with a triage decision).
  // #703: the sheet still needs the *count* so the empty state stays honest;
  // the rows themselves (and the Sort action) live in the shared
  // UnsortedCaptures component below. C1 Target Card 4: both now read the one
  // shared definition (lib/workflow/captureStatus), so the count and the rows
  // cannot disagree, and neither can offer back a thought an accepted task
  // already came from.
  const unsortedCaptureCount = countUnsortedCapturesInScope(
    state,
    resolvedAreaId,
  );

  // Bug hunt #10: say when basic sorting stood in for AI sorting, so its
  // placeholder drafts never pass for a real sort. Basic sorting cannot
  // tell which area a thought belongs to, so it also says to check that.
  const sortNoticeInScope =
    captureParse.phase === "parsed" &&
    (!resolvedAreaId ||
      state.captureItems.some(
        (capture) =>
          capture.id === currentCaptureId(state, captureParse.captureId) &&
          captureIsInAreaScope(state, capture, resolvedAreaId),
      ));
  const sortNotice =
    sortNoticeInScope && captureParse.phase === "parsed"
      ? [
          captureParse.parser === "mock"
            ? `${
                captureParse.status === "ai_unavailable"
                  ? AI_SORTING_UNAVAILABLE_SORTED_HERE
                  : AI_SORTING_OFF_SORTED_HERE
              } Check each draft and its area before you accept it.`
            : null,
          captureParse.warning ?? null,
        ]
          .filter(Boolean)
          .join(" ")
      : "";

  const showMapOfferReady =
    mapOffer !== null &&
    taskMapDraft.phase === "ready" &&
    taskMapDraft.taskId === mapOffer.taskId;
  const mapOfferPending =
    mapOffer !== null &&
    taskMapDraft.phase === "pending" &&
    taskMapDraft.taskId === mapOffer.taskId;
  const mapOfferFailed =
    mapOffer !== null &&
    taskMapDraft.phase === "failed" &&
    taskMapDraft.taskId === mapOffer.taskId
      ? taskMapDraft.message
      : null;

  return (
    <MomentSheet open={open} title="Triage" onClose={onClose}>
      {draftDecisionNotice && (
        <p role="status" aria-label="Draft decision" className="text-sm">
          {draftDecisionNotice}
        </p>
      )}
      {mapOffer && state.tasks.some((task) => task.id === mapOffer.taskId) ? (
        <div
          className="workflow-compact-item moments-row grid gap-2 p-3"
          data-testid="triage-map-offer"
        >
          {showMapOfferReady && taskMapDraft.phase === "ready" ? (
            <TaskMapDraftReview
              draft={taskMapDraft.draft}
              onApprove={(graph) => {
                void approveTaskMapDraft(mapOffer.taskId, graph);
                setMapOffer(null);
              }}
              onDismiss={() => {
                dismissTaskMapDraft();
                setMapOffer(null);
              }}
            />
          ) : (
            <>
              <p className="text-sm font-medium">
                “{mapOffer.title}” is on today. Map it out?
              </p>
              {mapOfferFailed ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="triage-map-offer-notice"
                >
                  {mapOfferFailed}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void requestTaskMapDraft(mapOffer.taskId)}
                  disabled={mapOfferPending}
                  className={cn(HIT_TARGET_MIN, "touch-manipulation")}
                  data-testid="triage-map-offer-accept"
                >
                  {mapOfferPending ? "Mapping…" : "Map it"}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setMapOffer(null)}
                  className={cn(
                    HIT_TARGET_MIN,
                    "touch-manipulation text-muted-foreground",
                  )}
                  data-testid="triage-map-offer-dismiss"
                >
                  Not now
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}
      {pendingDrafts.length === 0 && unsortedCaptureCount === 0 ? (
        // C2-S10 (#687 round-4 fresh-eyes judge): "press C" is meaningless
        // on a touch viewport — no physical keyboard. Same split
        // StartMoment.tsx's own empty-state copy already uses (Audit #2 P2,
        // "Mobile's primary hero tells you to press a key"): a `sm:hidden`
        // tap-affordance line and a `hidden sm:block` keyboard-shortcut
        // line, never both visible at once. `data-testid` moves to the
        // wrapping element so every existing presence/visibility check
        // still finds exactly one thing regardless of viewport; the one
        // test that asserted the OLD universal wording is re-anchored to
        // the split (TriageSheet.test.tsx).
        <div
          className="text-sm text-muted-foreground"
          data-testid="triage-sheet-empty"
        >
          <p className="sm:hidden">
            Nothing waiting in triage — tap Capture below to add the first
            thing.
          </p>
          {onCapture && (
            <Button
              type="button"
              onClick={onCapture}
              className={cn(
                HIT_TARGET_MIN,
                "mt-3 touch-manipulation sm:hidden",
              )}
              data-testid="triage-sheet-open-capture"
            >
              Capture
            </Button>
          )}
          <p className="hidden sm:block">
            Nothing waiting in triage — press{" "}
            <kbd className="rounded border border-border/60 bg-black/5 px-1 text-[0.7rem] font-semibold">
              {momentKeyLabel("open-capture")}
            </kbd>{" "}
            to capture the first thing.
          </p>
        </div>
      ) : pendingDrafts.length === 0 ? null : (
        <ul className="grid gap-2" data-testid="triage-sheet-list">
          {pendingDrafts.map((draft) => {
            const area = state.areas.find((item) => item.id === draft.area_id);
            const estimateLabel =
              draft.estimated_minutes_low !== null &&
              draft.estimated_minutes_high !== null
                ? `~${draft.estimated_minutes_low}–${draft.estimated_minutes_high}m`
                : null;

            return (
              <li
                key={draft.id}
                className="workflow-compact-item moments-row grid gap-2 p-3"
                data-testid={`triage-sheet-item-${draft.id}`}
              >
                <p className="text-sm font-medium">{draft.title}</p>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {area ? (
                    <span
                      className="inline-flex items-center gap-1.5"
                      data-testid={`triage-sheet-area-${draft.id}`}
                    >
                      <span
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ background: area.color ?? undefined }}
                      />
                      {area.name}
                    </span>
                  ) : null}
                  {draft.task_type ? (
                    <span data-testid={`triage-sheet-type-${draft.id}`}>
                      {draft.task_type === "decision" ? "Decision" : "Task"}
                    </span>
                  ) : null}
                  {estimateLabel ? (
                    <span data-testid={`triage-sheet-estimate-${draft.id}`}>
                      {estimateLabel}
                    </span>
                  ) : null}
                  {draft.task_type === "decision" && draft.due_at ? (
                    // Bug hunt #16: a decision keeps this deadline when it is
                    // accepted, so show the local day before that happens.
                    <span data-testid={`triage-sheet-due-${draft.id}`}>
                      Decide by{" "}
                      {new Date(draft.due_at).toLocaleDateString(undefined, {
                        weekday: "short",
                        month: "short",
                        day: "numeric",
                      })}
                    </span>
                  ) : null}
                </div>
                {draft.first_tiny_step ? (
                  <p
                    className="text-sm text-muted-foreground"
                    data-testid={`triage-sheet-first-move-${draft.id}`}
                  >
                    First move: {draft.first_tiny_step}
                  </p>
                ) : null}
                {todayRefusal?.draftId === draft.id ? (
                  <p
                    role="status"
                    aria-live="polite"
                    className="text-sm text-muted-foreground"
                    // Not `triage-sheet-today-…`: tests select the Do today
                    // buttons by that prefix.
                    data-testid={`triage-today-refused-${draft.id}`}
                  >
                    {todayRefusal.message}
                  </p>
                ) : null}
                <div className="mt-1 flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      const taskId = acceptTaskDraft(draft.id);
                      if (taskId) {
                        setTodayRefusal(null);
                        setMapOffer({ taskId, title: draft.title });
                      } else {
                        setTodayRefusal({
                          draftId: draft.id,
                          message: doTodayRefusalMessage(
                            state,
                            draft.first_tiny_step,
                          ),
                        });
                      }
                    }}
                    className={cn(HIT_TARGET_MIN, "touch-manipulation")}
                    data-testid={`triage-sheet-today-${draft.id}`}
                  >
                    Do today
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => backlogTaskDraft(draft.id)}
                    className={cn(HIT_TARGET_MIN, "touch-manipulation")}
                    data-testid={`triage-sheet-accept-${draft.id}`}
                  >
                    Accept to backlog
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => rejectTaskDraft(draft.id)}
                    className={cn(
                      HIT_TARGET_MIN,
                      "touch-manipulation text-muted-foreground",
                    )}
                    data-testid={`triage-sheet-reject-${draft.id}`}
                  >
                    Reject
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {/* #703: the unsorted-capture rows and the Sort action that drives
          the parse live in one shared component, used by BOTH triage
          surfaces (this sheet and the cockpit TriageView) so they show the
          same rows, the same copy (#689), and the same degraded behavior.
          It renders nothing when there is nothing unsorted. */}
      {sortNotice ? (
        <p
          role="status"
          aria-live="polite"
          className="text-sm text-muted-foreground"
          // Not `triage-sheet-sort-…`: tests select Sort buttons by that
          // prefix, and this notice stays on screen between sorts.
          data-testid="triage-sort-notice"
        >
          {sortNotice}
        </p>
      ) : null}
      <UnsortedCaptures areaId={resolvedAreaId} />

      {/* #689 item 3: when signed out, say where these live, plainly, with
          the door right here.

          #737 C1 S5: it said "Saved on this device." A signed-out capture
          made online is staged in the reducer and mirrored to per-TAB
          sessionStorage — never to a device store — so "this device" claimed
          more than was true. The door and the reason for it are unchanged;
          only the claim narrowed to what actually holds. */}
      {syncStatus.signedOut ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="triage-sheet-signedout-note"
        >
          These captures are only in this browser tab.{" "}
          <Link
            href="/login?next=/"
            className="font-semibold text-foreground underline underline-offset-2"
            data-testid="triage-sheet-signin-link"
          >
            Sign in
          </Link>{" "}
          to keep captures on all your devices.
        </p>
      ) : null}

      {/* #687: the old "Open full view →" link went to `/triage`, which now
          redirects straight back to this same sheet — a circular hop. This
          sheet is the triage surface; removed. */}
    </MomentSheet>
  );
}
