import "fake-indexeddb/auto";
import { beforeEach, expect, it, vi } from "vitest";
import type { Phase2TaskDraft } from "@lifeos/schemas";
import { setDeviceAccount } from "../durability/deviceAccount";
import {
  clearPendingWrites,
  listPendingWrites,
} from "../durability/pendingWriteJournal";
import type { Phase2MockTask } from "../types";
import { createPersistenceSync } from "./persistenceSync";

// The page of account A stays open after sign-out. A thought that already
// reached A leaves no queued row behind, so a decision about it has to carry
// A's name itself, or the next account to sign in would receive it.

vi.mock("../supabase/browser", () => ({
  createSupabaseBrowserClient: () => null,
}));

const USER_A = "22222222-2222-4222-8222-222222222222";
const USER_B = "33333333-3333-4333-8333-333333333333";
const CAPTURE = "550e8400-e29b-41d4-a716-446655440301";

function accept(captureId: string, delivered: Map<string, string>) {
  const ref = () => ({ current: new Map<string, string>() });
  return createPersistenceSync({
    persistedAreasRef: { current: [] },
    persistedCaptureIdByLocalIdRef: { current: delivered },
    persistedTaskIdByLocalIdRef: ref(),
    persistedProposalIdByLocalIdRef: ref(),
    persistedBlockIdByLocalIdRef: ref(),
    persistedSessionIdByLocalIdRef: ref(),
    selectedAreaId: null,
    pageAccount: () => USER_A,
    recordAccountAlias: vi.fn(),
    markLocalOnly: vi.fn(),
    markDeviceStorageBlocked: vi.fn(),
    markPersistedLoadFailure: vi.fn(),
    replayJournaledWrites: vi.fn().mockResolvedValue(undefined),
    syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
  } as Parameters<typeof createPersistenceSync>[0]).persistAcceptedTaskDraft(
    {
      id: "draft-1",
      area_id: "area-main-job",
      capture_item_id: captureId,
      title: "Prepare the agenda",
      person_mentions: [],
    } as unknown as Phase2TaskDraft,
    { id: "task-1" } as Phase2MockTask,
    null,
    "active",
  );
}

beforeEach(async () => {
  await clearPendingWrites();
});

it.each(["account id", "delivered number"])(
  "keeps a signed-out decision with the account that holds its thought (%s)",
  async (mode) => {
    setDeviceAccount(null);
    await accept(
      mode === "account id" ? CAPTURE : "capture-1",
      new Map([["capture-1", CAPTURE]]),
    );
    expect(await listPendingWrites()).toEqual([
      expect.objectContaining({ owner_user_id: USER_A }),
    ]);
  },
);

it("leaves a decision about a thought no account holds to whoever signs in", async () => {
  setDeviceAccount(null);
  await accept("capture-1", new Map());
  expect((await listPendingWrites())[0]).not.toHaveProperty("owner_user_id");
});

it("always names the signed-in account when there is one", async () => {
  setDeviceAccount(USER_B);
  await accept("capture-1", new Map([["capture-1", CAPTURE]]));
  expect((await listPendingWrites())[0]?.owner_user_id).toBe(USER_B);
});
