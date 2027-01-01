import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DurableWriteServerOps } from "./durableWrites";
import type { PendingWrite, PendingWriteEntity } from "./pendingWriteJournal";

/**
 * Two rules for every link between a queued row and the write it waits for,
 * whatever the order of events:
 *
 * 1. A row with an exact key is answered only by that key.
 * 2. When it was in doubt which write a row's number means, a tab's memory of
 *    that number is not used, whatever the receipt store says.
 *
 * `memory` below is the provider's: number -> account id, kept per tab, and
 * about whatever this tab sent last under that number.
 */

const RIGHT = "550e8400-e29b-41d4-a716-446655440201";
const WRONG = "550e8400-e29b-41d4-a716-446655440202";
const TASK = "550e8400-e29b-41d4-a716-446655440203";
const AREA = "550e8400-e29b-41d4-a716-446655440101";
const USER = "22222222-2222-4222-8222-222222222222";
const RECEIPTS = "lifeos-delivery-receipts";

type Runtime = typeof import("./durableWrites") &
  typeof import("./pendingWriteJournal") &
  typeof import("./deviceAccount");

async function openTab(): Promise<Runtime> {
  vi.resetModules();
  const tab = {
    ...(await import("./pendingWriteJournal")),
    ...(await import("./durableWrites")),
    ...(await import("./deviceAccount")),
  };
  tab.setDeviceAccount(USER);
  return tab;
}

/** The receipt store fails from here on, for every tab. */
function breakReceipts() {
  const real = indexedDB.open.bind(indexedDB);
  vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
    if (name === RECEIPTS) throw new Error("no room");
    return real(name, version);
  });
}

type Parent = "capture" | "task_draft_accept" | "plan_placement";

interface Case {
  row: PendingWriteEntity;
  link: string;
  parent: Parent;
  payload: Record<string, unknown>;
  /** The payload field that holds the key, or else it is in `parents`. */
  key?: string;
  field: string;
  /** The row is of use without this link, and then goes without it. */
  optional?: true;
  asksAccount?: true;
}

const session = {
  outcome: "completed",
  actual_minutes: 40,
  notes: null,
  workflow_block_id: null,
  persisted_block_id: null,
};
const plan = {
  workflow_block_id: "block-7",
  proposed_start: "2026-05-08T14:00:00Z",
  proposed_end: "2026-05-08T15:00:00Z",
  rationale: null,
};
const task = { workflow_task_id: "task-1", persisted_task_id: null };
const onTask = { parent: "task_draft_accept", field: "persisted_task_id" };
const block = { workflow_block_id: "block-1", persisted_block_id: null };
const onBlock = { parent: "plan_placement", field: "persisted_block_id" };

const cases = [
  { row: "execution_session", link: "task", ...onTask, payload: { ...session, ...task } }, // prettier-ignore
  {
    row: "execution_session",
    link: "block",
    ...onBlock,
    key: "placement_write_id",
    payload: {
      ...session,
      ...block,
      workflow_task_id: "task-9",
      persisted_task_id: TASK,
    },
  },
  {
    row: "win",
    link: "task",
    ...onTask,
    payload: { ...task, persisted_area_id: AREA, title: "w", detail: null },
  },
  {
    row: "win",
    link: "task and area",
    ...onTask,
    payload: { ...task, persisted_area_id: null, title: "w", detail: null },
  },
  {
    row: "proposal_create",
    link: "task",
    ...onTask,
    key: "task_accept_write_id",
    payload: {
      ...task,
      workflow_proposal_id: "proposal-7",
      proposed_start: plan.proposed_start,
      proposed_end: plan.proposed_end,
      rationale: null,
    },
  },
  {
    row: "plan_placement",
    link: "task",
    ...onTask,
    payload: { ...plan, ...task, workflow_proposal_id: null },
  },
  {
    row: "plan_placement",
    link: "proposal",
    parent: "task_draft_accept",
    field: "persisted_proposal_id",
    optional: true,
    payload: {
      ...plan,
      workflow_task_id: "task-9",
      persisted_task_id: TASK,
      workflow_proposal_id: "proposal-1",
      persisted_proposal_id: null,
    },
  },
  {
    row: "plan_unplacement",
    asksAccount: true,
    link: "block",
    ...onBlock,
    key: "supersedes_client_write_id",
    payload: { ...block, supersedes_client_write_id: null },
  },
  {
    row: "task_drop",
    asksAccount: true,
    link: "task",
    ...onTask,
    key: "supersedes_client_write_id",
    payload: { ...task, supersedes_client_write_id: null },
  },
  {
    row: "task_review",
    asksAccount: true,
    link: "task",
    ...onTask,
    key: "accept_client_write_id",
    payload: {
      ...task,
      target_status: "backlog",
      accept_client_write_id: null,
    },
  },
  {
    row: "task_draft_accept",
    link: "thought",
    parent: "capture",
    field: "persisted_capture_id",
    optional: true,
    payload: {
      workflow_draft_id: "draft-1",
      workflow_task_id: "task-9",
      persisted_area_id: AREA,
      workflow_capture_id: "capture-1",
      persisted_capture_id: null,
      title: "t",
      person_mentions: [],
      workflow_proposal_id: null,
    },
  },
] as unknown as Case[];

