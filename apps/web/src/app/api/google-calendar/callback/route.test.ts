import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  buildGoogleAccessTokenExpiresAt: vi.fn(),
  encryptGoogleCalendarToken: vi.fn(),
  exchangeGoogleCalendarCode: vi.fn(),
  getGoogleCalendarStoredConnectionForAccessToken: vi.fn(),
  getGoogleCalendarConfig: vi.fn(),
  getGoogleCalendarOAuthStateCookieOptions: vi.fn(),
  isGoogleCalendarOAuthStateValid: vi.fn(),
  readGoogleCalendarOAuthStateCookie: vi.fn(),
  requireSupabaseServerUser: vi.fn(),
  recordGoogleCalendarCallbackErrorForAccessToken: vi.fn(),
  upsertGoogleCalendarConnectionForAccessToken: vi.fn(),
}));

vi.mock("@/lib/googleCalendar/config", () => ({
  getGoogleCalendarConfig: mocks.getGoogleCalendarConfig,
}));

vi.mock("@/lib/googleCalendar/oauth", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/googleCalendar/oauth")
  >("@/lib/googleCalendar/oauth");

  // Spread `actual` first so real, unmocked exports (GoogleOAuthProviderError,
  // truncateGoogleOAuthErrorText, the *_MAX_LENGTH constants, etc.) stay
  // available to route.ts -- only the specific functions below are faked.
  return {
    ...actual,
    exchangeGoogleCalendarCode: mocks.exchangeGoogleCalendarCode,
    getGoogleCalendarOAuthStateCookieOptions:
      mocks.getGoogleCalendarOAuthStateCookieOptions,
    isGoogleCalendarOAuthStateValid: mocks.isGoogleCalendarOAuthStateValid,
    readGoogleCalendarOAuthStateCookie:
      mocks.readGoogleCalendarOAuthStateCookie,
  };
});

vi.mock("@/lib/googleCalendar/tokens", () => ({
  buildGoogleAccessTokenExpiresAt: mocks.buildGoogleAccessTokenExpiresAt,
  encryptGoogleCalendarToken: mocks.encryptGoogleCalendarToken,
}));

vi.mock("@/lib/supabase/server", () => ({
  requireSupabaseServerUser: mocks.requireSupabaseServerUser,
}));

vi.mock("@/lib/googleCalendar/server", () => ({
  getGoogleCalendarStoredConnectionForAccessToken:
    mocks.getGoogleCalendarStoredConnectionForAccessToken,
  recordGoogleCalendarCallbackErrorForAccessToken:
    mocks.recordGoogleCalendarCallbackErrorForAccessToken,
  upsertGoogleCalendarConnectionForAccessToken:
    mocks.upsertGoogleCalendarConnectionForAccessToken,
}));

import { GoogleOAuthProviderError } from "@/lib/googleCalendar/oauth";
import { GET } from "./route";

