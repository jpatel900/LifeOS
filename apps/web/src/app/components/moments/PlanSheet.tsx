"use client";

import {
  FIRST_MOVE_IN_THIS_TAB,
  GOOGLE_BACKED_BLOCK_CHANGE_REFUSED,
} from "@/lib/statusVocabulary";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, Ref } from "react";
import type { Task } from "@lifeos/schemas";
import type { Phase2MockArea } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useWorkflow } from "@/lib/WorkflowContext";
import { buildCockpitViewModel } from "@/lib/cockpit/viewModel";
import { stableWorkflowKey } from "@/lib/workflowContext/reducerCore";
import { selectTasksToPlace } from "@/lib/workflow/planStatus";
import { proposalTimeHasPassed } from "@/lib/workflow/planning";
// Issue #984: a direct submodule import, not an addition to the frozen
// `workflow.ts` barrel `useWorkflow` itself imports from.
import type { TaskEditFieldErrors } from "@/lib/workflow/taskEditing";
import {
  localDayStampFromDueAt,
  localNoonIsoForDay,
} from "@/lib/workflow/backToday";
import { Button } from "@/components/ui/button";
import { useCalendarCancellationWarning } from "../useCalendarCancellationWarning";
import { GoogleCalendarApprovalBridge } from "../GoogleCalendarApprovalBridge";
// Reused, not re-derived: the same hour label, the same estimate fallback and
// the same proposal-length maths the legacy Plan screen uses, so the ported
// surface can never round or name a time differently from the one it replaces.
import {
  formatHour,
  halfHourLater,
  moveNotice,
  proposalDayPrefix,
  proposalMinutes,
} from "../cockpit/shared";
import { deviceTaskMinutes } from "@/lib/planning/taskMinutes";
import { formatClock } from "./formatTime";
import { MomentSheet } from "./MomentSheet";
import { ScheduleList } from "./ScheduleList";
import type { ScheduleBlockVM } from "./momentsViewModel";
import { HIT_TARGET_MIN, HIT_TARGET_ROW } from "./hitTarget";
import {
  buildPlanRail,
  firstOpenHour,
  hasFirstMove,
  planRailLabel,
  type PlanRailPlacement,
} from "./planRail";

/**
 * Final UX Loop C2-S2 (#687) — the Plan surface, ported.
 *
 * ## What this replaced
 *
 * Until this slice, `PlanSheet` was a thin schedule summary with an "Open full
 * view →" link to `/calendar`, because the real Plan screen's controls were
 * unreachable from the moments home. The C2-S1 capability inventory verified
 * every one of those controls against real writes, and the owner ratified the
 * port with every legacy-only capability preserved. So the summary is now the
 * whole surface: hour-rail placement, unplan, the do-today and backlog lists,
 * the first-move prompt, proposal draft / accept / move later / reject,
 * duration recalibration, and the Google approval gate.
 *
 * ## Every write rides the path that already existed
 *
 * Nothing here invents a second placement path. Each control calls the exact
 * `useWorkflow()` action `LifeOSCockpit` wires `PlanView` to, so the durable
 * journal (`place_time_block`, `unplan_calendar_block`,
 * `time_block_proposals`, `override_records`) is reached through the shipped
 * code, not a copy of it:
 *
 * | Control | Action | Same one `LifeOSCockpit` uses |
 * | --- | --- | --- |
 * | hour row -> place | `planTaskAtHour` | `onPlan` |
 * | hour row -> take off | `unplanTask` | `onUnplan` |
 * | Save first move | `updateTaskFirstTinyStep` | `onUpdateFirstTinyStep` |
 * | Move to today | `promoteBacklogTask` | `onPromote` |
 * | Draft block | `createLocalProposalForTask` | `onCreateProposal` |
 * | Accept | `acceptLocalProposal` | `onAcceptProposal` |
 * | Move later | `editLocalProposal` (+30m) | `onNudgeProposal` |
 * | Reject | `rejectLocalProposal` | `onRejectProposal` |
 * | Use {N}m / Keep {N}m | `decideDurationRecalibration` | `onDecideRecalibration` |
 * | Approve / Cancel Google event | `GoogleCalendarApprovalBridge`, mounted | the same component |
 *
 * The view model is `buildCockpitViewModel` for the same reason — the lists
 * (`today`, `planned`, `backlog`, `proposals`) are the shipped, tested
 * derivations, and reusing them is what makes "the two surfaces show the same
 * day" true by construction rather than by inspection.
 *
 * ## FINDING 1 lives in `planRail.ts`
 *
 * The row's words and the row's tap now come from one derived action, so
 * "Drop here" over a tap that does nothing cannot recur. See that module for
 * the reasoning, including why the first-move gate itself is an owner call.
 */

export interface PlanSheetProps {
  open: boolean;
  onClose(): void;
  selectedAreaId: string | null;
  blocks: ScheduleBlockVM[];
  timeDisplay: "countdown" | "clock";
  clockReady?: boolean;
  now: Date;
  onToast?(message: string): void;
}

function SectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="moments-label">{children}</h3>;
}

