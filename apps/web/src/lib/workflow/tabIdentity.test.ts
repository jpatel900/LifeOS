import { afterEach, expect, it, vi } from "vitest";

vi.unmock("./idSequence");

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

it.each(["capture", "task"])(
  "two tabs opened in the same millisecond issue different %s IDs",
  async (prefix) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
    const a = await import("./shared");
    vi.resetModules();
    const b = await import("./shared");
    const ids = [a.nextId(prefix), b.nextId(prefix)];
    for (const id of ids) {
      expect(id).toMatch(/^\w+-\d+$/);
      expect(Number.isSafeInteger(Number(id.split("-")[1]))).toBe(true);
    }
    expect(new Set(ids).size).toBe(2);
  },
);

it("hydrating an older snapshot cannot recycle task IDs", async () => {
  const tab = await import("./shared");
  const snapshot = tab.createEmptyWorkflowState();
  tab.syncWorkflowIdCounterFromState(snapshot);
  const first = tab.nextId("task");
  tab.syncWorkflowIdCounterFromState(snapshot);
  expect(tab.nextId("task")).not.toEqual(first);
});
