import { isLocalId } from "../workflow/localIds";
import { createEmptyWorkflowState } from "../workflow/shared";
import type { AccountIdAliasFamily, WorkflowState } from "../workflow/shared";
import {
  areas as initialAreas,
  hasDemoSeedId,
  MOCK_USER_ID,
} from "../mockData";
import type {
  SnapshotCollection,
  SnapshotCursor,
  SnapshotOwner,
  SnapshotOwnership,
  SnapshotReceipt,
  SnapshotStamp,
} from "./snapshotOwnershipTypes";

export type {
  SnapshotCollection,
  SnapshotCursor,
  SnapshotOwnership,
  SnapshotReceipt,
} from "./snapshotOwnershipTypes";

// Delivery obligations belong to actual state transitions, never to a toast or
// a failed snapshot write. New rows have one creation obligation. Only later
// edits own fields, so account-created defaults can replace optimistic defaults.
const accountFields = {
  areas: ["name", "color"],
  captureItems: ["raw_text", "area_id", "return_hook"],
  tasks: [
    "title",
    "description",
    "area_id",
    "project_id",
    "source_capture_item_id",
    "status",
    "priority_score",
    "priority_confidence",
    "task_type",
    "is_reversible",
    "energy_type",
    "estimated_minutes_low",
    "estimated_minutes_high",
    "due_at",
    "first_tiny_step",
    "definition_of_done",
    "waiting_on_person_id",
    "committed_to_person_id",
    "is_commitment",
    "progression_map",
    "map_status",
    "map_schema_version",
    "waiting_on_since",
  ],
  timeBlockProposals: [
    "area_id",
    "task_id",
    "proposed_start",
    "proposed_end",
    // `rationale` is display text: proposal edits never send it, so owning it
    // would leave work "pending" forever (review finding 2).
    "conflict_flag",
    "status",
  ],
  calendarBlocks: [
    "area_id",
    "task_id",
    "proposal_id",
    "start_at",
    "end_at",
    "status",
    "google_event_id",
  ],
  executionSessions: [
    "area_id",
    "task_id",
    "calendar_block_id",
    "planned_minutes",
    "actual_minutes",
    "paused_minutes",
    "distraction_minutes",
    "productivity_rating",
    "status",
    "outcome",
    "cap_outcome",
    "notes",
  ],
} as const;
const deviceCollections = [
  "taskDrafts",
  "projectDrafts",
  "timeBlockProposalDrafts",
  "projects",
] as const;
// The literal union lives in the leaf types module; this keeps it exact.
type DerivedCollection =
  | keyof typeof accountFields
  | (typeof deviceCollections)[number];
const collectionsMatch: [SnapshotCollection, DerivedCollection] extends [
  DerivedCollection,
  SnapshotCollection,
]
  ? true
  : never = true;
void collectionsMatch;
const collections: SnapshotCollection[] = [
  ...(Object.keys(accountFields) as (keyof typeof accountFields)[]),
  ...deviceCollections,
];
type Row = { id: string; [key: string]: unknown };
type Stamp = SnapshotStamp;
type Owner = SnapshotOwner;
const families: Partial<Record<SnapshotCollection, AccountIdAliasFamily>> = {
  captureItems: "captures",
  tasks: "tasks",
  timeBlockProposals: "proposals",
  calendarBlocks: "blocks",
  executionSessions: "sessions",
};
const ignored = new Set(["id", "user_id", "created_at", "updated_at"]);
const rows = (state: WorkflowState, collection: SnapshotCollection) =>
  state[collection] as unknown as Row[];
const equal = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);
const fresh = (): SnapshotOwnership => ({
  version: 1,
  epoch: 0,
  revision: 0,
  rows: {},
});
export const snapshotCursor = (state: WorkflowState): SnapshotCursor => ({
  epoch: state.snapshotOwnership?.epoch ?? 0,
  revision: state.snapshotOwnership?.revision ?? 0,
});

/** All representations of a collection must accept or reject a read together. */
export function acceptsSnapshotRead(
  state: WorkflowState,
  collection: SnapshotCollection,
  cursor: SnapshotCursor,
): boolean {
  return (
    cursor.epoch === snapshotCursor(state).epoch &&
    cursor.revision >=
      (state.snapshotOwnership?.prunedThrough?.[collection] ?? 0)
  );
}

/** Authenticated identity is evidence even when the account has no rows.
 * Keep the existing device-only policy, but never carry delivered account rows
 * or their optimistic aliases into another account's snapshot lifetime. */
