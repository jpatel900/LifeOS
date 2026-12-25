import { taskMinutes } from "@/lib/planning/taskMinutes";
import type { WorkflowState } from "@/lib/workflow";
import type {
  Phase2MockArea,
  Phase2MockProject,
  Phase2MockTask,
} from "@/lib/types";
import {
  computeDailyFocusBudget,
  deriveFreeHoursFromBlocks,
  splitByFocusBudget,
} from "@/lib/focus/dailyFocusBudget";
import {
  countUnsortedCapturesInScope,
  selectUnsortedCaptures,
  selectUnsortedCapturesInScope,
} from "@/lib/workflow/captureStatus";
import { selectBackTodayTasks } from "@/lib/workflow/backToday";
import { canStartLate } from "@/lib/workflow/planStatus";
import { resolveSelectedArea } from "@/lib/areaAccent";
import { selectNeedsDecision } from "@/lib/workflow/reviewStatus";
import { hasLaunchSequenceStep } from "@/lib/workflow/shared";
import {
  MS_PER_DAY,
  areaName,
  buildTodayBlocks,
  findBlockByState,
  findRawBlock,
  isSameCalendarDay,
  minutesBetween,
  oldestActiveTask,
  orderedActiveTasks,
  type FirstMoveVM,
  type ScheduleBlockVM,
} from "./shared";

/**
 * Moments pass P1 — packet: Start moment view model.
 *
 * Pure selectors, no fetches/writes. Every builder here takes `state` plus
 * an injected `now: Date` and returns plain view-model data; no ambient
 * Date.now, no network, no dispatch. Rendering (packet P2) owns all
 * presentation; this module owns only "what is true right now" derivation
 * so it stays independently unit-testable and swappable once S5 scheduling
 * intelligence replaces the deterministic firstMove/drift placeholders
 * marked below.
 */

/**
 * S6 (#258) stale-project threshold: a local constant, not the S4
 * `agingRules.ts` waiting-on/commitment thresholds (that module is scoped to
 * those two task-level signals specifically) and not a `global_defaults`
 * read (no such reader exists for project staleness yet, and adding one is
 * out of scope for a read-synthesis slice). "Stale" mirrors the same
 * strict-greater-than-N-days idiom: a project exactly 7 days old is not yet
 * stale.
 */
const STALE_PROJECT_THRESHOLD_DAYS = 7;

const OPEN_TASK_STATUSES = new Set<Phase2MockTask["status"]>([
  "active",
  "backlog",
  "scheduled",
  "blocked",
]);

const CLOSED_WAITING_STATUSES = new Set<Phase2MockTask["status"]>([
  "done",
  "dropped",
  "archived",
]);

/**
 * A single ranked focus-list entry (S5, #257). Shares `FirstMoveVM`'s shape
 * deliberately: focus item 0 always *is* `firstMove` (see `buildFocusItems`
 * doc comment), so callers can treat the head of `focusItems` and
 * `StartVM.firstMove` as the same value without re-deriving anything.
 */
export type FocusItemVM = FirstMoveVM;

export interface WaitingVM {
  taskId: string;
  title: string;
  since: string | null;
  daysWaiting: number;
  status: "ok" | "watch" | "risk";
}

export interface AreaHealthVM {
  id: string;
  name: string;
  status: "ok" | "watch" | "risk" | "idle";
  note: string;
  /**
   * D-11 (design alignment, #483): the area's identity hue, read straight
   * from `Phase2MockArea.color` (see `lib/types.ts`) — the same real value
   * Settings' area registry already renders via `buildAreaAccentStyle`
   * (`lib/areaAccent.ts`). Not a new signal: every area already carries this
   * color; this VM previously just didn't pass it through.
   */
  color: string;
}

/**
 * S6 (#258): the single stalest active project, or null when no active
 * project exceeds `STALE_PROJECT_THRESHOLD_DAYS`. `ageDays` is floored, so
 * "hasn't moved in N days" always reads as a whole, truthful number.
 */
export interface StaleProjectVM {
  id: string;
  name: string;
  ageDays: number;
}

/**
 * S6 (#258): a surfaced-not-applied nudge for a block missed on the prior
 * calendar day. Review holds the linked task across calendar days.
 */
