import { expect, it, vi } from "vitest";
import {
  workflowSeed,
  captureWorkflow,
} from "@/__tests__/helpers/workflowReachability";
import { bindSnapshotAccount, trackSnapshotChanges } from "./snapshotOwnership";
import { parkAccountTab, resumeAccountTab } from "./accountTab";
import { STORAGE_KEY } from "./reducerCore";

it("keeps pending captures through a tab reload without showing them to a second account", () => {
  const a = bindSnapshotAccount(workflowSeed(), "owner-a");
  const work = trackSnapshotChanges(
    a,
    captureWorkflow(a, "Owner A private capture."),
  );
  const blocked = vi.fn();
  const empty = parkAccountTab(work, "owner-a", new Map(), blocked);
  expect(empty.captureItems).toHaveLength(0);
  expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  const b = resumeAccountTab(empty, "owner-b", new Map(), blocked);
  expect(b.captureItems).toHaveLength(0);
  const restored = resumeAccountTab(empty, "owner-a", new Map(), blocked);
  expect(restored.captureItems).toEqual(work.captureItems);
  expect(restored.snapshotOwnership?.epoch).toBeGreaterThan(
    empty.snapshotOwnership!.epoch,
  );
  expect(blocked).not.toHaveBeenCalled();
  window.sessionStorage.removeItem(STORAGE_KEY);
});