export function bindSnapshotAccount(
  state: WorkflowState,
  userId: string,
): WorkflowState {
  if (state.snapshotOwnership?.userId === userId) return state;
  // The provider parks pending work under the outgoing account first.
  // A genuine switch is not the initial sign-in of a device-only workflow.
  if (state.snapshotOwnership?.userId) {
    const next = resetSnapshotOwnership(state, createEmptyWorkflowState());
    next.snapshotOwnership!.userId = userId;
    return next;
  }
  const metadata = copy(state);
  const previousUserId = metadata.userId;
  metadata.userId = userId;
  // First sign-in from the default/device-only state is not an account
  // change. Its in-flight local writes and receipts still belong to this
  // lifetime. Legacy foreign rows or delivered account associations require
  // the same fence as an explicit switch when metadata lacks a userId.
  const changesAccount =
    previousUserId !== undefined ||
    Object.values(state.accountIdByLocalId).some(
      (group) => Object.keys(group).length > 0,
    ) ||
    Object.values(metadata.rows).some((group) =>
      Object.values(group ?? {}).some((owner) => owner.accountId !== undefined),
    ) ||
    (Object.keys(accountFields) as SnapshotCollection[]).some((collection) =>
      rows(state, collection).some(
        (row) =>
          typeof row.user_id === "string" &&
          row.user_id !== MOCK_USER_ID &&
          row.user_id !== userId,
      ),
    );
  if (changesAccount) metadata.epoch++;
  delete metadata.prunedThrough;
  const result = {
    ...state,
    snapshotOwnership: metadata,
    accountIdByLocalId: { ...state.accountIdByLocalId },
  };
  for (const collection of Object.keys(accountFields) as SnapshotCollection[]) {
    const keys = ownerKeysByAccountId(state, collection);
    const group = metadata.rows[collection] ?? {};
    const kept = rows(state, collection).filter((row) => {
      const key = keys.get(row.id) ?? row.id;
      const owner = group[key];
      // Nothing else says whose tab this was, so the name on a drafted time
      // counts: another person's time never enters this account.
      const strangersTime =
        collection === "timeBlockProposals" &&
        typeof row.user_id === "string" &&
        row.user_id !== MOCK_USER_ID &&
        row.user_id !== userId;
      const undelivered =
        owner?.creation?.pending &&
        !strangersTime &&
        isLocalId(key) &&
        accountId(state, collection, key) === key;
      // Older snapshots may have valid edits but no account marker. Their
      // row identity can prove a same-account first binding, never empty B.
      const neutralInitialArea =
        !changesAccount &&
        collection === "areas" &&
        row.user_id === MOCK_USER_ID &&
        initialAreas.some((area) => area.id === row.id);
      return (
        undelivered ||
        neutralInitialArea ||
        (!previousUserId && row.user_id === userId)
      );
    });
    const keptIds = new Set(kept.map((row) => row.id));
    for (const key of Object.keys(group)) {
      if (!keptIds.has(key) && !keptIds.has(accountId(state, collection, key)))
        delete group[key];
    }
    if (!Object.keys(group).length) delete metadata.rows[collection];
    (result as unknown as Record<SnapshotCollection, Row[]>)[collection] = kept;
    const family = families[collection];
    if (family)
      result.accountIdByLocalId[family] = Object.fromEntries(
        Object.entries(state.accountIdByLocalId[family] ?? {}).filter(
          ([localId, remoteId]) =>
            keptIds.has(localId) || keptIds.has(remoteId),
        ),
      );
  }
  // Empty while binding means "not read yet", not an empty account. Keep
  // neutral placeholders until syncAreas supplies the authoritative result.
  // Never restore previous-account names, colors, ownership or mappings.
  if (result.areas.length === 0)
    result.areas = initialAreas.map((area) => ({ ...area }));

  // Only transfers belonging to retained, undelivered creations survive.
  // Their local draft receipt remains valid in the new snapshot lifetime.
  for (const group of Object.values(metadata.rows))
    for (const owner of Object.values(group ?? {}))
      for (const receipt of owner.transfers ?? [])
        receipt.epoch = metadata.epoch;
  return result;
}
function fieldsFor(
  collection: SnapshotCollection,
  row: Row,
): readonly string[] {
  return collection in accountFields
    ? accountFields[collection as keyof typeof accountFields]
    : Object.keys(row).filter((field) => !ignored.has(field));
}
function copy(state: WorkflowState): SnapshotOwnership {
  return structuredClone(state.snapshotOwnership ?? fresh());
}
function ownerId(
  state: WorkflowState,
  collection: SnapshotCollection,
  id: string,
): string {
  const owners = state.snapshotOwnership?.rows[collection] ?? {};
  return (
    Object.keys(owners).find(
      (key) => accountId(state, collection, key) === id,
    ) ?? id
  );
}
function accountId(
  state: WorkflowState,
  collection: SnapshotCollection,
  id: string,
): string {
  const family = families[collection];
  return (
    (family && state.accountIdByLocalId[family][id]) ||
    state.snapshotOwnership?.rows[collection]?.[id]?.accountId ||
    id
  );
}
/** Only inspect unconfirmed device placements present before this account read.
 * A missing journal or an account echo is never evidence of refusal. */
export function orphanedPlacements(
  state: WorkflowState,
  cursor: SnapshotCursor,
  closed: Set<string>,
  remote: WorkflowState["calendarBlocks"],
  queued: ReadonlyArray<{
    client_write_id: string;
    payload: Record<string, unknown>;
  }>,
) {
  return state.calendarBlocks.flatMap((block) => {
    const taskId = block.task_id && accountId(state, "tasks", block.task_id);
    const creation =
      state.snapshotOwnership?.rows.calendarBlocks?.[block.id]?.creation;
    if (
      !taskId ||
      !closed.has(taskId) ||
      block.google_event_id ||
      !creation?.pending ||
      creation.revision > cursor.revision ||
      accountId(state, "calendarBlocks", block.id) !== block.id ||
      queued.some((row) =>
        block.placement_write_id
          ? row.client_write_id === block.placement_write_id
          : row.payload.workflow_block_id === block.id,
      ) ||
      remote.some(
        (row) =>
          row.task_id === taskId &&
          (row.id === block.id ||
            Date.parse(row.start_at) === Date.parse(block.start_at)),
      )
    )
      return [];
    return [
      { taskId, blockId: block.id, proposalId: block.proposal_id ?? null },
    ];
  });
}

