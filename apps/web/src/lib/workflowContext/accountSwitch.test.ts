import { expect, it } from "vitest";
import { parkAccountTab, resumeAccountTab } from "./accountTab";
import {
  workflowSeed,
  captureWorkflow,
  acceptLatestDraft,
} from "@/__tests__/helpers/workflowReachability";
import {
  bindSnapshotAccount,
  trackSnapshotChanges,
  hasSnapshotWork,
  reconcileSnapshotRead,
  snapshotCursor,
} from "./snapshotOwnership";

function pending(owner: string) {
  const initial = bindSnapshotAccount(workflowSeed(), owner);
  return trackSnapshotChanges(
    initial,
    acceptLatestDraft(
      captureWorkflow(initial, "Only " + owner + " should see this"),
    ),
  );
}
it("recovers each owner's pending work after two switches and a tab reload", () => {
  const a = pending("a"),
    b = pending("b");
  const blocked = () => {
    throw new Error("Unexpected storage failure");
  };
  const empty = parkAccountTab(a, "a", new Map(), blocked);
  expect(resumeAccountTab(empty, "b", new Map(), blocked).tasks).toEqual([]);
  const detached = parkAccountTab(b, "b", new Map(), blocked);
  const again = resumeAccountTab(detached, "a", new Map(), blocked);
  expect(again.tasks).toEqual(a.tasks);
  expect(again.captureItems).toEqual(a.captureItems);
  expect(again.taskDrafts).toEqual(a.taskDrafts);
  expect(hasSnapshotWork(again)).toBe(true);
  expect(resumeAccountTab(empty, "b", new Map(), blocked).tasks).toEqual(
    b.tasks,
  );
});

it("keeps A's pending creations and decisions out of account B", () => {
  const a = pending("a");
  expect(a.tasks).toHaveLength(1);
  expect(hasSnapshotWork(a)).toBe(true);
  const b = bindSnapshotAccount(a, "b");
  expect(b.tasks).toEqual([]);
  expect(b.captureItems).toEqual([]);
  expect(b.taskDrafts).toEqual([]);
  expect(hasSnapshotWork(b)).toBe(false);
  expect(b.snapshotOwnership?.epoch).toBeGreaterThan(snapshotCursor(a).epoch);
  expect(a.tasks).toHaveLength(1);
});
it("never reassigns A's undelivered work during an empty B readback", () => {
  const a = pending("a");
  const b = reconcileSnapshotRead(
    a,
    a,
    ["tasks"],
    snapshotCursor(a),
    { tasks: [] },
    {},
    "b",
  );
  expect(b.tasks).toEqual([]);
  expect(b.captureItems).toEqual([]);
  expect(b.taskDrafts).toEqual([]);
  expect(hasSnapshotWork(b)).toBe(false);
});
