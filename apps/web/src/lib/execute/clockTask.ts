/**
 * The task behind a running focus clock.
 *
 * The clock is shared by every tab and account on this device, while the list
 * of tasks a page holds is one account's, from one moment. So a page may only
 * end a clock after asking the device queue AND the account again, and a clock
 * whose task has just reached the account must follow it to its new id.
 */
import {
  requireSupabaseUser,
  type MinimalSupabaseClient,
} from "../data/workflow/shared";
import { findJournaledTaskIdByClientWriteId } from "../data/workflow/draftAccept";
import { ownersCompatible } from "../durability/deliveredLinks";
import {
  guardDeviceAccount,
  isHeldForAnotherAccount,
} from "../durability/deviceAccount";
import {
  listPendingWrites,
  type PendingWrite,
} from "../durability/pendingWriteJournal";
import { readRunningSession, writeRunningSession } from "./runningSession";

/** `unknown` always means: keep the clock. */
export type ClockTaskVerdict = "missing" | "present" | "unknown";

const ACCOUNT_ID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;

/**
 * Is the work that creates or changes this task still on the device? Counts
 * every account's rows: B cannot tell that A's queued task will never exist.
 */
export function clockTaskIsQueued(
  rows: readonly PendingWrite[],
  taskId: string,
): boolean {
  return rows.some(
    ({ entity, payload }) =>
      (entity === "task_draft_accept" || entity === "task_review") &&
      payload.workflow_task_id === taskId,
  );
}

/**
 * Ask again, right before a clock is ended, whether its task is really gone.
 * Any doubt - another account, a failed read, a clock another tab changed
 * meanwhile - answers `unknown`.
 *
 * A clock started after another tab delivered its task still has the device
 * number. It is asked for by the exact name of its decision, and then follows
 * the task to its account id.
 */
export async function checkClockTask(
  client: MinimalSupabaseClient | null,
  clock: { sessionId: string; taskId: string },
  accountTaskId: string,
): Promise<ClockTaskVerdict> {
  // No account tier: this page's own list is the only one there is.
  if (!client) return "missing";
  const account = guardDeviceAccount();
  const sameClock = () => {
    const stored = readRunningSession(Date.now, "active");
    return (
      !stored ||
      (stored.sessionId === clock.sessionId &&
        stored.activeTaskId === clock.taskId &&
        !isHeldForAnotherAccount(stored.ownerUserId, account.account))
    );
  };
  const queued = async () =>
    clockTaskIsQueued(await listPendingWrites(), clock.taskId);
  try {
    if (typeof account.account !== "string" || !sameClock() || (await queued()))
      return "unknown";
    const user = await requireSupabaseUser(
      client,
      "Sign in before checking a focus session.",
    );
    if (user.id !== account.account) return "unknown";

    const accept = readRunningSession(Date.now, "active")?.acceptWriteId;
    let present = false;
    let renamed: string | null = null;
    if (ACCOUNT_ID.test(accountTaskId)) {
      type Query = {
        select(columns: string): Query;
        eq(column: string, value: string): Query;
        maybeSingle(): Promise<{ data: unknown; error: unknown }>;
      };
      const { data, error } = await (client.from("tasks") as Query)
        .select("id")
        .eq("user_id", user.id)
        .eq("id", accountTaskId)
        .maybeSingle();
      if (error) return "unknown";
      present = !!data;
    } else if (accept) {
      renamed = await findJournaledTaskIdByClientWriteId(client, accept);
      present = renamed !== null;
    }

    // A clock can name an account task but not its account. Not finding it
    // here may only mean it is someone else's, so its age has to end it.
    const stored = readRunningSession(Date.now, "active");
    if (
      !present &&
      (ACCOUNT_ID.test(accountTaskId) || accept) &&
      stored &&
      !stored.ownerUserId
    )
      return "unknown";

    // The queue empties only after the account has the task and the clock has
    // been renamed, so this order cannot miss a delivery made meanwhile.
    if (await queued()) return "unknown";
    account.assertCurrent();
    if (!sameClock()) return "unknown";
    const current = readRunningSession(Date.now, "active");
    if (renamed && current)
      writeRunningSession({
        ...current,
        activeTaskId: renamed,
        ownerUserId: user.id,
      });
    return present ? "present" : "missing";
  } catch {
    return "unknown";
  }
}

/**
 * Give the running clock the account id of the task `accept` just created.
 * Runs before the accept leaves the queue. Only a clock that names this
 * decision moves: numbers repeat between tabs, so a clock of an older build
 * keeps its number and is resolved by the tab that knows it.
 */
export function moveClockToAccountTask(
  accept: PendingWrite,
  accountTaskId: string,
  userId: string | undefined,
): void {
  const owner = userId ?? accept.owner_user_id;
  const clock = readRunningSession(Date.now, "active");
  if (
    clock?.startedAtMs === undefined ||
    clock.acceptWriteId !== accept.client_write_id ||
    clock.activeTaskId !== accept.payload.workflow_task_id ||
    !ownersCompatible(clock.ownerUserId, owner)
  )
    return;
  writeRunningSession({
    ...clock,
    activeTaskId: accountTaskId,
    ...(owner !== undefined ? { ownerUserId: owner } : {}),
  });
}