/** Undo only the optimistic rows and status debt for a refused placement.
 * The authoritative state (done, dropped or archived) comes from readback. */
export function releaseRefusedPlacement(
  state: WorkflowState,
  refusal: {
    taskId: string;
    blockId: string | null;
    proposalId: string | null;
  },
): WorkflowState {
  const metadata = copy(state);
  const target = accountId(state, "tasks", refusal.taskId);
  const ownsTask = (id: string | null) =>
    !!id && accountId(state, "tasks", id) === target;
  const block = state.calendarBlocks.find(
    (item) =>
      item.id === refusal.blockId &&
      ownsTask(item.task_id) &&
      !item.google_event_id,
  );
  const proposal = state.timeBlockProposals.find(
    (item) =>
      refusal.proposalId !== null &&
      accountId(state, "timeBlockProposals", item.id) ===
        accountId(state, "timeBlockProposals", refusal.proposalId) &&
      ownsTask(item.task_id),
  );
  if (!block && !proposal) return state;
  const placementRevision = block
    ? metadata.rows.calendarBlocks?.[ownerId(state, "calendarBlocks", block.id)]
        ?.creation?.revision
    : undefined;
  if (block)
    delete metadata.rows.calendarBlocks?.[
      ownerId(state, "calendarBlocks", block.id)
    ];
  if (proposal)
    delete metadata.rows.timeBlockProposals?.[
      ownerId(state, "timeBlockProposals", proposal.id)
    ];
  const task = metadata.rows.tasks?.[ownerId(state, "tasks", target)];
  delete task?.fields.status;
  // Placement also superseded other open suggestions. Only release marks
  // written together with this status change. Keep later edits intact.
  for (const row of state.timeBlockProposals) {
    if (
      !placementRevision ||
      row.status !== "superseded" ||
      !ownsTask(row.task_id)
    )
      continue;
    const owner =
      metadata.rows.timeBlockProposals?.[
        ownerId(state, "timeBlockProposals", row.id)
      ];
    if (owner?.fields.status?.revision === placementRevision)
      delete owner.fields.status;
  }
  return {
    ...state,
    snapshotOwnership: metadata,
    calendarBlocks: state.calendarBlocks.filter((row) => row !== block),
    timeBlockProposals: state.timeBlockProposals.filter(
      (row) => row !== proposal,
    ),
    executionSessions: state.executionSessions.map((row) =>
      block && row.calendar_block_id === block.id && ownsTask(row.task_id)
        ? { ...row, calendar_block_id: null }
        : row,
    ),
  };
}

export function snapshotAreaId(state: WorkflowState, id: string): string;
export function snapshotAreaId(
  state: WorkflowState,
  id: string | null,
): string | null;
export function snapshotAreaId(
  state: WorkflowState,
  id: string | null,
): string | null {
  return id === null ? null : accountId(state, "areas", id);
}
function canonical(
  state: WorkflowState,
  field: string,
  value: unknown,
): unknown {
  if (typeof value !== "string") return value;
  const relations: Record<string, SnapshotCollection> = {
    area_id: "areas",
    source_capture_item_id: "captureItems",
    capture_item_id: "captureItems",
    task_id: "tasks",
    proposal_id: "timeBlockProposals",
    calendar_block_id: "calendarBlocks",
  };
  const collection = relations[field];
  return collection ? accountId(state, collection, value) : value;
}
// Keep local rows and the references they need, not unrelated account history.
export function recoveryRows(state: WorkflowState): WorkflowState {
  const required = new Set<string>();
  const retain = (row: Row) => {
    required.add(row.id);
    for (const [field, value] of Object.entries(row))
      if (
        field.endsWith("_id") &&
        field !== "user_id" &&
        typeof value === "string"
      )
        required.add(value);
  };
  for (const collection of collections) {
    const group = state.snapshotOwnership?.rows[collection] ?? {};
    for (const row of rows(state, collection)) {
      const owner = group[ownerId(state, collection, row.id)];
      if (
        !(collection in accountFields) ||
        owner?.creation?.pending ||
        owner?.creation?.deviceOnly ||
        owner?.transfers?.length ||
        Object.values(owner?.fields ?? {}).some(
          (field) => field.pending || field.deviceOnly,
        )
      )
        retain(row);
    }
  }
  let size;
  do {
    size = required.size;
    for (const collection of collections)
      for (const row of rows(state, collection))
        if (
          required.has(row.id) ||
          required.has(accountId(state, collection, row.id))
        )
          retain(row);
  } while (size !== required.size);
  const result = { ...state, reviewLog: [], wipRefusal: null };
  for (const collection of collections)
    (result as unknown as Record<SnapshotCollection, Row[]>)[collection] = rows(
      state,
      collection,
    ).filter((row) => required.has(row.id));
  return result;
}

/** Work still owed to the ACCOUNT. Device-only collections (drafts, projects)
 * and device-only fields are protected from reads but never owed. */
