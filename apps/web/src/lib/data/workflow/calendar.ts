import {
  ProposalAlreadyDecidedError,
  ProposalSkippedError,
  type ProposalSkipReason,
} from "../../workflow/droppedProposal";
import {
  OPEN_BLOCK_STATUSES,
  openPlacementSince,
} from "../../workflow/planStatus";
import {
  CheckTimeBlockProposalConflictInputSchema,
  CreateGoogleCalendarEventInputSchema,
  CreateTimeBlockProposalInputSchema,
  EditTimeBlockProposalInputSchema,
  type CreateGoogleCalendarEventInput,
  type CreateTimeBlockProposalInput,
  type EditTimeBlockProposalInput,
} from "@lifeos/schemas";
import { parsePersistenceWriteInput } from "../../persistenceFailureKind";
import {
  GoogleCalendarEventCreateError,
  type GoogleCalendarEventCreateResult,
  type MinimalSupabaseClient,
  type TimeBlockPlacementResult,
  type TimeBlockProposalAcceptResult,
  type TimeBlockProposalConflictCheckResult,
  type TimeBlockProposalCreateResult,
  type TimeBlockProposalUpdateResult,
  getSupabaseMessage,
  mockAreas,
  mockUserId,
  parseCalendarBlock,
  parseTask,
  parseTimeBlockProposal,
  requireSupabaseUser,
  toPersistenceWriteError,
  taskColumns,
  timeBlockProposalColumns,
} from "./shared";
import { findOwnRowByKey } from "../ownRowByKey";
import {
  recordOverrideFireAndForget,
  recordSuggestionFireAndForget,
} from "./metaLearning";

// The rule behind `needsPlacement`, asked of the account. A late draft must
// not sit beside a block that another tab or device placed in the meantime.
async function whyProposalIsNotNeeded(
  client: MinimalSupabaseClient,
  userId: string,
  task: { id: string; status: string },
): Promise<ProposalSkipReason | null> {
  if (task.status === "dropped") return "dropped";
  if (task.status === "done" || task.status === "archived") return "finished";
  type Blocks = {
    select(columns: string): Blocks;
    eq(column: string, value: string): Blocks;
    in(column: string, values: string[]): Blocks;
    gte(column: string, value: string): Blocks;
    limit(count: number): Blocks;
    maybeSingle(): Promise<{ data: unknown; error: unknown }>;
  };
  const { data, error } = await (client.from("calendar_blocks") as Blocks)
    .select("id")
    .eq("user_id", userId)
    .eq("task_id", task.id)
    .in("status", OPEN_BLOCK_STATUSES)
    .gte("start_at", openPlacementSince(new Date()).toISOString())
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(getSupabaseMessage(error));
  return data ? "placed" : null;
}

