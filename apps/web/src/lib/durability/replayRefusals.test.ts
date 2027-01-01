import { expect, it, vi } from "vitest";
import { createDurableWriteHandlers } from "./durableWrites";

it.each(["task_review", "task_drop", "plan_unplacement", "rollup"] as const)(
  "reports the specific %s refusal and propagates unrelated failures",
  async (entity) => {
    const onReplayRefusal = vi.fn();
    const refuse = vi.fn(async (): Promise<never> => {
      throw new Error(
        entity === "rollup"
          ? "rollup_summaries_period_key"
          : "Google-backed blocks require calendar approval",
      );
    });
    const handle = createDurableWriteHandlers({
      syncReview: refuse,
      syncWin: refuse,
      syncTaskReview: refuse,
      syncTaskDrop: refuse,
      syncPlanUnplacement: refuse,
      syncRollup: refuse,
      onReplayRefusal,
    })[entity]!;
    const write = {
      seq: 1,
      client_write_id: "test",
      created_at: "2026-12-23T00:00:00Z",
      entity,
      payload: {
        persisted_task_id: "t",
        persisted_area_id: "a",
        persisted_block_id: "b",
        target_status: "backlog",
      },
    };
    await handle(write);
    expect(onReplayRefusal).toHaveBeenCalledWith(entity);
    refuse.mockRejectedValueOnce(new Error("network"));
    await expect(handle(write)).rejects.toThrow("network");
    expect(onReplayRefusal).toHaveBeenCalledTimes(1);
  },
);