export function hasSnapshotWork(state: WorkflowState): boolean {
  return (Object.keys(accountFields) as SnapshotCollection[]).some(
    (collection) =>
      Object.values(state.snapshotOwnership?.rows[collection] ?? {}).some(
        (owner) =>
          owner.creation?.pending ||
          Object.values(owner.fields).some(
            (field) => field.pending && !field.deviceOnly,
          ),
      ),
  );
}

/** One pass: owner key for each account id (first match, as before). */
function ownerKeysByAccountId(
  state: WorkflowState,
  collection: SnapshotCollection,
): Map<string, string> {
  const keys = new Map<string, string>();
  for (const key of Object.keys(
    state.snapshotOwnership?.rows[collection] ?? {},
  )) {
    const id = accountId(state, collection, key);
    if (!keys.has(id)) keys.set(id, key);
  }
  return keys;
}

/** Call only after an actual local transition. Account hydration is separate.
 * `deviceOnly` marks edits that are kept on this device by design. */
export function trackSnapshotChanges(
  before: WorkflowState,
  after: WorkflowState,
  options: { deviceOnly?: boolean } = {},
): WorkflowState {
  if (before === after) return after;
  const metadata = copy(before);
  const revision = metadata.revision + 1;
  let changed = false;
  for (const collection of collections) {
    const oldRows = new Map(
      rows(before, collection).map((row) => [row.id, row]),
    );
    const newIds = new Set(rows(after, collection).map((row) => row.id));
    const keys = ownerKeysByAccountId(before, collection);
    const group = metadata.rows[collection] ?? {};
    // Domain transitions replace/remove device drafts. Deleted drafts cannot
    // leave invisible debt behind. Account rows are changed by status, not deleted.
    for (const id of Object.keys(group)) {
      if (!newIds.has(id) && !newIds.has(accountId(before, collection, id))) {
        delete group[id];
        changed = true;
      }
    }
    for (const row of rows(after, collection)) {
      const old = oldRows.get(row.id);
      // Unchanged row objects cannot carry a new edit (review finding 4).
      if (old === row) continue;
      const key = keys.get(row.id) ?? row.id;
      if (!old) {
        group[key] = { creation: { revision, pending: true }, fields: {} };
        changed = true;
        continue;
      }
      for (const field of fieldsFor(collection, row)) {
        if (equal(old[field], row[field])) continue;
        const owner = (group[key] ??= { fields: {} });
        // The edit was made against the row version the device held. Later
        // reads keep this current; it decides whether a saved copy is older.
        if (owner.base === undefined && typeof old.updated_at === "string")
          owner.base = old.updated_at;
        // A device-only edit never hides an account write still owed.
        const prior = owner.fields[field];
        const deviceOnly =
          options.deviceOnly && !(prior?.pending && !prior.deviceOnly);
        owner.fields[field] = deviceOnly
          ? { revision, pending: true, deviceOnly: true }
          : { revision, pending: true };
        changed = true;
      }
    }
    if (Object.keys(group).length) metadata.rows[collection] = group;
    else delete metadata.rows[collection];
  }
  return {
    ...after,
    snapshotOwnership: changed ? { ...metadata, revision } : metadata,
  };
}

/** The newest edit of one field that this device still keeps track of. */
export function snapshotStamp(
  state: WorkflowState,
  collection: SnapshotCollection,
  id: string,
  field: string,
): SnapshotStamp | undefined {
  return state.snapshotOwnership?.rows[collection]?.[
    ownerId(state, collection, id)
  ]?.fields[field];
}

export function snapshotReceipt(
  state: WorkflowState,
  collection: SnapshotCollection,
  id: string,
  fields?: readonly string[],
): SnapshotReceipt {
  const key = ownerId(state, collection, id);
  const owner = state.snapshotOwnership?.rows[collection]?.[key];
  const row = rows(state, collection).find(
    (item) => item.id === id || item.id === accountId(state, collection, key),
  );
  return {
    ...snapshotCursor(state),
    collection,
    id: key,
    creation: fields ? undefined : owner?.creation?.revision,
    fields: Object.fromEntries(
      Object.entries(owner?.fields ?? {})
        .filter(([field]) => !fields || fields.includes(field))
        .map(([field, stamp]) => [
          field,
          { revision: stamp.revision, value: row?.[field] },
        ]),
    ),
  };
}

export function acknowledgeSnapshot(
  state: WorkflowState,
  receipt: SnapshotReceipt,
  persistedId?: string,
): WorkflowState {
  if (snapshotCursor(state).epoch !== receipt.epoch) return state;
  const metadata = copy(state);
  const owner = metadata.rows[receipt.collection]?.[receipt.id];
  if (!owner) return state;
  const acknowledge = (stamp: Stamp) => {
    if (!stamp.pending) return;
    stamp.pending = false;
    stamp.acknowledgedAt = metadata.revision + 1;
  };
  const row = rows(state, receipt.collection).find(
    (item) =>
      item.id === receipt.id ||
      item.id === accountId(state, receipt.collection, receipt.id),
  );
  if (persistedId) owner.accountId = persistedId;
  if (owner.creation && owner.creation.revision === receipt.creation) {
    acknowledge(owner.creation);
    delete owner.inferredIdentity;
  }
  for (const [field, submitted] of Object.entries(receipt.fields)) {
    const stamp = owner.fields[field];
    if (
      stamp?.revision === submitted.revision &&
      equal(
        canonical(state, field, row?.[field]),
        canonical(state, field, submitted.value),
      )
    )
      acknowledge(stamp);
  }
  if (equal(metadata, state.snapshotOwnership)) return state;
  metadata.revision++;
  return { ...state, snapshotOwnership: metadata };
}