export async function createTimeBlockProposal(
  client: MinimalSupabaseClient | null,
  input: CreateTimeBlockProposalInput & {
    client_write_id?: string;
    drafted_start?: string;
    /** The row an earlier attempt found by `drafted_start`. */
    account_id?: string;
  },
  onInsertStart?: () => void,
): Promise<TimeBlockProposalCreateResult> {
  const parsedInput = CreateTimeBlockProposalInputSchema.parse(input);

  if (!client) {
    const createdAt = new Date().toISOString();
    return {
      provider: "mock",
      proposal: parseTimeBlockProposal({
        id: crypto.randomUUID(),
        user_id: mockUserId,
        area_id: mockAreas[0]?.id,
        task_id: parsedInput.task_id,
        proposed_start: parsedInput.proposed_start,
        proposed_end: parsedInput.proposed_end,
        rationale_json: { note: parsedInput.rationale_note },
        conflict_flag: false,
        conflict_details_json: null,
        status: "proposed",
        created_at: createdAt,
      }),
    };
  }

  const user = await requireSupabaseUser(
    client,
    "Sign in before creating planning proposals.",
  );

  // An earlier attempt may have landed before its reply was lost. Its own row
  // answers, whatever has happened to the task since.
  if (input.client_write_id) {
    const own = await findOwnRowByKey(
      client,
      user.id,
      "time_block_proposals",
      timeBlockProposalColumns,
      "id",
      input.account_id ?? input.client_write_id,
    );
    if (own)
      return { provider: "supabase", proposal: parseTimeBlockProposal(own) };
  }
  // An earlier version sent its drafts without a key, so a lost reply left no
  // other trace than the task and the time.
  if (input.drafted_start) {
    interface Sent {
      select(columns: string): Sent;
      eq(column: string, value: string): Sent;
      in(column: string, values: string[]): Sent;
      limit(count: number): Sent;
      maybeSingle(): PromiseLike<{ data: unknown; error: unknown }>;
    }
    const { data, error } = await (client.from("time_block_proposals") as Sent)
      .select(timeBlockProposalColumns)
      .eq("user_id", user.id)
      .eq("task_id", parsedInput.task_id)
      .eq("proposed_start", input.drafted_start)
      .in("status", ["proposed", "edited"])
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(getSupabaseMessage(error));
    if (data)
      return { provider: "supabase", proposal: parseTimeBlockProposal(data) };
  }

  const taskQuery = client.from("tasks") as {
    select: (columns: string) => {
      eq: (
        column: string,
        value: string,
      ) => {
        single: () => Promise<{ data: unknown; error: unknown }>;
      };
    };
  };

  const { data: taskData, error: taskError } = await taskQuery
    .select(taskColumns)
    .eq("id", parsedInput.task_id)
    .single();
  if (taskError) {
    throw new Error(getSupabaseMessage(taskError));
  }
  const task = parseTask(taskData);
  if (input.client_write_id) {
    const reason = await whyProposalIsNotNeeded(client, user.id, task);
    if (reason) throw new ProposalSkippedError(reason);
  }

  const proposalQuery = client.from("time_block_proposals") as {
    insert: (row: Record<string, unknown>) => {
      select: (columns: string) => {
        single: () => Promise<{ data: unknown; error: unknown }>;
      };
    };
  };

  // Everything above is read-only. Only a lost insert reply is ambiguous.
  onInsertStart?.();
  const { data, error } = await proposalQuery
    .insert({
      // Placement can replace client_write_id. Keep the original UUID as
      // the row id too, so a late retry never creates or rewrites a twin.
      ...(input.client_write_id
        ? { id: input.client_write_id, client_write_id: input.client_write_id }
        : {}),
      user_id: user.id,
      area_id: task.area_id,
      task_id: task.id,
      proposed_start: parsedInput.proposed_start,
      proposed_end: parsedInput.proposed_end,
      rationale_json: { note: parsedInput.rationale_note },
      conflict_flag: false,
      conflict_details_json: null,
      status: "proposed",
    })
    .select(timeBlockProposalColumns)
    .single();
  if (
    input.client_write_id &&
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "23505"
  ) {
    interface Lookup {
      eq(column: string, value: string): Lookup;
      single(): PromiseLike<{ data: unknown; error: unknown }>;
    }
    const proposals = client.from("time_block_proposals") as {
      select(columns: string): Lookup;
    };
    const existing = await proposals
      .select(timeBlockProposalColumns)
      .eq("user_id", user.id)
      .eq("task_id", task.id)
      .eq("id", input.client_write_id)
      .single();
    if (existing.error) throw new Error(getSupabaseMessage(existing.error));
    return {
      provider: "supabase",
      proposal: parseTimeBlockProposal(existing.data),
    };
  }
  if (error) {
    throw new Error(getSupabaseMessage(error));
  }

  const proposal = parseTimeBlockProposal(data);
  recordSuggestionFireAndForget(client, {
    area_id: proposal.area_id,
    policy_identifier: "planning.default_time_block",
    suggestion_type: "time_block_proposal",
    subject_type: "time_block_proposal",
    subject_id: proposal.id,
    suggestion_json: {
      task_id: proposal.task_id,
      proposed_start: proposal.proposed_start,
      proposed_end: proposal.proposed_end,
      rationale_json: proposal.rationale_json,
    },
    confidence: null,
    status: "pending",
  });

  return {
    provider: "supabase",
    proposal,
  };
}