export interface RecoveryNudgeVM {
  blockTitle: string;
  taskId: string;
  reason: "missed" | "partial";
}

/**
 * D-8 (design alignment, #483): the single oldest capture still awaiting a
 * triage decision (`selectUnsortedCaptures`, the same shared definition that
 * feeds `counts.pendingTriage` and the triage sheet — one source, no new
 * signal, and no thought an accepted task already came from). Used to
 * promote a real item into the Start hero when there is no `firstMove`, so
 * the main column never collapses to a bare text line. `summary` is the raw
 * capture text truncated for card display; `areaLabel` is `""` when the
 * capture has no `area_id` (same convention as `areaName`).
 */
export interface PendingTriageItemVM {
  id: string;
  summary: string;
  areaLabel: string;
}

/**
 * FR-049 (#1025) — one put-off task whose chosen return day has arrived
 * ("Back today"). `canMoveToToday` mirrors `promoteBacklogTask`'s own
 * refusal (`hasLaunchSequenceStep`/`hasFirstMove`'s exact rule): the action
 * silently no-ops without a first move, so the card disables its button
 * instead of looking like it worked when it did not.
 */
export interface BackTodayItemVM {
  taskId: string;
  title: string;
  areaLabel: string;
  description: string | null;
  canMoveToToday: boolean;
}

export interface StartVM {
  firstMove: FirstMoveVM | null;
  blocks: ScheduleBlockVM[];
  waitingOn: WaitingVM[];
  areas: AreaHealthVM[];
  counts: {
    pendingTriage: number;
    activeTasks: number;
    todayBlocks: number;
  };
  /**
   * S5 (#257) calendar-load-aware daily focus. `focusBudget` is today's
   * 3/2/1 focus-item count (see `lib/focus/dailyFocusBudget`).
   * `focusDegraded` is true when the free-hours signal was unavailable and
   * `focusBudget` fell back to the documented default. `focusItems` is the
   * top-of-list slice within budget (item 0 === `firstMove` whenever
   * `firstMove` is non-null); `deferredItems` is the over-budget tail,
   * preserved and rendered — never hidden.
   */
  focusBudget: number;
  focusDegraded: boolean;
  focusItems: FocusItemVM[];
  deferredItems: FocusItemVM[];
  /**
   * S6 (#258) daily-brief synthesis, pure over data earlier slices already
   * created — no new fetch, no new write. `staleProject` is the single
   * stalest active project (or null: no active project qualifies, or the
   * `projects`/`tasks` signal is empty — both read as "omit the line", not
   * an error). `recoveryNudge` is present only when yesterday had a missed
   * calendar block with a linked task (or null otherwise); it is a plain
   * surfaced suggestion, never auto-applied.
   */
  staleProject: StaleProjectVM | null;
  recoveryNudge: RecoveryNudgeVM | null;
  /**
   * D-8 (design alignment, #483): the oldest pending-triage capture, or null
   * when nothing is waiting in triage. Only meaningful for the hero when
   * `firstMove` is null — see `StartMoment`'s hero-promotion branch.
   */
  topPendingTriageItem: PendingTriageItemVM | null;
  /**
   * FR-049 (#1025): every put-off task whose return day is today or
   * earlier, scoped to the selected area (or all areas — see
   * `selectBackTodayTasks`), oldest return day first. Empty when nothing
   * qualifies; the group hides itself entirely rather than rendering
   * empty (StartMoment's job, not this builder's).
   */
  backToday: BackTodayItemVM[];
  /**
   * D-2 (design alignment, #483): start-moment hero copy, porting
   * prototype-2's "Good morning, Jay." + subline. Both are pure derivations
   * — `greeting` from `now` (+ optional injected name, see `buildGreeting`),
   * `daySynthesis` from counts this same builder already computed
   * (`blocks`, `focusItems`, `focusBudget`, `deferredItems`). No AI prose,
   * no new fetch.
   */
  greeting: string;
  daySynthesis: string;
}

