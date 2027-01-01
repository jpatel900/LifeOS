import { readWorkflowRows } from "../workflowPages";
import {
  CreateExecutionSessionInputSchema,
  CreateReviewEntryInputSchema,
  MarkExecutionSessionInputSchema,
  type CreateExecutionSessionInput,
  type CreateReviewEntryInput,
  type ExecutionSession,
  type MarkExecutionSessionInput,
} from "@lifeos/schemas";
import {
  dailySummariesDiffer,
  isDailyCloseConflict,
} from "@/lib/review/dayClose";
import {
  PersistenceWriteError,
  parsePersistenceWriteInput,
} from "../../persistenceFailureKind";
import {
  type CalendarBlockUnplanResult,
  type ExecutionReviewItemsResult,
  type ExecutionSessionCreateResult,
  type ExecutionSessionDeferResult,
  type ExecutionSessionMarkResult,
  type MinimalSupabaseClient,
  type ReviewEntryCreateResult,
  type ReviewTaskTargetStatus,
  type TaskReviewTransitionResult,
  calendarBlockColumns,
  executionSessionColumns,
  getSupabaseMessage,
  mockAreas,
  mockUserId,
  parseCalendarBlock,
  parseCalendarBlocks,
  parseExecutionSession,
  parseExecutionSessions,
  parseReviewEntries,
  parseReviewEntry,
  parseTask,
  parseTasks,
  requireSupabaseUser,
  toPersistenceWriteError,
  reviewEntryColumns,
  taskColumns,
} from "./shared";

/**
 * The six values `execution_sessions_outcome_check` allows
 * (`20260506213000_create_v1_core_tables.sql`). The device's `in_progress`
 * state is deliberately absent — a session with no verdict is never recorded.
 */
const RECORDABLE_SESSION_OUTCOMES = [
  "completed",
  "partial",
  "stopped",
  "distracted",
  "blocked",
  "skipped",
];

function mockExecutionSession(input: CreateExecutionSessionInput) {
  return parseExecutionSession({
    id: crypto.randomUUID(),
    user_id: mockUserId,
    area_id: mockAreas[0]?.id,
    task_id: input.task_id,
    calendar_block_id: input.calendar_block_id ?? null,
    planned_minutes: null,
    actual_minutes: null,
    paused_minutes: 0,
    distraction_minutes: 0,
    productivity_rating: null,
    energy_rating: null,
    outcome: "partial",
    cap_outcome: null,
    notes: null,
    created_at: new Date().toISOString(),
  });
}

export async function listExecutionReviewItems(
  client: MinimalSupabaseClient | null,
): Promise<ExecutionReviewItemsResult> {
  if (!client) {
    return {
      provider: "mock",
      tasks: [],
      blocks: [],
      sessions: [],
      reviewEntries: [],
    };
  }

  await requireSupabaseUser(client, "Sign in before loading execution rows.");

  const tasks = await readWorkflowRows(
    client,
    "tasks",
    taskColumns,
    "updated_at",
    false,
  );
  const blocks = await readWorkflowRows(
    client,
    "calendar_blocks",
    calendarBlockColumns,
    "start_at",
    true,
  );
  const sessions = await readWorkflowRows(
    client,
    "execution_sessions",
    executionSessionColumns,
    "created_at",
    false,
  );
  const reviews = await readWorkflowRows(
    client,
    "review_entries",
    reviewEntryColumns,
    "created_at",
    false,
  );

  return {
    provider: "supabase",
    tasks: parseTasks(tasks),
    blocks: parseCalendarBlocks(blocks),
    sessions: parseExecutionSessions(sessions),
    reviewEntries: parseReviewEntries(reviews),
  };
}

