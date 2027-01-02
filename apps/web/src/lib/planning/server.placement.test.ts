import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireSupabaseServerUser: vi.fn() }));

// The plan is still open at the last read. The account then refuses itself.
vi.mock("./googleCalendarApproval", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./googleCalendarApproval")>()),
  readGoogleCalendarApproval: vi.fn().mockResolvedValue({}),
}));

vi.mock("@/lib/supabase/server", () => ({
  requireSupabaseServerUser: mocks.requireSupabaseServerUser,
}));

import { recordGoogleCalendarPlacementForAccessToken } from "./server";

it.each([
  ["PCA01", "PCA01"],
  ["P0001", undefined],
])(
  "passes on that a plan closed, and nothing else (%s)",
  async (code, kept) => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { code, message: "Refused" },
    });
    mocks.requireSupabaseServerUser.mockResolvedValue({ client: { rpc } });
    const error = await recordGoogleCalendarPlacementForAccessToken(
      "synthetic",
      "proposal",
      "event",
    ).catch((reason) => reason);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe(kept);
  },
);