interface StartVMOptions {
  now: Date;
  sessionMinutes?: number;
  /** Suggestions passed over during this visit. Never changes the schedule. */
  skippedTaskIds?: ReadonlySet<string | null>;
  selectedAreaId?: string | null;
  /**
   * S5 (#257) degraded-path hook: set true when the free-hours signal is
   * known to be unavailable (e.g. calendar sync/connection down). Today
   * `deriveFreeHoursFromBlocks` reads only local `state.calendarBlocks`,
   * which is never itself "unavailable" (an empty list just means a fully
   * free day) — this flag is the explicit input that makes the degraded
   * focus-budget path reachable until a real free/busy read is plumbed
   * into the moments home, at which point its failure mode should set
   * this flag instead. Defaults to false (not degraded).
   */
  calendarUnavailable?: boolean;
  /**
   * D-2 (#483): optional display name for the hero greeting. LifeOS has no
   * user display-name field plumbed into `WorkflowContext` yet (single-user
   * app, no profile-table read) — this is an explicit injected input a
   * future caller can supply once one exists, not a new fetch added here.
   * Omitted/empty renders the time-of-day greeting alone rather than
   * fabricating a name. Defaults to `null`.
   */
  userName?: string | null;
}

/**
 * Deterministic pre-S5 firstMove precedence: now-block > upcoming-block >
 * unstarted earlier block > oldest active task > null. Replace this derivation wholesale once S5
 * scheduling intelligence exists — the precedence order is a placeholder,
 * not a product commitment.
 */
function deriveFirstMove(
  state: WorkflowState,
  blocks: ScheduleBlockVM[],
  now: Date,
  sessionMinutes?: number,
  selectedAreaId?: string | null,
): FirstMoveVM | null {
  const nowBlock = findBlockByState(blocks, "now");
  if (nowBlock) {
    const raw = findRawBlock(state, nowBlock.id);
    return {
      title: nowBlock.title,
      why: "Scheduled now",
      areaLabel: nowBlock.meta,
      estMinutes: raw
        ? minutesBetween(raw.start_at, raw.end_at)
        : taskMinutes(undefined, sessionMinutes),
      taskId: raw?.task_id ?? null,
    };
  }

  const upcomingBlock = findBlockByState(blocks, "upcoming");
  if (upcomingBlock) {
    const raw = findRawBlock(state, upcomingBlock.id);
    return {
      title: upcomingBlock.title,
      why: "Next on your schedule",
      areaLabel: upcomingBlock.meta,
      estMinutes: raw
        ? minutesBetween(raw.start_at, raw.end_at)
        : taskMinutes(undefined, sessionMinutes),
      taskId: raw?.task_id ?? null,
    };
  }

  for (const block of blocks) {
    if (block.state !== "past") continue;
    const raw = findRawBlock(state, block.id);
    if (raw?.status !== "scheduled") continue;
    const task = state.tasks.find((item) => item.id === raw.task_id);
    if (!task || !canStartLate(state, task, now)) continue;
    return {
      title: block.title,
      why: "Scheduled earlier today",
      areaLabel: block.meta,
      estMinutes: minutesBetween(raw.start_at, raw.end_at),
      taskId: task.id,
    };
  }

  const oldest = oldestActiveTask(state, now, selectedAreaId);
  if (oldest) {
    return {
      title: oldest.title,
      why: "Oldest active commitment",
      areaLabel: areaName(state.areas, oldest.area_id),
      estMinutes: taskMinutes(oldest, sessionMinutes),
      taskId: oldest.id,
    };
  }

  return null;
}

function activeTaskToFocusItem(
  task: Phase2MockTask,
  areas: Phase2MockArea[],
  sessionMinutes?: number,
): FocusItemVM {
  return {
    title: task.title,
    why: "Oldest active commitment",
    areaLabel: areaName(areas, task.area_id),
    estMinutes: taskMinutes(task, sessionMinutes),
    taskId: task.id,
  };
}

/**
 * Ranked focus-item list backing S5 (#257): item 0 is always `firstMove`
 * (converted to `FocusItemVM`, including the block-derived case where
 * `taskId` is null — a now/upcoming block with no linked task is still a
 * legitimate #1 focus item, it's just not a task). Items 1..N are the
 * remaining active tasks from `orderedActiveTasks` (oldest-first, the same
 * ranking `deriveFirstMove` already uses), skipping whichever task
 * `firstMove` already represents so it is never listed twice.
 *
 * This list is unbudgeted; callers apply `splitByFocusBudget` to get the
 * focus/deferred split.
 */
