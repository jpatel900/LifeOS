import { expect, it, vi } from "vitest";
import { findJournaledCaptureIdByClientCaptureId } from "./capture";
import {
  findJournaledProposalIdByAccept,
  findJournaledTaskByClientWriteId,
} from "./draftAccept";
import type { MinimalSupabaseClient } from "./shared";

const USER = "22222222-2222-4222-8222-222222222222";
const ROW = "550e8400-e29b-41d4-a716-446655440201";

function account(answer: { data: unknown; error: unknown }) {
  const asked: { table?: string; where: Record<string, string> } = {
    where: {},
  };
  const query = {
    select: () => query,
    eq: (column: string, value: string) => {
      asked.where[column] = value;
      return query;
    },
    maybeSingle: async () => answer,
  };
  const client = {
    auth: {
      getUser: async () => ({ data: { user: { id: USER } }, error: null }),
    },
    from: vi.fn((table: string) => {
      asked.table = table;
      return query;
    }),
  } as unknown as MinimalSupabaseClient;
  return { client, asked };
}

it.each([
  {
    find: findJournaledCaptureIdByClientCaptureId,
    table: "capture_items",
    where: { user_id: USER, client_capture_id: "key" },
  },
  {
    find: findJournaledProposalIdByAccept,
    table: "time_block_proposals",
    where: { user_id: USER, client_write_id: "key:proposal" },
  },
])(
  "asks only the signed-in account's $table",
  async ({ find, table, where }) => {
    const found = account({ data: { id: ROW }, error: null });
    expect(await find(found.client, "key")).toBe(ROW);
    expect(found.asked).toEqual({ table, where });

    expect(await find(account({ data: null, error: null }).client, "key")).toBe(
      null,
    );
    // No answer is not "no": the caller keeps the work.
    await expect(
      find(account({ data: null, error: { message: "busy" } }).client, "key"),
    ).rejects.toThrow();
  },
);

it("asks only the signed-in account's tasks", async () => {
  const none = account({ data: null, error: null });
  expect(await findJournaledTaskByClientWriteId(none.client, " key ")).toBe(
    null,
  );
  expect(none.asked).toEqual({
    table: "tasks",
    where: { user_id: USER, client_write_id: "key" },
  });
  await expect(
    findJournaledTaskByClientWriteId(
      account({ data: null, error: { message: "busy" } }).client,
      "key",
    ),
  ).rejects.toThrow();
});
