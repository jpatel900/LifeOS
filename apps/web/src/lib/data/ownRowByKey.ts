import { z } from "zod";
import {
  requireSupabaseUser,
  toPersistenceWriteError,
  type MinimalSupabaseClient,
} from "./workflow/shared";

/**
 * The signed-in account's row in `table` with this exact idempotency key, or
 * null when the account has none. A failed read throws.
 */
export async function findOwnRowByKey(
  client: MinimalSupabaseClient,
  userId: string,
  table: string,
  columns: string,
  keyColumn: string,
  key: string,
): Promise<unknown> {
  type Query = {
    select(columns: string): Query;
    eq(column: string, value: string): Query;
    maybeSingle(): Promise<{ data: unknown; error: unknown }>;
  };
  const { data, error } = await (client.from(table) as Query)
    .select(columns)
    .eq("user_id", userId)
    .eq(keyColumn, key)
    .maybeSingle();
  if (error) throw toPersistenceWriteError(error);
  return data ?? null;
}

const FoundIdSchema = z.object({ id: z.string().min(1) });

/** `findOwnRowByKey` for the signed-in user, reduced to the row's id. */
export async function findOwnIdByKey(
  client: MinimalSupabaseClient,
  table: string,
  keyColumn: string,
  key: string,
): Promise<string | null> {
  const user = await requireSupabaseUser(
    client,
    "Sign in before finding saved work.",
  );
  const row = await findOwnRowByKey(
    client,
    user.id,
    table,
    "id",
    keyColumn,
    key,
  );
  return row === null ? null : FoundIdSchema.parse(row).id;
}