function buildFocusItems(
  state: WorkflowState,
  firstMove: FirstMoveVM | null,
  now: Date,
  sessionMinutes?: number,
  selectedAreaId?: string | null,
): FocusItemVM[] {
  const remainingTasks = orderedActiveTasks(state, now, selectedAreaId).filter(
    (task) => task.id !== firstMove?.taskId,
  );
  const remainingItems = remainingTasks.map((task) =>
    activeTaskToFocusItem(task, state.areas, sessionMinutes),
  );

  return firstMove ? [firstMove, ...remainingItems] : remainingItems;
}

/**
 * D-4 (design alignment, #483) waiting-on aging ramp: pure age (days) -> the
 * closed --state-* bucket (ok/watch/risk — never a new color axis, per
 * ADR 0004 §Decision R5 / G-UX-3). Extracted from the inline ternary this
 * builder always used, unchanged in behavior — same 3/7-day boundaries the
 * "waiting-on thresholds" tests already pin — so the SideRail row treatment
 * (color + a length-encoded age bar, porting prototype-2's `.wait .age`
 * shape) has one truthful, independently testable source for its bucket
 * instead of re-deriving it from raw days.
 */
export function waitingOnAgingBucket(daysWaiting: number): WaitingVM["status"] {
  if (daysWaiting >= 7) return "risk";
  if (daysWaiting >= 3) return "watch";
  return "ok";
}

function buildWaitingOn(state: WorkflowState, now: Date): WaitingVM[] {
  return state.tasks
    .filter(
      (task) =>
        Boolean(task.waiting_on_person_id) &&
        !CLOSED_WAITING_STATUSES.has(task.status),
    )
    .map((task): WaitingVM => {
      const since = task.waiting_on_since ?? null;
      const daysWaiting = since
        ? Math.floor((now.getTime() - new Date(since).getTime()) / MS_PER_DAY)
        : 0;

      return {
        taskId: task.id,
        title: task.title,
        since,
        daysWaiting,
        status: waitingOnAgingBucket(daysWaiting),
      };
    });
}

/**
 * Per-area health, precedence idle > risk > watch > ok (idle is checked
 * first because an area with zero open work has nothing to be at-risk
 * about, regardless of stale waiting entries left over from closed work).
 */
function buildAreaHealth(
  state: WorkflowState,
  now: Date,
  waitingOn: WaitingVM[],
): AreaHealthVM[] {
  return state.areas.map((area): AreaHealthVM => {
    const openTasks = state.tasks.filter(
      (task) => task.area_id === area.id && OPEN_TASK_STATUSES.has(task.status),
    );
    const todayBlocks = state.calendarBlocks.filter(
      (block) =>
        block.area_id === area.id &&
        block.status !== "cancelled" &&
        isSameCalendarDay(block.start_at, now),
    );
    const areaWaiting = waitingOn.filter((entry) => {
      const task = state.tasks.find((t) => t.id === entry.taskId);
      return task?.area_id === area.id;
    });
    const pendingTriage = selectUnsortedCaptures(state, area.id);

    const noteParts = [`${openTasks.length} open`];
    if (areaWaiting.length > 0) noteParts.push(`${areaWaiting.length} waiting`);
    const note = noteParts.join(" · ");

    if (openTasks.length === 0 && todayBlocks.length === 0) {
      return {
        id: area.id,
        name: area.name,
        status: "idle",
        note,
        color: area.color,
      };
    }

    if (areaWaiting.some((entry) => entry.status === "risk")) {
      return {
        id: area.id,
        name: area.name,
        status: "risk",
        note,
        color: area.color,
      };
    }

    if (
      pendingTriage.length > 0 ||
      areaWaiting.some((entry) => entry.status === "watch")
    ) {
      return {
        id: area.id,
        name: area.name,
        status: "watch",
        note,
        color: area.color,
      };
    }

    return {
      id: area.id,
      name: area.name,
      status: "ok",
      note,
      color: area.color,
    };
  });
}

