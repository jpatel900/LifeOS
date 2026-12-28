import { deliveredAs, wasDelivered } from "../durability/deliveryReceipts";
import { readRunningSession } from "../execute/runningSession";
import type { WorkflowState } from "../workflow";
import { isUuid, persistedIdForLocalId } from "./reducerCore";

type ByNumber = Map<string, string>;

/**
 * The account id of a row on screen. A row with an exact key is answered only
 * by that key: by what was delivered under it. The tab's memory of the number
 * may be about another tab's row that it sent. Without an answer, a queued
 * change carries the key and finds the id by it, and any other change must ask
 * the account by the key.
 *
 * `keys` holds each write that brings this id back, the closest one first.
 */
export function accountIdOfRow(
  localId: string,
  keys: readonly (string | undefined)[],
  id: "captureId" | "taskId" | "proposalId" | "blockId",
  byNumber: ByNumber,
): string | null {
  const exact = keys.filter((key) => key !== undefined);
  if (exact.length === 0 || isUuid(localId))
    return persistedIdForLocalId(localId, byNumber);
  for (const key of exact) {
    const found = deliveredAs(key)?.[id];
    if (found) return found;
  }
  return null;
}

export const accountTaskIdIn = (
  state: WorkflowState,
  id: string,
  byNumber: ByNumber,
) =>
  accountIdOfRow(
    id,
    [state.tasks.find((row) => row.id === id)?.accept_write_id],
    "taskId",
    byNumber,
  );

export const accountBlockIdIn = (
  state: WorkflowState,
  id: string,
  byNumber: ByNumber,
) =>
  accountIdOfRow(
    id,
    [state.calendarBlocks.find((row) => row.id === id)?.placement_write_id],
    "blockId",
    byNumber,
  );

/** A proposal comes back with its block, or with the decision that made it. */
export const accountProposalIdIn = (
  state: WorkflowState,
  id: string,
  byNumber: ByNumber,
) =>
  accountIdOfRow(
    id,
    [
      state.calendarBlocks.find((row) => row.proposal_id === id)
        ?.placement_write_id,
      state.tasks.find((row) => row.accept_proposal_id === id)?.accept_write_id,
    ],
    "proposalId",
    byNumber,
  );

/**
 * The account task of a focus clock. The clock keeps its task's key, also when
 * the task has left this page. Two different keys for one number are in doubt.
 */
export function accountClockTask(
  state: WorkflowState,
  id: string,
  byNumber: ByNumber,
): { id: string | null; delivered: boolean } {
  const clock = readRunningSession(Date.now, "active");
  const keys = [
    state.tasks.find((row) => row.id === id)?.accept_write_id,
    clock?.activeTaskId === id ? clock.acceptWriteId : undefined,
  ].filter((key) => key !== undefined);
  const found =
    new Set(keys).size > 1 && !isUuid(id)
      ? null
      : accountIdOfRow(id, keys, "taskId", byNumber);
  return { id: found, delivered: found !== null || keys.some(wasDelivered) };
}
