"use client";

import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { momentKeyLabel } from "@/lib/keys/keymap";
import { FirstMoveCard, type FirstMoveCardMove } from "./FirstMoveCard";
import { ScheduleList } from "./ScheduleList";
import { SideRail } from "./SideRail";
import { PipelineOverview } from "./PipelineOverview";
import { FocusList } from "./FocusList";
import { HIT_TARGET_MIN } from "./hitTarget";
import type { FirstMoveVM, StartVM } from "./momentsViewModel";

/**
 * Moments pass P3 — packet: assembled moments (Start/Flow/Close + TodayMoments).
 *
 * The Start moment: first move, today's schedule, and the waiting-on/area
 * health side rail. Layout mirrors the P2 preview grid (main column + a
 * fixed-width rail). UX-INV-6: the empty state is truthful — no first move
 * queued is stated plainly, with the capture shortcut as the way out.
 *
 * Moments pass P5 added a collapsed-by-default "Pipeline" `<details>`
 * disclosure at the bottom (NFR-005): PipelineOverview rendered inside it,
 * never in the masthead and never a seventh nav item.
 *
 * D-3 (design alignment, #483) replaces that collapsed disclosure with the
 * prototype-2 stage rail, always visible (the prototype never collapses
 * it either) — still never in the masthead, still never a seventh nav
 * item. The disclosure's only interaction was expand/collapse, which
 * carried no deep-link or keyboard binding of its own (see TodayMoments'
 * deepLink handling — it targets moment/overlay/sheet, never this
 * section), so removing it drops nothing observable. The section keeps an
 * `aria-label`/sr-only heading so screen-reader users still get a "Pipeline"
 * landmark in place of the old `<summary>` text.
 *
 * S5 (#257) adds the calendar-load-aware focus budget: FirstMoveCard
 * remains the #1 focus item (it always renders `vm.firstMove`, which is
 * `vm.focusItems[0]` — see momentsViewModel's `buildFocusItems`); a
 * "Today's focus" FocusList renders the remaining in-budget items
 * (`vm.focusItems.slice(1)`) plus the over-budget `vm.deferredItems` tail,
 * visibly marked "Deferred" rather than hidden. `vm.focusDegraded` shows a
 * quiet note that a fixed default budget is in use, reusing the repo's
 * existing calm degraded-state phrasing (state the fallback plainly, keep
 * working — no guilt language).
 *
 * S6 (#258) daily brief additions — both purely additive, each independently
 * absent when its signal doesn't apply (no guilt language, no dead ends):
 * a one-line "hasn't moved in N days" note for `vm.staleProject` (omitted
 * entirely when null), and a `--state-watch` (never `--state-risk`)
 * recovery-nudge card for `vm.recoveryNudge` — a plain-language surfaced
 * suggestion for a block missed yesterday. The card's single action routes
 * to the Review sheet's task list (`onOpenRecovery`); it
 * never mutates from here.
 *
 * D-2 (design alignment, #483) — start-moment hero: a greeting
 * (`vm.greeting`) and deterministic day-synthesis sentence
 * (`vm.daySynthesis`), porting prototype-2's "Good morning, Jay." + subline
 * ahead of the FirstMoveCard. Both are computed in momentsViewModel
 * (`buildGreeting`/`buildDaySynthesis`) — pure, no AI prose, no new fetch.
 * Presentation-only: the first-move card below already carries the target
 * Start now uses the existing launch gate. Not this skips a suggestion.
 *
 * #551 (state truth, UX audit P0-1) — a capture is a real state change:
 * `vm.counts.pendingTriage > 0` now renders a clickable "N thought(s)
 * waiting for a decision." line (`onOpenTriage`) so the Start column stops
 * claiming "Nothing queued" right after the user just queued something.
 *
 * D-8 (design alignment, #483) — the hero (main/start) column must never
 * collapse to a bare text line. Three states, same card weight throughout
 * (`workflow-flagship-card moments-card moments-card--emphasis`, the exact
 * classes FirstMoveCard uses):
 *   1. `vm.firstMove` present -> FirstMoveCard, unchanged.
 *   2. No firstMove, `vm.topPendingTriageItem` present -> that item promoted
 *      into an accent "decide this next" card. Its single action is the
 *      existing `onOpenTriage` handler (opens the existing TriageSheet —
 *      see TodayMoments.tsx) — no new handler, no new navigation, no new
 *      copy implying the item is scheduled.
 *   3. Neither -> an accent empty-state card (same weight), calm
 *      capture-shortcut copy, no guilt/urgency language.
 * D-8 also hoists PipelineOverview from the bottom of the page to directly
 * under the hero, above the two-column grid, matching
 * docs/vision/prototypes/prototype-2-today-home.html's greeting -> pipe ->
 * grid order — it no longer sits in its own trailing section.
 *
 * D-8-POLISH (design alignment, #483) — the hero card and the schedule
 * label had accidental blank space, not deliberate whitespace. Root cause:
 * the two-column grid (`lg:grid-cols-[minmax(0,1fr)_20rem]`) defaults to
 * `align-items: stretch`, so whenever the SideRail column was taller than
 * the main column, the main column's nested `grid` divs were stretched to
 * match — and being `auto`-tracked grids themselves, that leftover height
 * bled into their own rows (padding out the hero card's bottom, and
 * widening the gap under "Today's schedule") rather than landing as a
 * single, intentional gap anywhere. Fix: `items-start` on both the
 * two-column grid and the main column's own `grid` wrapper, so every card
 * sizes to its own content — no fabricated height, no shrink-to-cramped.
 * Today's schedule is also now wrapped in the same `Card`/`moments-card`
 * treatment SideRail's "Waiting on"/"Areas" cards already use (previously
 * it was bare text with no boundary), so the bottom of the page reads as
 * two card-terminated columns instead of one column trailing into empty
 * canvas.
 *
 * R2-B (premium push #483, round 2) — two fixes an adversarial critic found
 * in D-8/D-2's own hero:
 *   1. Duplicated empty-state copy: D-8's empty-state card (state 3 above)
 *      restated `vm.daySynthesis` verbatim across its eyebrow/title/body —
 *      the same two facts ("nothing queued", "capture something") said
 *      four times in ~300px. `buildDaySynthesis` (start.ts) now states the
 *      fact once, plainly, with no capture call-to-action; this card now
 *      spends its eyebrow/title/body entirely on the single action
 *      ("Quick capture" / "Capture a thought" / the `C` shortcut) instead
 *      of re-describing the empty state. States 1 and 2
 *      above (a real first move, or a promoted pending-triage item) were
 *      already fine and are untouched.
 *   2. Inverted type hierarchy: `.moments-greeting` (the page's own h1) was
 *      a fixed 1.875rem with no clamp, while nested card titles
 *      (`.workflow-surface-title`, shared by FirstMoveCard and this file's
 *      other flagship cards) scale via `clamp(1.5rem, 1.1rem + 1vw, 2.4rem)`
 *      — so the card title out-sized the page h1 above ~1240px (28% larger
 *      by 2560px). `.moments-greeting` now scales too
 *      (`clamp(2rem, 1.5rem + 1vw, 3rem)`, weight 700) — the same 1vw slope
 *      as `.workflow-surface-title` plus a fixed offset, so the h1 leads by
 *      a constant, growing margin across the full 412–2560px range instead
 *      of crossing over. `.workflow-surface-title` itself is untouched
 *      (shared by CurrentBlockHero/DriftRecoveryCard/FirstMoveCard/
 *      PipelineOverview/StartMoment — out of blast-radius budget here).
 *      Folded in: "Today's focus"/"Today's schedule" section labels moved
 *      from `.moments-label` to `.workflow-page-eyebrow` — the same class
 *      already used by every card eyebrow in this column (First move,
 *      Decide this next, Quick capture, Yesterday) — so the main column
 *      reads as one eyebrow system instead of two with 3x different
 *      tracking and different greys. `.moments-label` itself is untouched
 *      (SideRail's "Waiting on"/"Areas" headings still use it — SideRail.tsx
 *      is another agent's file this round).
 *
 * R3-A (premium push #483, round 3) — issue #478's dead-space finding
 * (below Pipeline, ~200-250px of unexplained void at 1440x900 on an empty
 * day) survived three rounds of composition-only fixes because the empty
 * state genuinely had nothing else to say. The owner ratified the fix on
 * #478 directly: give the empty day a real job — explain the five pipeline
 * stages a captured thought moves through.
 *
 * R4-A (premium push #483, round 4) superseded R3-A's execution: the
 * ratified orientation content landed as a *second*, separately-carded
 * `LoopOrientation` section restating the live `PipelineOverview` rail's
 * exact taxonomy ~350px below it in this same column — one screen, two
 * renderings of "Capture · Triage · Plan · Execute · Review". `LoopOrientation`
 * is deleted; the ratified content now lives INSIDE `PipelineOverview`
 * itself, as that rail's own empty-pipeline state (every stage's count at
 * zero) — see PipelineOverview.tsx's R4-A doc comment. This column no
 * longer renders anything keyed off "is the day empty"; the rail decides
 * its own presentation from the `pipelineCounts` prop it already receives.
 */