/**
 * Last-activity timestamp for one project (S6, #258): the newer of the
 * project's own `updated_at` and its linked tasks' `updated_at` (a task
 * moving is real project activity even when the project row itself wasn't
 * touched). Falls back to the project's `updated_at` alone when it has no
 * linked tasks.
 */
function projectLastActivity(
  project: Phase2MockProject,
  tasks: readonly Phase2MockTask[],
): number {
  let latest = new Date(project.updated_at).getTime();
  for (const task of tasks) {
    if (task.project_id !== project.id) continue;
    const taskUpdated = new Date(task.updated_at).getTime();
    if (taskUpdated > latest) latest = taskUpdated;
  }
  return latest;
}

/**
 * S6 (#258): the single stalest active project whose age strictly exceeds
 * `STALE_PROJECT_THRESHOLD_DAYS`, or null when none qualifies. Scoped to
 * `status === "active"` projects only — a paused/done/dropped/archived
 * project reading "hasn't moved" would be misleading, not informative.
 * Ties (identical age) break on `id` ascending for a deterministic pick.
 */
function deriveStaleProject(
  state: WorkflowState,
  now: Date,
): StaleProjectVM | null {
  const nowMs = now.getTime();

  const candidates = state.projects
    .filter((project) => project.status === "active")
    .map((project) => {
      const lastActivityMs = projectLastActivity(project, state.tasks);
      const ageDays = Math.floor((nowMs - lastActivityMs) / MS_PER_DAY);
      return { project, ageDays };
    })
    .filter(({ ageDays }) => ageDays > STALE_PROJECT_THRESHOLD_DAYS);

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (b.ageDays !== a.ageDays) return b.ageDays - a.ageDays;
    return a.project.id.localeCompare(b.project.id);
  });

  const stalest = candidates[0];
  return {
    id: stalest.project.id,
    name: stalest.project.title,
    ageDays: stalest.ageDays,
  };
}

/**
 * Point to yesterday's earliest unfinished block with a task in the active
 * Review area. A partial session can leave an ordinary block missed or a
 * Google-backed block scheduled.
 */
function deriveRecoveryNudge(
  state: WorkflowState,
  now: Date,
  selectedAreaId: string | null,
): RecoveryNudgeVM | null {
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const area = resolveSelectedArea(state.areas, selectedAreaId);
  if (!area) return null;
  const decisions = new Map(
    selectNeedsDecision(state, area.id, now).map((item) => [
      item.task.id,
      item,
    ]),
  );
  const isPartial = (block: WorkflowState["calendarBlocks"][number]) =>
    !!block.task_id &&
    decisions.get(block.task_id)?.reason === "partial" &&
    decisions.get(block.task_id)?.session?.calendar_block_id === block.id;

  const missedYesterday = state.calendarBlocks
    .filter(
      (block) =>
        block.area_id === area.id &&
        ((block.status === "missed" &&
          !!block.task_id &&
          decisions.get(block.task_id)?.block?.id === block.id) ||
          (block.status === "scheduled" && isPartial(block))) &&
        block.task_id !== null &&
        state.tasks.some((task) => task.id === block.task_id) &&
        isSameCalendarDay(block.start_at, yesterday),
    )
    .sort(
      (a, b) => new Date(a.start_at).getTime() - new Date(b.start_at).getTime(),
    );

  const first = missedYesterday[0];
  const task = state.tasks.find((item) => item.id === first?.task_id);
  if (!first || !task) return null;

  return {
    blockTitle: task.title,
    taskId: task.id,
    reason: isPartial(first) ? "partial" : "missed",
  };
}

/**
 * D-8 (#483) hero card summary length: long enough to read as a real thing
 * to decide on, short enough that the promoted card never grows taller than
 * FirstMoveCard's own title+why. Matches no existing constant — this is a
 * new, purely presentational truncation point.
 */
const PENDING_TRIAGE_SUMMARY_MAX_LENGTH = 140;