/** Creation acknowledgement deliberately does not acknowledge subsequent edits. */
export function acknowledgeSnapshotCreation(
  state: WorkflowState,
  family: AccountIdAliasFamily,
  localId: string,
): WorkflowState {
  const collection = collections.find((key) => families[key] === family)!;
  const owner = state.snapshotOwnership?.rows[collection]?.[localId];
  let next = acknowledgeSnapshot(state, {
    ...snapshotReceipt(state, collection, localId),
    fields: {},
  });
  for (const transfer of owner?.transfers ?? [])
    next = acknowledgeSnapshot(next, transfer);
  return next;
}

/** A retried acceptance can be acknowledged without a proposal when a
 * different placement already exists. Retire only the original suggestion,
 * never a subsequent edit or a proposal that has acquired its own identity. */
export function retireMissingSuggestion(
  state: WorkflowState,
  taskId: string,
  receipt: { id: string; start: string; end: string },
) {
  const { id, start, end } = receipt;
  const row = state.timeBlockProposals.find((item) => item.id === id);
  if (
    row?.status !== "proposed" ||
    row.proposed_start !== start ||
    row.proposed_end !== end
  )
    return state;
  return retireUnsentProposal(state, taskId, id);
}

/** Take a proposal the account never held off the screen, together with the
 * mark that says it still has to be sent. A draft the person dropped stays in
 * this tab's history. */
export function retireUnsentProposal(
  state: WorkflowState,
  taskId: string,
  id: string,
) {
  const row = state.timeBlockProposals.find((item) => item.id === id);
  if (
    !row?.task_id ||
    accountId(state, "tasks", row.task_id) !==
      accountId(state, "tasks", taskId) ||
    accountId(state, "timeBlockProposals", id) !== id ||
    !state.snapshotOwnership?.rows.timeBlockProposals?.[id]?.creation?.pending
  )
    return state;
  const next = acknowledgeSnapshotCreation(state, "proposals", id);
  const metadata = copy(next);
  delete metadata.rows.timeBlockProposals?.[id];
  return {
    ...next,
    snapshotOwnership: metadata,
    timeBlockProposals: next.timeBlockProposals.filter(
      (item) => item.id !== id || item.status === "rejected",
    ),
  };
}

export function registerDraftTransfer(
  state: WorkflowState,
  draftId: string,
  taskId: string,
  proposalId: string | null,
): WorkflowState {
  const metadata = copy(state);
  const task = metadata.rows.tasks?.[taskId];
  if (!task) return state;
  task.transfers = [snapshotReceipt(state, "taskDrafts", draftId)];
  // Proposal draft history is delivered by its proposal's receipt, or by the
  // backlog acceptance that intentionally creates no proposal.
  const destination =
    (proposalId && metadata.rows.timeBlockProposals?.[proposalId]) || task;
  destination.transfers = [
    ...(destination.transfers ?? []),
    ...state.timeBlockProposalDrafts
      .filter((draft) => draft.task_draft_id === draftId)
      .map((draft) =>
        snapshotReceipt(state, "timeBlockProposalDrafts", draft.id),
      ),
  ];
  return { ...state, snapshotOwnership: metadata };
}