// Check the owner and open status in the update itself. A placement in
// another tab can win after the last read, even during a direct send.
async function updateOpenProposal(
  client: MinimalSupabaseClient,
  id: string,
  owner: string,
  patch: Record<string, unknown>,
) {
  interface Filter {
    eq(column: string, value: string): Filter;
    in(column: string, values: string[]): Filter;
    select(columns: string): {
      maybeSingle(): Promise<{ data: unknown; error: unknown }>;
    };
  }
  interface StatusFilter {
    eq(column: string, value: string): StatusFilter;
    maybeSingle(): Promise<{
      data: { id: string; user_id: string; status: string } | null;
      error: unknown;
    }>;
  }
  const table = client.from("time_block_proposals") as {
    update(row: Record<string, unknown>): Filter;
    select(columns: string): StatusFilter;
  };
  const result = await table
    .update(patch)
    .eq("id", id)
    .eq("user_id", owner)
    .in("status", ["proposed", "edited"])
    .select(timeBlockProposalColumns)
    .maybeSingle();
  if (result.data || result.error) return { ...result, decided: null };

  // A missing or invisible row gives no permission to retire queued work.
  const { data, error } = await table
    .select(timeBlockProposalColumns)
    .eq("id", id)
    .eq("user_id", owner)
    .maybeSingle();
  if (error) throw toPersistenceWriteError(error);
  if (
    data?.id !== id ||
    data.user_id !== owner ||
    !["accepted", "rejected", "superseded"].includes(data.status)
  )
    throw new Error("Could not confirm this proposed time in your account.");
  return { ...result, decided: data };
}

export async function editTimeBlockProposal(
  client: MinimalSupabaseClient | null,
  proposalId: string,
  input: EditTimeBlockProposalInput,
): Promise<TimeBlockProposalUpdateResult> {
  const parsedInput = parsePersistenceWriteInput(
    EditTimeBlockProposalInputSchema,
    input,
  );

  if (!client) {
    throw new Error("Mock proposal edits use the local workflow context.");
  }

  const user = await requireSupabaseUser(
    client,
    "Sign in before editing planning proposals.",
  );

  const { data, error } = await updateOpenProposal(
    client,
    proposalId,
    user.id,
    {
      proposed_start: parsedInput.proposed_start,
      proposed_end: parsedInput.proposed_end,
      status: "edited",
    },
  );
  if (error) throw toPersistenceWriteError(error);
  if (!data) throw new ProposalAlreadyDecidedError();

  const proposal = parseTimeBlockProposal(data);
  recordOverrideFireAndForget(client, {
    area_id: proposal.area_id,
    policy_identifier: "planning.default_time_block",
    subject_type: "time_block_proposal",
    subject_id: proposal.id,
    override_type: "edited",
    old_value_json: {},
    new_value_json: {
      proposed_start: proposal.proposed_start,
      proposed_end: proposal.proposed_end,
      status: proposal.status,
    },
    reason: "User edited a local time-block proposal.",
  });

  return {
    provider: "supabase",
    proposal,
  };
}

// Only change an open proposal belonging to the queued owner. A delayed
// rejection must not undo a placement or log the same override twice.
export async function rejectQueuedProposal(
  client: MinimalSupabaseClient,
  id: string,
  owner: string,
  canSend: () => boolean,
) {
  const user = await requireSupabaseUser(
    client,
    "Sign in before rejecting planning proposals.",
  );
  if (user.id !== owner || !canSend())
    throw new Error("Confirm your account before sending.");
  const { data, error, decided } = await updateOpenProposal(client, id, owner, {
    status: "rejected",
  });
  if (error) throw new Error(getSupabaseMessage(error));
  // Rejected already is what this asked for: an earlier reply was lost.
  if (!data)
    return {
      provider: "supabase" as const,
      decided: decided?.status !== "rejected",
    };
  recordProposalRejection(client, parseTimeBlockProposal(data));
  return { provider: "supabase" as const, decided: false };
}

