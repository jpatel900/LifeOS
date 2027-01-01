import {
  getSupabaseMessage,
  type MinimalSupabaseClient,
} from "./workflow/shared";

interface PageQuery {
  order(column: string, options: { ascending: boolean }): PageQuery;
  eq(column: string, value: string | boolean): PageQuery;
  gt(column: string, value: string): PageQuery;
  range(
    first: number,
    last: number,
  ): PromiseLike<{ data: unknown; error: unknown }>;
}

type SortKey = number | string | null;

function displayKey(value: unknown): SortKey {
  if (value === null || typeof value === "number") return value;
  // Workflow string sort columns are timestamptz. Normalize offsets but keep
  // Postgres microseconds so two instants inside one millisecond stay distinct.
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
    const seconds = new Date(value).toISOString().slice(0, 19);
    const fraction = /\.(\d+)/.exec(value)?.[1] ?? "";
    return seconds + "." + fraction.padEnd(6, "0");
  }
  throw new Error("Could not read the complete list.");
}

function compareKeys(a: SortKey, b: SortKey): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

// Traverse immutable ids. Sort the complete result for display, retaining id
// order for ties. A short response can be a server cap, so only stop on empty.
export async function readWorkflowRows(
  client: MinimalSupabaseClient,
  table: string,
  columns: string,
  order: string,
  ascending: boolean,
  filters: Record<string, string | boolean> = {},
  message = getSupabaseMessage,
) {
  const rows: { row: unknown; key: SortKey }[] = [];
  let after: string | undefined;
  for (;;) {
    const source = client.from(table) as { select(columns: string): PageQuery };
    let query = source.select(columns).order("id", { ascending: true });
    for (const [column, value] of Object.entries(filters)) {
      query = query.eq(column, value);
    }
    if (after !== undefined) query = query.gt("id", after);
    const { data, error } = await query.range(0, 999);
    if (error) throw new Error(message(error));
    if (!Array.isArray(data))
      throw new Error("Could not read the complete list.");
    if (!data.length) {
      const direction = ascending ? 1 : -1;
      return rows
        .sort((a, b) => direction * compareKeys(a.key, b.key))
        .map(({ row }) => row);
    }
    for (const row of data) {
      if (
        typeof row?.id !== "string" ||
        (after !== undefined && row.id <= after)
      ) {
        throw new Error("The list changed while loading. Try again.");
      }
      after = row.id;
      rows.push({ row, key: displayKey(row[order]) });
    }
  }
}
