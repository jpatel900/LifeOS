import type { Phase2TaskDraft } from "@lifeos/schemas";

// Local metadata travels with the draft through tab snapshots and IndexedDB.
// Only a person's edit advances it. Mirroring a tab must not count as an edit.
type LocalDraft = Phase2TaskDraft & { device_edit_revision?: number };

function draftRevision(draft: LocalDraft) {
  const revision = draft.device_edit_revision ?? 0;
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
}

// Tabs can start from the same old snapshot. An edit made later on the
// same device has to outrank earlier typing, even after fewer keystrokes.
// Advance within a single clock tick too, and keep old drafts readable.
export function nextDraftRevision(draft: LocalDraft) {
  return Math.max(Date.now(), draftRevision(draft) + 1);
}

export function preferStoredDraft(
  stored: LocalDraft | undefined,
  local: LocalDraft,
): stored is LocalDraft {
  return (
    local.status === "pending" &&
    !!stored &&
    (stored.status !== "pending" ||
      draftRevision(stored) > draftRevision(local))
  );
}
