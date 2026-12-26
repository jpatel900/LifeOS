/**
 * Which queued write another queued write waits for, and how it learns that
 * write's account id.
 *
 * A queued write names its parent by a number that only means something on
 * this device (`capture-3`, `task-7`). The account id that replaces it used to
 * live only in the memory of the tab that delivered the parent, so a closed
 * tab stranded everything behind it. The journal now writes the id into the
 * waiting rows in the SAME transaction that retires the delivered row.
 *
 * A parent is only ever the write a row names EXACTLY, by its
 * `client_write_id`. New rows carry that name from the moment they are queued.
 * A row from an older build has only the number, and numbers repeat between
 * tabs, so nothing found by number is ever stored as its parent, id or owner.
 *
 * Two rules follow, and `withoutNumbers` applies both for every handler:
 *
 * 1. A row with an exact key is answered only by that key: an id it already
 *    has, its queued parent, its parent's receipt, then the account.
 * 2. When it was ever in doubt which write the number means, the number is not
 *    used either. Such a row waits, or goes without a link it can do without.
 *
 * What is left is sent as the older build sends it, from the memory of the tab
 * that delivered the parent. The number is used only to be more careful than
 * that: to refuse a remembered id that a receipt says is another row's.
 *
 * A delivered parent leaves a receipt (`./deliveryReceipts.ts`), so a named row
 * queued after the delivery, in any tab, still finds the account id.
 *
 * Pure functions: no IndexedDB, no account state.
 */
import type { DeliveryReceipt } from "./deliveryReceipts";
import type { PendingWrite, PendingWriteEntity } from "./pendingWriteJournal";

/** What the account gave back for one delivered write. */
export interface DeliveredIds {
  /** The account that holds the row, when the response names it. */
  userId?: string | null;
  captureId?: string | null;
  taskId?: string | null;
  areaId?: string | null;
  proposalId?: string | null;
  blockId?: string | null;
}

type DeliveredId = Exclude<keyof DeliveredIds, "userId">;

type Fill = readonly [field: string, from: DeliveredId];

interface Link {
  parent: PendingWriteEntity;
  /** Payload field holding the device number, in both rows. */
  number: string;
  /**
   * Payload field naming the parent's `client_write_id` exactly. Links without
   * one keep that name in the row's `parents`, under the first filled field.
   */
  key?: string;
  /** Fields to fill. The first one decides whether the link is still open. */
  fills: readonly Fill[];
  /**
   * What to fill instead when the row has that exact key. An undo, drop or
   * review already asks the account by key from any tab, and that answer is
   * the better one: it also knows when there is nothing left to undo.
   */
  keyedFills?: readonly Fill[];
}

const TASK: Link = {
  parent: "task_draft_accept",
  number: "workflow_task_id",
  fills: [["persisted_task_id", "taskId"]],
};

export const LINKS: Partial<Record<PendingWriteEntity, readonly Link[]>> = {
  task_draft_accept: [
    {
      parent: "capture",
      number: "workflow_capture_id",
      fills: [["persisted_capture_id", "captureId"]],
    },
  ],
  win: [{ ...TASK, fills: [...TASK.fills, ["persisted_area_id", "areaId"]] }],
  execution_session: [
    TASK,
    {
      parent: "plan_placement",
      number: "workflow_block_id",
      key: "placement_write_id",
      fills: [["persisted_block_id", "blockId"]],
    },
  ],
  plan_placement: [
    TASK,
    {
      parent: "task_draft_accept",
      number: "workflow_proposal_id",
      fills: [["persisted_proposal_id", "proposalId"]],
    },
  ],
  plan_unplacement: [
    {
      parent: "plan_placement",
      number: "workflow_block_id",
      key: "supersedes_client_write_id",
      fills: [["persisted_block_id", "blockId"]],
      // The lookup finds a block made from an existing proposal only by it.
      keyedFills: [["persisted_proposal_id", "proposalId"]],
    },
  ],
  task_drop: [{ ...TASK, key: "supersedes_client_write_id", keyedFills: [] }],
  task_review: [{ ...TASK, key: "accept_client_write_id", keyedFills: [] }],
};

/** An account id in the place of a number says exactly which row it is. */
const isAccountId = (id: string) =>
  /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);

const linksOf = (row: PendingWrite) => LINKS[row.entity] ?? [];

function text(row: PendingWrite, field: string | undefined): string | null {
  const value = field === undefined ? undefined : row.payload[field];
  return typeof value === "string" && value.length > 0 ? value : null;
}

const fieldOf = (link: Link) => link.fills[0]![0];

const isOpen = (row: PendingWrite, link: Link) =>
  text(row, fieldOf(link)) === null;

/** The exact name of the write this row waits for, when it is known. */
const parentKey = (row: PendingWrite, link: Link): string | null =>
  text(row, link.key) ?? row.parents?.[fieldOf(link)] ?? null;