export interface StartMomentProps {
  vm: StartVM;
  timeDisplay: "countdown" | "clock";
  now: Date;
  onStartMove(move: FirstMoveVM): void;
  onSnooze?(): void;
  onSwap(): void;
  onOpenHealth(): void;
  /** C2-S5 (#687): opens the ported All-areas surface at `?sheet=areas`. */
  onOpenAreas(): void;
  /** #1160: opens the Everything sheet at `?sheet=everything`. */
  onOpenEverything(): void;
  pipelineCounts: Record<string, number>;
  onDrillPipeline(stage: string): void;
  onOpenRecovery(taskId: string): void;
  onOpenTriage(): void;
  /**
   * FR-049 (#1025): the existing "Move to today" action (`promoteBacklogTask`)
   * for a "Back today" row — the same action `PlanSheet`'s backlog list
   * already offers, reused here rather than a second promote path.
   */
  onMoveToToday(taskId: string): void;
}

export function StartMoment({
  vm,
  timeDisplay,
  now,
  onStartMove,
  onSnooze,
  onSwap,
  onOpenHealth,
  onOpenAreas,
  onOpenEverything,
  pipelineCounts,
  onDrillPipeline,
  onOpenRecovery,
  onOpenTriage,
  onMoveToToday,
}: StartMomentProps) {
  const cardMove: FirstMoveCardMove | null = vm.firstMove
    ? {
        title: vm.firstMove.title,
        why: vm.firstMove.why,
        areaLabel: vm.firstMove.areaLabel,
        estMinutes: vm.firstMove.estMinutes,
      }
    : null;

  const recoveryNudge = vm.recoveryNudge;

  const pendingTriage = vm.counts.pendingTriage;
  const pendingTriageLine =
    pendingTriage > 0 ? (
      <button
        type="button"
        onClick={onOpenTriage}
        // #687 demo-seed follow-up: this control was unreachable in demo mode
        // before the seed (never a first move AND a pending triage draft at
        // once), so its sub-44px height went unnoticed — the seed makes it
        // reachable again (hit-target-overlap-pin.spec.ts), and a real
        // control gets the same 44px floor every other tappable control in
        // this file already has, not a re-baseline.
        className="workflow-surface-body inline-flex min-h-[44px] touch-manipulation items-center text-left text-sm text-muted-foreground underline-offset-4 hover:underline"
        data-testid="start-pending-triage"
      >
        {pendingTriage === 1
          ? "1 thought waiting for a decision."
          : `${pendingTriage} thoughts waiting for a decision.`}
      </button>
    ) : null;

  const topPendingTriageItem = vm.topPendingTriageItem;

  return (
    <div className="grid gap-6" data-testid="start-moment">
      <div className="grid gap-1" data-testid="start-hero">
        <h1 className="moments-greeting" data-testid="start-greeting">
          {vm.greeting}
        </h1>
        <p className="moments-daysynthesis" data-testid="start-day-synthesis">
          {vm.daySynthesis}
        </p>
      </div>

      <section
        aria-label="Pipeline"
        data-testid="start-moment-pipeline-rail"
        className="grid gap-2 lg:flex lg:flex-wrap lg:items-center lg:gap-x-5"
      >
        <h2 className="sr-only">Pipeline</h2>
        <PipelineOverview counts={pipelineCounts} onDrill={onDrillPipeline} />
        {/* #1160: the pipeline shows what is moving now; this opens the whole
            record, closed items included. A quiet text door, so the rail
            beside it stays the one loud thing in this section.
            At desktop width it sits BESIDE the rail, not under it: a row of
            its own pushed the side rail's Areas card down under the fixed
            capture pill at 1366x768 (moments-home-parity, #974). */}
        <button
          type="button"
          onClick={onOpenEverything}
          className="min-h-[44px] w-fit touch-manipulation text-left text-sm font-medium text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          data-testid="start-open-everything"
        >
          See everything you entered →
        </button>
      </section>

      {/* #1163: below `lg` this grid has ONE column, and `grid-cols-1` is
          `minmax(0, 1fr)`. Without it the lone implicit column is `auto`,
          which grows to the longest unbreakable line in the SideRail (a
          47-character area name in a `truncate` row) and drags the page,
          the masthead and the pipeline rail sideways at 390px. */}
      <div
        className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]"
        data-testid="start-moment-grid"
      >
        <div
          className="grid items-start gap-6"
          data-testid="start-moment-main-column"
        >
          {cardMove && vm.firstMove ? (
            <>
              <FirstMoveCard
                move={cardMove}
                onStart={() => onStartMove(vm.firstMove as FirstMoveVM)}
                onSnooze={onSnooze}
                onSwap={onSwap}
              />
              {pendingTriageLine}
            </>
          ) : topPendingTriageItem ? (
            <Card
              className="workflow-flagship-card moments-card moments-card--emphasis relative overflow-hidden p-0"
              style={{ borderColor: "var(--acc)" }}
              data-testid="start-pending-triage-card"
            >
              <CardContent className="grid gap-3 p-5 sm:p-6">
                <h2 className="workflow-surface-title moments-card-title">
                  {topPendingTriageItem.summary}
                </h2>
                <p className="workflow-surface-body text-sm text-muted-foreground tabular-nums">
                  {pendingTriage === 1
                    ? "1 thought waiting for a decision"
                    : `${pendingTriage} thoughts waiting for a decision`}
                  {topPendingTriageItem.areaLabel
                    ? ` · ${topPendingTriageItem.areaLabel}`
                    : ""}
                </p>

                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="default"
                    onClick={onOpenTriage}
                    className="min-h-[44px] touch-manipulation gap-2"
                    data-testid="start-pending-triage-action"
                  >
                    Decide now
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : (
            <Card
              className="workflow-flagship-card moments-card moments-card--emphasis relative overflow-hidden p-0"
              style={{ borderColor: "var(--acc)" }}
              data-testid="start-moment-empty"
            >
              <CardContent className="grid gap-3 p-5 sm:p-6">
                <h2 className="workflow-surface-title moments-card-title">
                  Capture a thought
                </h2>
                {/* Audit #2 P2 ("Mobile's primary hero tells you to press a
                    key"): below `sm` there is no keyboard, and the bottom
                    navigator's own "Capture" button (BottomNavigator.tsx) is
                    the real answer — this sentence used to name a shortcut
                    that does not exist on a phone and never mentioned it.
                    Same split technique as CaptureAffordance.tsx's own
                    sm:hidden / hidden sm:inline copy fork. */}
                <p className="workflow-surface-body text-sm text-muted-foreground sm:hidden">
                  Tap Capture below to open it.
                </p>
                <p className="workflow-surface-body hidden text-sm text-muted-foreground sm:block">
                  Press{" "}
                  <kbd className="rounded border border-border/60 bg-black/5 px-1 text-[0.7rem] font-semibold">
                    {momentKeyLabel("open-capture")}
                  </kbd>{" "}
                  to open capture.
                </p>
              </CardContent>
            </Card>
          )}

          {/* FR-049 (#1025): "Back today" — every put-off task whose chosen
              return day is today or earlier. Hidden entirely when empty
              (never an empty-state card): a day that hasn't arrived for
              anything is simply not worth a section. Plain copy throughout
              — no "overdue", no guilt; a passed day just means "back
              today". */}
          {vm.backToday.length > 0 ? (
            <Card
              className="workflow-support-card moments-card min-w-0"
              data-testid="start-back-today"
            >
              <CardContent className="grid min-w-0 gap-3 p-4 sm:p-5">
                <h2 className="workflow-page-eyebrow m-0">Back today</h2>
                <ul
                  className="grid min-w-0 gap-2"
                  data-testid="start-back-today-list"
                >
                  {vm.backToday.map((item) => (
                    <li
                      key={item.taskId}
                      // `min-w-0`: the same PlanSheet backlog-row fix
                      // (#1011) applies here — a grid item's default
                      // `min-width: auto` sizes it to its content's
                      // min-content width, and an unbroken long title would
                      // force this row (and the card around it) wider than
                      // a narrow viewport. `break-words` on the text spans
                      // below is the other half: it lets a single long
                      // word actually wrap once the row can shrink.
                      className="workflow-compact-item moments-row grid min-w-0 gap-2 p-3"
                      data-testid={`start-back-today-row-${item.taskId}`}
                    >
                      {/* Every grid ITEM below also needs its own `min-w-0`,
                           not only its ancestors: a CSS grid track sizes to
                           at least an item's "automatic minimum size" (its
                           min-content — which, per spec, ignores
                           `overflow-wrap`/`break-words` for ONE unbroken
                           word), so a long single-word title can force the
                           SPAN ITSELF wider than its own track even while
                           every ancestor stays correctly constrained.
                           `break-words` alone (no `min-w-0` on the item)
                           measurably still overflowed at 390px — proven by
                           `back-today.spec.ts`'s long-unbroken-title case. */}
                      <div className="grid min-w-0 gap-1">
                        <span className="min-w-0 break-words text-sm font-semibold">
                          {item.title}
                        </span>
                        <span className="min-w-0 break-words text-xs text-muted-foreground">
                          {item.areaLabel}
                        </span>
                        {item.description ? (
                          <span className="min-w-0 break-words text-xs text-muted-foreground">
                            {item.description}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={!item.canMoveToToday}
                          onClick={() => onMoveToToday(item.taskId)}
                          className={cn(HIT_TARGET_MIN, "touch-manipulation")}
                          data-testid={`start-back-today-move-${item.taskId}`}
                        >
                          Move to today
                        </Button>
                        {!item.canMoveToToday ? (
                          <span className="text-xs text-muted-foreground">
                            Needs a first move before it can go on the rail.
                          </span>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          ) : null}

          {vm.focusItems.length > 1 || vm.deferredItems.length > 0 ? (
            <section className="grid gap-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="workflow-page-eyebrow m-0">
                  Today&apos;s focus
                </h2>
                <span
                  className="text-xs text-muted-foreground tabular-nums"
                  data-testid="focus-budget-label"
                >
                  Budget: {vm.focusBudget}
                </span>
              </div>
              {vm.focusDegraded ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="focus-degraded-note"
                >
                  Calendar load is unavailable right now, so a default focus
                  budget is in use.
                </p>
              ) : null}
              <FocusList
                items={vm.focusItems.slice(1)}
                deferred={vm.deferredItems}
              />
            </section>
          ) : null}

          {recoveryNudge ? (
            <Card
              className="workflow-support-card moments-card moments-card--tint-watch relative overflow-hidden p-0"
              data-testid="start-recovery-nudge"
            >
              <CardContent className="grid gap-2 p-4 sm:p-5">
                <p className="text-sm">
                  {recoveryNudge.reason === "partial"
                    ? "Started yesterday, not finished: "
                    : "A block got missed yesterday: "}
                  <span className="font-medium">
                    {recoveryNudge.blockTitle}
                  </span>
                  .
                </p>
                <div className="mt-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onOpenRecovery(recoveryNudge.taskId)}
                    className="min-h-[44px] touch-manipulation"
                    data-testid="start-recovery-nudge-open"
                  >
                    Open in Review
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : null}

          {vm.staleProject ? (
            <p
              className="text-sm text-muted-foreground"
              data-testid="start-stale-project"
            >
              Hasn&apos;t moved in {vm.staleProject.ageDays} days:{" "}
              <span className="font-medium">{vm.staleProject.name}</span>
            </p>
          ) : null}

          <Card
            className="workflow-support-card moments-card"
            data-testid="start-schedule-card"
          >
            <CardContent className="grid gap-3 p-4 sm:p-5">
              <h2 className="workflow-page-eyebrow m-0">
                Today&apos;s schedule
              </h2>
              <ScheduleList
                blocks={vm.blocks}
                timeDisplay={timeDisplay}
                now={now}
              />
            </CardContent>
          </Card>
        </div>

        <SideRail
          waitingOn={vm.waitingOn}
          areas={vm.areas}
          onOpenHealth={onOpenHealth}
          onOpenAreas={onOpenAreas}
        />
      </div>
    </div>
  );
}