function FirstMoveCard({
  taskId,
  taskTitle,
  value,
  onChange,
  onSave,
  inputRef,
}: {
  taskId: string;
  taskTitle: string;
  value: string;
  onChange(value: string): void;
  onSave(): void;
  inputRef?: Ref<HTMLInputElement>;
}) {
  const inputId = `plan-sheet-first-move-${taskId}`;
  const canSave = value.trim().length > 0;

  return (
    <div
      className="workflow-compact-item moments-row grid gap-2 p-3"
      data-testid={`plan-sheet-first-move-card-${taskId}`}
    >
      <label htmlFor={inputId} className="grid gap-2 text-sm font-semibold">
        What is the under-a-minute move that starts “{taskTitle}”?
        <input
          id={inputId}
          ref={inputRef}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder="Example: open the notes and write one bullet"
          className="min-h-11 rounded-[var(--surface-radius-sm)] border border-border bg-background px-3 outline-none focus:border-primary"
          data-testid={`plan-sheet-first-move-input-${taskId}`}
        />
      </label>
      <div>
        <Button
          type="button"
          size="sm"
          disabled={!canSave}
          onClick={onSave}
          className={cn(HIT_TARGET_MIN, "touch-manipulation")}
          data-testid={`plan-sheet-first-move-save-${taskId}`}
        >
          Save first move
        </Button>
      </div>
    </div>
  );
}

/**
 * Issue #984 — the accepted-backlog task editor's inline form.
 *
 * Title/description/area only, matching the exactly-authorized edit surface
 * — status, scheduling, project link, id, and source capture are never
 * shown here as editable because they are never touched by the write this
 * form drives (`editBacklogTask`). A project-linked task always shows the
 * "belongs to a project" note (not only after a blocked attempt), so the
 * limitation is visible before the user hits it, not just after. The note
 * never claims to know where the project lives: when the project's details
 * are not available here, the area is simply kept.
 */
