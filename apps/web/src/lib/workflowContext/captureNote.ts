// The original Capture box stored one string per tab. Bind it to the
// snapshot that accompanied it before the provider parks that snapshot.
export const LEGACY_NOTE = "lifeos.moments.captureDraft";
export const LOCAL_NOTE = LEGACY_NOTE + ".local";

export function accountNoteKey(owner: string) {
  return LEGACY_NOTE + ".owner." + encodeURIComponent(owner);
}

export function separateCaptureNote(
  priorOwner: string | null,
  configured: boolean,
  snapshotReadable: boolean,
) {
  const storage = window.sessionStorage;
  const prior = storage.getItem(LEGACY_NOTE);
  const context = storage.getItem(LEGACY_NOTE + ".return");
  // A failed read is not evidence that an unfinished note was anonymous.
  // Preserve the snapshot and its note as a pair until we can check again.
  if ((prior || context) && !snapshotReadable)
    throw new Error("Cannot identify the previous Capture draft");
  // A clean demo tab can keep using its old key. A signed-out draft must
  // still be available when the same tab reopens without an account client.
  if (
    !configured &&
    !priorOwner &&
    storage.getItem(LOCAL_NOTE) === null &&
    storage.getItem(LOCAL_NOTE + ".return") === null
  )
    return LEGACY_NOTE;
  const key = priorOwner ? accountNoteKey(priorOwner) : LOCAL_NOTE;
  // Move each field with its owner. A failed write leaves its source
  // intact. On retry, never attach a stranded return line to the guest.
  for (const [suffix, text] of [
    ["", prior],
    [".return", context],
  ] as const) {
    if (!text) continue;
    const current = storage.getItem(key + suffix);
    const next = current && current !== text ? current + "\n\n" + text : text;
    storage.setItem(key + suffix, next);
    storage.removeItem(LEGACY_NOTE + suffix);
  }
  return LOCAL_NOTE;
}
