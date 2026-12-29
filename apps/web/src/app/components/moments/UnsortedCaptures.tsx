"use client";

import { cn } from "@/lib/utils";
import { useWorkflow } from "@/lib/WorkflowContext";
import { Button } from "@/components/ui/button";
import { HIT_TARGET_MIN } from "./hitTarget";
import {
  AI_SORTING_FAILED_NOT_SORTED,
  AI_SORTING_UNAVAILABLE_NOT_SORTED,
  SORTING_TIMED_OUT_NOT_SORTED,
  sortFailureMessage,
} from "@/lib/statusVocabulary";
import { useAuthPresence } from "./useAuthPresence";
import {
  currentCaptureId,
  selectUnsortedCapturesInScope,
} from "@/lib/workflow/captureStatus";

/**
 * #703 (owner-ratified 2026-07-19) — the Sort action, shared by every triage
 * surface (the moments TriageSheet and the cockpit TriageView).
 *
 * Capture is now a pure raw save, so this is where a stored thought becomes a
 * task draft. Sort drives the shared `sortCaptureIntoDrafts`, which calls the
 * EXISTING `parseCaptureIntoDrafts` / `/api/parse-capture` path — reused, not
 * reimplemented, so untrusted capture text keeps travelling through the same
 * NS-INV-1 context-assembly authority path and INV-8 delimiting is inherited
 * rather than re-established (proved by `lib/ai/triageSortContainment.test.tsx`).
 *
 * Runs only on a tap: never on mount, never on a timer, never in the
 * background (NFR-001/NFR-005). One sort at a time (FR-026: no parse queue) —
 * but a sort in flight never blocks starting a new capture.
 *
 * Lives here rather than inline in one sheet so both triage surfaces show the
 * same rows, the same copy, and the same degraded behavior.
 */
export function UnsortedCaptures({
  areaId,
  className,
}: {
  /** Scope to one area, or null for "everything". */
  areaId: string | null;
  className?: string;
}) {
  const {
    state,
    syncStatus,
    captureParse,
    sortCaptureIntoDrafts,
    retryCaptureParseWithMock,
  } = useWorkflow();

  const { presence } = useAuthPresence();
  const storageBlocked = syncStatus?.storage === "blocked";
  const signedIn = presence.status === "signed-in";

  // C1 Target Card 4: one definition of "not sorted yet", shared with every
  // other surface that counts or names these (see lib/workflow/captureStatus).
  // It excludes both a capture a draft already points at (a successful Sort
  // visibly moves the row out of this list) and a capture an accepted task
  // points at (audit P0#3 — the item must never be offered back as undone).
  const unsortedCaptures = selectUnsortedCapturesInScope(state, areaId);

  // Progress/failure read straight off the shared `captureParse` state the
  // parse path already maintains — no second source of truth, and keyed by
  // capture id so a failure can only ever render on the row it belongs to.
  // #1091 follow-up: the id is resolved through the device -> account swap,
  // so a sort that started before sync renamed its capture still shows on
  // the renamed row.
  const sortingCaptureId =
    captureParse.phase === "parsing"
      ? currentCaptureId(state, captureParse.captureId)
      : null;
  const failedSort =
    captureParse.phase === "failed"
      ? {
          captureId: currentCaptureId(state, captureParse.captureId),
          status: captureParse.status,
          message: captureParse.message,
          canRetryWithMock: captureParse.canRetryWithMock,
        }
      : null;

  if (unsortedCaptures.length === 0) return null;

  return (
    <div
      className={cn("grid gap-2", className)}
      data-testid="triage-sheet-captures"
    >
      {/* Glance level first (NFR-006) — what these are, that they are safe,
          and what the one action does. The per-row text is the detail layer;
          the failure explanation is deeper still and only appears when there
          is something to say. */}
      <p className="text-xs font-semibold text-muted-foreground">
        Captured, not sorted yet
      </p>
      <ul className="grid gap-2">
        {unsortedCaptures.map((item) => {
          const area = state.areas.find(
            (candidate) => candidate.id === item.area_id,
          );
          const sorting = sortingCaptureId === item.id;
          const failure = failedSort?.captureId === item.id ? failedSort : null;
          const failureHeadline =
            failure?.canRetryWithMock &&
            failure.message !== SORTING_TIMED_OUT_NOT_SORTED
              ? failure.status === "ai_unavailable"
                ? AI_SORTING_UNAVAILABLE_NOT_SORTED
                : AI_SORTING_FAILED_NOT_SORTED
              : (failure?.message ?? "");

          return (
            <li
              key={item.id}
              className="workflow-compact-item grid gap-1.5 rounded-lg border border-border p-3 text-left"
              data-testid={`triage-sheet-capture-${item.id}`}
            >
              <p className="text-sm font-medium">{item.raw_text}</p>
              <p className="text-xs text-muted-foreground">
                {area ? `${area.name} · ` : ""}
                {storageBlocked
                  ? "Your original text is here."
                  : "Saved as you wrote it — sorting it into a task is the next step here."}
              </p>

              {failure ? (
                <div
                  role="status"
                  aria-live="polite"
                  className="grid gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-900 dark:text-amber-200"
                  data-testid={`triage-sheet-sort-failed-${item.id}`}
                >
                  {/* Generic glance follows status and live auth. Specific details stay below. */}
                  <p className="font-semibold">
                    {sortFailureMessage(
                      failureHeadline,
                      presence.status,
                      storageBlocked,
                    )}
                  </p>
                  <details>
                    <summary className="cursor-pointer font-semibold underline-offset-2 hover:underline">
                      What happened?
                    </summary>
                    <p className="mt-1 font-normal">
                      {sortFailureMessage(
                        failure.message,
                        presence.status,
                        storageBlocked,
                      )}
                    </p>
                  </details>
                </div>
              ) : null}

              <div className="mt-1 flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => sortCaptureIntoDrafts(item.id)}
                  disabled={sortingCaptureId !== null}
                  className={cn(HIT_TARGET_MIN, "touch-manipulation")}
                  data-testid={`triage-sheet-sort-${item.id}`}
                >
                  {sorting ? "Sorting…" : "Sort"}
                </Button>
                {failure?.canRetryWithMock && signedIn ? (
                  // The degraded choice moved here with the parse it belongs
                  // to: a synchronous, in-band alternative the person
                  // chooses, never a background retry (FR-026).
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => retryCaptureParseWithMock()}
                    disabled={sortingCaptureId !== null}
                    className={cn(HIT_TARGET_MIN, "touch-manipulation")}
                    data-testid={`triage-sheet-sort-basic-${item.id}`}
                  >
                    Try basic sorting
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