function summarizeRawText(rawText: string): string {
  const trimmed = rawText.trim();
  if (trimmed.length <= PENDING_TRIAGE_SUMMARY_MAX_LENGTH) return trimmed;
  return `${trimmed.slice(0, PENDING_TRIAGE_SUMMARY_MAX_LENGTH - 1).trimEnd()}…`;
}

/**
 * D-8 (#483): the oldest capture item still awaiting a triage decision
 * (`created_at` ascending, same "oldest first" idiom `oldestActiveTask`
 * already uses) — the item that has been waiting longest is the truthful
 * "decide this next" pick. Ties break on `id` ascending for a deterministic
 * result. Returns null when nothing is pending (mirrors `counts.pendingTriage
 * === 0`).
 */
function deriveTopPendingTriageItem(
  state: WorkflowState,
  selectedAreaId: string | null,
): PendingTriageItemVM | null {
  const pending = selectUnsortedCapturesInScope(state, selectedAreaId);
  if (pending.length === 0) return null;

  const sorted = [...pending].sort((a, b) => {
    const aTime = new Date(a.created_at).getTime();
    const bTime = new Date(b.created_at).getTime();
    if (aTime !== bTime) return aTime - bTime;
    return a.id.localeCompare(b.id);
  });

  const oldest = sorted[0];
  return {
    id: oldest.id,
    summary: summarizeRawText(oldest.raw_text),
    areaLabel: areaName(state.areas, oldest.area_id),
  };
}

/**
 * FR-049 (#1025): the "Back today" group. `selectBackTodayTasks` owns the
 * pure "has this day arrived" rule and the strict area scoping (no
 * fall-back-to-all-areas — a task never appears in another area's view);
 * this builder only maps the result to view-model shape and orders it,
 * oldest return day first, so the item that has waited longest to come back
 * leads the list. Ties break on `id` ascending for a deterministic result,
 * the same idiom `deriveTopPendingTriageItem`/`deriveStaleProject` use.
 */
function buildBackToday(
  state: WorkflowState,
  now: Date,
  selectedAreaId?: string | null,
): BackTodayItemVM[] {
  const due = selectBackTodayTasks(state.tasks, selectedAreaId ?? null, now);

  const sorted = [...due].sort((a, b) => {
    const aTime = new Date(a.due_at ?? 0).getTime();
    const bTime = new Date(b.due_at ?? 0).getTime();
    if (aTime !== bTime) return aTime - bTime;
    return a.id.localeCompare(b.id);
  });

  return sorted.map((task) => ({
    taskId: task.id,
    title: task.title,
    areaLabel: areaName(state.areas, task.area_id),
    description: task.description,
    canMoveToToday: hasLaunchSequenceStep(task.first_tiny_step),
  }));
}

export type GreetingPeriod = "morning" | "afternoon" | "evening";

/**
 * D-2 (#483) time-of-day bucket for the hero greeting — local hour, same
 * `now.getHours()` idiom `TodayMoments`' `heuristicMoment` already uses so
 * "morning" here means the same thing it means for the start/flow/close
 * moment heuristic. Boundaries: morning [0,12), afternoon [12,17),
 * evening [17,24).
 */
export function greetingPeriod(now: Date): GreetingPeriod {
  const hour = now.getHours();
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  return "evening";
}

/**
 * D-2 (#483): deterministic hero greeting, porting prototype-2's
 * "Good morning, Jay." line. Pure over the injected `now` (no ambient
 * Date.now) plus an optional name — see `StartVMOptions.userName` for why
 * that input is optional and not read from a new source here. A
 * null/undefined/whitespace-only name renders the time-of-day greeting
 * alone; a real name renders "Good <period>, <name>."
 */
export function buildGreeting(now: Date, name?: string | null): string {
  const period = greetingPeriod(now);
  const trimmedName = name?.trim();
  const base = `Good ${period}`;
  return trimmedName ? `${base}, ${trimmedName}.` : `${base}.`;
}

export interface DaySynthesisInput {
  todayBlockCount: number;
  focusFilledCount: number;
  focusBudget: number;
  deferredCount: number;
  pendingTriageCount: number;
}