export async function rejectTimeBlockProposal(
  client: MinimalSupabaseClient | null,
  proposalId: string,
): Promise<TimeBlockProposalUpdateResult> {
  if (!client) {
    throw new Error("Mock proposal rejection uses the local workflow context.");
  }

  const user = await requireSupabaseUser(
    client,
    "Sign in before rejecting planning proposals.",
  );

  const { data, error, decided } = await updateOpenProposal(
    client,
    proposalId,
    user.id,
    { status: "rejected" },
  );
  if (error) throw new Error(getSupabaseMessage(error));
  if (decided?.status === "rejected")
    return { provider: "supabase", proposal: parseTimeBlockProposal(decided) };
  if (!data) throw new ProposalAlreadyDecidedError();

  const proposal = parseTimeBlockProposal(data);
  recordProposalRejection(client, proposal);
  return { provider: "supabase", proposal };
}

function recordProposalRejection(
  client: MinimalSupabaseClient,
  proposal: ReturnType<typeof parseTimeBlockProposal>,
) {
  recordOverrideFireAndForget(client, {
    area_id: proposal.area_id,
    policy_identifier: "planning.default_time_block",
    subject_type: "time_block_proposal",
    subject_id: proposal.id,
    override_type: "rejected",
    old_value_json: { status: "proposed" },
    new_value_json: { status: proposal.status },
    reason: "User rejected a local time-block proposal.",
  });
}

/**
 * #580 (one planning model — placement wins): best-effort persisted mirror of
 * the local supersede-on-place transition. Marks every still-pending
 * (proposed/edited) proposal row for the task `superseded` — retained, never
 * deleted — so a later `syncPersistedWorkflowRows` cannot resurrect a pending
 * proposal for a task that just received a scheduled block. Call it AFTER the
 * accept RPC so the accepted proposal is already out of the pending set.
 * Status "superseded" is already legal in the DB (time_block_proposals status
 * CHECK constraint) and in TIME_BLOCK_PROPOSAL_STATUSES.
 */
export async function supersedePendingTimeBlockProposalsForTask(
  client: MinimalSupabaseClient | null,
  taskId: string,
): Promise<void> {
  if (!client) {
    return;
  }

  await requireSupabaseUser(
    client,
    "Sign in before updating planning proposals.",
  );

  const query = client.from("time_block_proposals") as {
    update: (row: Record<string, unknown>) => {
      eq: (
        column: string,
        value: string,
      ) => {
        in: (
          column: string,
          values: string[],
        ) => PromiseLike<{ error: unknown }>;
      };
    };
  };

  const { error } = await query
    .update({ status: "superseded" })
    .eq("task_id", taskId)
    .in("status", ["proposed", "edited"]);
  if (error) {
    throw new Error(getSupabaseMessage(error));
  }
}

export async function acceptTimeBlockProposal(
  client: MinimalSupabaseClient | null,
  proposalId: string,
): Promise<TimeBlockProposalAcceptResult> {
  if (!client) {
    throw new Error(
      "Mock proposal acceptance uses the local workflow context.",
    );
  }

  await requireSupabaseUser(
    client,
    "Sign in before accepting planning proposals.",
  );

  if (!client.rpc) {
    throw new Error("Supabase RPC support is unavailable.");
  }

  const { data, error } = await client.rpc("accept_time_block_proposal", {
    p_proposal_id: proposalId,
  });
  if (error) {
    throw new Error(getSupabaseMessage(error));
  }

  const result = (data ?? {}) as Record<string, unknown>;
  const proposal = parseTimeBlockProposal(result.proposal);
  const block = parseCalendarBlock(result.block);
  recordOverrideFireAndForget(client, {
    area_id: proposal.area_id,
    policy_identifier: "planning.default_time_block",
    subject_type: "time_block_proposal",
    subject_id: proposal.id,
    override_type: "accepted",
    old_value_json: { status: "proposed" },
    new_value_json: {
      status: proposal.status,
      calendar_block_id: block.id,
      start_at: block.start_at,
      end_at: block.end_at,
    },
    reason: "User accepted a local time-block proposal.",
  });

  return {
    provider: "supabase",
    proposal,
    block,
    task: result.task ? parseTask(result.task) : null,
  };
}

