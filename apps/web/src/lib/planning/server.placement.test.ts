import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireSupabaseServerUser: vi.fn() }));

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
    mocks.requireSupabaseServerUser.mockResolvedValue({
      client: {
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { code, message: "Refused" },
        }),
      },
    });
    const error = await recordGoogleCalendarPlacementForAccessToken(
      "synthetic",
      "proposal",
      "event",
    ).catch((reason) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe(kept);
  },
);
