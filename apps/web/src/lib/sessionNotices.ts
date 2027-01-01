import type { WorkflowSyncStatus } from "./workflowContext/types";

type Notice = Pick<
  WorkflowSyncStatus,
  "dailyCloseDifferenceDays" | "replayRefusals"
>;
export type NoticeBatch = Notice & { onNoticeShown: () => void };

// Provider lifetime only. A batch becomes eligible for removal when a visible
// save surface renders it, never merely because a replay finished.
type Owner = string | null | undefined;
export function createSessionNotices(display: (batch?: NoticeBatch) => void) {
  const batches = new Map<string, NoticeBatch>();
  const shown = new WeakSet<NoticeBatch>();
  let active: Owner;
  let generation = 0;
  return {
    select(owner: Owner) {
      if (owner !== active) generation++;
      active = owner;
      display(owner ? batches.get(owner) : undefined);
    },
    add(owner: string, notice: Notice) {
      const prior = batches.get(owner);
      const batch: NoticeBatch = {
        dailyCloseDifferenceDays: [
          ...new Set([
            ...(prior?.dailyCloseDifferenceDays ?? []),
            ...(notice.dailyCloseDifferenceDays ?? []),
          ]),
        ],
        replayRefusals: [
          ...new Set([
            ...(prior?.replayRefusals ?? []),
            ...(notice.replayRefusals ?? []),
          ]),
        ],
        onNoticeShown: () => {
          if (active === owner) shown.add(batch);
        },
      };
      batches.set(owner, batch);
      if (active === owner) display(batch);
    },
    beginRead(owner: Owner) {
      const started = generation;
      const batch = owner && batches.get(owner);
      const eligible = batch && shown.has(batch) ? batch : undefined;
      return (userId: Owner) => {
        // A read already underway cannot retire a newer replay, even when
        // the two refusals have the same wording.
        if (
          !eligible ||
          started !== generation ||
          !userId ||
          userId !== active ||
          userId !== owner ||
          batches.get(userId) !== eligible
        )
          return;
        batches.delete(userId);
        display(undefined);
      };
    },
  };
}
