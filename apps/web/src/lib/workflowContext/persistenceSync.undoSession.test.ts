import { expect, it, vi } from "vitest";
import { createPersistenceSync } from "./persistenceSync";
import {
  getDeviceAccount,
  setDeviceAccount,
} from "../durability/deviceAccount";

const { save, pending } = vi.hoisted(() => ({
  save: vi.fn(),
  pending: vi.fn(),
}));
vi.mock("../durability/durableWrites", () => ({
  journalPlanUnplacementWrite: save,
  hasPendingWrite: pending,
}));
vi.mock("../supabase/browser", () => ({
  createSupabaseBrowserClient: () => ({ mocked: true }),
}));

function makeSync() {
  const markDeviceStorageBlocked = vi.fn();
  const markLocalOnly = vi.fn();
  const replayJournaledWrites = vi.fn().mockResolvedValue(undefined);
  const syncPersistedWorkflowRows = vi.fn().mockResolvedValue(undefined);
  const ops = createPersistenceSync({
    persistedAreasRef: { current: [] },
    persistedCaptureIdByLocalIdRef: { current: new Map() },
    persistedTaskIdByLocalIdRef: { current: new Map() },
    persistedProposalIdByLocalIdRef: { current: new Map() },
    persistedBlockIdByLocalIdRef: { current: new Map() },
    persistedSessionIdByLocalIdRef: { current: new Map() },
    selectedAreaId: null,
    recordAccountAlias: vi.fn(),
    markLocalOnly,
    markDeviceStorageBlocked,
    markPersistedLoadFailure: vi.fn(),
    replayJournaledWrites,
    syncPersistedWorkflowRows,
  });
  return {
    ops,
    markDeviceStorageBlocked,
    syncPersistedWorkflowRows,
    markLocalOnly,
    replayJournaledWrites,
  };
}

function changeSession() {
  setDeviceAccount("b");
  setDeviceAccount("a");
}
for (const stage of [
  "storage failure",
  "queued",
  "replayed",
  "checked",
  "same session",
]) {
  it(`does not leak undo status after an account round trip at ${stage}`, async () => {
    const initial = getDeviceAccount();
    try {
      setDeviceAccount("a");
      const {
        ops,
        markDeviceStorageBlocked,
        markLocalOnly,
        replayJournaledWrites,
        syncPersistedWorkflowRows,
      } = makeSync();
      save.mockReset().mockImplementation(async () => {
        if (stage === "storage failure" || stage === "queued") changeSession();
        if (stage === "storage failure") throw new Error("storage unavailable");
        return { client_write_id: "undo-a" };
      });
      replayJournaledWrites.mockImplementation(async () => {
        if (stage === "replayed") changeSession();
      });
      pending.mockReset().mockImplementation(async () => {
        if (stage === "checked") changeSession();
        return true;
      });
      await ops.persistUnplannedBlock("block-a");
      expect(save).toHaveBeenCalledOnce();
      expect(markDeviceStorageBlocked).not.toHaveBeenCalled();
      expect(replayJournaledWrites).toHaveBeenCalledTimes(
        ["storage failure", "queued"].includes(stage) ? 0 : 1,
      );
      expect(pending).toHaveBeenCalledTimes(
        ["checked", "same session"].includes(stage) ? 1 : 0,
      );
      expect(markLocalOnly).toHaveBeenCalledTimes(
        stage === "same session" ? 1 : 0,
      );
      expect(syncPersistedWorkflowRows).not.toHaveBeenCalled();
    } finally {
      setDeviceAccount(initial);
    }
  });
}