const parentPayload: Record<Parent, Record<string, unknown>> = {
  capture: {
    workflow_capture_id: "capture-1",
    workflow_area_id: null,
    persisted_area_id: null,
    raw_text: "thought",
    return_hook: null,
  },
  task_draft_accept: {
    workflow_draft_id: "draft-0",
    workflow_task_id: "task-1",
    persisted_area_id: AREA,
    workflow_capture_id: null,
    title: "decision",
    person_mentions: [],
    workflow_proposal_id: "proposal-1",
  },
  plan_placement: {
    ...plan,
    workflow_block_id: "block-1",
    workflow_task_id: "task-9",
    persisted_task_id: TASK,
    workflow_proposal_id: null,
  },
};

/** A tab with its memory, and the id that each kind of row was sent with. */
function tabOps(ids: Record<string, string>) {
  const memory = new Map<string, string>();
  const sent: unknown[] = [];
  const ok = { provider: "supabase" as const };
  const of = (number: unknown) => memory.get(String(number)) ?? null;
  const byKey = async (key: string) => ids[key] ?? null;
  const own = (row: { client_write_id: string }, id: unknown) => {
    if (row.client_write_id === "row") sent.push(id);
    return ids[row.client_write_id] ?? null;
  };
  let proposalLink = false;
  const ops: DurableWriteServerOps = {
    syncReview: vi.fn(),
    findCaptureId: byKey,
    findAcceptedTask: async (key) =>
      ids[key] ? { taskId: ids[key]!, areaId: AREA } : null,
    findAcceptedProposalId: byKey,
    findPlacementBlockId: async (key) => ids[key],
    syncCapture: async (args) => ({
      ...ok,
      captureId: ids[args.client_capture_id] ?? null,
    }),
    recordCaptureId: (payload, result) =>
      memory.set(String(payload.workflow_capture_id), result.captureId!),
    syncTaskDraftAccept: async (args) => {
      const id = own(args, args.source_capture_item_id);
      return { ...ok, persistedTaskId: id, persistedProposalId: id };
    },
    recordTaskDraftAcceptIds: (payload, result) => {
      memory.set(payload.workflow_task_id, result.persistedTaskId!);
      memory.set(
        String(payload.workflow_proposal_id),
        result.persistedProposalId!,
      );
    },
    syncPlanPlacement: async (args) => {
      const id = own(args, proposalLink ? args.proposal_id : args.task_id);
      return { ...ok, persistedBlockId: id, persistedProposalId: null };
    },
    recordPlanPlacementIds: (payload, result) =>
      memory.set(String(payload.workflow_block_id), result.persistedBlockId!),
    resolveTaskDraftAcceptIds: (payload) => ({
      persistedAreaId: AREA,
      persistedCaptureId: of(payload.workflow_capture_id),
    }),
    resolveExecutionSessionIds: (payload) => ({
      persistedTaskId: of(payload.workflow_task_id),
      persistedBlockId: of(payload.workflow_block_id),
    }),
    // The area comes from the task on screen that has the number.
    resolveWinIds: (payload) => ({
      persistedTaskId: of(payload.workflow_task_id),
      persistedAreaId: of(payload.workflow_task_id) && AREA,
    }),
    resolvePlanPlacementIds: (payload) => ({
      persistedTaskId: of(payload.workflow_task_id),
      persistedProposalId: of(payload.workflow_proposal_id),
    }),
    resolvePlanUnplacementBlockId: (payload) => of(payload.workflow_block_id),
    resolveProposalTaskId: (id) => of(id),
    syncProposalCreate: async (args) => {
      sent.push(args.task_id);
      return { ...ok, persistedProposalId: "proposal-8" };
    },
    resolveTaskDropTaskId: (payload) => of(payload.workflow_task_id),
    resolveTaskReviewTaskId: (payload) => of(payload.workflow_task_id),
    syncExecutionSession: async (args) => {
      sent.push(args.calendar_block_id ?? args.task_id);
      return ok;
    },
    syncWin: async (args) => {
      sent.push(args.source_task_id);
      return ok;
    },
    syncPlanUnplacement: async (args) => {
      sent.push(args.block_id);
      return ok;
    },
    syncTaskDrop: async (args) => {
      sent.push(args.task_id);
      return ok;
    },
    syncTaskReview: async (args) => {
      sent.push(args.task_id);
      return ok;
    },
  };
  return { memory, sent, ops, forProposal: () => (proposalLink = true) };
}

