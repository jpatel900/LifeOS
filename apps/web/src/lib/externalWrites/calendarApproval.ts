// Keep dispatch and reconciliation on opposite sides of the same window.
// The database enforces it again using its own clock.
export const EXTERNAL_WRITE_RECONCILIATION_PENDING_AFTER_MS = 60 * 60 * 1000;