/** The exact name of the write that brings `field` back, when it is known. */
export function parentKeyOf(row: PendingWrite, field: string): string | null {
  const link = linksOf(row).find((one) => fieldOf(one) === field);
  return link ? parentKey(row, link) : null;
}

/** Was it ever in doubt which write the number behind `field` means? */
export const inDoubt = (row: PendingWrite, field: string): boolean =>
  row.possible_parents?.[field] === null;

/**
 * THE ONLY PAYLOAD A LOOKUP BY NUMBER MAY SEE. What a tab remembers about a
 * number is about the row it sent last, so the number is taken out wherever
 * the row has an exact key or the number was in doubt.
 */
export function withoutNumbers<T extends PendingWrite["payload"]>(
  row: PendingWrite,
): T {
  const payload = { ...row.payload };
  for (const link of linksOf(row)) {
    const number = text(row, link.number);
    if (
      number !== null &&
      !isAccountId(number) &&
      (parentKey(row, link) !== null || inDoubt(row, fieldOf(link)))
    )
      payload[link.number] = "";
  }
  return payload as T;
}

/**
 * Does this row know its parent only by number? Then `possible_parents` holds
 * the `seq` of the one queued write the number can mean, or null in doubt.
 */
const isNameless = (row: PendingWrite, link: Link) =>
  isOpen(row, link) &&
  parentKey(row, link) === null &&
  text(row, link.number) !== null;

/** Unowned work can belong to either account; two known owners must agree. */
export function ownersCompatible(
  a: string | undefined,
  b: string | undefined,
): boolean {
  return a === undefined || b === undefined || a === b;
}

/** The queued write this row waits for, or the only one it can mean. */
function parentOf(
  row: PendingWrite,
  link: Link,
  rows: readonly PendingWrite[],
): PendingWrite | undefined {
  const key = parentKey(row, link);
  const seq = row.possible_parents?.[fieldOf(link)];
  return rows.find(
    (other) =>
      other.entity === link.parent &&
      (key === null ? other.seq === seq : other.client_write_id === key),
  );
}

/** `row` with the account ids of its delivered parent, and that account. */
function fill(
  row: PendingWrite,
  link: Link,
  ids: DeliveredIds,
  owner: string | undefined,
): PendingWrite {
  const fills =
    link.keyedFills && text(row, link.key) !== null
      ? link.keyedFills
      : link.fills;
  const filled = fills.flatMap(([field, from]) =>
    ids[from] ? [[field, ids[from]] as const] : [],
  );
  if (filled.length === 0 && (!owner || row.owner_user_id === owner))
    return row;
  return {
    ...row,
    payload: { ...row.payload, ...Object.fromEntries(filled) },
    ...(owner !== undefined ? { owner_user_id: owner } : {}),
  };
}

/** Fill what this row's parents already brought back, looked up by name. */
export function linkToReceipts(
  row: PendingWrite,
  receipts: readonly DeliveryReceipt[],
): PendingWrite {
  let next = row;
  for (const link of linksOf(row)) {
    const key = isOpen(row, link) ? parentKey(row, link) : null;
    const receipt =
      key !== null &&
      receipts.find((one) => one.parent === link.parent && one.key === key);
    if (!receipt) continue;
    const owner = receipt.owner ?? undefined;
    if (ownersCompatible(next.owner_user_id, owner))
      next = fill(next, link, receipt.ids, owner);
  }
  return next;
}

/**
 * Note, once, which queued write the number of each nameless row can mean.
 * Returns the changed rows.
 *
 * Exactly one earlier write has the number, and no row between the two has
 * left the queue: then it can be the parent. It is no proof, because the real
 * parent may have left before both. Anything else is in doubt (null).
 *
 * Once, before anything is sent: rows leave the queue during a pass, and that
 * must not turn a clear case into a doubtful one. Without any candidate there
 * is nothing to note.
 */
export function notePossibleParents(
  queued: readonly PendingWrite[],
): PendingWrite[] {
  const seen = new Set(queued.map(({ seq }) => seq));
  const unbroken = (from: number, to: number) => {
    for (let seq = from + 1; seq < to; seq += 1)
      if (!seen.has(seq)) return false;
    return true;
  };
  return queued.flatMap((row) => {
    const noted = linksOf(row).flatMap((link) => {
      const field = fieldOf(link);
      if (!isNameless(row, link) || row.possible_parents?.[field] !== undefined)
        return [];
      const candidates = queued.filter(
        (other) =>
          other.seq < row.seq &&
          other.entity === link.parent &&
          text(other, link.number) === text(row, link.number) &&
          ownersCompatible(other.owner_user_id, row.owner_user_id),
      );
      const [only] = candidates;
      if (!only) return [];
      const clear = candidates.length === 1 && unbroken(only.seq, row.seq);
      return [[field, clear ? only.seq : null] as const];
    });
    return noted.length === 0
      ? []
      : [
          {
            ...row,
            possible_parents: {
              ...row.possible_parents,
              ...Object.fromEntries(noted),
            },
          },
        ];
  });
}

