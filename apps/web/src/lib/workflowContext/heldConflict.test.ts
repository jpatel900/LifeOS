import { expect, it, vi } from "vitest";
import {
  workflowSeed,
  captureWorkflow,
} from "@/__tests__/helpers/workflowReachability";
import { bindSnapshotAccount, trackSnapshotChanges } from "./snapshotOwnership";
import { parkAccountTab, resumeAccountTab } from "./accountTab";
import { STORAGE_KEY } from "./reducerCore";

it("keeps earlier owner work when signed-out work wins and later syncs", () => {
  const owner = "held-owner";
  const a = bindSnapshotAccount(workflowSeed(), owner);
  const work = trackSnapshotChanges(a, captureWorkflow(a, "Private capture"));
  const blocked = vi.fn();
  const empty = parkAccountTab(work, owner, new Map(), blocked);
  const guest = trackSnapshotChanges(
    empty,
    captureWorkflow(empty, "Other work"),
  );
  expect(resumeAccountTab(guest, owner, new Map(), blocked)).toBe(guest);
  expect(blocked).toHaveBeenCalled();
  const cleared = parkAccountTab(a, owner, new Map(), blocked);
  const restored = resumeAccountTab(cleared, owner, new Map(), blocked);
  expect(restored.captureItems).toEqual(work.captureItems);
  window.sessionStorage.removeItem(STORAGE_KEY);
});

import { nextId, syncWorkflowIdCounterFromState } from "../workflow/shared";
import { restoreSnapshotOwnership } from "./snapshotOwnership";

it("does not consume a different stored copy when resuming memory", () => {
  const owner = "owner-memory";
  const a = bindSnapshotAccount(workflowSeed(), owner);
  const copies = new Map();
  const empty = parkAccountTab(a, owner, copies, vi.fn(), true);
  const key = STORAGE_KEY + ".held." + owner;
  const older = JSON.stringify(captureWorkflow(a, "Different work"));
  window.sessionStorage.setItem(key, older);
  resumeAccountTab(empty, owner, copies, vi.fn());
  expect(window.sessionStorage.getItem(key)).toBe(older);
  window.sessionStorage.removeItem(key);
});

it("does not reset the id counter when a held copy is refused", () => {
  const owner = "owner-id";
  const a = bindSnapshotAccount(workflowSeed(), owner);
  const work = trackSnapshotChanges(
    a,
    captureWorkflow(a, "Older local capture"),
  );
  const empty = parkAccountTab(work, owner, new Map(), vi.fn());
  const guest = captureWorkflow(empty, "Guest capture");
  syncWorkflowIdCounterFromState(guest);
  const first = nextId("task");
  resumeAccountTab(guest, owner, new Map(), vi.fn());
  expect(nextId("task")).toBe("task-" + (Number(first.split("-")[1]) + 1));
});
it("preserves the owner fence if the revision is invalid", () => {
  const a = bindSnapshotAccount(workflowSeed(), "owner-fence");
  a.snapshotOwnership!.revision = -1;
  expect(restoreSnapshotOwnership(a).snapshotOwnership?.userId).toBe(
    "owner-fence",
  );
});

it("keeps the latest primary copy when storage cannot archive a previous one", () => {
  const owner = "owner-full";
  const initial = bindSnapshotAccount(workflowSeed(), owner);
  const change = (text: string) =>
    trackSnapshotChanges(initial, captureWorkflow(initial, text));
  const old = change("Older copy");
  const latest = change("Newer copy");
  const key = STORAGE_KEY + ".held." + owner;
  window.sessionStorage.setItem(key, JSON.stringify(old));
  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(latest));
  const copies = new Map();
  const blocked = vi.fn();
  const original = window.sessionStorage.setItem.bind(window.sessionStorage);
  const spy = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation((...args: unknown[]) => {
      const [name, value] = args as [string, string];
      if (name.includes(".conflict.")) throw new Error("quota");
      original(name, value);
    });
  try {
    const empty = parkAccountTab(latest, owner, copies, blocked);
    expect(blocked).toHaveBeenCalled();
    expect(
      JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!).captureItems,
    ).toEqual(latest.captureItems);
    expect(
      resumeAccountTab(empty, owner, copies, blocked).captureItems,
    ).toEqual(latest.captureItems);
    expect(
      JSON.parse(window.sessionStorage.getItem(key)!).captureItems,
    ).toEqual(old.captureItems);
  } finally {
    spy.mockRestore();
    window.sessionStorage.removeItem(key);
    window.sessionStorage.removeItem(STORAGE_KEY);
  }
});