/** The account-side call for a journalled placement (#737 C1 S3). */
export interface PlaceTimeBlockInput {
  /** Idempotency key; matches the journal record's `client_write_id`. */
  client_write_id: string;
  task_id: string;
  /**
   * The proposal row the account already holds for this placement, when there
   * is one (`acceptLocalProposal`), or null to have the function mint it
   * (`planTaskAtHour`). Either way the function stamps `client_write_id` onto
   * whichever row it ends with, so the replay short-circuit finds it.
   */
  proposal_id: string | null;
  proposed_start: string;
  proposed_end: string;
  rationale_note: string | null;
}

/**
 * Recover the account block created by a journalled placement.
 *
 * `calendar_blocks` has no client-write key. The key lives on its proposal, so
 * recovery follows the same relation the placement RPC returns: owner-scoped
 * proposal by `client_write_id`, then owner-scoped block by `proposal_id`.
 *
 * Null: this account has the proposal, and it has no block. Undefined: it does
 * not have the proposal under this key, which is no answer. The placement may
 * belong to another account, may have been refused, or may have met a proposal
 * that already had its block (`place_time_block` then keeps the older key).
 */
export async function findPlacedCalendarBlockIdByClientWriteId(
  client: MinimalSupabaseClient,
  clientWriteId: string,
  originalProposalId?: string | null,
): Promise<string | null | undefined> {
  const normalizedClientWriteId = clientWriteId.trim();
  if (!normalizedClientWriteId) {
    throw new Error("A journalled placement lookup needs a client write id.");
  }

  const user = await requireSupabaseUser(
    client,
    "Sign in before finding saved plans.",
  );
  const find = async (table: string, column: string, value: string) => {
    const row = await findOwnRowByKey(
      client,
      user.id,
      table,
      "id",
      column,
      value,
    );
    if (row === null) return null;
    const id = (row as { id?: unknown }).id;
    if (typeof id !== "string" || !id)
      throw new Error("Saved plan lookup returned no id.");
    return id;
  };
  const proposals = "time_block_proposals";
  const byKey = await find(
    proposals,
    "client_write_id",
    normalizedClientWriteId,
  );
  const proposalId = byKey ?? originalProposalId;
  if (!proposalId) return undefined;
  const block = await find("calendar_blocks", "proposal_id", proposalId);
  if (block !== null || byKey !== null) return block;
  // No block under the original proposal says something only if it is ours.
  return (await find(proposals, "id", proposalId)) === null ? undefined : null;
}

/**
 * Place a time block, idempotently, in ONE transaction.
 *
 * This is the replayable sibling of `acceptTimeBlockProposal`, and the only
 * placement path a journalled write may use. `accept_time_block_proposal`
 * raises on its second call, so a replay of it would wedge the journal entry
 * into retrying forever; `place_time_block` short-circuits on
 * `client_write_id` and returns what the first attempt created.
 *
 * Unlike `syncJournaledWin` this DOES read its result back: the caller needs
 * the proposal and block ids to record the local -> persisted mapping, without
 * which every later edit, unplan, or focus session on this block would look
 * unsynced.
 *
 * Mock mode (no client) reports `provider: "mock"` and writes nothing; the
 * journal entry stays queued until an account is reachable, exactly like the
 * offline capture queue.
 */