function TaskEditForm({
  task,
  draft,
  errors,
  pending,
  areas,
  onChangeTitle,
  onChangeDescription,
  onChangeArea,
  onChangeDueAtDay,
  onSave,
  onCancel,
}: {
  task: Task;
  draft: {
    title: string;
    description: string;
    area_id: string;
    dueAtDay: string;
  };
  errors: TaskEditFieldErrors & { message?: string };
  pending: boolean;
  areas: Phase2MockArea[];
  onChangeTitle(value: string): void;
  onChangeDescription(value: string): void;
  onChangeArea(value: string): void;
  onChangeDueAtDay(value: string): void;
  onSave(): void;
  onCancel(): void;
}) {
  const titleId = `plan-sheet-edit-title-${task.id}`;
  const descriptionId = `plan-sheet-edit-description-${task.id}`;
  const areaId = `plan-sheet-edit-area-${task.id}`;
  const dueAtId = `plan-sheet-edit-due-at-${task.id}`;
  // FR-049 (#1025): a decision task's return day can be changed but never
  // cleared (FR-024 requires every decision to carry a deadline).
  const isDecision = task.task_type === "decision";
  const canSave = draft.title.trim().length > 0 && !pending;

  return (
    <div
      className="workflow-compact-item moments-row grid gap-3 p-3"
      data-testid={`plan-sheet-edit-form-${task.id}`}
    >
      <label htmlFor={titleId} className="grid gap-1 text-sm font-semibold">
        Title
        <input
          id={titleId}
          value={draft.title}
          onChange={(event) => onChangeTitle(event.target.value)}
          disabled={pending}
          className="min-h-11 rounded-[var(--surface-radius-sm)] border border-border bg-background px-3 outline-none focus:border-primary disabled:opacity-60"
          data-testid={`plan-sheet-edit-title-input-${task.id}`}
          aria-invalid={errors.title ? true : undefined}
        />
        {errors.title ? (
          <span className="text-xs text-destructive">{errors.title}</span>
        ) : null}
      </label>
      <label
        htmlFor={descriptionId}
        className="grid gap-1 text-sm font-semibold"
      >
        Description
        <textarea
          id={descriptionId}
          value={draft.description}
          onChange={(event) => onChangeDescription(event.target.value)}
          rows={2}
          disabled={pending}
          className="rounded-[var(--surface-radius-sm)] border border-border bg-background px-3 py-2 text-sm font-normal outline-none focus:border-primary disabled:opacity-60"
          data-testid={`plan-sheet-edit-description-input-${task.id}`}
        />
      </label>
      <label htmlFor={areaId} className="grid gap-1 text-sm font-semibold">
        Area
        <select
          id={areaId}
          value={draft.area_id}
          onChange={(event) => onChangeArea(event.target.value)}
          disabled={pending}
          className={cn(
            HIT_TARGET_ROW,
            "w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm font-normal text-foreground disabled:opacity-60",
          )}
          data-testid={`plan-sheet-edit-area-input-${task.id}`}
        >
          {areas.map((area) => (
            <option key={area.id} value={area.id}>
              {area.name}
            </option>
          ))}
        </select>
        {errors.area_id ? (
          <span className="text-xs text-destructive">{errors.area_id}</span>
        ) : null}
      </label>
      {task.project_id ? (
        <p className="text-xs text-muted-foreground">
          This task belongs to a project. Its area can only move to the area
          where that project lives. If the project&apos;s details aren&apos;t
          available, the area stays as it is.
        </p>
      ) : null}
      <label htmlFor={dueAtId} className="grid gap-1 text-sm font-semibold">
        Bring it back on
        <input
          id={dueAtId}
          type="date"
          value={draft.dueAtDay}
          onChange={(event) => onChangeDueAtDay(event.target.value)}
          disabled={pending}
          className="min-h-11 rounded-[var(--surface-radius-sm)] border border-border bg-background px-3 outline-none focus:border-primary disabled:opacity-60"
          data-testid={`plan-sheet-edit-due-at-input-${task.id}`}
        />
        {errors.due_at ? (
          <span className="text-xs text-destructive">{errors.due_at}</span>
        ) : (
          <span className="text-xs font-normal text-muted-foreground">
            {isDecision
              ? "This task's a decision, so it needs a return day — you can change it, just not clear it."
              : "Optional. It shows up in “Back today” on that day."}
          </span>
        )}
      </label>
      {errors.message ? (
        <p
          className="text-xs text-destructive"
          role="alert"
          data-testid={`plan-sheet-edit-error-${task.id}`}
        >
          {errors.message}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={!canSave}
          onClick={onSave}
          className={cn(HIT_TARGET_MIN, "touch-manipulation")}
          data-testid={`plan-sheet-edit-save-${task.id}`}
        >
          {pending ? "Saving…" : "Save"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={onCancel}
          className={cn(HIT_TARGET_MIN, "touch-manipulation")}
          data-testid={`plan-sheet-edit-cancel-${task.id}`}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

const PLACEMENT_REFUSED =
  "Couldn’t place this task. Check Today and try again.";

export function PlanSheet({
  open,
  onClose,
  selectedAreaId,
  blocks,
  timeDisplay,
  clockReady = true,
  now,
  onToast,
}: PlanSheetProps) {
  const {
    state,
    planTaskAtHour,
    unplanTask,
    promoteBacklogTask,
    updateTaskFirstTinyStep,
    createLocalProposalForTask,
    acceptLocalProposal,
    rejectLocalProposal,
    editLocalProposal,
    recalibrationForProposal,
    appliedDurationForArea,
    decideDurationRecalibration,
    editBacklogTask,
  } = useWorkflow();

  const { show: showCalendarWarning, warning: calendarWarning } =
    useCalendarCancellationWarning();
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [firstMoveDrafts, setFirstMoveDrafts] = useState<
    Record<string, string>
  >({});
  const [showEmptyHours, setShowEmptyHours] = useState(false);
  // Issue #984 — accepted-backlog task editor. `editingTaskKey` is the
  // STABLE key (survives the local -> account id swap, same as
  // `firstMoveDrafts` below), so a background sync landing mid-edit never
  // orphans the open form. `editDrafts`/`editErrors`/`editPending` are all
  // keyed the same way, one entry per task currently being edited (the UI
  // only ever opens one at a time, but nothing here assumes that).
  const [editingTaskKey, setEditingTaskKey] = useState<string | null>(null);
  const [editDrafts, setEditDrafts] = useState<
    Record<
      string,
      {
        title: string;
        description: string;
        area_id: string;
        // FR-049 (#1025): the "Bring it back on" day as the browser's own
        // `<input type="date">` value — "" means "not set". Converted to
        // the stored local-noon ISO instant (or `null`) only at save time
        // (`localNoonIsoForDay`), matching how `description`'s blank-vs-kept
        // fold happens at save too, not on every keystroke.
        dueAtDay: string;
        // Frozen at OPEN time and never re-read from the live task at save
        // time. Reading it fresh at save would let a background sync that
        // lands WHILE the form is open (first move saved, a resync,
        // anything that bumps `updated_at`) hand a stale draft the newer
        // token — silently defeating the conflict guard it exists to
        // satisfy.
        expectedUpdatedAt: string;
      }
    >
  >({});
  const [editErrors, setEditErrors] = useState<
    Record<string, TaskEditFieldErrors & { message?: string }>
  >({});
  const [editPending, setEditPending] = useState<Record<string, boolean>>({});
  // Recalibrations decided in this visit, so an answered card resolves rather
  // than re-asking — same session-scoped set LifeOSCockpit keeps.
  const [decidedRecalIds, setDecidedRecalIds] = useState<Set<string>>(
    () => new Set(),
  );
  const firstMoveInputRef = useRef<HTMLInputElement>(null);

  // A closed sheet must not reopen onto a stale selection or a half-typed
  // first move — same discipline TriageSheet applies to its map offer.
  useEffect(() => {
    if (!open) {
      setSelectedTaskId(null);
      setShowEmptyHours(false);
      setEditingTaskKey(null);
    }
  }, [open]);

  // The shipped derivation, not a second one. `dark` only picks card colors
  // this surface does not read, so its value is irrelevant here.
  const scopes = useMemo(
    () =>
      selectedAreaId === null ? state.areas.map((a) => a.id) : [selectedAreaId],
    [state.areas, selectedAreaId],
  );
  const vm = useMemo(() => {
    const views = scopes.map((id) =>
      buildCockpitViewModel(state, id, true, { now }),
    );
    return {
      planned: views
        .flatMap((view) => view.planned)
        .sort((a, b) => a.hour - b.hour),
      proposals: views
        .flatMap((view) => view.proposals)
        .sort((a, b) => a.hour - b.hour),
      backlog: views.flatMap((view) => view.backlog),
    };
  }, [scopes, state, now]);

  // NOT `vm.today` (every active task): the same `selectTasksToPlace` rule the
  // Pipeline rail's Plan badge counts with. The rail is visible behind this
  // sheet, so a badge reading 0 beside a row here is a contradiction one glance
  // catches — and it was reachable (KNOWN_ISSUES row 11). Pinned by
  // `lib/workflow/planStatus.test.ts`.
  const toPlace = useMemo(
    () => scopes.flatMap((id) => selectTasksToPlace(state, id, now)),
    [state, scopes, now],
  );

  const onlyReadyTaskId = toPlace.length === 1 ? toPlace[0].id : null;
  const taskIdToPlace = selectedTaskId ?? onlyReadyTaskId;
  const taskToPlace = toPlace.find((task) => task.id === taskIdToPlace) ?? null;

  const placements: PlanRailPlacement[] = vm.planned;
  const openHour = firstOpenHour(placements, now);
  const rail = useMemo(
    () =>
      buildPlanRail({
        now,
        placements,
        proposalHours: vm.proposals.map((item) => item.hour),
        taskToPlace,
        candidateCount: toPlace.length,
      }),
    [now, placements, vm.proposals, taskToPlace, toPlace.length],
  );

  const collapsedCount = rail.filter(
    (row) => row.collapsible && !showEmptyHours,
  ).length;

  // #886: `firstMoveDrafts` is keyed by task id, but a task's id can swap
  // (device-local -> account) mid-typing when a background sync lands —
  // the same alias `stableWorkflowKey` resolves react keys through below.
  // Routing every read AND write through this same stable identity means a
  // draft started before the swap is still found after it: the key fix on
  // the `<li>` alone does not save this text, because the draft lives in a
  // dictionary keyed by the id, not on the row itself.
  function firstMoveDraftKey(taskId: string): string {
    return stableWorkflowKey(state.accountIdByLocalId.tasks, taskId);
  }

  function saveFirstMove(taskId: string) {
    const key = firstMoveDraftKey(taskId);
    const value = firstMoveDrafts[key]?.trim();
    if (!value) return;
    updateTaskFirstTinyStep(taskId, value);
    setFirstMoveDrafts((current) => ({ ...current, [key]: "" }));
    onToast?.(FIRST_MOVE_IN_THIS_TAB);
  }

  // Issue #984 — accepted-backlog task editor. Same stable-key discipline as
  // `firstMoveDraftKey` above, for the same reason (a background sync's
  // local -> account id swap must not orphan an open edit).
  function editDraftKey(taskId: string): string {
    return stableWorkflowKey(state.accountIdByLocalId.tasks, taskId);
  }

  function startEditingTask(task: {
    id: string;
    title: string;
    description: string | null;
    area_id: string;
    due_at: string | null;
    updated_at: string;
  }) {
    const key = editDraftKey(task.id);
    setEditDrafts((current) => ({
      ...current,
      [key]: {
        title: task.title,
        description: task.description ?? "",
        area_id: task.area_id,
        dueAtDay: localDayStampFromDueAt(task.due_at) ?? "",
        expectedUpdatedAt: task.updated_at,
      },
    }));
    setEditErrors((current) => ({ ...current, [key]: {} }));
    setEditingTaskKey(key);
  }

  function cancelEditingTask(taskId: string) {
    const key = editDraftKey(taskId);
    setEditDrafts((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    setEditErrors((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    setEditingTaskKey(null);
  }

  async function saveTaskEdit(taskId: string) {
    const key = editDraftKey(taskId);
    const draft = editDrafts[key];
    if (!draft) return;

    setEditPending((current) => ({ ...current, [key]: true }));
    // `draft.expectedUpdatedAt` — frozen at open, never the live task's
    // current `updated_at`.
    const result = await editBacklogTask(taskId, {
      title: draft.title,
      description: draft.description,
      area_id: draft.area_id,
      // FR-049 (#1025): the browser's own `<input type="date">` day string
      // ("" for unset), turned into the stored local-noon ISO instant here
      // — a fresh Save always sends a concrete `due_at`, never omits it, so
      // the decision "can change but not clear" validation actually runs.
      due_at: draft.dueAtDay ? localNoonIsoForDay(draft.dueAtDay) : null,
      expected_updated_at: draft.expectedUpdatedAt,
    });
    setEditPending((current) => ({ ...current, [key]: false }));

    if (result.status === "success") {
      setEditDrafts((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
      setEditErrors((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
      setEditingTaskKey(null);
      // The label names the area ACTUALLY saved (`result.savedAreaId`,
      // workflow-space) — never `draft.area_id`, which is what was
      // REQUESTED and can differ when `areaChangeBlocked` dropped the move.
      // The tier ("account" vs "demo") is said plainly rather than
      // collapsing both into one generic "saved": the demo tier says "this
      // tab" specifically, since sessionStorage is per-tab and neither
      // another tab nor a browser restart is proven to have it. A blocked
      // move names the task's own kept area and the reason only — never
      // where the project lives, which may be unknown here.
      const areaLabel =
        state.areas.find((area) => area.id === result.savedAreaId)?.name ??
        null;
      const destination =
        result.deliveryTier === "account" ? "your account" : "this tab";
      const areaKeptNote =
        result.areaChangeBlocked && areaLabel
          ? ` Area kept as ${areaLabel} because this task belongs to a project.`
          : result.areaChangeBlocked
            ? " Area kept because this task belongs to a project."
            : "";

      // `refreshPending`: the account confirmed the write, but this tab could
      // not safely show it — the signed-in account changed, or this task
      // changed locally, during the save. The account now signed in may not
      // be the one that saved, so this copy names neither "your account" nor
      // an area label read from possibly-changed state. Reopening the editor
      // would only re-read this tab's local state, so the recovery step is a
      // reload while signed into the account that made the edit.
      if (result.refreshPending) {
        onToast?.(
          "Saved to the account used for this edit. Reload while signed into that account to confirm the latest details.",
        );
      } else if (result.areaChangeBlocked) {
        onToast?.(`Saved to ${destination}.${areaKeptNote}`);
      } else {
        onToast?.(
          areaLabel
            ? `Saved to ${destination}: ${areaLabel}`
            : `Saved to ${destination}`,
        );
      }
      return;
    }

    if (result.status === "invalid") {
      setEditErrors((current) => ({ ...current, [key]: result.errors }));
      return;
    }

    if (result.status === "conflict") {
      setEditErrors((current) => ({
        ...current,
        [key]: {
          message:
            "This task changed since you opened it. Close and reopen to see the latest, then try again.",
        },
      }));
      return;
    }

    if (result.status === "not-found") {
      cancelEditingTask(taskId);
      onToast?.("That task isn't here anymore.");
      return;
    }

    setEditErrors((current) => ({
      ...current,
      [key]: {
        message: "Couldn't save — check your connection and try again.",
      },
    }));
  }

  // FINDING 1's recovery half: a row that cannot place takes the user to the
  // field that unblocks it, rather than swallowing the tap.
  function focusFirstMove(taskId: string) {
    setSelectedTaskId(taskId);
    requestAnimationFrame(() => firstMoveInputRef.current?.focus());
  }

  async function draftBlock(taskId: string) {
    if (openHour === null) return;
    const task = state.tasks.find((item) => item.id === taskId);
    const baseMinutes = deviceTaskMinutes(task);
    const minutes =
      appliedDurationForArea(task?.area_id ?? null, baseMinutes) ?? baseMinutes;
    const start = new Date(now);
    if (openHour !== start.getHours()) start.setHours(openHour, 0, 0, 0);
    const end = new Date(start.getTime() + minutes * 60 * 1000);
    const drafted = await createLocalProposalForTask({
      taskId,
      proposedStart: start.toISOString(),
      proposedEnd: end.toISOString(),
      rationale: `Drafted a block for ${formatClock(start.toISOString())}.`,
    });
    if (drafted) onToast?.("Block drafted");
  }

  async function moveProposalLater(proposalId: string) {
    const proposal = state.timeBlockProposals.find(
      (item) => item.id === proposalId,
    );
    if (!proposal) return;
    const held = await editLocalProposal(proposalId, {
      ...halfHourLater(proposal),
      rationale: `${proposal.rationale} Moved later.`,
    });
    const notice = moveNotice(held);
    if (notice) onToast?.(notice);
  }

  const grouped = new Map<string, typeof vm.proposals>();
  for (const item of vm.proposals) {
    const group = grouped.get(item.task.id) ?? [];
    group.push(item);
    grouped.set(item.task.id, group);
  }
  const waiting = new Set(toPlace.map((task) => task.id));
  const standalone = vm.proposals.filter((item) => !waiting.has(item.task.id));
  function renderProposals(items: typeof vm.proposals, standalone = false) {
    if (!items.length) return null;
    return (
      <ul className="grid gap-2">
        {items.map(({ allDayContexts, proposal, task }) => {
          const recal = recalibrationForProposal(
            proposal.area_id,
            deviceTaskMinutes(task),
          );
          return (
            <li
              // #844 — the RENDERED identity, stable across the
              // device -> account id swap: a drafted card keeps the key
              // it was born under when the sync swaps its row id, so the
              // buttons inside are reconciled in place instead of being
              // destroyed under the user's finger mid-tap. Test ids stay
              // on the CURRENT row id on purpose — the truth spec names
              // cards by the id the account gave them.
              key={stableWorkflowKey(
                state.accountIdByLocalId.proposals,
                proposal.id,
              )}
              className="workflow-compact-item moments-row grid gap-2 p-3"
              data-testid={`plan-sheet-proposal-${proposal.id}`}
            >
              {standalone ? (
                <p className="text-sm font-semibold">{task.title}</p>
              ) : null}
              <p
                className="text-xs text-muted-foreground"
                data-testid={`plan-sheet-proposal-when-${proposal.id}`}
              >
                {/* The real clock time, not just the hour. The
                              legacy card printed `formatHour(hour)`, so
                              "Move later" — which shifts the draft by 30
                              minutes — changed nothing a reader could see.
                              `formatClock` is the same wall-clock formatter
                              the schedule rows use. */}
                {proposalDayPrefix(proposal.proposed_start, now)}
                {formatClock(proposal.proposed_start)} ·{" "}
                {proposalMinutes(proposal)} minutes
                {/* The legacy card printed the raw status word
                          (`proposed` / `edited`). The fact it carried — that
                          this draft has been moved from where it started — is
                          kept; the internal word is not. `proposed` adds
                          nothing a reader of a card headed "Drafted blocks"
                          does not already know, so it says nothing. */}
                {proposal.status === "edited" ? " · moved" : ""}
              </p>
              {allDayContexts.map((context) => (
                <p
                  key={`${proposal.id}:${context.id}`}
                  className="text-xs text-muted-foreground"
                >
                  All day that day: {context.summary}
                </p>
              ))}
              {task.first_tiny_step?.trim() ? (
                <p className="text-xs text-muted-foreground">
                  First move: {task.first_tiny_step}
                </p>
              ) : standalone ? (
                <FirstMoveCard
                  taskId={task.id}
                  taskTitle={task.title}
                  value={firstMoveDrafts[firstMoveDraftKey(task.id)] ?? ""}
                  onChange={(value) =>
                    setFirstMoveDrafts((current) => ({
                      ...current,
                      [firstMoveDraftKey(task.id)]: value,
                    }))
                  }
                  onSave={() => saveFirstMove(task.id)}
                />
              ) : null}
              {recal && !decidedRecalIds.has(proposal.id) ? (
                <div
                  className="rounded-[var(--surface-radius-sm)] border border-border p-2 text-xs"
                  data-testid={`plan-sheet-recalibration-${proposal.id}`}
                >
                  <p className="font-semibold">{recal.label}</p>
                  <p className="mt-1 text-muted-foreground">
                    Based on {recal.recalibration.sampleCount} finished focus
                    sessions in this area.
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {(
                      [
                        ["accepted", `Use ${recal.adjustedMinutes}m`],
                        ["dismissed", `Keep ${recal.estimateMinutes}m`],
                      ] as const
                    ).map(([decision, label]) => (
                      <Button
                        key={decision}
                        type="button"
                        size="sm"
                        variant={decision === "accepted" ? "default" : "ghost"}
                        onClick={() => {
                          decideDurationRecalibration(
                            {
                              proposalId: proposal.id,
                              proposedStart: proposal.proposed_start,
                              areaId: proposal.area_id,
                              recalibration: recal,
                            },
                            decision,
                          );
                          setDecidedRecalIds((current) =>
                            new Set(current).add(proposal.id),
                          );
                        }}
                        className={cn(HIT_TARGET_MIN, "touch-manipulation")}
                        data-testid={`plan-sheet-recalibration-${decision}-${proposal.id}`}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={!task.first_tiny_step?.trim()}
                  onClick={() => {
                    if (acceptLocalProposal(proposal.id)) {
                      onToast?.("Put on the rail");
                    } else {
                      onToast?.(
                        proposalTimeHasPassed(proposal, new Date())
                          ? "That time has passed. Pick an open hour instead."
                          : PLACEMENT_REFUSED,
                      );
                    }
                  }}
                  className={cn(HIT_TARGET_MIN, "touch-manipulation")}
                  data-testid={`plan-sheet-proposal-accept-${proposal.id}`}
                >
                  Put it on the rail
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => moveProposalLater(proposal.id)}
                  className={cn(HIT_TARGET_MIN, "touch-manipulation")}
                  data-testid={`plan-sheet-proposal-later-${proposal.id}`}
                >
                  Move later
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    let message = "Draft dropped";
                    const saved = await rejectLocalProposal(proposal.id, () => {
                      message = "Drop saved on this device.";
                    });
                    if (saved) onToast?.(message);
                  }}
                  className={cn(
                    HIT_TARGET_MIN,
                    "touch-manipulation text-muted-foreground",
                  )}
                  data-testid={`plan-sheet-proposal-reject-${proposal.id}`}
                >
                  Drop it
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    );
  }

  // A direct link still opens the dialog in the server HTML. Only the
  // time-dependent content needs to wait for the local clock.
  if (!clockReady) {
    return (
      <MomentSheet open={open} title="Plan" onClose={onClose} width="wide">
        <p role="status" className="text-sm text-muted-foreground">
          Checking local time…
        </p>
      </MomentSheet>
    );
  }

  return (
    <MomentSheet open={open} title="Plan" onClose={onClose} width="wide">
      <div
        className="grid gap-5 lg:grid-cols-[0.9fr_1.1fr]"
        data-testid="plan-sheet"
      >
        {/* Hour rail. Second on small screens (the decision comes before the
            grid), first from `lg:` up where both fit side by side — the same
            order swap the legacy Plan screen made for the same reason. */}
        {/* Explicit ordering, not a two-column wrapper: on a phone the page
            reads pick -> place -> refine (To place, the rail, then drafts,
            backlog and Google), and from `lg:` up the rail moves into its own
            tall left column beside the four decision panels. A wrapper div
            around the panels would have pushed the rail below ALL of them on
            mobile — the surface's whole point, three scrolls down. */}
        <section className="order-2 grid content-start gap-3 lg:order-1 lg:col-start-1 lg:row-span-4 lg:row-start-1">
          <div className="flex items-center justify-between gap-3">
            <SectionTitle>Today’s hours</SectionTitle>
            <span className="text-xs text-muted-foreground">8a–6p</span>
          </div>
          {/* What is being placed is said ONCE, here, instead of eleven times
              down the rail. The first draft repeated the task's title in every
              open row — eleven copies of the same sentence, each wrapping to
              two lines. The rows still carry the title in their aria-label, so
              a screen reader hears which task each hour would take without the
              eye having to read it over and over. */}
          {openHour === null ? (
            <p className="text-sm text-muted-foreground">
              No open hours left today.
            </p>
          ) : taskToPlace && hasFirstMove(taskToPlace) ? (
            <p
              className="text-sm text-muted-foreground"
              data-testid="plan-sheet-placing"
            >
              Placing{" "}
              <span className="font-semibold text-foreground">
                {taskToPlace.title}
              </span>
              . Pick an hour.
            </p>
          ) : null}
          <div className="grid gap-2">
            {rail.map((row) => {
              const collapsed = row.collapsible && !showEmptyHours;
              const label = planRailLabel(row.action);
              return (
                <button
                  key={row.hour}
                  type="button"
                  data-testid={`plan-sheet-hour-${row.hour}`}
                  disabled={row.action.kind === "ended"}
                  // The visible row is short; the accessible name still says
                  // which task this hour would take.
                  aria-label={
                    row.action.kind === "place"
                      ? `${formatHour(row.hour)} — tap to put “${row.action.taskTitle}” here`
                      : `${formatHour(row.hour)} — ${label}`
                  }
                  onClick={() => {
                    switch (row.action.kind) {
                      case "unplan":
                        // Calendar hunt #2: a Google-backed block leaves the
                        // rail only through "Cancel Google event".
                        if (row.placement?.block.google_event_id) {
                          onToast?.(GOOGLE_BACKED_BLOCK_CHANGE_REFUSED);
                          return;
                        }
                        unplanTask(row.action.blockId);
                        onToast?.("Taken off the rail");
                        return;
                      case "place":
                        if (!planTaskAtHour(row.action.taskId, row.hour)) {
                          onToast?.(PLACEMENT_REFUSED);
                          return;
                        }
                        setSelectedTaskId(null);
                        onToast?.("Put on the rail");
                        return;
                      case "needsFirstMove":
                        focusFirstMove(row.action.taskId);
                        return;
                      default:
                        return;
                    }
                  }}
                  className={cn(
                    HIT_TARGET_ROW,
                    "grid-cols-[52px_1fr] items-center gap-2 rounded-[var(--surface-radius-sm)] border p-3 text-left",
                    collapsed || row.action.kind === "ended"
                      ? "hidden lg:grid"
                      : "grid",
                    row.placement
                      ? "border-primary/60 bg-primary/10"
                      : row.action.kind === "place"
                        ? "border-primary/40 bg-card"
                        : "border-border bg-card",
                  )}
                >
                  <span className="text-sm text-muted-foreground">
                    {formatHour(row.hour)}
                  </span>
                  <span>
                    {row.placement ? (
                      <>
                        <span className="block text-sm font-semibold">
                          {row.placement.task.title}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {label}
                        </span>
                      </>
                    ) : (
                      <span className="text-sm text-muted-foreground">
                        {label}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
            {collapsedCount > 0 ? (
              <button
                type="button"
                onClick={() => setShowEmptyHours(true)}
                className={cn(
                  HIT_TARGET_ROW,
                  "rounded-[var(--surface-radius-sm)] border border-dashed border-border p-3 text-left text-sm font-semibold text-muted-foreground lg:hidden",
                )}
                data-testid="plan-sheet-show-empty-hours"
              >
                Show {collapsedCount} open hour
                {collapsedCount === 1 ? "" : "s"}
              </button>
            ) : null}
          </div>

          {/* The schedule readout the thin sheet used to be — kept, because
              it is the only place the rail's blocks appear with real clock
              times rather than whole hours. */}
          <div className="grid gap-2">
            <SectionTitle>On the calendar</SectionTitle>
            <ScheduleList blocks={blocks} timeDisplay={timeDisplay} now={now} />
          </div>
        </section>

        <section className="order-1 grid gap-2 lg:order-2 lg:col-start-2 lg:row-start-1">
          <SectionTitle>To place</SectionTitle>
          {taskToPlace && !hasFirstMove(taskToPlace) ? (
            <FirstMoveCard
              taskId={taskToPlace.id}
              taskTitle={taskToPlace.title}
              value={firstMoveDrafts[firstMoveDraftKey(taskToPlace.id)] ?? ""}
              inputRef={firstMoveInputRef}
              onChange={(value) =>
                setFirstMoveDrafts((current) => ({
                  ...current,
                  [firstMoveDraftKey(taskToPlace.id)]: value,
                }))
              }
              onSave={() => saveFirstMove(taskToPlace.id)}
            />
          ) : null}
          <div
            data-testid={
              vm.proposals.length ? "plan-sheet-proposals" : undefined
            }
          >
            {toPlace.length ? (
              <ul className="grid gap-2" data-testid="plan-sheet-to-place">
                {toPlace.map((task) => (
                  <li
                    // #886 — same rendered-identity contract as the proposal
                    // list below (#844): a task born on this device keeps its
                    // local id as its react key across the device -> account
                    // sync, so the row (and the button inside it) is
                    // reconciled in place instead of destroyed mid-tap.
                    key={stableWorkflowKey(
                      state.accountIdByLocalId.tasks,
                      task.id,
                    )}
                  >
                    <button
                      type="button"
                      aria-pressed={taskIdToPlace === task.id}
                      onClick={() =>
                        setSelectedTaskId(
                          selectedTaskId === task.id ? null : task.id,
                        )
                      }
                      className={cn(
                        HIT_TARGET_ROW,
                        "w-full rounded-[var(--surface-radius-sm)] border p-3 text-left",
                        taskIdToPlace === task.id
                          ? "border-primary/60 bg-primary/10"
                          : "border-border bg-card",
                      )}
                      data-testid={`plan-sheet-task-${task.id}`}
                    >
                      <span className="block text-sm font-semibold">
                        {task.title}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        about {deviceTaskMinutes(task)} minutes
                        {hasFirstMove(task)
                          ? ""
                          : " · needs a first move before it can go on the rail"}
                      </span>
                    </button>
                    {renderProposals(grouped.get(task.id) ?? [])}
                  </li>
                ))}
              </ul>
            ) : (
              <p
                className="text-sm text-muted-foreground"
                data-testid="plan-sheet-to-place-empty"
              >
                Nothing waiting to be placed.
              </p>
            )}
            {renderProposals(standalone, true)}
          </div>
        </section>

        <section className="order-3 grid gap-2 lg:col-start-2 lg:row-start-2">
          <div className="flex items-center justify-between gap-3">
            <SectionTitle>Drafted blocks</SectionTitle>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                openHour === null || !taskToPlace || !hasFirstMove(taskToPlace)
              }
              onClick={() =>
                taskToPlace && hasFirstMove(taskToPlace)
                  ? draftBlock(taskToPlace.id)
                  : undefined
              }
              className={cn(HIT_TARGET_MIN, "touch-manipulation")}
              data-testid="plan-sheet-draft-block"
            >
              Draft a block
            </Button>
          </div>
          {!vm.proposals.length ? (
            <p
              className="text-sm text-muted-foreground"
              data-testid="plan-sheet-proposals-empty"
            >
              {toPlace.length > 1
                ? "Pick something above, then draft a block for it."
                : "Draft a block to try a time before you commit to it."}
            </p>
          ) : null}
        </section>

        <section className="order-4 grid gap-2 lg:col-start-2 lg:row-start-3">
          <SectionTitle>Put off for later</SectionTitle>
          {vm.backlog.length ? (
            <ul className="grid gap-2" data-testid="plan-sheet-backlog">
              {vm.backlog.map((task) => {
                const editKey = editDraftKey(task.id);
                const draft = editDrafts[editKey];
                return (
                  <li
                    // #886 — same rendered-identity contract as the proposal
                    // list above (#844).
                    key={stableWorkflowKey(
                      state.accountIdByLocalId.tasks,
                      task.id,
                    )}
                    // `min-w-0`: a CSS grid item's default `min-width: auto`
                    // sizes it to its content's MIN-CONTENT width — for a
                    // `whitespace-nowrap` button (the shared Button
                    // primitive's own base class) holding a long task title,
                    // that min-content width is the whole unwrapped string,
                    // which forced this row (and the sheet around it) wider
                    // than a narrow viewport with no way to shrink. `min-w-0`
                    // lets the row shrink to the grid track's actual width
                    // instead.
                    className="workflow-compact-item moments-row grid min-w-0 gap-2 p-3"
                  >
                    <div className="flex min-w-0 flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!hasFirstMove(task)}
                        onClick={() => {
                          const next = promoteBacklogTask(task.id);
                          if (next === state) return;
                          if (
                            next.tasks.find((item) => item.id === task.id)
                              ?.status === "active"
                          ) {
                            onToast?.("Moved to today");
                          } else if (
                            next.wipRefusal?.refused_task_id === task.id
                          ) {
                            onToast?.(
                              "Today is full. Finish or put off a task first.",
                            );
                          }
                        }}
                        className={cn(
                          HIT_TARGET_MIN,
                          // #1011: `size="sm"` carries a fixed `h-10` —
                          // `min-h-[44px]` (HIT_TARGET_MIN) clamps the box up
                          // to 44px but does not let it grow past that for a
                          // wrapped long title, so the label painted past the
                          // box (measured live: 44px box, 57px content).
                          // `h-auto` (tailwind-merge displaces `h-10`) lets
                          // the box grow with wrapped text instead; the
                          // `whitespace-normal` below is what enables the
                          // wrap that then needs room to grow into.
                          // `wrap-anywhere`, not `break-words`: the label is
                          // an anonymous flex item of this `inline-flex`
                          // button, so its minimum width is its longest
                          // word. `break-word` leaves that minimum alone, so
                          // a long unbroken word (a pasted link, an ID)
                          // painted past the right edge. `anywhere` lowers
                          // the minimum so the word breaks inside the box.
                          "h-auto touch-manipulation min-w-0 max-w-full justify-start whitespace-normal wrap-anywhere text-left",
                        )}
                        data-testid={`plan-sheet-promote-${task.id}`}
                      >
                        Move to today: {task.title}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => startEditingTask(task)}
                        className={cn(HIT_TARGET_MIN, "touch-manipulation")}
                        data-testid={`plan-sheet-edit-${task.id}`}
                      >
                        Edit details
                      </Button>
                    </div>
                    {hasFirstMove(task) ? null : (
                      <FirstMoveCard
                        taskId={task.id}
                        taskTitle={task.title}
                        value={
                          firstMoveDrafts[firstMoveDraftKey(task.id)] ?? ""
                        }
                        onChange={(value) =>
                          setFirstMoveDrafts((current) => ({
                            ...current,
                            [firstMoveDraftKey(task.id)]: value,
                          }))
                        }
                        onSave={() => saveFirstMove(task.id)}
                      />
                    )}
                    {editingTaskKey === editKey && draft ? (
                      <TaskEditForm
                        task={task}
                        draft={draft}
                        errors={editErrors[editKey] ?? {}}
                        pending={editPending[editKey] ?? false}
                        areas={state.areas}
                        onChangeTitle={(value) =>
                          setEditDrafts((current) => ({
                            ...current,
                            [editKey]: { ...current[editKey], title: value },
                          }))
                        }
                        onChangeDescription={(value) =>
                          setEditDrafts((current) => ({
                            ...current,
                            [editKey]: {
                              ...current[editKey],
                              description: value,
                            },
                          }))
                        }
                        onChangeArea={(value) =>
                          setEditDrafts((current) => ({
                            ...current,
                            [editKey]: { ...current[editKey], area_id: value },
                          }))
                        }
                        onChangeDueAtDay={(value) =>
                          setEditDrafts((current) => ({
                            ...current,
                            [editKey]: {
                              ...current[editKey],
                              dueAtDay: value,
                            },
                          }))
                        }
                        onSave={() => saveTaskEdit(task.id)}
                        onCancel={() => cancelEditingTask(task.id)}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p
              className="text-sm text-muted-foreground"
              data-testid="plan-sheet-backlog-empty"
            >
              Nothing put off for later.
            </p>
          )}
        </section>

        <section className="order-5 grid gap-2 lg:col-start-2 lg:row-start-4">
          <SectionTitle>Google Calendar</SectionTitle>
          <p className="text-xs text-muted-foreground">
            The hours above are yours alone. Nothing reaches your Google
            Calendar until you approve it here, one block at a time.
          </p>
          <GoogleCalendarApprovalBridge
            onCalendarWarning={showCalendarWarning}
            cancelAreaId={selectedAreaId}
            proposals={vm.proposals}
            planned={vm.planned}
          />
          {calendarWarning}
        </section>
      </div>
    </MomentSheet>
  );
}
