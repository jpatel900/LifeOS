import { expect, it, vi } from "vitest";
import { getDeviceAccount, setDeviceAccount } from "./deviceAccount";
import { createDurableWriteHandlers } from "./durableWrites";

for (const entity of [
  "task_review",
  "task_drop",
  "plan_unplacement",
] as const) {
  it.each(["abort", "switch", "current"])(
    `checks the session after resolving a ${entity} id (%s)`,
    async (mode) => {
      const previous = getDeviceAccount();
      setDeviceAccount("owner-a");
      const controller = new AbortController();
      const resolve = vi.fn(async () => {
        if (mode === "abort") controller.abort();
        if (mode === "switch") {
          setDeviceAccount("owner-b");
          setDeviceAccount("owner-a");
        }
        return "resolved";
      });
      const sync = vi.fn(async () => ({ provider: "supabase" as const }));
      try {
        const handlers = createDurableWriteHandlers({
          syncWin: sync,
          syncReview: sync,
          syncTaskReview: sync,
          syncTaskDrop: sync,
          syncPlanUnplacement: sync,
          resolveTaskDropTaskId: resolve,
          resolveTaskReviewTaskId: resolve,
          resolvePlanUnplacementBlockId: resolve,
        });
        const result = handlers[entity]!(
          {
            seq: 1,
            entity,
            client_write_id: "original",
            created_at: "2026-12-24T00:00:00Z",
            owner_user_id: "owner-a",
            payload: {
              persisted_task_id: null,
              persisted_block_id: null,
              target_status: "active",
            },
          },
          controller.signal,
        );
        if (mode === "current") await result;
        else await expect(result).rejects.toThrow();
        expect(resolve).toHaveBeenCalledOnce();
        expect(sync).toHaveBeenCalledTimes(mode === "current" ? 1 : 0);
      } finally {
        setDeviceAccount(previous);
      }
    },
  );
}