export async function createExecutionSession(
  client: MinimalSupabaseClient | null,
  input: CreateExecutionSessionInput,
): Promise<ExecutionSessionCreateResult> {
  const parsedInput = CreateExecutionSessionInputSchema.parse(input);

  if (!client) {
    return {
      provider: "mock",
      session: mockExecutionSession(parsedInput),
      block: null,
    };
  }

  await requireSupabaseUser(
    client,
    "Sign in before starting execution sessions.",
  );

  if (!client.rpc) {
    throw new Error("Supabase RPC support is unavailable.");
  }

  const { data, error } = await client.rpc("start_execution_session", {
    p_task_id: parsedInput.task_id,
    p_calendar_block_id: parsedInput.calendar_block_id ?? null,
  });
  if (error) {
    throw new Error(getSupabaseMessage(error));
  }

  const result = (data ?? {}) as Record<string, unknown>;
  return {
    provider: "supabase",
    session: parseExecutionSession(result.session),
    block: result.block ? parseCalendarBlock(result.block) : null,
  };
}

function executionMarkPatch(
  session: ExecutionSession,
  input: MarkExecutionSessionInput,
) {
  if (input.status === "paused") {
    return {
      outcome: "partial",
      actual_minutes: session.actual_minutes,
      paused_minutes: session.paused_minutes ?? 0,
      distraction_minutes: session.distraction_minutes ?? 0,
      productivity_rating: session.productivity_rating,
      cap_outcome: session.cap_outcome ?? null,
      notes: session.notes,
    };
  }

  return {
    outcome: input.outcome,
    actual_minutes: input.actual_minutes,
    paused_minutes: session.paused_minutes ?? 0,
    distraction_minutes: session.distraction_minutes ?? 0,
    productivity_rating: input.productivity_rating,
    cap_outcome: input.cap_outcome ?? null,
    notes: input.notes,
  };
}

export async function markExecutionSession(
  client: MinimalSupabaseClient | null,
  sessionId: string,
  input: MarkExecutionSessionInput,
): Promise<ExecutionSessionMarkResult> {
  const parsedInput = MarkExecutionSessionInputSchema.parse(input);

  if (!client) {
    const mockBaseSession = mockExecutionSession({
      task_id: crypto.randomUUID(),
    });
    const mockPatch = executionMarkPatch(mockBaseSession, parsedInput);
    const session = parseExecutionSession({
      id: sessionId,
      user_id: mockUserId,
      area_id: mockAreas[0]?.id,
      task_id: null,
      calendar_block_id: null,
      planned_minutes: null,
      actual_minutes: mockPatch.actual_minutes,
      paused_minutes: 0,
      distraction_minutes: 0,
      productivity_rating: mockPatch.productivity_rating,
      energy_rating: null,
      outcome: mockPatch.outcome,
      cap_outcome: mockPatch.cap_outcome,
      notes: mockPatch.notes,
      created_at: new Date().toISOString(),
    });
    return { provider: "mock", session, block: null, task: null };
  }

  await requireSupabaseUser(
    client,
    "Sign in before updating execution sessions.",
  );

  const sessionReadQuery = client.from("execution_sessions") as {
    select: (columns: string) => {
      eq: (
        column: string,
        value: string,
      ) => {
        single: () => Promise<{ data: unknown; error: unknown }>;
      };
    };
  };
  const { data: sessionData, error: sessionReadError } = await sessionReadQuery
    .select(executionSessionColumns)
    .eq("id", sessionId)
    .single();
  if (sessionReadError) throw new Error(getSupabaseMessage(sessionReadError));
  const currentSession = parseExecutionSession(sessionData);

  const patch = executionMarkPatch(currentSession, parsedInput);

  if (!client.rpc) {
    throw new Error("Supabase RPC support is unavailable.");
  }

  const { data, error } = await client.rpc("apply_execution_session_outcome", {
    p_session_id: sessionId,
    p_outcome: patch.outcome,
    p_actual_minutes: patch.actual_minutes,
    p_paused_minutes: patch.paused_minutes,
    p_distraction_minutes: patch.distraction_minutes,
    p_productivity_rating: patch.productivity_rating,
    p_notes: patch.notes,
    p_cap_outcome: patch.cap_outcome,
  });
  if (error) {
    throw new Error(getSupabaseMessage(error));
  }

  const result = (data ?? {}) as Record<string, unknown>;
  return {
    provider: "supabase",
    session: parseExecutionSession(result.session),
    block: result.block ? parseCalendarBlock(result.block) : null,
    task: result.task ? parseTask(result.task) : null,
  };
}

