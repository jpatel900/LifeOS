// Device-only tests share this instant between fixture data and every page.
export const PLAN_MORNING = Date.parse("2026-08-03T09:00:00Z");

// Keep the signed-in browser on real token time while placing at 10 a.m.
// IANA Etc/GMT names use the opposite sign from UTC offsets.
export function morningTimeZone(now: Date): string {
  const offset = ((8 - now.getUTCHours() + 36) % 24) - 12;
  if (offset === 0) return "UTC";
  return `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
}
