import { describe, expect, it } from "vitest";
import { resolveDeviceSaveNotice } from "./deviceSaveNotice";
import { createSessionNotices, type NoticeBatch } from "./sessionNotices";
import type { WorkflowSyncStatus } from "./workflowContext/types";

function fixture() {
  let current: NoticeBatch | undefined;
  const notices = createSessionNotices((batch) => {
    current = batch;
  });
  notices.select("A");
  const visible = (overrides: Partial<WorkflowSyncStatus> = {}) =>
    resolveDeviceSaveNotice({
      storage: "available",
      account: "synced",
      pendingLocalChanges: false,
      message: null,
      ...current,
      ...overrides,
    });
  return { notices, visible };
}

describe("account notices", () => {
  const close = { dailyCloseDifferenceDays: ["2026-12-23"] };

  it("waits for display and then for a new clean read", () => {
    const { notices, visible } = fixture();
    notices.add("A", close);
    expect(visible({ storage: "blocked" })?.onShown).toBeUndefined();
    expect(visible({ pendingLocalChanges: true })?.onShown).toBeUndefined();
    notices.beginRead("A")("A");
    expect(visible()?.message).toContain("the one already in your account");
    const startedBeforeDisplay = notices.beginRead("A");
    visible()?.onShown?.();
    startedBeforeDisplay("A");
    expect(visible()?.message).toContain("2026-12-23");
    notices.beginRead("A")("A");
    expect(visible()).toBeNull();
  });

  it("isolates owners and ignores completion from an earlier session", () => {
    const { notices, visible } = fixture();
    notices.add("A", close);
    notices.select(null);
    expect(visible()).toBeNull();
    notices.select("B");
    expect(visible()).toBeNull();
    notices.beginRead("B")("B");
    notices.select("A");
    expect(visible()?.message).toContain("2026-12-23");
    visible()?.onShown?.();
    const previous = notices.beginRead("A");
    notices.select("B");
    notices.select("A");
    previous("A");
    notices.beginRead("A")("B");
    expect(visible()?.message).toContain("2026-12-23");
  });

  it("does not clear a later refusal with identical wording", () => {
    const { notices, visible } = fixture();
    const refusal = {
      replayRefusals: ["task_review" as const, "rollup" as const],
    };
    notices.add("A", refusal);
    visible()?.onShown?.();
    const finish = notices.beginRead("A");
    notices.add("A", refusal);
    finish("A");
    expect(visible()?.message).toContain("review status");
    expect(visible()?.message).toContain(
      "Your account already has a summary for this period. We kept that version.",
    );
    visible()?.onShown?.();
    notices.beginRead("A")("A");
    expect(visible()).toBeNull();
  });
});
