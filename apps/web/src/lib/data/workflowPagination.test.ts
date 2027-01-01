import { expect, it } from "vitest";
import { listPlanningItems } from "./workflow/planning";
import { listExecutionReviewItems } from "./workflow/execution";
import { listCaptureItems } from "./workflow/capture";
import { readWorkflowRows } from "./workflowPages";
import { loadOwnerWorkflowState } from "./workflowServerLoad";

const user = "550e8400-e29b-41d4-a716-446655440001";
const date = "2026-05-08T15:05:00.000Z";

it("keeps every identity when a mutable sort key crosses the page boundary", async () => {
  const rows = [
    { id: "a", sort_order: 10 },
    { id: "b", sort_order: 20 },
  ];
  let pages = 0;
  const client = {
    from() {
      let order = "";
      let afterId = "";
      let afterRank = -1;
      const query = {
        select: () => query,
        order(column: string) {
          order ||= column;
          return query;
        },
        gt(_column: string, id: string) {
          afterId = id;
          return query;
        },
        or(filter: string) {
          const match = /^sort_order.gt.(\d+),.*id.gt."([^"]+)"/.exec(filter);
          if (!match) throw Error("Unexpected continuation");
          afterRank = Number(match[1]);
          afterId = match[2];
          return query;
        },
        range() {
          if (++pages === 2) {
            rows[0].sort_order = 30;
            rows[1].sort_order = 5;
          }
          const next = rows.filter((r) =>
            order === "id"
              ? r.id > afterId
              : r.sort_order > afterRank ||
                (r.sort_order === afterRank && r.id > afterId),
          );
          if (order !== "id") next.sort((a, b) => a.sort_order - b.sort_order);
          return { data: next.slice(0, 1).map((r) => ({ ...r })), error: null };
        },
      };
      return query;
    },
  };
  expect(
    await readWorkflowRows(
      client,
      "areas",
      "id,sort_order",
      "sort_order",
      true,
    ),
  ).toEqual([
    { id: "b", sort_order: 5 },
    { id: "a", sort_order: 10 },
  ]);
});

it("sorts nullable timestamps chronologically in either direction with ascending id ties", async () => {
  const rows = [
    { id: "a", start_at: "2026-05-08T16:00:00.000002Z" },
    { id: "b", start_at: "2026-05-08T12:00:00.000001-04:00" },
    { id: "c", start_at: null },
    { id: "d", start_at: "2026-05-08T16:00:00.000001Z" },
  ];
  const query = {
    select: () => query,
    order: () => query,
    gt: () => ({ range: () => ({ data: [], error: null }) }),
    range: () => ({ data: rows, error: null }),
  };
  const read = (ascending: boolean) =>
    readWorkflowRows(
      { from: () => query },
      "calendar_blocks",
      "id,start_at",
      "start_at",
      ascending,
    );
  expect(await read(true)).toEqual([rows[1], rows[3], rows[0], rows[2]]);
  expect(await read(false)).toEqual([rows[2], rows[0], rows[1], rows[3]]);
});
const blocks = Array.from({ length: 1001 }, (_, index) => ({
  id: `550e8400-e29b-41d4-a716-${String(index).padStart(12, "0")}`,
  user_id: user,
  area_id: "550e8400-e29b-41d4-a716-446655440101",
  proposal_id: null,
  task_id: "550e8400-e29b-41d4-a716-446655440301",
  google_event_id: null,
  start_at:
    index === 1000 ? "2026-05-09T16:00:00.000Z" : "2026-05-08T16:00:00.000Z",
  end_at:
    index === 1000 ? "2026-05-09T17:00:00.000Z" : "2026-05-08T17:00:00.000Z",
  status: "scheduled",
  created_at: date,
  updated_at: date,
}));

function capped(cap = 1000, failAt = -1) {
  const calls: {
    table: string;
    offset: number;
    order: string[];
    filters: Record<string, unknown>;
  }[] = [];
  const client = {
    auth: {
      getUser: async () => ({ data: { user: { id: user } }, error: null }),
    },
    from(table: string) {
      const order: string[] = [];
      const filters: Record<string, unknown> = {};
      let cursor = 0;
      const read = (offset: number, end: number) => {
        calls.push({ table, offset, order, filters });
        if (table === "calendar_blocks" && offset === failAt)
          return { data: null, error: { message: "Page unavailable" } };
        const data = table === "calendar_blocks" ? blocks : [];
        return {
          data: data.slice(offset, Math.min(end + 1, offset + cap)),
          error: null,
        };
      };
      const query = {
        select() {
          return query;
        },
        order(column: string) {
          order.push(column);
          return query;
        },
        eq(column: string, value: unknown) {
          filters[column] = value;
          return query;
        },
        gt(column: string, id: string) {
          expect(column).toBe("id");
          const previous = blocks.findIndex((row) => row.id === id);
          if (previous < 0) throw Error("Missing id continuation");
          cursor = previous + 1;
          return query;
        },
        range: async (offset: number, end: number) =>
          read(cursor + offset, cursor + end),
        then(resolve: (value: ReturnType<typeof read>) => void) {
          resolve(read(0, cap - 1));
        },
      };
      return query;
    },
  };
  return { client, calls };
}

it("keeps the newest of 1,001 blocks for planning, execution and the owner brief", async () => {
  const { client, calls } = capped();
  const results = [
    (await listPlanningItems(client)).blocks,
    (await listExecutionReviewItems(client)).blocks,
    (await loadOwnerWorkflowState(client, user)).calendarBlocks,
  ];
  for (const rows of results) {
    expect(rows).toHaveLength(1001);
    expect(rows.at(-1)?.id).toBe(blocks[1000].id);
    expect(new Set(rows.map((row) => row.id)).size).toBe(1001);
  }
  expect(
    calls.filter((c) => c.table === "calendar_blocks").map((c) => c.offset),
  ).toEqual([0, 1000, 1001, 0, 1000, 1001, 0, 1000, 1001]);
  expect(
    calls
      .filter((c) => c.table === "calendar_blocks")
      .every((c) => c.order.join(",") === "id"),
  ).toBe(true);
  expect(calls.find((c) => c.table === "tasks")?.filters.status).toBe("active");
});

it("continues short pages and repeats the owner filter on every server request", async () => {
  const { client, calls } = capped(333);
  const state = await loadOwnerWorkflowState(client, user);
  expect(state.calendarBlocks).toHaveLength(1001);
  expect(calls.every((c) => c.filters.user_id === user)).toBe(true);
  expect(
    calls.filter((c) => c.table === "calendar_blocks").map((c) => c.offset),
  ).toEqual([0, 333, 666, 999, 1001]);
});

it("rejects a later page error instead of returning a partial plan", async () => {
  const { client } = capped(1000, 1000);
  await expect(listPlanningItems(client)).rejects.toThrow("Page unavailable");
});

it("reads captures by immutable identity even when empty", async () => {
  const { client, calls } = capped();
  await listCaptureItems(client);
  expect(calls[0].order).toEqual(["id"]);
});
