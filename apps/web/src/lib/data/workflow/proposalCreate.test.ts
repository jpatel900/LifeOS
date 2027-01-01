import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTimeBlockProposal } from "./calendar";
import type { MinimalSupabaseClient } from "./shared";

// A drafted time can wait on a phone while another device plans the task. The
// late draft must not come back as a second card beside the real block.

const owner = "22222222-2222-4222-8222-222222222222";
const taskId = "33333333-3333-4333-8333-333333333333";
const key = "44444444-4444-4444-8444-444444444444";
const now = new Date(2026, 7, 5, 12);
const hour = (day: number, h: number) =>
  new Date(2026, 7, day, h).toISOString();

type Row = Record<string, unknown>;
type Tables = { tasks: Row[]; time_block_proposals: Row[] } & Record<
  string,
  Row[]
>;

const row = (extra: Row = {}): Row => ({
  id: key,
  client_write_id: key,
  user_id: owner,
  area_id: "11111111-1111-4111-8111-111111111111",
  task_id: taskId,
  proposed_start: hour(5, 15),
  proposed_end: hour(5, 16),
  rationale_json: { note: "Draft" },
  conflict_flag: false,
  conflict_details_json: null,
  status: "proposed",
  created_at: hour(1, 9),
  ...extra,
});

/** Just enough of the account: filters, and an insert that respects ids. */
function account(status: string, blocks: Row[] = [], proposals: Row[] = []) {
  const tables: Tables = {
    tasks: [
      {
        id: taskId,
        user_id: owner,
        area_id: "11111111-1111-4111-8111-111111111111",
        project_id: null,
        source_capture_item_id: null,
        title: "Fold three cranes",
        description: null,
        status,
        priority_score: null,
        priority_confidence: null,
        task_type: null,
        energy_type: null,
        estimated_minutes_low: null,
        estimated_minutes_high: null,
        due_at: null,
        definition_of_done: null,
        first_tiny_step: "Choose paper",
        created_at: hour(1, 9),
        updated_at: hour(1, 9),
      },
    ],
    time_block_proposals: proposals,
    calendar_blocks: blocks.map((block) => ({
      id: crypto.randomUUID(),
      user_id: owner,
      task_id: taskId,
      ...block,
    })),
    suggestion_records: [],
  };
  const inserted = vi.fn();
  const query = (rows: Row[]) => {
    let found = rows;
    const chain = {
      select: () => chain,
      eq(column: string, value: unknown) {
        found = found.filter((item) => item[column] === value);
        return chain;
      },
      in(column: string, values: unknown[]) {
        found = found.filter((item) => values.includes(item[column]));
        return chain;
      },
      gte(column: string, value: string) {
        found = found.filter(
          (item) => Date.parse(String(item[column])) >= Date.parse(value),
        );
        return chain;
      },
      limit(count: number) {
        found = found.slice(0, count);
        return chain;
      },
      single: async () =>
        found[0]
          ? { data: found[0], error: null }
          : { data: null, error: { message: "No row" } },
      maybeSingle: async () => ({ data: found[0] ?? null, error: null }),
    };
    return chain;
  };
  const client = {
    auth: {
      getUser: async () => ({ data: { user: { id: owner } }, error: null }),
    },
    from: (table: string) => ({
      ...query(tables[table] ?? []),
      insert(values: Row) {
        const stored = { ...row(), ...values };
        if (table === "time_block_proposals") inserted(values);
        return query([stored]);
      },
    }),
  } as unknown as MinimalSupabaseClient;
  return { client, inserted };
}

const send = (client: MinimalSupabaseClient) =>
  createTimeBlockProposal(client, {
    client_write_id: key,
    task_id: taskId,
    proposed_start: hour(5, 15),
    proposed_end: hour(5, 16),
  });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
});

it.each([
  ["earlier today", 5, 9],
  ["tomorrow", 6, 9],
])("does not add a late draft beside a block %s", async (_when, day, h) => {
  const { client, inserted } = account("scheduled", [
    { status: "scheduled", start_at: hour(day, h) },
  ]);
  await expect(send(client)).rejects.toMatchObject({ reason: "placed" });
  expect(inserted).not.toHaveBeenCalled();
});

it.each(["done", "archived"])(
  "does not add a late draft to a task that is %s",
  async (status) => {
    const { client, inserted } = account(status);
    await expect(send(client)).rejects.toMatchObject({ reason: "finished" });
    expect(inserted).not.toHaveBeenCalled();
  },
);

it("still adds the draft when the only block is over or cancelled", async () => {
  const { client, inserted } = account("active", [
    { status: "scheduled", start_at: hour(4, 9) },
    { status: "cancelled", start_at: hour(5, 14) },
  ]);
  expect((await send(client)).proposal.id).toBe(key);
  // The fake row already has a key. Check the insert itself so a missing
  // creation id cannot pass on the fixture's default.
  expect(inserted).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      id: key,
      client_write_id: key,
      user_id: owner,
      task_id: taskId,
      proposed_start: hour(5, 15),
      proposed_end: hour(5, 16),
      status: "proposed",
    }),
  );
});

it("answers a repeated send with its own first row, whatever happened since", async () => {
  const { client, inserted } = account(
    "scheduled",
    [{ status: "scheduled", start_at: hour(5, 15) }],
    [row({ status: "accepted" })],
  );
  expect((await send(client)).proposal).toMatchObject({
    id: key,
    status: "accepted",
  });
  expect(inserted).not.toHaveBeenCalled();
});