/**
 * The queued writes this row still waits for, by the field they fill first.
 * `named` is false for a parent that is only possible. That is no reason to
 * hold the row: its real parent may be long gone.
 */
export function waitingParents(
  row: PendingWrite,
  queued: Iterable<PendingWrite>,
): { parent: PendingWrite; field: string; named: boolean }[] {
  const rows = [...queued];
  return linksOf(row).flatMap((link) => {
    const parent = isOpen(row, link) ? parentOf(row, link, rows) : undefined;
    return parent
      ? [
          {
            parent,
            field: fieldOf(link),
            named: parentKey(row, link) !== null,
          },
        ]
      : [];
  });
}

/**
 * Made signed out, and the write it names is not on this device. The account
 * that signs in next may still have it, but it may also be in none.
 */
export const needsParentElsewhere = (
  row: PendingWrite,
  queued: readonly PendingWrite[],
): boolean =>
  row.owner_user_id === undefined &&
  linksOf(row).some(
    (link) =>
      isOpen(row, link) &&
      parentKey(row, link) !== null &&
      !parentOf(row, link, queued),
  );

/**
 * Does this row need a task or block that it knows only by a number, with
 * nothing queued that the number can mean? Then only the memory of a tab can
 * still place it. A missing thought or proposal does not stop a row.
 */
export function needsLostParent(
  row: PendingWrite,
  queued: readonly PendingWrite[],
): boolean {
  // Notes are stored when a pass starts, and none starts while signed out.
  const noted =
    notePossibleParents(queued).find(({ seq }) => seq === row.seq) ?? row;
  return linksOf(noted).some(
    (link) =>
      ["persisted_task_id", "persisted_block_id"].includes(fieldOf(link)) &&
      isNameless(noted, link) &&
      !parentOf(noted, link, queued),
  );
}

/**
 * The rows to rewrite because `delivered` reached `owner`'s account: those that
 * name it receive the ids and, if they had no owner, that account.
 */
export function linkDependents(
  delivered: PendingWrite,
  ids: DeliveredIds,
  owner: string | undefined,
  queued: readonly PendingWrite[],
): PendingWrite[] {
  return queued.flatMap((row) => {
    let next = row;
    if (ownersCompatible(row.owner_user_id, owner))
      for (const link of linksOf(row))
        if (
          link.parent === delivered.entity &&
          isOpen(row, link) &&
          parentKey(row, link) === delivered.client_write_id
        )
          next = fill(next, link, ids, owner);
    return next === row ? [] : [next];
  });
}

/** May a tab's memory of the number answer for this link at all? */
const mayAskMemory = (row: PendingWrite, link: Link): boolean =>
  isNameless(row, link) && !inDoubt(row, fieldOf(link));

/**
 * The queued rows that share a number with `delivered` but are not its
 * children: they are older, or another account's. From now on a tab's number ->
 * id memory may point at `delivered`, and that is wrong for them. The tab that
 * sent their own parent still answers rightly, so they are not in doubt.
 */
export function rowsItIsNotFor(
  delivered: PendingWrite,
  owner: string | undefined,
  queued: readonly PendingWrite[],
): string[] {
  return queued
    .filter((row) =>
      linksOf(row).some(
        (link) =>
          link.parent === delivered.entity &&
          mayAskMemory(row, link) &&
          text(row, link.number) === text(delivered, link.number) &&
          !(
            row.possible_parents?.[fieldOf(link)] === delivered.seq &&
            ownersCompatible(row.owner_user_id, owner)
          ),
      ),
    )
    .map((row) => row.client_write_id);
}

/** Does a handler look in a tab's memory for this row? */
export const asksMemory = (row: PendingWrite): boolean =>
  linksOf(row).some((link) => mayAskMemory(row, link));

/** Account ids that a tab may remember for this row, but that are not its own. */
export const idsOfOthers = (
  row: PendingWrite,
  receipts: readonly DeliveryReceipt[],
): string[] =>
  receipts
    .filter(({ not_for }) => not_for.includes(row.client_write_id))
    .flatMap(({ parent, ids }) =>
      linksOf(row).flatMap((link) => {
        const id = ids[link.fills[0]![1]];
        return link.parent === parent && id ? [id] : [];
      }),
    );

/**
 * A retry of the same write must not forget the ids its row already holds,
 * unless it now names another parent.
 */
export function keepLinkedIds<T extends PendingWrite["payload"]>(
  existing: PendingWrite,
  payload: T,
  parents: Readonly<Record<string, string>>,
): T {
  const kept: Record<string, unknown> = {};
  for (const link of linksOf(existing)) {
    const before = parentKey(existing, link);
    const now = parents[fieldOf(link)];
    if (
      isOpen(existing, link) ||
      (before !== null && now !== undefined && before !== now) ||
      payload[link.number] !== existing.payload[link.number] ||
      payload[fieldOf(link)]
    )
      continue;
    for (const [field] of link.fills)
      kept[field] = payload[field] ?? existing.payload[field];
  }
  return { ...payload, ...kept };
}