/** Protect pending fields and already-acknowledged edits newer than this read. */
export function reconcileSnapshotRead(
  before: WorkflowState,
  merged: WorkflowState,
  collectionsRead: SnapshotCollection[],
  cursor = snapshotCursor(before),
  readRows: Partial<Pick<WorkflowState, SnapshotCollection>> = merged,
  inferredIds: Partial<Record<SnapshotCollection, Set<string>>> = {},
  readUserId?: string,
): WorkflowState {
  if (cursor.epoch !== snapshotCursor(before).epoch) return before;
  const metadata = copy(before);
  const result = { ...merged, snapshotOwnership: metadata };
  const watermark = (stamp: Stamp) =>
    Math.max(stamp.revision, stamp.acknowledgedAt ?? 0);
  let acknowledged = false;
  const acknowledge = (stamp: Stamp) => {
    if (!stamp.pending) return;
    stamp.pending = false;
    stamp.acknowledgedAt = metadata.revision + 1;
    acknowledged = true;
  };
  // Only the actual read rows can cross into a fresh account, never local
  // rows preserved by a merge against the prior snapshot.
  const readUser =
    readUserId ??
    collectionsRead
      .flatMap(
        (collection) => (readRows[collection] as Row[] | undefined) ?? [],
      )
      .map((row) => row.user_id)
      .find((value): value is string => typeof value === "string");
  if (readUser && metadata.userId && metadata.userId !== readUser) {
    const clean = bindSnapshotAccount(before, readUser);
    for (const collection of collectionsRead) {
      const incoming = (readRows[collection] ?? []) as unknown as Row[];
      (clean as unknown as Record<SnapshotCollection, Row[]>)[collection] =
        incoming.filter((row) => row.user_id === readUser);
    }
    return clean;
  }
  if (readUser) metadata.userId = readUser;
  for (const collection of collectionsRead) {
    // Bookkeeping this older read would need was already pruned by a newer
    // completed read, so its rows for this collection are ignored.
    if (
      !acceptsSnapshotRead(
        { ...before, snapshotOwnership: metadata },
        collection,
        cursor,
      )
    ) {
      (result as unknown as Record<SnapshotCollection, Row[]>)[collection] = [
        ...rows(before, collection),
      ];
      continue;
    }
    const output = [...rows(merged, collection)];
    for (const [id, owner] of Object.entries(metadata.rows[collection] ?? {})) {
      if (inferredIds[collection]?.has(id) && owner.creation?.pending)
        owner.inferredIdentity = true;
      const persistedId = accountId(before, collection, id);
      const local = rows(before, collection).find(
        (row) => row.id === id || row.id === persistedId,
      );
      if (!local) continue;
      const index = output.findIndex((row) => row.id === persistedId);
      const remote = (
        readRows[collection] as unknown as Row[] | undefined
      )?.find((row) => row.id === persistedId);
      // A retained local row from the old merge is not account evidence.
      if (!remote) {
        // A saved copy cannot resurrect a row the account no longer returns.
        for (const stamp of Object.values(owner.fields))
          if (stamp.restored && stamp.pending) acknowledge(stamp);
        const mustKeep =
          owner.creation?.pending ||
          (owner.creation && watermark(owner.creation) > cursor.revision) ||
          Object.values(owner.fields).some(
            (stamp) =>
              !stamp.restored &&
              (stamp.pending || watermark(stamp) > cursor.revision),
          );
        if (mustKeep) {
          const at = output.findIndex((row) => row.id === local.id);
          if (at < 0) output.push(local);
          else output[at] = local;
        }
        continue;
      }
      let resolved = { ...remote };
      // Display echo matching is weaker than a write receipt. A guessed twin
      // may replace the duplicate card, but all its intent fields must agree
      // before it can discharge creation debt.
      const unconfirmedCreation =
        owner.creation?.pending &&
        owner.inferredIdentity &&
        !fieldsFor(collection, local).every((field) =>
          equal(
            canonical(before, field, local[field]),
            canonical(before, field, remote[field]),
          ),
        );
      const protectCreation =
        owner.creation && watermark(owner.creation) > cursor.revision;
      if (owner.creation && !protectCreation && !unconfirmedCreation)
        acknowledge(owner.creation);
      if (protectCreation) resolved = { ...local, id: remote.id };
      if (unconfirmedCreation)
        for (const field of fieldsFor(collection, local))
          resolved[field] = canonical(before, field, local[field]);
      // An older saved copy never overwrites newer account data: a restored,
      // unsent edit keeps its value only while the account row is provably
      // the version this device last read. No recorded version means no proof.
      const remoteVersion =
        typeof remote.updated_at === "string" ? remote.updated_at : undefined;
      const accountNewer =
        !owner.base ||
        !remoteVersion ||
        !(Date.parse(remoteVersion) <= Date.parse(owner.base));
      // A peer can deliver the move and decide it before our first read.
      // The account owns the verdict only for this exact draft and range.
      // Even an end-only edit after this read began owns the new range.
      const finalDecision =
        collection === "timeBlockProposals" &&
        ["accepted", "rejected", "superseded"].includes(String(remote.status));
      const confirmedMove =
        collection === "timeBlockProposals" &&
        !owner.inferredIdentity &&
        local.status === "edited" &&
        (finalDecision ||
          remote.status === "proposed" ||
          remote.status === "edited") &&
        ["status", "proposed_start", "proposed_end"].every((field) => {
          const stamp = owner.fields[field];
          return (
            (!stamp || watermark(stamp) <= cursor.revision) &&
            (field === "status" ||
              Date.parse(String(local[field])) ===
                Date.parse(String(remote[field])))
          );
        });
      // Drop supersedes earlier queued moves. The account can therefore
      // close the draft at its original time. Only release revisions that
      // belonged to this rejection before the read started.
      const rejection = owner.fields.status;
      const confirmedDrop =
        finalDecision &&
        !owner.inferredIdentity &&
        local.status === "rejected" &&
        rejection &&
        watermark(rejection) <= cursor.revision;
      for (const [field, stamp] of Object.entries(owner.fields)) {
        const localValue = canonical(before, field, local[field]);
        const remoteValue = canonical(before, field, remote[field]);
        const protect = watermark(stamp) > cursor.revision;
        if (stamp.restored && stamp.pending && accountNewer && !protect) {
          acknowledge(stamp);
          continue;
        }
        // Account reads derive the display status from the chosen outcome.
        // A different verdict or elapsed time is never this acknowledgement.
        const sameVerdict =
          collection === "executionSessions" &&
          field === "status" &&
          local.outcome === remote.outcome &&
          local.actual_minutes === remote.actual_minutes &&
          ((localValue === "partial" &&
            remoteValue === "paused" &&
            local.outcome === "partial") ||
            (localValue === "skipped" &&
              remoteValue === "missed" &&
              local.outcome === "skipped"));
        const moveField =
          (confirmedMove ||
            (confirmedDrop && stamp.revision <= rejection.revision)) &&
          ["status", "proposed_start", "proposed_end"].includes(field);
        if (
          !protect &&
          (moveField || sameVerdict || equal(localValue, remoteValue))
        )
          acknowledge(stamp);
        if (stamp.pending || protect) resolved[field] = localValue;
      }
      // Moving an already edited row can change just its end, with no new
      // status stamp. Keep that newer range together until it settles.
      if (
        finalDecision &&
        local.status === "edited" &&
        !confirmedMove &&
        ["proposed_start", "proposed_end"].some((field) => {
          const stamp = owner.fields[field];
          return stamp && (stamp.pending || stamp.revision > cursor.revision);
        })
      ) {
        resolved.status = local.status;
        resolved.proposed_start = local.proposed_start;
        resolved.proposed_end = local.proposed_end;
      }
      // A late read may protect the field value while still carrying older
      // version evidence. Saving that older base would lose the edit on reload.
      if (
        remoteVersion &&
        Number.isFinite(Date.parse(remoteVersion)) &&
        (!owner.base || Date.parse(remoteVersion) > Date.parse(owner.base))
      )
        owner.base = remoteVersion;
      if (index < 0) output.push(resolved);
      else output[index] = resolved;
      if (id !== persistedId) {
        const duplicate = output.findIndex((row) => row.id === id);
        if (duplicate >= 0) output.splice(duplicate, 1);
      }
    }
    // Prune bookkeeping this read proves is settled (review finding 5): a
    // delivered stamp whose watermark this read's start already covers.
    let pruned = false;
    const group = metadata.rows[collection] ?? {};
    for (const [id, owner] of Object.entries(group)) {
      for (const [field, stamp] of Object.entries(owner.fields))
        if (!stamp.pending && watermark(stamp) <= cursor.revision) {
          delete owner.fields[field];
          pruned = true;
        }
      if (
        owner.creation &&
        !owner.creation.pending &&
        watermark(owner.creation) <= cursor.revision
      ) {
        delete owner.creation;
        delete owner.transfers;
        delete owner.inferredIdentity;
        pruned = true;
      }
      if (
        !owner.creation &&
        !owner.transfers?.length &&
        !owner.accountId &&
        !Object.keys(owner.fields).length
      )
        delete group[id];
    }
    if (pruned)
      metadata.prunedThrough = {
        ...metadata.prunedThrough,
        [collection]: Math.max(
          metadata.prunedThrough?.[collection] ?? 0,
          cursor.revision,
        ),
      };
    if (!Object.keys(group).length) delete metadata.rows[collection];
    // This assignment stays inside the closed, typed collection list above.
    (result as unknown as Record<SnapshotCollection, Row[]>)[collection] =
      output;
  }
  if (acknowledged) metadata.revision++;
  if (collectionsRead.includes("areas")) {
    for (const collection of collections.filter((name) => name !== "areas")) {
      const retargeted = rows(result, collection).map((row) =>
        typeof row.area_id === "string" &&
        accountId(result, "areas", row.area_id) !== row.area_id
          ? { ...row, area_id: accountId(result, "areas", row.area_id) }
          : row,
      );
      (result as unknown as Record<SnapshotCollection, Row[]>)[collection] =
        retargeted;
    }
  }
  return result;
}