describe("google-calendar callback route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getGoogleCalendarConfig.mockReturnValue({
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "http://localhost:3000/api/google-calendar/callback",
      tokenEncryptionKey: "token-encryption-key",
    });
    mocks.getGoogleCalendarOAuthStateCookieOptions.mockReturnValue({
      httpOnly: true,
      maxAge: 600,
      path: "/",
      sameSite: "lax",
      secure: false,
    });
    mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
      connection: null,
    });
    mocks.buildGoogleAccessTokenExpiresAt.mockReturnValue(
      "2026-05-09T01:00:00.000Z",
    );
    mocks.encryptGoogleCalendarToken
      .mockReturnValueOnce("encrypted-google-access-token")
      .mockReturnValueOnce("encrypted-google-refresh-token");
  });

  it("never mixes a new account access token with an unverified old refresh token", async () => {
    const userId = "550e8400-e29b-41d4-a716-446655440001";
    mocks.readGoogleCalendarOAuthStateCookie.mockReturnValue({
      state: "expected-state",
      userId,
      accessToken: "supabase-access-token",
      createdAt: "2026-05-09T00:00:00.000Z",
    });
    mocks.isGoogleCalendarOAuthStateValid.mockReturnValue(true);
    mocks.requireSupabaseServerUser.mockResolvedValue({ user: { id: userId } });
    mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
      connection: {
        calendar_id: "primary",
        encrypted_refresh_token: "old-account-refresh-token",
      },
    });
    mocks.exchangeGoogleCalendarCode.mockResolvedValue({
      accessToken: "new-account-access-token",
      refreshToken: null,
      expiresIn: 3600,
      tokenType: "Bearer",
      scope: ["https://www.googleapis.com/auth/calendar.events.owned"],
    });
    const response = await GET(
      new Request(
        "http://localhost/api/google-calendar/callback?state=expected-state&code=synthetic",
        {
          headers: { Cookie: "lifeos_google_calendar_oauth=sealed-cookie" },
        },
      ),
    );
    expect(response.headers.get("location")).toContain(
      "googleCalendarError=refresh_token_missing",
    );
    expect(
      mocks.upsertGoogleCalendarConnectionForAccessToken,
    ).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "connected" }),
    );
  });

  it("rejects invalid callback state", async () => {
    mocks.readGoogleCalendarOAuthStateCookie.mockReturnValue({
      state: "expected-state",
      userId: "550e8400-e29b-41d4-a716-446655440001",
      accessToken: "supabase-access-token",
      createdAt: "2026-05-09T00:00:00.000Z",
    });
    mocks.isGoogleCalendarOAuthStateValid.mockReturnValue(false);

    const response = await GET(
      new Request(
        "http://localhost/api/google-calendar/callback?state=wrong-state&code=abc",
        {
          headers: {
            Cookie: "lifeos_google_calendar_oauth=sealed-cookie",
          },
        },
      ),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain(
      "googleCalendarError=invalid_state",
    );
  });

  it("requires an authenticated user for the callback flow", async () => {
    mocks.readGoogleCalendarOAuthStateCookie.mockReturnValue({
      state: "expected-state",
      userId: "550e8400-e29b-41d4-a716-446655440001",
      accessToken: "supabase-access-token",
      createdAt: "2026-05-09T00:00:00.000Z",
    });
    mocks.isGoogleCalendarOAuthStateValid.mockReturnValue(true);
    mocks.requireSupabaseServerUser.mockRejectedValue(
      new Error("Sign in before using this server action."),
    );

    const response = await GET(
      new Request(
        "http://localhost/api/google-calendar/callback?state=expected-state&code=abc",
        {
          headers: {
            Cookie: "lifeos_google_calendar_oauth=sealed-cookie",
          },
        },
      ),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain(
      "googleCalendarError=auth_required",
    );
  });

  it("upserts encrypted token state after a valid OAuth callback", async () => {
    mocks.readGoogleCalendarOAuthStateCookie.mockReturnValue({
      state: "expected-state",
      userId: "550e8400-e29b-41d4-a716-446655440001",
      accessToken: "supabase-access-token",
      createdAt: "2026-05-09T00:00:00.000Z",
    });
    mocks.isGoogleCalendarOAuthStateValid.mockReturnValue(true);
    mocks.requireSupabaseServerUser.mockResolvedValue({
      user: { id: "550e8400-e29b-41d4-a716-446655440001" },
    });
    mocks.exchangeGoogleCalendarCode.mockResolvedValue({
      accessToken: "google-access-token",
      expiresIn: 3600,
      refreshToken: "google-refresh-token",
      scope: [
        "https://www.googleapis.com/auth/calendar.events.owned",
        "https://www.googleapis.com/auth/calendar.freebusy",
      ],
      tokenType: "Bearer",
    });

    const response = await GET(
      new Request(
        "http://localhost/api/google-calendar/callback?state=expected-state&code=abc",
        {
          headers: {
            Cookie: "lifeos_google_calendar_oauth=sealed-cookie",
          },
        },
      ),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain(
      "googleCalendar=connected",
    );
    expect(
      mocks.upsertGoogleCalendarConnectionForAccessToken,
    ).toHaveBeenCalledWith(
      "supabase-access-token",
      expect.objectContaining({
        calendar_id: "primary",
        encrypted_access_token: "encrypted-google-access-token",
        encrypted_refresh_token: "encrypted-google-refresh-token",
        granted_scopes_json: [
          "https://www.googleapis.com/auth/calendar.events.owned",
          "https://www.googleapis.com/auth/calendar.freebusy",
        ],
        status: "connected",
        token_expires_at: "2026-05-09T01:00:00.000Z",
        token_type: "Bearer",
        user_id: "550e8400-e29b-41d4-a716-446655440001",
      }),
    );
    const saved =
      mocks.upsertGoogleCalendarConnectionForAccessToken.mock.calls.at(-1)![1];
    expect(saved.credential_verified_at).toEqual(saved.connected_at);
    expect(saved.credential_verified_at).toEqual(expect.any(String));
  });

  it("fails safely when Google does not return a refresh token and none is stored", async () => {
    mocks.readGoogleCalendarOAuthStateCookie.mockReturnValue({
      state: "expected-state",
      userId: "550e8400-e29b-41d4-a716-446655440001",
      accessToken: "supabase-access-token",
      createdAt: "2026-05-09T00:00:00.000Z",
    });
    mocks.isGoogleCalendarOAuthStateValid.mockReturnValue(true);
    mocks.requireSupabaseServerUser.mockResolvedValue({
      user: { id: "550e8400-e29b-41d4-a716-446655440001" },
    });
    mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
      connection: null,
    });
    mocks.exchangeGoogleCalendarCode.mockResolvedValue({
      accessToken: "google-access-token",
      expiresIn: 3600,
      refreshToken: null,
      scope: [
        "https://www.googleapis.com/auth/calendar.events.owned",
        "https://www.googleapis.com/auth/calendar.freebusy",
      ],
      tokenType: "Bearer",
    });

    const response = await GET(
      new Request(
        "http://localhost/api/google-calendar/callback?state=expected-state&code=abc",
        {
          headers: {
            Cookie: "lifeos_google_calendar_oauth=sealed-cookie",
          },
        },
      ),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain(
      "googleCalendarError=refresh_token_missing",
    );
    expect(
      mocks.upsertGoogleCalendarConnectionForAccessToken,
    ).not.toHaveBeenCalledWith(
      "supabase-access-token",
      expect.objectContaining({
        status: "connected",
      }),
    );
  });

  describe("captures and persists Google's real error reason (#743)", () => {
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mocks.readGoogleCalendarOAuthStateCookie.mockReturnValue({
        state: "expected-state",
        userId: "550e8400-e29b-41d4-a716-446655440001",
        accessToken: "supabase-access-token",
        createdAt: "2026-05-09T00:00:00.000Z",
      });
      mocks.isGoogleCalendarOAuthStateValid.mockReturnValue(true);
      mocks.requireSupabaseServerUser.mockResolvedValue({
        user: { id: "550e8400-e29b-41d4-a716-446655440001" },
      });
    });

    afterEach(() => {
      consoleErrorSpy.mockRestore();
    });

    it.each([
      ["&error=access_denied&error_description=private", "access_denied"],
      ["&error=private&error_description=private", "provider_error"],
      ["", "missing_code"],
      ["&code=private", "refresh_token_missing"],
    ])(
      "logs only a safe reason on early callback failure (%s)",
      async (query, reason) => {
        mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue(
          { connection: null },
        );
        mocks.exchangeGoogleCalendarCode.mockResolvedValue({
          accessToken: "private",
          refreshToken: null,
          scope: [],
        });
        const response = await GET(
          new Request(
            "http://localhost/api/google-calendar/callback?state=expected-state" +
              query,
            {
              headers: { Cookie: "lifeos_google_calendar_oauth=sealed-cookie" },
            },
          ),
        );
        expect(response.status).toBe(307);
        expect(consoleErrorSpy.mock.calls).toEqual([
          [
            "[google-calendar/callback] connection attempt failed",
            { code: reason },
          ],
        ]);
      },
    );

    it("persists Google's redirect error and description when the user's consent screen fails", async () => {
      const response = await GET(
        new Request(
          "http://localhost/api/google-calendar/callback?state=expected-state&error=access_denied&error_description=User+cancelled",
          { headers: { Cookie: "lifeos_google_calendar_oauth=sealed-cookie" } },
        ),
      );

      expect(response.status).toBe(307);
      expect(
        mocks.recordGoogleCalendarCallbackErrorForAccessToken,
      ).toHaveBeenCalledWith(
        "supabase-access-token",
        expect.objectContaining({
          last_error_json: expect.objectContaining({
            code: "access_denied",
            description: "User cancelled",
          }),
          status: "error",
        }),
      );
    });

    it("persists the provider's code/description from a failed exchange and logs it without secrets", async () => {
      mocks.exchangeGoogleCalendarCode.mockRejectedValue(
        new GoogleOAuthProviderError({
          phase: "exchange",
          code: "invalid_grant",
          description: "Malformed auth code.",
          httpStatus: 400,
        }),
      );

      const response = await GET(
        new Request(
          "http://localhost/api/google-calendar/callback?state=expected-state&code=super-secret-auth-code",
          { headers: { Cookie: "lifeos_google_calendar_oauth=sealed-cookie" } },
        ),
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toContain(
        "googleCalendarError=callback_failed",
      );
      expect(
        mocks.recordGoogleCalendarCallbackErrorForAccessToken,
      ).toHaveBeenCalledWith(
        "supabase-access-token",
        expect.objectContaining({
          last_error_json: expect.objectContaining({
            code: "invalid_grant",
            description: "Malformed auth code.",
            http_status: 400,
          }),
          status: "error",
        }),
      );

      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      const [, logged] = consoleErrorSpy.mock.calls[0] as [string, unknown];
      const serializedLog = JSON.stringify(logged);
      expect(serializedLog).toContain("invalid_grant");
      expect(serializedLog).toContain("550e8400-e29b-41d4-a716-446655440001");
      expect(serializedLog).not.toContain("super-secret-auth-code");
      expect(serializedLog).not.toContain("client-secret");
    });

    // #743 P0: this is the exact incident shape -- a non-provider crash (here,
    // standing in for the ZodError that fired on every real production row)
    // used to persist and log `description: null`, making the diagnostics
    // feature blind to its own failure. It must now carry the crash's message.
    it("captures a non-provider crash's message instead of persisting and logging description: null", async () => {
      mocks.getGoogleCalendarStoredConnectionForAccessToken.mockRejectedValue(
        new Error(
          "invalid_string: disconnected_at, created_at, updated_at failed datetime validation",
        ),
      );

      const response = await GET(
        new Request(
          "http://localhost/api/google-calendar/callback?state=expected-state&code=auth-code-value",
          { headers: { Cookie: "lifeos_google_calendar_oauth=sealed-cookie" } },
        ),
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toContain(
        "googleCalendarError=callback_failed",
      );
      expect(
        mocks.recordGoogleCalendarCallbackErrorForAccessToken,
      ).toHaveBeenCalledWith(
        "supabase-access-token",
        expect.objectContaining({
          last_error_json: expect.objectContaining({
            code: "callback_failed",
            description: expect.stringContaining("datetime validation"),
          }),
          status: "error",
        }),
      );

      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      const [, logged] = consoleErrorSpy.mock.calls[0] as [string, unknown];
      const serializedLog = JSON.stringify(logged);
      expect(serializedLog).toContain("datetime validation");
      expect(serializedLog).not.toBe(
        JSON.stringify({
          code: "callback_failed",
          description: null,
          httpStatus: null,
          userId: "550e8400-e29b-41d4-a716-446655440001",
        }),
      );
    });
  });
});