/**
 * D-2 (#483): deterministic day-synthesis sentence, porting prototype-2's
 * subline ("One clear block ahead of the noon call. 3 hours of focus
 * available…"). Pure over counts `buildStartVM` already derives —
 * `blocks.length` (today's schedule), and the S5 (#257) focus-budget split
 * (`focusItems.length`/`focusBudget`/`deferredItems.length`). No AI prose,
 * no new signal: every number here already exists on `StartVM` before this
 * function runs.
 *
 * Rules (in order):
 * 1. Nothing scheduled AND nothing queued for focus -> a single truthful
 *    empty-day sentence stating the fact only. It deliberately stops short
 *    of a capture call-to-action: R2-B (#483 round 2) found the hero card
 *    directly below (`StartMoment`'s `start-moment-empty` branch) restating
 *    this exact sentence — eyebrow/title/body all paraphrasing "nothing
 *    queued, capture something" — so the same page said the same two facts
 *    four times in ~300px. The fact now lives here, once; the card owns the
 *    single action (see StartMoment's empty-state doc comment).
 * 2. Otherwise, two clauses joined by an em dash: block count today
 *    ("No blocks…" / "1 block…" / "N blocks…"), then focus-slot fill
 *    ("nothing queued for focus" / "N of BUDGET focus slot(s) filled"),
 *    with a parenthetical "(N deferred)" suffix appended only when
 *    `deferredCount > 0` (never hidden — mirrors the FocusList's own
 *    never-hide-deferred rule).
 *
 * #551 (state truth, UX audit P0-1): the sentence must also account for
 * triage-pending drafts (`pendingTriageCount`, same derivation the Start
 * column's pending-triage line uses). An otherwise-empty day with pending
 * drafts must NOT claim "nothing queued" — it says the thought(s) are
 * waiting for a decision instead; any other combination appends that as a
 * second sentence.
 */
export function buildDaySynthesis(input: DaySynthesisInput): string {
  const {
    todayBlockCount,
    focusFilledCount,
    focusBudget,
    deferredCount,
    pendingTriageCount,
  } = input;

  const pendingSentence =
    pendingTriageCount === 1
      ? "1 thought waiting for a decision."
      : `${pendingTriageCount} thoughts waiting for a decision.`;

  if (todayBlockCount === 0 && focusFilledCount === 0 && deferredCount === 0) {
    if (pendingTriageCount > 0) {
      return `Nothing on the calendar yet — ${pendingSentence}`;
    }
    return "Nothing on the calendar, and nothing queued yet.";
  }

  const blocksPart =
    todayBlockCount === 0
      ? "No blocks on the calendar today"
      : `${todayBlockCount} block${todayBlockCount === 1 ? "" : "s"} on the calendar today`;

  const focusPart =
    focusFilledCount === 0
      ? "nothing queued for focus"
      : `${focusFilledCount} of ${focusBudget} focus slot${focusBudget === 1 ? "" : "s"} filled`;

  const deferredSuffix =
    deferredCount > 0 ? ` (${deferredCount} deferred)` : "";

  const base = `${blocksPart} — ${focusPart}${deferredSuffix}.`;
  return pendingTriageCount > 0 ? `${base} ${pendingSentence}` : base;
}