export function resetSnapshotOwnership(
  state: WorkflowState,
  empty: WorkflowState,
): WorkflowState {
  return {
    ...empty,
    snapshotOwnership: { ...fresh(), epoch: snapshotCursor(state).epoch + 1 },
  };
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const counter = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const safeKey = (key: string) =>
  !["__proto__", "constructor", "prototype"].includes(key);

/** Reject bookkeeping alone, never the user's otherwise valid workflow rows. */
export function normalizeSnapshotOwnership(
  value: unknown,
): SnapshotOwnership | undefined {
  if (
    !record(value) ||
    value.version !== 1 ||
    !counter(value.epoch) ||
    !counter(value.revision) ||
    !record(value.rows)
  )
    return undefined;
  if (value.userId !== undefined && typeof value.userId !== "string")
    return undefined;
  if (
    value.prunedThrough !== undefined &&
    (!record(value.prunedThrough) ||
      !Object.entries(value.prunedThrough).every(
        ([collection, revision]) =>
          collections.includes(collection as SnapshotCollection) &&
          counter(revision) &&
          revision <= (value.revision as number),
      ))
  )
    return undefined;
  const validStamp = (stamp: unknown) =>
    record(stamp) &&
    counter(stamp.revision) &&
    stamp.revision <= (value.revision as number) &&
    typeof stamp.pending === "boolean" &&
    (stamp.restored === undefined || typeof stamp.restored === "boolean") &&
    (stamp.deviceOnly === undefined || typeof stamp.deviceOnly === "boolean") &&
    (stamp.acknowledgedAt === undefined ||
      (counter(stamp.acknowledgedAt) &&
        stamp.acknowledgedAt <= (value.revision as number)));
  const validReceipt = (receipt: unknown) => {
    if (
      !record(receipt) ||
      receipt.epoch !== value.epoch ||
      !counter(receipt.revision) ||
      receipt.revision > (value.revision as number) ||
      !collections.includes(receipt.collection as SnapshotCollection) ||
      typeof receipt.id !== "string" ||
      !safeKey(receipt.id) ||
      !record(receipt.fields)
    )
      return false;
    if (
      receipt.creation !== undefined &&
      (!counter(receipt.creation) || receipt.creation > receipt.revision)
    )
      return false;
    return Object.entries(receipt.fields).every(
      ([field, submitted]) =>
        safeKey(field) &&
        record(submitted) &&
        counter(submitted.revision) &&
        submitted.revision <= (receipt.revision as number),
    );
  };
  for (const [collection, group] of Object.entries(value.rows)) {
    if (
      !collections.includes(collection as SnapshotCollection) ||
      !record(group)
    )
      return undefined;
    for (const [id, owner] of Object.entries(group)) {
      if (!safeKey(id) || !record(owner) || !record(owner.fields))
        return undefined;
      if (owner.creation !== undefined && !validStamp(owner.creation))
        return undefined;
      if (owner.accountId !== undefined && typeof owner.accountId !== "string")
        return undefined;
      if (
        owner.base !== undefined &&
        (typeof owner.base !== "string" || Number.isNaN(Date.parse(owner.base)))
      )
        return undefined;
      if (
        owner.inferredIdentity !== undefined &&
        typeof owner.inferredIdentity !== "boolean"
      )
        return undefined;
      if (
        !Object.entries(owner.fields).every(
          ([field, stamp]) => safeKey(field) && validStamp(stamp),
        )
      )
        return undefined;
      if (
        owner.transfers !== undefined &&
        (!Array.isArray(owner.transfers) ||
          !owner.transfers.every(validReceipt))
      )
        return undefined;
    }
  }
  return value as unknown as SnapshotOwnership;
}

/** A saved copy is older evidence than the account. Its unsent edits are
 * marked restored, so a newer account row wins on the next read. Snapshots
 * without valid bookkeeping keep only never-delivered local rows pending; rows
 * the account already holds take the account's values (the pre-#967 merge). */
export function restoreSnapshotOwnership(state: WorkflowState): WorkflowState {
  const valid = normalizeSnapshotOwnership(state.snapshotOwnership);
  if (valid) {
    const marked = structuredClone(valid);
    for (const group of Object.values(marked.rows))
      for (const owner of Object.values(group ?? {}))
        for (const stamp of Object.values(owner.fields))
          if (stamp.pending) stamp.restored = true;
    return { ...state, snapshotOwnership: marked };
  }
  // Keep the owner fence independently of damaged delivery receipts.
  // The user rows and independently validated account aliases remain intact.
  const recovered = { ...state, snapshotOwnership: undefined };
  const metadata = fresh();
  const owner = state.snapshotOwnership?.userId;
  if (typeof owner === "string" && owner.trim()) metadata.userId = owner;
  metadata.revision = 1;
  for (const collection of collections) {
    for (const row of rows(recovered, collection)) {
      if (hasDemoSeedId(row.id)) continue;
      // Only a row that never reached the account carries delivery debt.
      // Account-held rows get no stamps, so the next read is authoritative.
      if (
        isLocalId(row.id) &&
        accountId(recovered, collection, row.id) === row.id
      ) {
        (metadata.rows[collection] ??= {})[row.id] = {
          creation: { revision: 1, pending: true },
          fields: {},
        };
      }
    }
  }
  return { ...recovered, snapshotOwnership: metadata };
}

/** Nothing of this field waits for the account any more. Every edit marks its
 * fields first, and only an account read or receipt takes that mark away. */
export function accountConfirmed(
  state: WorkflowState,
  collection: SnapshotCollection,
  id: string,
  field: string,
): boolean {
  return (
    state.snapshotOwnership !== undefined &&
    !snapshotStamp(state, collection, id, field)?.pending
  );
}

/** `row` with a refused change put back, or `null` when it has moved on. An
 * account read replaces a row without changing what it says, so values count
 * here and not the object. A task must still say all that the change left. A
 * block only what the change wrote: its time or Google link can be newer. */
export function takeBackEdit<T extends { id: string }>(
  collection: "tasks" | "calendarBlocks",
  row: T,
  before: T,
  edited: T,
): T | null {
  if (row === edited) return before;
  const [now, was, wrote]: Row[] = [row, before, edited];
  const fields = accountFields[collection];
  const written = fields.filter((field) => !equal(was[field], wrote[field]));
  const compared = collection === "tasks" ? fields : written;
  if (compared.some((field) => !equal(now[field], wrote[field]))) return null;
  const back: Row = { ...row };
  for (const field of written) back[field] = was[field];
  return back as T;
}

/** A refused optimistic transition restores its previous ownership too. Keep
 * a new watermark so an older account read cannot resurrect the refused value. */
export function restoreSnapshotChanges(
  current: WorkflowState,
  restored: WorkflowState,
  previous: WorkflowState,
): WorkflowState {
  const tracked = trackSnapshotChanges(current, restored);
  const metadata = copy(tracked);
  for (const collection of collections) {
    for (const row of rows(restored, collection)) {
      const old = rows(current, collection).find((item) => item.id === row.id);
      // A read can have given the row its account id since.
      const prior = rows(previous, collection).find(
        (item) =>
          item.id === row.id ||
          accountId(current, collection, item.id) === row.id,
      );
      if (!old || !prior) continue;
      const key = ownerId(tracked, collection, row.id);
      const owner = metadata.rows[collection]?.[key];
      if (!owner) continue;
      for (const field of fieldsFor(collection, row)) {
        if (equal(old[field], row[field]) || !equal(prior[field], row[field]))
          continue;
        const priorStamp =
          previous.snapshotOwnership?.rows[collection]?.[
            ownerId(previous, collection, prior.id)
          ]?.fields[field];
        owner.fields[field] = {
          revision: metadata.revision,
          pending: priorStamp?.pending ?? false,
        };
      }
    }
  }
  return { ...tracked, snapshotOwnership: metadata };
}