// #613: atomic cap-DEFER — persists the execution session (outcome=blocked,
// cap_outcome=deferred) AND the task deferral (status=backlog) as one
// transaction via apply_execution_session_defer, following the exact
// SECURITY INVOKER / RLS pattern of acceptTimeBlockProposal /
// markExecutionSession above (see the migration comment for the precedent
// citation). Replaces the prior two-call split (markExecutionSession then a
// separate applyTaskReviewTransition) for this one outcome.
export async function deferExecutionSessionWithTask(
  client: MinimalSupabaseClient | null,
  sessionId: string,
  taskId: string,
  input: {
    actual_minutes: number;
    paused_minutes?: number;
    distraction_minutes?: number;
    notes: string | null;
  },
): Promise<ExecutionSessionDeferResult> {
  if (!client) {
    throw new Error("Mock cap-defer uses the local workflow context.");
  }

  await requireSupabaseUser(
    client,
    "Sign in before deferring at the time cap.",
  );

  if (!client.rpc) {
    throw new Error("Supabase RPC support is unavailable.");
  }

  const { data, error } = await client.rpc("apply_execution_session_defer", {
    p_session_id: sessionId,
    p_task_id: taskId,
    p_actual_minutes: input.actual_minutes,
    p_paused_minutes: input.paused_minutes ?? 0,
    p_distraction_minutes: input.distraction_minutes ?? 0,
    p_notes: input.notes,
  });
  if (error) {
    throw new Error(getSupabaseMessage(error));
  }

  const result = (data ?? {}) as Record<string, unknown>;
  return {
    provider: "supabase",
    session: parseExecutionSession(result.session),
    task: parseTask(result.task),
  };
}

export async function unplanCalendarBlock(
  client: MinimalSupabaseClient | null,
  blockId: string,
): Promise<CalendarBlockUnplanResult> {
  if (!client) {
    throw new Error("Mock unplanning uses the local workflow context.");
  }

  await requireSupabaseUser(client, "Sign in before unplanning blocks.");

  if (!client.rpc) {
    throw new Error("Supabase RPC support is unavailable.");
  }

  const { data, error } = await client.rpc("unplan_calendar_block", {
    p_block_id: blockId,
  });
  if (error) {
    throw toPersistenceWriteError(error);
  }

  const result = (data ?? {}) as Record<string, unknown>;
  return {
    provider: "supabase",
    block: parseCalendarBlock(result.block),
    task: result.task ? parseTask(result.task) : null,
  };
}

export async function applyTaskReviewTransition(
  client: MinimalSupabaseClient | null,
  taskId: string,
  targetStatus: ReviewTaskTargetStatus,
): Promise<TaskReviewTransitionResult> {
  if (!client) {
    throw new Error("Mock review task transitions use local workflow state.");
  }

  if (!["active", "backlog", "dropped"].includes(targetStatus)) {
    throw new Error("Review task target status is not supported.");
  }

  await requireSupabaseUser(
    client,
    "Sign in before saving review task choices.",
  );

  if (!client.rpc) {
    throw new Error("Supabase RPC support is unavailable.");
  }

  const { data, error } = await client.rpc("apply_task_review_transition", {
    p_task_id: taskId,
    p_target_status: targetStatus,
  });
  if (error) {
    throw toPersistenceWriteError(error);
  }

  const result = (data ?? {}) as Record<string, unknown>;
  return {
    provider: "supabase",
    task: parseTask(result.task),
    blocks: parseCalendarBlocks(result.blocks ?? []),
  };
}

