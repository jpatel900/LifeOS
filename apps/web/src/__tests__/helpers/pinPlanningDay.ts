import { beforeEach, vi } from "vitest";

// Keep the reducer, provider and view on one local day. Only Date is mocked,
// so UI waits and asynchronous delivery still run on real timers.
export function pinPlanningDay() {
  beforeEach(() => {
    vi.setSystemTime(new Date(2026, 11, 24, 9, 38));
    return () => {
      vi.useRealTimers();
    };
  });
}
