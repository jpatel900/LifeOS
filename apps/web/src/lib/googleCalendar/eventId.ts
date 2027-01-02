/**
 * The one Google event id of a proposal. The server and the browser both need
 * it, so this file imports nothing.
 */
export function buildDeterministicGoogleEventId(proposalId: string) {
  const compactId = proposalId.replace(/-/g, "").toLowerCase();

  if (!/^[0-9a-f]{32}$/.test(compactId)) {
    throw new Error("Google Calendar event insert requires a proposal UUID.");
  }

  return `lifeos${compactId}`;
}
