import { expect, it, vi } from "vitest";
import { closedTaskHasNoBlocks } from "./closedPlacement";

it.each([
  [{ status: "done", calendar_blocks: [] }, true],
  [{ status: "dropped", calendar_blocks: [] }, true],
  [{ status: "archived", calendar_blocks: [] }, true],
  [{ status: "done", calendar_blocks: [{ id: "open" }] }, false],
  [{ status: "scheduled", calendar_blocks: [] }, false],
  [null, false],
  [{ status: "done" }, false],
] as const)(
  "uses a complete owner-scoped read before detaching a pre-key session (%j)",
  async (data, expected) => {
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      maybeSingle: async () => ({ data, error: null }),
    };
    const client = {
      auth: {
        getUser: async () => ({ data: { user: { id: "owner" } }, error: null }),
      },
      from: vi.fn().mockReturnValue(query),
    };
    expect(await closedTaskHasNoBlocks(client, "task")).toBe(expected);
    expect(client.from).toHaveBeenCalledWith("tasks");
    expect(query.eq.mock.calls).toEqual([
      ["user_id", "owner"],
      ["id", "task"],
    ]);
    expect(query.in).toHaveBeenCalledWith("calendar_blocks.status", [
      "scheduled",
      "running",
    ]);
  },
);
