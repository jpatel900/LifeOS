import "fake-indexeddb/auto";
import { it, expect } from "vitest";
import { journalExecutionSessionWrite } from "./durableWrites";
import {
  listPendingWrites,
  markPendingWriteSynced,
} from "./pendingWriteJournal";

it("two tabs filing one restored clock share one delivery key and preserve the first verdict", async () => {
  const clientWriteId = crypto.randomUUID();
  const input = {
    clientWriteId,
    workflowTaskId: "fixture-task",
    persistedTaskId: null,
    workflowBlockId: null,
    persistedBlockId: null,
    actualMinutes: 12,
    notes: null,
    outcome: "completed",
  };
  const [first, second] = await Promise.all([
    journalExecutionSessionWrite(input),
    journalExecutionSessionWrite({ ...input, outcome: "partial" }),
  ]);
  expect(first.client_write_id).toBe(clientWriteId);
  expect(second.client_write_id).toBe(clientWriteId);
  const rows = (await listPendingWrites()).filter(
    (row) => row.client_write_id === clientWriteId,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].payload.outcome).toBe("completed");
  expect(second.payload.outcome).toBe("completed");
  await markPendingWriteSynced(clientWriteId);
});