const numberOf = (one: Case) =>
  one.link === "proposal"
    ? "proposal-1"
    : { capture: "capture-1", task_draft_accept: "task-1", plan_placement: "block-1" }[one.parent]; // prettier-ignore

const queueParent = (tab: Runtime, one: Case, key: string) =>
  tab.enqueuePendingWrite({
    entity: one.parent,
    clientWriteId: key,
    payload: parentPayload[one.parent],
  });

const queueRow = (tab: Runtime, one: Case, key?: string) =>
  tab.enqueuePendingWrite({
    entity: one.row,
    clientWriteId: "row",
    payload: {
      ...one.payload,
      ...(key && one.key ? { [one.key]: key } : {}),
    },
    ...(key && !one.key ? { parents: { [one.field]: key } } : {}),
  });

const row = async (tab: Runtime): Promise<PendingWrite | undefined> =>
  (await tab.listPendingWrites()).find((one) => one.client_write_id === "row");

beforeEach(async () => {
  const tab = await openTab();
  await tab.clearPendingWrites();
});
afterEach(() => vi.restoreAllMocks());

const names = ["exact key", "no key, clear", "no key, in doubt"] as const;
const memories = ["right", "wrong", "empty"] as const;
const stores = ["works", "cannot be read"] as const;

describe("every row, every link", () => {
  const table = cases.flatMap((one) =>
    names.flatMap((name) =>
      memories.flatMap((says) =>
        stores.map((store) => ({ ...one, name, says, store })),
      ),
    ),
  );
  it("covers every link the journal knows", async () => {
    const { LINKS } = await import("./deliveredLinks");
    const declared = Object.entries(LINKS).flatMap(([entity, links]) =>
      links.map((link) => `${entity} ${link.parent} ${link.fills[0]![0]}`),
    );
    expect(new Set(cases.map((one) => `${one.row} ${one.parent} ${one.field}`))).toEqual(new Set(declared)); // prettier-ignore
  });

  it.each(table)(
    "$row, $link, $name, memory $says, receipt store $store",
    async (one) => {
      const old = await openTab();
      // "right" is this row's own parent. Another tab sent it and is gone.
      await queueParent(old, one, "right");
      if (one.name === "no key, in doubt")
        await queueParent(old, one, "another");
      await queueRow(old, one, one.name === "exact key" ? "right" : undefined);
      if (one.store === "cannot be read") breakReceipts();

      // A pass that sends the parents, but not yet the row.
      const first = tabOps({ right: RIGHT, another: WRONG });
      for (const name of [
        "syncExecutionSession",
        "syncWin",
        "syncProposalCreate",
        "syncTaskDrop",
        "syncTaskReview",
        "syncPlanUnplacement",
      ] as const)
        first.ops[name] = vi.fn().mockRejectedValue(new Error("offline"));
      for (const name of [
        "syncPlanPlacement",
        "syncTaskDraftAccept",
      ] as const) {
        const send = first.ops[name] as (args: never) => Promise<never>;
        first.ops[name] = vi.fn(async (args: { client_write_id: string }) => {
          if (args.client_write_id === "row") throw new Error("offline");
          return send(args as never);
        }) as never;
      }
      await old.replayDurableWrites(first.ops);
      expect((await old.listPendingWrites()).map((r) => r.client_write_id)).toEqual(["row"]); // prettier-ignore

      const tab = await openTab();
      const { ops, memory, sent, forProposal } = tabOps({ right: RIGHT });
      if (one.link === "proposal") forProposal();
      if (one.says !== "empty")
        memory.set(numberOf(one), one.says === "right" ? RIGHT : WRONG);
      await tab.replayDurableWrites(ops);

      const left = await row(tab);
      if (one.name === "exact key") {
        expect(sent).toEqual([RIGHT]);
      } else if (one.name === "no key, clear" && one.says !== "empty") {
        // As the live build does. It is the only case that may be wrong.
        expect(sent).toEqual([one.says === "right" ? RIGHT : WRONG]);
      } else if (one.optional) {
        // Goes without the link. That is never a wrong one.
        expect(sent).toEqual([null]);
      } else {
        expect(sent).toEqual([]);
        expect(left).toBeDefined();
        return;
      }
      expect(left).toBeUndefined();
    },
  );

  // Queued behind a delivery, so nothing has filled the row when it is sent.
  it.each(
    cases.flatMap((one) =>
      (["right", "wrong"] as const).flatMap((says) =>
        (["has it", "does not find it"] as const).flatMap((account) =>
          stores.map((store) => ({ ...one, says, account, store })),
        ),
      ),
    ),
  )(
    "$row, $link, named and late, memory $says, account $account, receipt store $store",
    async (one) => {
      const old = await openTab();
      await queueParent(old, one, "right");
      if (one.store === "cannot be read") breakReceipts();
      await old.replayDurableWrites(tabOps({ right: RIGHT }).ops);
      expect(await old.listPendingWrites()).toEqual([]);

      const tab = await openTab();
      await queueRow(tab, one, "right");
      const has = one.account === "has it";
      const { ops, memory, sent, forProposal } = tabOps(
        has ? { right: RIGHT } : {},
      );
      if (one.link === "proposal") forProposal();
      memory.set(numberOf(one), one.says === "right" ? RIGHT : WRONG);
      await tab.replayDurableWrites(ops);

      // An undo, drop or move always asks the account, see `keyedFills`.
      const receipt = one.store === "works" && !one.asksAccount;
      expect(sent).toEqual(
        has || receipt ? [RIGHT] : one.optional ? [null] : [],
      );
      expect((await row(tab)) === undefined).toBe(sent.length > 0);
    },
  );

  it.each(cases)(
    "$row, $link: a named row waits when nothing can be asked",
    async (one) => {
      const tab = await openTab();
      await queueRow(tab, one, "right");
      const { ops, memory, sent } = tabOps({});
      memory.set(numberOf(one), WRONG);
      delete ops.findCaptureId;
      delete ops.findAcceptedTask;
      delete ops.findAcceptedProposalId;
      delete ops.findPlacementBlockId;
      await tab.replayDurableWrites(ops);
      expect(sent).toEqual([]);
      expect(await row(tab)).toBeDefined();
    },
  );
});

