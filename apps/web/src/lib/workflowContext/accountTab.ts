import type { WorkflowState } from "../workflow/shared";
import {
  raiseWorkflowIdCounterFromState,
  tabSnapshot,
  createEmptyWorkflowState,
} from "../workflow/shared";
import {
  STORAGE_KEY,
  loadStoredStateFromSession,
  serializeTabSnapshot,
} from "./reducerCore";
import {
  hasSnapshotWork,
  recoveryRows,
  resetSnapshotOwnership,
  snapshotCursor,
} from "./snapshotOwnership";

function key(owner: string) {
  return STORAGE_KEY + ".held." + encodeURIComponent(owner);
}

// A tab snapshot contains the context needed to reconcile local edits. Retain
// that context only when this tab still owns work, never as a sign-out cache.
function hasLocalWork(state: WorkflowState) {
  return (
    hasSnapshotWork(state) ||
    state.taskDrafts.length > 0 ||
    state.projects.length > 0 ||
    state.projectDrafts.length > 0 ||
    state.timeBlockProposalDrafts.length > 0 ||
    Object.values(state.snapshotOwnership?.rows ?? {}).some((group) =>
      Object.values(group ?? {}).some(
        (owner) =>
          owner.creation?.deviceOnly ||
          Object.values(owner.fields).some((field) => field.deviceOnly),
      ),
    )
  );
}

let conflictSequence = 0;
function saveHeld(owner: string, state: WorkflowState, onConflict: () => void) {
  const storage = window.sessionStorage;
  const prior = storage.getItem(key(owner));
  const serialized = JSON.stringify(state);
  if (prior === serialized) return;
  if (prior) {
    storage.setItem(key(owner) + ".conflict." + crypto.randomUUID(), prior);
    onConflict();
  }
  storage.setItem(key(owner), serialized);
}

function backupKeys() {
  const storage = window.sessionStorage;
  return Array.from(
    { length: storage.length },
    (_, i) => storage.key(i) ?? "",
  ).filter((name) =>
    ["held", "drafts", "unassigned"].some((group) =>
      name.startsWith(STORAGE_KEY + "." + group + "."),
    ),
  );
}
export function clearAccountTabBackups() {
  for (const name of backupKeys()) window.sessionStorage.removeItem(name);
}

export function hasSeparateCopy(
  owner: string,
  copies: Map<string, WorkflowState>,
) {
  const held = key(owner);
  const related = (name: string) =>
    name === held || name.startsWith(held + ".conflict.");
  return (
    copies.has(owner) ||
    Array.from(copies.keys()).some(related) ||
    backupKeys().some(related)
  );
}

export function parkAccountTab(
  state: WorkflowState,
  owner: string,
  copies: Map<string, WorkflowState>,
  onBlocked: () => void,
  awaitingIdentity = false,
  onConflict = onBlocked,
  preservePrimary = false,
) {
  const keep = hasLocalWork(state);
  const owned = {
    ...recoveryRows(state),
    snapshotOwnership: {
      ...(state.snapshotOwnership ?? {
        version: 1 as const,
        epoch: 0,
        revision: 0,
        rows: {},
      }),
      userId: owner,
    },
  };
  if (awaitingIdentity) {
    // A reload already has a durable full snapshot. Keep it as the primary
    // until we know if it needs to move. This also survives a second reload.
    copies.set(owner, { ...state, snapshotOwnership: owned.snapshotOwnership });
    return resetSnapshotOwnership(state, createEmptyWorkflowState());
  } else if (keep) {
    const prior = copies.get(owner);
    if (prior) {
      copies.set(key(owner) + ".conflict.memory." + ++conflictSequence, prior);
      onConflict();
    }
    copies.set(owner, owned);
  }
  try {
    // Only a successful resume consumes a held copy. A signed-out interval
    // can leave two independent snapshots. Never guess how to combine them.
    if (keep) saveHeld(owner, owned, onConflict);
    if (!preservePrimary) window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Never expose the previous account because storage is unavailable.
    // The live copy stays reachable by its owner for this provider lifetime.
    onBlocked();
  }
  return resetSnapshotOwnership(state, createEmptyWorkflowState());
}

export function resumeAccountTab(
  active: WorkflowState,
  owner: string,
  copies: Map<string, WorkflowState>,
  onBlocked: () => void,
  onConflict = onBlocked,
  canPersist = true,
) {
  let held = copies.get(owner);
  let source = held ? JSON.stringify(held) : null;
  if (!held) {
    try {
      source = window.sessionStorage.getItem(key(owner));
      if (!source) return active;
      const restored = loadStoredStateFromSession(key(owner));
      if (restored.storageBlocked) onBlocked();
      held = restored.state ?? undefined;
    } catch {
      onBlocked();
      return active;
    }
  }
  if (!held?.snapshotOwnership || held.snapshotOwnership.userId !== owner)
    return active;
  // Never overwrite work created in a signed-out interval.
  if (hasLocalWork(active)) {
    // Typing while identity was unresolved must not replace the only
    // reloadable copy of this owner's work.
    if (copies.has(owner)) {
      try {
        saveHeld(owner, held, onConflict);
      } catch {
        onBlocked();
      }
    }
    onConflict();
    return active;
  }
  raiseWorkflowIdCounterFromState(held);
  const epoch =
    Math.max(snapshotCursor(active).epoch, snapshotCursor(held).epoch) + 1;
  const next = {
    ...held,
    snapshotOwnership: { ...structuredClone(held.snapshotOwnership), epoch },
  };
  for (const group of Object.values(next.snapshotOwnership.rows))
    for (const row of Object.values(group ?? {}))
      for (const receipt of row.transfers ?? []) receipt.epoch = epoch;
  if (!canPersist) return next;
  try {
    const persisted = window.sessionStorage.getItem(key(owner));
    if (persisted && persisted !== source) onConflict();
    window.sessionStorage.setItem(
      STORAGE_KEY,
      serializeTabSnapshot(tabSnapshot(next)),
    );
    if (window.sessionStorage.getItem(key(owner)) === source)
      window.sessionStorage.removeItem(key(owner));
    copies.delete(owner);
  } catch {
    onBlocked();
  }
  return next;
}