export interface SyncJournaledExecutionSessionInput {
  /** Idempotency key; matches the journal record's `client_write_id`. */
  client_write_id: string;
  task_id: string;
  calendar_block_id: string | null;
  outcome: string;
  actual_minutes: number;
  paused_minutes: number;
  distraction_minutes: number;
  productivity_rating: number | null;
  notes: string | null;
  cap_outcome: string | null;
  defer_task: boolean;
}

/**
 * #737 C1 card 1: push one journalled session OUTCOME to the account.
 *
 * Unlike `syncJournaledWin` / `syncJournaledReviewEntry`, this is an RPC and
 * not a table upsert, because recording a session is not one insert: the
 * block and the task transition with it, and #613 requires the cap-DEFER case
 * to commit as one transaction. `record_execution_session` owns all of that
 * and does its own `client_write_id` short-circuit, so a replay returns the
 * row the first attempt created instead of writing a second one.
 *
 * The outcome is validated against the same list the table's CHECK enforces,
 * here rather than in the RPC, so a bad value fails before it reaches the
 * database with a message that names the field.
 */
export async function syncJournaledExecutionSession(
  client: MinimalSupabaseClient | null,
  input: SyncJournaledExecutionSessionInput,
): Promise<{ provider: "mock" | "supabase"; sessionId?: string }> {
  const clientWriteId = input.client_write_id?.trim();
  if (!clientWriteId) {
    throw new Error("A journalled session needs a client write id.");
  }
  if (!RECORDABLE_SESSION_OUTCOMES.includes(input.outcome)) {
    throw new PersistenceWriteError(
      "That session outcome is not one LifeOS can record.",
      "invalid-write",
    );
  }

  if (!client) return { provider: "mock" };

  const user = await requireSupabaseUser(
    client,
    "Sign in before saving session results.",
  );

  if (!client.rpc) {
    throw new Error("Supabase RPC support is unavailable.");
  }

  const { data, error } = await client.rpc("record_execution_session", {
    p_task_id: input.task_id,
    p_calendar_block_id: input.calendar_block_id,
    p_outcome: input.outcome,
    p_actual_minutes: input.actual_minutes,
    p_paused_minutes: input.paused_minutes,
    p_distraction_minutes: input.distraction_minutes,
    p_productivity_rating: input.productivity_rating,
    p_notes: input.notes,
    p_cap_outcome: input.cap_outcome,
    p_client_write_id: clientWriteId,
    p_defer_task: input.defer_task,
  });
  if (error) {
    throw toPersistenceWriteError(error);
  }

  // The existing RPC returns the committed session on insert and replay.
  // A task/block resemblance is not evidence for this clock.
  const row = (data as { session?: Record<string, unknown> } | null)?.session;
  if (
    row &&
    typeof row.id === "string" &&
    row.user_id === user.id &&
    row.client_write_id === clientWriteId &&
    row.task_id === input.task_id &&
    row.calendar_block_id === input.calendar_block_id &&
    row.outcome === input.outcome &&
    row.actual_minutes === input.actual_minutes
  )
    return { provider: "supabase", sessionId: row.id };
  return { provider: "supabase" };
}

export interface SyncJournaledReviewEntryInput extends CreateReviewEntryInput {
  /** Idempotency key; matches the journal record's `client_write_id`. */
  client_write_id: string;
}

/**
 * #737-A slice 2: push one journalled review entry to the account.
 *
 * Same shape and same reasoning as `syncJournaledWin` (see
 * `data/workflow/rollups.ts`): an upsert on the
 * `(user_id, client_write_id)` partial unique index with `ignoreDuplicates`,
 * so replaying the journal never creates a second review entry. A conflict
 * with another close for the same day requires comparing its saved summary
 * before returning a receipt that lets the journal retire this write.
 *
 * `createReviewEntry` below is left untouched: it is still the read-back path
 * used by tests and any non-journalled caller.
 */
export async function syncJournaledReviewEntry(
  client: MinimalSupabaseClient | null,
  input: SyncJournaledReviewEntryInput,
): Promise<
  | { provider: "mock" }
  | {
      provider: "supabase";
      userId: string;
      summaryComparison?: "same" | "different";
    }