import { createApplyWorkflowState } from "./applyWorkflowState";

it("does not reuse an id after applying an empty parked state", () => {
  const state = workflowSeed();
  syncWorkflowIdCounterFromState(state);
  const first = nextId("task");
  const empty = parkAccountTab(state, "parked-id", new Map(), vi.fn(), true);
  createApplyWorkflowState({ current: empty }, vi.fn())(empty);
  expect(Number(nextId("task").slice(5))).toBeGreaterThan(
    Number(first.slice(5)),
  );
});

it("preserves the original primary across a reload if work arrived before identity", () => {
  const owner = "late-account";
  const initial = bindSnapshotAccount(workflowSeed(), owner);
  const work = trackSnapshotChanges(
    initial,
    captureWorkflow(initial, "Original private work"),
  );
  const copies = new Map();
  const empty = parkAccountTab(work, owner, copies, vi.fn(), true);
  const guest = captureWorkflow(empty, "Typed before identity");
  const blocked = vi.fn();
  expect(resumeAccountTab(guest, owner, copies, blocked, vi.fn())).toBe(guest);
  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(guest));
  const restored = resumeAccountTab(empty, owner, new Map(), blocked);
  expect(restored.captureItems).toEqual(work.captureItems);
  expect(blocked).not.toHaveBeenCalled();
});

import * as tab from "./accountTab";
it("scopes a separate copy to its owner across reloads and forgets it on explicit reset", () => {
  const owner = "separate";
  const held = STORAGE_KEY + ".held." + owner + ".conflict.1";
  const keys = [
    held,
    STORAGE_KEY + ".drafts.test",
    STORAGE_KEY + ".unassigned.1",
  ];
  for (const k of keys) window.sessionStorage.setItem(k, "[]");
  expect(tab.hasSeparateCopy(owner, new Map())).toBe(true);
  expect(tab.hasSeparateCopy("other", new Map())).toBe(false);
  tab.clearAccountTabBackups();
  for (const k of keys) expect(window.sessionStorage.getItem(k)).toBeNull();
  expect(tab.hasSeparateCopy(owner, new Map())).toBe(false);
});

import { tabSnapshot } from "../workflow/shared";
import { loadStoredStateFromSession } from "./reducerCore";
it("reserves the parked id range through another reload of the empty primary", () => {
  const empty = workflowSeed();
  try {
    syncWorkflowIdCounterFromState({
      ...empty,
      areas: [{ ...empty.areas[0]!, id: "area-509" }],
    });
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(tabSnapshot(empty)),
    );
    syncWorkflowIdCounterFromState(empty);
    expect(loadStoredStateFromSession().state).not.toBeNull();
    expect(nextId("task")).toBe("task-510");
  } finally {
    window.sessionStorage.removeItem(STORAGE_KEY);
    syncWorkflowIdCounterFromState(empty);
  }
});
it("keeps the primary if a delayed resume cannot write the held copy", () => {
  const owner = "late-full",
    copies = new Map();
  const initial = bindSnapshotAccount(workflowSeed(), owner);
  const original = trackSnapshotChanges(
    initial,
    captureWorkflow(initial, "Do not overwrite"),
  );
  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(original));
  const empty = parkAccountTab(original, owner, copies, vi.fn(), true);
  const guest = captureWorkflow(empty, "Recent typing");
  const blocked = vi.fn();
  const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("full");
  });
  try {
    expect(resumeAccountTab(guest, owner, copies, blocked, vi.fn())).toBe(
      guest,
    );
    expect(blocked).toHaveBeenCalled();
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toContain(
      "Do not overwrite",
    );
  } finally {
    spy.mockRestore();
    window.sessionStorage.removeItem(STORAGE_KEY);
  }
});