describe("Codex's two cases", () => {
  it.each(["task_drop", "task_review"] as const)(
    "sends a late %s to the task it names, not to the one this tab sent",
    async (entity) => {
      const one = cases.find((entry) => entry.row === entity)!;
      const ids = { a: RIGHT, b: WRONG };
      const other = await openTab();
      await queueParent(other, one, "b");
      const stale = tabOps(ids);
      await other.replayDurableWrites(stale.ops);
      expect(stale.memory.get("task-1")).toBe(WRONG);
      const elsewhere = await openTab();
      await queueParent(elsewhere, one, "a");
      await elsewhere.replayDurableWrites(tabOps(ids).ops);
      await queueRow(elsewhere, one, "a");

      await other.replayDurableWrites(stale.ops);
      expect(stale.sent).toEqual([RIGHT]);
    },
  );

  it("holds 40 minutes for one of two tasks when the receipts cannot be read", async () => {
    const one = cases[0]!;
    const tab = await openTab();
    await queueParent(tab, one, "a");
    await queueParent(tab, one, "b");
    await queueRow(tab, one);
    breakReceipts();
    const { ops, memory, sent } = tabOps({ a: RIGHT, b: WRONG });
    await tab.replayDurableWrites(ops);
    expect(memory.get("task-1")).toBe(WRONG);
    expect(sent).toEqual([]);
    expect(await row(tab)).toMatchObject({
      payload: { actual_minutes: 40, persisted_task_id: null },
      possible_parents: { persisted_task_id: null },
      last_attempt_failure_kind: "unlinked",
    });
  });
});