export async function placeTimeBlock(
  client: MinimalSupabaseClient | null,
  input: PlaceTimeBlockInput,
): Promise<TimeBlockPlacementResult> {
  const clientWriteId = input.client_write_id?.trim();
  if (!clientWriteId) {
    throw new Error("A placed time block needs a client write id.");
  }

  if (!client) {
    return {
      provider: "mock",
      proposal: null,
      block: null,
      deduplicated: false,
    };
  }

  await requireSupabaseUser(client, "Sign in before placing time blocks.");

  if (!client.rpc) {
    throw new Error("Supabase RPC support is unavailable.");
  }

  const { data, error } = await client.rpc("place_time_block", {
    p_task_id: input.task_id,
    p_proposal_id: input.proposal_id,
    p_proposed_start: input.proposed_start,
    p_proposed_end: input.proposed_end,
    p_rationale: input.rationale_note,
    p_client_write_id: clientWriteId,
  });
  if (error) {
    throw toPersistenceWriteError(error);
  }

  const result = (data ?? {}) as Record<string, unknown>;
  const proposal = result.proposal
    ? parseTimeBlockProposal(result.proposal)
    : null;
  const block = result.block ? parseCalendarBlock(result.block) : null;

  // Only the first, row-creating attempt is a decision the learning layer
  // should see. A dedupe is the same decision arriving twice.
  if (proposal && block && result.deduplicated !== true) {
    recordOverrideFireAndForget(client, {
      area_id: proposal.area_id,
      policy_identifier: "planning.default_time_block",
      subject_type: "time_block_proposal",
      subject_id: proposal.id,
      override_type: "accepted",
      old_value_json: { status: "proposed" },
      new_value_json: {
        status: proposal.status,
        calendar_block_id: block.id,
        start_at: block.start_at,
        end_at: block.end_at,
      },
      reason: "User placed a time block.",
    });
  }

  return {
    provider: "supabase",
    proposal,
    block,
    ...(result.refused === "task_finished" ? { refused: result.refused } : {}),
    deduplicated: result.deduplicated === true,
  };
}

export async function checkTimeBlockProposalConflict(
  client: MinimalSupabaseClient | null,
  proposalId: string,
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
): Promise<TimeBlockProposalConflictCheckResult> {
  const parsedInput = CheckTimeBlockProposalConflictInputSchema.parse({
    proposal_id: proposalId,
    timezone,
  });

  if (!client) {
    throw new Error(
      "Google Calendar conflict checks require Supabase configuration.",
    );
  }

  if (!client.auth?.getSession) {
    throw new Error("Supabase auth is unavailable.");
  }

  const { data, error } = await client.auth.getSession();

  if (error) {
    throw new Error(getSupabaseMessage(error));
  }

  const accessToken = data.session?.access_token?.trim();

  if (!accessToken) {
    throw new Error("Sign in before checking Google Calendar conflicts.");
  }

  const response = await fetch("/api/google-calendar/freebusy", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(parsedInput),
  });
  const payload = (await response.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;

  if (!response.ok) {
    throw new Error(
      typeof payload?.error === "string"
        ? payload.error
        : "Google Calendar conflict check failed.",
    );
  }

  return {
    provider: "supabase",
    proposal: parseTimeBlockProposal(payload?.proposal),
    hasConflict: Boolean(payload?.has_conflict),
    checkedAt:
      typeof payload?.checked_at === "string"
        ? payload.checked_at
        : new Date().toISOString(),
  };
}

export async function createGoogleCalendarEventFromProposal(
  client: MinimalSupabaseClient | null,
  input: CreateGoogleCalendarEventInput,
): Promise<GoogleCalendarEventCreateResult> {
  const parsedInput = CreateGoogleCalendarEventInputSchema.parse(input);

  if (!client) {
    throw new Error(
      "Google Calendar event creation requires Supabase configuration.",
    );
  }

  if (!client.auth?.getSession) {
    throw new Error("Supabase auth is unavailable.");
  }

  const { data, error } = await client.auth.getSession();

  if (error) {
    throw new Error(getSupabaseMessage(error));
  }

  const accessToken = data.session?.access_token?.trim();

  if (!accessToken) {
    throw new Error("Sign in before creating Google Calendar events.");
  }

  const response = await fetch("/api/google-calendar/create-event", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(parsedInput),
  });
  const payload = (await response.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;

  if (!response.ok) {
    throw new GoogleCalendarEventCreateError(
      typeof payload?.error === "string"
        ? payload.error
        : "Google Calendar event could not be created.",
      response.status,
    );
  }

  const block = parseCalendarBlock(payload?.block);
  const googleEventId =
    typeof payload?.google_event_id === "string"
      ? payload.google_event_id
      : block.google_event_id;

  if (!googleEventId) {
    throw new Error(
      "Google Calendar event response did not include an event id.",
    );
  }

  return {
    provider: "supabase",
    proposal: parseTimeBlockProposal(payload?.proposal),
    block,
    googleEventId,
  };
}
