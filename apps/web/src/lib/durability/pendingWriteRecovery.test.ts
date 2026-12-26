import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setDeviceAccount } from "./deviceAccount";
import * as journal from "./pendingWriteJournal";
import { downloadPendingWriteRecoveryCopy } from "./pendingWriteRecovery";

const USER_A = "22222222-2222-4222-8222-222222222222";
const USER_B = "33333333-3333-4333-8333-333333333333";
const parts: string[] = [];

beforeEach(async () => {
  parts.length = 0;
  await journal.clearPendingWrites();
  vi.stubGlobal(
    "Blob",
    class {
      constructor(content: string[]) {
        parts.push(content.join(""));
      }
    },
  );
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = () => "blob:copy";
      static revokeObjectURL = () => undefined;
    },
  );
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    () => undefined,
  );
});
afterEach(() => {
  setDeviceAccount(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function queueForEveryone() {
  for (const [account, key] of [
    [USER_A, "a-win"],
    [USER_B, "b-win"],
    [null, "signed-out-win"],
  ] as const) {
    setDeviceAccount(account);
    await journal.enqueuePendingWrite({
      entity: "win",
      clientWriteId: key,
      payload: { title: `Words of ${key}` },
    });
  }
}
const copied = () =>
  (
    JSON.parse(parts[0]!) as { pending_writes: { client_write_id: string }[] }
  ).pending_writes.map((row) => row.client_write_id);

it.each([
  ["account A", USER_A, ["a-win", "signed-out-win"]],
  ["account B", USER_B, ["b-win", "signed-out-win"]],
  ["nobody", null, ["signed-out-win"]],
  ["an account not known yet", undefined, ["signed-out-win"]],
])(
  "copies only the work of %s and work without an owner",
  async (_name, account, keys) => {
    await queueForEveryone();
    setDeviceAccount(account);
    expect(await downloadPendingWriteRecoveryCopy()).toBe("download-started");
    expect(copied()).toEqual(keys);
  },
);

it("says there is nothing to copy when all of it is another account's", async () => {
  setDeviceAccount(USER_A);
  await journal.enqueuePendingWrite({ entity: "win", payload: { title: "A" } });
  setDeviceAccount(USER_B);
  expect(await downloadPendingWriteRecoveryCopy()).toBe("empty");
});

it("makes no copy when the account changes during the read", async () => {
  await queueForEveryone();
  setDeviceAccount(USER_A);
  const read = downloadPendingWriteRecoveryCopy();
  setDeviceAccount(USER_B);
  await expect(read).rejects.toThrow("Your account changed");
  expect(parts).toEqual([]);
});