it("lets a delivered row leave the queue before it writes the receipt", async () => {
  const one = cases[0]!;
  const tab = await openTab();
  await queueParent(tab, one, "right");
  const left: string[][] = [];
  const reads: Promise<void>[] = [];
  const add = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    if (this.transaction.db.name === RECEIPTS)
      reads.push(
        tab.listPendingWrites().then((rows) => {
          left.push(rows.map((entry) => entry.client_write_id));
        }),
      );
    return add.apply(this, args);
  });
  await tab.replayDurableWrites(tabOps({ right: RIGHT }).ops);
  await Promise.all(reads);
  expect(left).toEqual([[]]);
});

describe("a missing block is not always a block that is gone", () => {
  const blocks = cases.filter((one) => one.link === "block");

  it.each(blocks)("$row waits when the account cannot tell", async (one) => {
    const tab = await openTab();
    await queueRow(tab, one, "placement");
    const { ops, sent } = tabOps({});
    ops.closedTaskHasNoBlocks = vi.fn(async () => false);
    await tab.replayDurableWrites(ops);
    expect(sent).toEqual([]);
    expect(await row(tab)).toBeDefined();
  });

  it.each(blocks)(
    "$row lets go of the block once the account says there is none",
    async (one) => {
      const tab = await openTab();
      await queueRow(tab, one, "placement");
      const { ops, sent } = tabOps({});
      ops.findPlacementBlockId = async () => null;
      await tab.replayDurableWrites(ops);
      expect(sent).toEqual(one.row === "execution_session" ? [TASK] : []);
      expect(await row(tab)).toBeUndefined();
    },
  );

  it("frees minutes when their finished task has no open block", async () => {
    const tab = await openTab();
    await queueRow(tab, blocks[0]!, "placement");
    const { ops, sent } = tabOps({});
    ops.closedTaskHasNoBlocks = vi.fn(async (id) => id === TASK);
    await tab.replayDurableWrites(ops);
    expect(sent).toEqual([TASK]);
  });

  it("never asks about a task that only shares the block's number", async () => {
    const tab = await openTab();
    await queueRow(tab, blocks[1]!, "placement");
    const { ops, sent } = tabOps({});
    ops.closedTaskHasNoBlocks = vi.fn(async () => true);
    ops.resolvePlacementTaskId = (id) => (id === "block-1" ? WRONG : null);
    await tab.replayDurableWrites(ops);
    expect(sent).toEqual([]);
    expect(ops.closedTaskHasNoBlocks).not.toHaveBeenCalled();
    expect(await row(tab)).toBeDefined();
  });
});

