import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  buildGoogleAccessTokenExpiresAt: vi.fn(),
  decryptGoogleCalendarToken: vi.fn(),
  encryptGoogleCalendarToken: vi.fn(),
  refreshGoogleCalendarAccessToken: vi.fn(),
  client: vi.fn(),
}));

vi.mock("./tokens", () => ({
  buildGoogleAccessTokenExpiresAt: mocks.buildGoogleAccessTokenExpiresAt,
  decryptGoogleCalendarToken: mocks.decryptGoogleCalendarToken,
  encryptGoogleCalendarToken: mocks.encryptGoogleCalendarToken,
}));

vi.mock("./oauth", async () => {
  const actual = await vi.importActual<typeof import("./oauth")>("./oauth");

  return {
    ...actual,
    refreshGoogleCalendarAccessToken: mocks.refreshGoogleCalendarAccessToken,
  };
});

vi.mock("../supabase/server", () => ({
  requireSupabaseServiceRoleClient: mocks.client,
  createSupabaseServerClient: vi.fn(),
  requireSupabaseServerUser: async () => ({ user: { id: connection.user_id } }),
}));
import { resolveGoogleCalendarAccessToken } from "./freebusy";
import { POST } from "../../app/api/google-calendar/disconnect/route";
const connection = {
  last_error_json: null,
  id: "550e8400-e29b-41d4-a716-446655440901",
  user_id: "550e8400-e29b-41d4-a716-446655440001",
  provider: "google_calendar" as const,
  calendar_id: "primary",
  encrypted_access_token: "encrypted-google-access-token",
  encrypted_refresh_token: "encrypted-google-refresh-token",
  granted_scopes_json: [
    "https://www.googleapis.com/auth/calendar.freebusy",
    "https://www.googleapis.com/auth/calendar.events.owned",
  ],
  status: "connected" as const,
  first_write_warning_acknowledged_at: null,
  connected_at: "2026-05-09T00:00:00.000Z",
  disconnected_at: null,
  token_expires_at: "2026-05-09T00:00:00.000Z",
  token_type: "Bearer",
  created_at: "2026-05-09T00:00:00.000Z",
  updated_at: "2026-05-09T00:00:00.000Z",
};
describe("refresh races at the database boundary", () => {
  it.each(["disconnect", "replace", "rotation", "ordinary"] as const)(
    "%s during refresh",
    async (action) => {
      await runRace(action, false);
    },
  );
  it.each(["disconnect", "replace"] as const)(
    "%s before refresh fails",
    async (action) => {
      await runRace(action, true);
    },
  );
});
async function runRace(action: string, fail: boolean) {
  let row: Record<string, unknown> = { ...connection };
  const attempts: [string, unknown][][] = [];
  mocks.client.mockReturnValue({
    from: (table: string) => {
      expect(table).toBe("google_calendar_connections");
      const filters: [string, unknown][] = [];
      let patch: Record<string, unknown> | undefined;
      const query = {
        select: () => query,
        eq: (k: string, v: unknown) => {
          filters.push([k, v]);
          return query;
        },
        update: (values: Record<string, unknown>) => {
          patch = values;
          attempts.push(filters);
          return query;
        },
        upsert: (values: Record<string, unknown>) => {
          patch = values;
          return query;
        },
        single: async () => {
          row = { ...row, ...patch };
          return { data: row, error: null };
        },
        maybeSingle: async () =>
          filters.every(([k, v]) => row[k] === v)
            ? query.single()
            : { data: null, error: null },
      };
      return query;
    },
  });
  mocks.decryptGoogleCalendarToken.mockReturnValue("old");
  mocks.encryptGoogleCalendarToken.mockReturnValue("sealed");
  mocks.buildGoogleAccessTokenExpiresAt.mockReturnValue(
    "2030-01-01T00:00:00.000Z",
  );
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const failure = new Error("provider failed");
  mocks.refreshGoogleCalendarAccessToken.mockImplementation(async () => {
    await gate;
    if (fail) throw failure;
    return { accessToken: "fresh", tokenType: "Bearer", expiresIn: 3600 };
  });
  const pending = resolveGoogleCalendarAccessToken({
    connection,
    supabaseAccessToken: "test",
  });
  expect(mocks.refreshGoogleCalendarAccessToken).toHaveBeenCalledWith({
    refreshToken: "old",
  });
  if (action === "disconnect") {
    const response = await POST(
      new Request("http://localhost/api/google-calendar/disconnect", {
        method: "POST",
        headers: { authorization: "Bearer test" },
      }),
    );
    expect(response.status).toBe(200);
    expect(row).toMatchObject({
      status: "disconnected",
      encrypted_refresh_token: null,
      encrypted_access_token: null,
    });
  } else if (action === "rotation") {
    // Another request received a replacement token for the same connection.
    row.encrypted_refresh_token = "sealed-newer-refresh";
  } else if (action === "replace") {
    row = {
      ...row,
      connected_at: "2026-12-24T00:00:00.000Z",
      encrypted_access_token: "other",
      encrypted_refresh_token: "other-refresh",
    };
  }
  const before = { ...row };
  release();
  const result = await pending.catch((e: unknown) => e);
  if (action === "ordinary" || action === "rotation") {
    expect(result).toBe("fresh");
    expect(row.encrypted_access_token).toBe("sealed");
    expect(row.encrypted_refresh_token).toBe(before.encrypted_refresh_token);
  } else {
    expect.soft(row).toEqual(before);
    if (fail) expect(result).toBe(failure);
    else
      expect
        .soft(result)
        .toEqual(
          new Error("Google Calendar connection changed during refresh."),
        );
  }
  expect(attempts).toEqual([
    [
      ["user_id", connection.user_id],
      ["id", connection.id],
      ["status", "connected"],
      ["connected_at", connection.connected_at],
      ["calendar_id", connection.calendar_id],
    ],
  ]);
}