> {
  const parsedInput = parsePersistenceWriteInput(
    CreateReviewEntryInputSchema,
    input,
  );
  const clientWriteId = input.client_write_id?.trim();
  if (!clientWriteId) {
    throw new Error("A journalled review needs a client write id.");
  }

  if (!client) return { provider: "mock" };

  const user = await requireSupabaseUser(
    client,
    "Sign in before creating review entries.",
  );

  const query = client.from("review_entries") as {
    select: (columns: string) => {
      match: (filters: Record<string, string>) => {
        maybeSingle: () => PromiseLike<{
          data: {
            user_id: string;
            review_type: string;
            period_start: string;
            summary_json?: unknown;
          } | null;
          error: unknown;
        }>;
      };
    };
    upsert: (
      row: Record<string, unknown>,
      options: { onConflict: string; ignoreDuplicates: boolean },
    ) => PromiseLike<{ error: unknown }>;
  };

  const { error } = await query.upsert(
    {
      user_id: user.id,
      area_id: parsedInput.area_id,
      review_type: parsedInput.review_type,
      period_start: parsedInput.period_start,
      period_end: parsedInput.period_end,
      summary_json: parsedInput.summary_json,
      client_write_id: clientWriteId,
    },
    { onConflict: "user_id,client_write_id", ignoreDuplicates: true },
  );

  if (parsedInput.review_type === "daily" && isDailyCloseConflict(error)) {
    // Keep the original journal row until this exact account day has been
    // compared. A failed or interrupted read can retry after a reload.
    const { data: saved, error: readError } = await query
      .select("user_id,review_type,period_start,summary_json")
      .match({
        user_id: user.id,
        review_type: "daily",
        period_start: parsedInput.period_start,
      })
      .maybeSingle();
    if (
      readError ||
      !saved ||
      saved.user_id !== user.id ||
      saved.review_type !== "daily" ||
      saved.period_start !== parsedInput.period_start ||
      saved.summary_json === undefined
    ) {
      throw new Error(
        "The account's saved day close could not yet be compared.",
      );
    }
    return {
      provider: "supabase",
      userId: user.id,
      summaryComparison: dailySummariesDiffer(
        parsedInput.summary_json,
        saved.summary_json,
      )
        ? "different"
        : "same",
    };
  }
  if (error) throw toPersistenceWriteError(error);
  return { provider: "supabase", userId: user.id };
}

export async function createReviewEntry(
  client: MinimalSupabaseClient | null,
  input: CreateReviewEntryInput,
): Promise<ReviewEntryCreateResult> {
  const parsedInput = CreateReviewEntryInputSchema.parse(input);

  if (!client) {
    return {
      provider: "mock",
      reviewEntry: parseReviewEntry({
        id: crypto.randomUUID(),
        user_id: mockUserId,
        area_id: parsedInput.area_id,
        review_type: parsedInput.review_type,
        period_start: parsedInput.period_start,
        period_end: parsedInput.period_end,
        summary_json: parsedInput.summary_json,
        created_at: new Date().toISOString(),
      }),
    };
  }

  const user = await requireSupabaseUser(
    client,
    "Sign in before creating review entries.",
  );

  const query = client.from("review_entries") as {
    insert: (row: Record<string, unknown>) => {
      select: (columns: string) => {
        single: () => Promise<{ data: unknown; error: unknown }>;
      };
    };
  };
  const { data, error } = await query
    .insert({
      user_id: user.id,
      area_id: parsedInput.area_id,
      review_type: parsedInput.review_type,
      period_start: parsedInput.period_start,
      period_end: parsedInput.period_end,
      summary_json: parsedInput.summary_json,
    })
    .select(reviewEntryColumns)
    .single();
  if (error) throw new Error(getSupabaseMessage(error));

  return {
    provider: "supabase",
    reviewEntry: parseReviewEntry(data),
  };
}
