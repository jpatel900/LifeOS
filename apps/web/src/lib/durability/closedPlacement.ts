import {
  requireSupabaseUser,
  type MinimalSupabaseClient,
} from "../data/workflow/shared";
import { guardDeviceAccount } from "./deviceAccount";

// A legacy queue row has no placement key. Read the task and its open
// blocks together, allowing historical sessions without guessing a block ID.
// A missing/hidden task or an incomplete response never proves a refusal.
export async function closedTaskHasNoBlocks(
  client: MinimalSupabaseClient,
  taskId: string,
): Promise<boolean> {
  const session = guardDeviceAccount();
  const user = await requireSupabaseUser(
    client,
    "Sign in before finding saved plans.",
  );
  session.assertCurrent();
  if (session.account && session.account !== user.id) return false;
  type Query = {
    select(columns: string): Query;
    eq(column: string, value: string): Query;
    in(column: string, values: string[]): Query;
    maybeSingle(): Promise<{
      data: { status: string; calendar_blocks: unknown[] } | null;
      error: unknown;
    }>;
  };
  const { data, error } = await (client.from("tasks") as Query)
    .select("status,calendar_blocks!calendar_blocks_task_fk(id)")
    .eq("user_id", user.id)
    .eq("id", taskId)
    .in("calendar_blocks.status", ["scheduled", "running"])
    .maybeSingle();
  session.assertCurrent();
  if (error) throw new Error("Could not check your saved plan.");
  return (
    !!data &&
    ["done", "dropped", "archived"].includes(data.status) &&
    Array.isArray(data.calendar_blocks) &&
    data.calendar_blocks.length === 0
  );
}