describe("number links that the journal makes itself", () => {
  const refuse = (ops: DurableWriteServerOps) => {
    ops.syncPlanPlacement = async () => ({
      provider: "supabase",
      refused: "task_finished",
      persistedBlockId: null,
      persistedProposalId: null,
    });
  };

  it("does not give minutes in doubt the task of a refused plan", async () => {
    const minutes = {
      ...cases[1]!,
      payload: {
        ...cases[1]!.payload,
        workflow_task_id: "task-9",
        persisted_task_id: null,
      },
    };
    const tab = await openTab();
    await queueParent(tab, minutes, "a");
    await queueParent(tab, minutes, "b");
    await queueRow(tab, minutes);
    const { ops, sent } = tabOps({});
    refuse(ops);
    await tab.replayDurableWrites(ops);
    expect(sent).toEqual([]);
    expect((await row(tab))?.payload).toMatchObject({
      workflow_block_id: "block-1",
      persisted_task_id: null,
    });
  });

  it.each(["before", "after"])(
    "does not give an undo in doubt the task of a leftover block, %s the first pass",
    async (when) => {
      const undo = cases.find((one) => one.row === "plan_unplacement")!;
      const tab = await openTab();
      await queueParent(tab, undo, "a");
      await queueParent(tab, undo, "b");
      await queueRow(tab, undo);
      const { ops } = tabOps({ a: RIGHT, b: WRONG });
      if (when === "after") await tab.replayDurableWrites(ops);
      await tab.rememberLegacyUndoTasks(
        [{ blockId: "block-1", taskId: WRONG }],
        () => true,
      );
      expect((await row(tab))?.payload).not.toHaveProperty("persisted_task_id");
    },
  );

  it("does not keep the task of one win for another win that shares its key", async () => {
    const one = cases.find((entry) => entry.row === "win")!;
    const tab = await openTab();
    await queueParent(tab, one, "a");
    await queueRow(tab, one, "a");
    const { ops } = tabOps({ a: WRONG });
    ops.syncWin = vi.fn().mockRejectedValue(new Error("offline"));
    await tab.replayDurableWrites(ops);
    expect((await row(tab))?.payload.persisted_task_id).toBe(WRONG);
    await queueRow(tab, one, "b");
    const again = tabOps({ b: RIGHT });
    await tab.replayDurableWrites(again.ops);
    expect(again.sent).toEqual([RIGHT]);
  });
});

it("never offers account B a task that this tab sent for account A", async () => {
  const one = cases[0]!;
  const USER_B = "33333333-3333-4333-8333-333333333333";
  const tab = await openTab();
  tab.setDeviceAccount(USER_B);
  await queueRow(tab, one);
  tab.setDeviceAccount(USER);
  await queueParent(tab, one, "a");
  const { ops, memory, sent } = tabOps({ a: RIGHT });
  await tab.replayDurableWrites(ops);
  expect(memory.get("task-1")).toBe(RIGHT);
  tab.setDeviceAccount(USER_B);
  await tab.replayDurableWrites(ops);
  expect(sent).toEqual([]);
  expect((await row(tab))?.owner_user_id).toBe(USER_B);
});

it("knows a signed-out decision whose thought is not on this device", async () => {
  const one = cases.at(-1)!;
  const { needsParentElsewhere } = await import("./deliveredLinks");
  const tab = await openTab();
  tab.setDeviceAccount(null);
  await queueRow(tab, one, "right");
  const unfound = async () => {
    const queued = await tab.listPendingWrites();
    return needsParentElsewhere((await row(tab))!, queued);
  };
  expect(await unfound()).toBe(true);
  await queueParent(tab, one, "right");
  expect(await unfound()).toBe(false);

  await tab.clearPendingWrites();
  tab.setDeviceAccount(USER);
  await queueRow(tab, one, "right");
  expect(await unfound()).toBe(false);
});