/** Start moment view model — today's schedule, first move, waiting-on, area health. */
export function buildStartVM(
  state: WorkflowState,
  options: StartVMOptions,
): StartVM {
  const {
    now,
    selectedAreaId = null,
    calendarUnavailable = false,
    userName = null,
  } = options;

  const blocks = buildTodayBlocks(state, now);
  const waitingOn = buildWaitingOn(state, now);
  const areas = buildAreaHealth(state, now, waitingOn);
  const skipped = options.skippedTaskIds;
  // The verdict distinguishes Skip from Partial even for an open Google block.
  const skippedBlocks = new Set(
    blocks
      .filter(
        (block) =>
          state.executionSessions.find(
            (row) => row.calendar_block_id === block.id,
          )?.outcome === "skipped",
      )
      .map((block) => block.id),
  );
  const skippedBlockTasks = new Set<string>();
  for (const id of skippedBlocks) {
    const skippedBlock = findRawBlock(state, id);
    if (!skippedBlock?.task_id) continue;
    const replaced = blocks.some((block) => {
      const raw = findRawBlock(state, block.id);
      return (
        raw &&
        raw.task_id === skippedBlock.task_id &&
        !skippedBlocks.has(raw.id) &&
        ["scheduled", "running"].includes(raw.status) &&
        Date.parse(raw.start_at) > Date.parse(skippedBlock.start_at)
      );
    });
    if (!replaced) skippedBlockTasks.add(skippedBlock.task_id);
  }
  const suggestions =
    skipped?.size || skippedBlockTasks.size
      ? {
          ...state,
          tasks: state.tasks.filter(
            (task) => !skipped?.has(task.id) && !skippedBlockTasks.has(task.id),
          ),
        }
      : state;
  const candidateBlocks =
    skipped?.size || skippedBlocks.size
      ? blocks.filter(
          (block) =>
            !skippedBlocks.has(block.id) &&
            !skipped?.has(findRawBlock(state, block.id)?.task_id ?? null),
        )
      : blocks;
  const firstMove = deriveFirstMove(
    suggestions,
    candidateBlocks,
    now,
    options.sessionMinutes,
    selectedAreaId,
  );
  // "Not this" rotates suggestions. It must never empty a nonempty list
  // when the last alternative is finished or removed.
  if (!firstMove && skipped?.size) {
    return buildStartVM(state, { ...options, skippedTaskIds: undefined });
  }

  // #1026: scoped like the triage sheet this count opens, so "N thoughts
  // waiting" and the rows behind "Decide now" can never disagree.
  const pendingTriage = countUnsortedCapturesInScope(state, selectedAreaId);
  const activeTasks = state.tasks.filter(
    (task) => task.status === "active",
  ).length;

  // S5 (#257): today's focus budget from free hours derived from today's
  // calendar blocks (see lib/focus/dailyFocusBudget for the documented
  // window/thresholds), degraded to the fixed default when the free-hours
  // signal is flagged unavailable via `calendarUnavailable`.
  const freeHours = calendarUnavailable
    ? null
    : deriveFreeHoursFromBlocks(state.calendarBlocks, now);
  const focusBudget = computeDailyFocusBudget({ freeHours });
  const focusDegraded = freeHours === null;
  const allFocusItems = buildFocusItems(
    suggestions,
    firstMove,
    now,
    options.sessionMinutes,
    selectedAreaId,
  );
  const { focus: focusItems, deferred: deferredItems } = splitByFocusBudget(
    allFocusItems,
    focusBudget,
  );

  // S6 (#258): daily-brief synthesis over data earlier slices already built —
  // no new fetch, no new write.
  const staleProject = deriveStaleProject(state, now);
  const recoveryNudge = deriveRecoveryNudge(state, now, selectedAreaId);

  // D-8 (#483): only meaningful when there is no firstMove — computed
  // unconditionally anyway since it's a cheap pure derivation and callers
  // besides StartMoment may want to know what's next regardless.
  const topPendingTriageItem = deriveTopPendingTriageItem(
    state,
    selectedAreaId,
  );

  // FR-049 (#1025): "Back today" — pure over state.tasks and now, scoped to
  // the same selectedAreaId every other area-scoped derivation here uses.
  const backToday = buildBackToday(state, now, selectedAreaId);

  // D-2 (#483) start-moment hero copy — pure over the values already
  // computed above; see `buildGreeting`/`buildDaySynthesis` doc comments.
  const greeting = buildGreeting(now, userName);
  const daySynthesis = buildDaySynthesis({
    todayBlockCount: blocks.length,
    focusFilledCount: focusItems.length,
    focusBudget,
    deferredCount: deferredItems.length,
    // #551: single-sourced — the same `pendingTriage` derivation feeding
    // `counts.pendingTriage` below, computed once above.
    pendingTriageCount: pendingTriage,
  });

  return {
    firstMove,
    blocks,
    waitingOn,
    areas,
    counts: {
      pendingTriage,
      activeTasks,
      todayBlocks: blocks.length,
    },
    focusBudget,
    focusDegraded,
    focusItems,
    deferredItems,
    staleProject,
    recoveryNudge,
    topPendingTriageItem,
    backToday,
    greeting,
    daySynthesis,
  };
}
