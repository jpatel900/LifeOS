import type {
  CalendarBlock as SharedCalendarBlock,
  Project as SharedProject,
  Task as SharedTask,
} from "@lifeos/types";

export type { Phase2TimeBlockProposal as Phase2MockTimeBlockProposal } from "@lifeos/schemas";

/**
 * Phase 2 mock-only UI view models. These are deliberately not canonical domain
 * entity exports; runtime/persisted entity types remain owned by `@lifeos/schemas`.
 */
export interface Phase2MockArea {
  id: string;
  user_id: string;
  name: string;
  color: string;
  created_at: string;
}

export type Phase2MockTask = SharedTask & {
  /**
   * The key under which this device queued the decision that creates the task.
   * Work on the task names it, so any tab can find the account task by it.
   */
  accept_write_id?: string;
  /** The proposal that same decision creates, if any. */
  accept_proposal_id?: string;
};

export type Phase2MockProject = SharedProject;

export type Phase2MockCalendarBlock = SharedCalendarBlock & {
  placement_write_id?: string;
};

export const executionSessionStatuses = [
  "running",
  "paused",
  "completed",
  "missed",
  "distracted",
  "stuck",
  "stopped",
  "partial",
  "skipped",
] as const;
export interface Phase2MockExecutionSession {
  id: string;
  user_id: string;
  area_id: string;
  task_id: string | null;
  calendar_block_id: string | null;
  planned_minutes: number | null;
  actual_minutes: number | null;
  paused_minutes?: number | null;
  distraction_minutes?: number | null;
  productivity_rating?: number | null;
  status: (typeof executionSessionStatuses)[number];
  /**
   * #737 C1 card 1 — "user-chosen outcome only, never a silent 'partial'".
   *
   * `in_progress` is DEVICE-ONLY and exists so a session that is merely
   * running carries no verdict. Before this, `startExecutionSession` opened
   * every session at `"partial"`, so an abandoned one read back as a partial
   * the user never chose (and `sessionStatusFromOutcome` turned it into a
   * phantom "running" session forever).
   *
   * It is never persisted: `execution_sessions.outcome` keeps its original
   * six-value CHECK, and the account row is only ever created from the end
   * sheet's chosen outcome.
   */
  outcome:
    | "in_progress"
    | "completed"
    | "partial"
    | "stopped"
    | "distracted"
    | "blocked"
    | "skipped";
  cap_outcome?: "cut_scope" | "deferred" | null;
  notes?: string | null;
  /**
   * When the session happened, as an absolute instant — #737 C1 re-score
   * GAP 4.
   *
   * OPTIONAL, and the absent case is decided rather than defaulted: a session
   * with no timestamp is not counted in any per-day total. The device shape
   * carried no timestamp at all before this, so an older `sessionStorage`
   * mirror can still restore one, and picking a day for it would invent the
   * fact the Close moment is supposed to report.
   *
   * Mirrors `execution_sessions.created_at` (already selected by
   * `executionSessionColumns`), so the account tier and the device tier answer
   * "which day was this?" with the same field.
   */
  created_at?: string | null;
}

export interface Phase2MockDailyReviewSummary {
  id: string;
  date: string;
  completedCount: number;
  missedCount: number;
  openCount: number;
  note?: string;
}

export interface Phase2MockWeeklyReviewSummary {
  id: string;
  weekOf: string;
  areaSummaries: {
    area_id: string;
    backlogHealth: "steady" | "growing" | "shrinking";
    missedBlocks: number;
    comment?: string;
  }[];
}

export interface Phase2MockHealthCheck {
  id: string;
  subsystem:
    | "auth"
    | "database"
    | "ai_parsing"
    | "calendar_connector"
    | "scheduler"
    | "priority_model"
    | "duration_model"
    | "time_preferences";
  status: "healthy" | "watch" | "critical";
  score: number;
  summary: string;
}
