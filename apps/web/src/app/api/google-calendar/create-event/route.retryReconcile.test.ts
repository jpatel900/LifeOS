// W3-16 finding 2: retry after "Google said yes, LifeOS failed to save".
//
// The route tells the person to approve again, promising no second event:
// the event id is derived from the proposal, so Google answers 409 for the
// same id. The adapter used to treat that 409 as success WITHOUT reading the
// event, and the route then recorded the placement at the proposal's original
// time, even if the event was moved or cancelled on Google in between. It now
// reads the event first and refuses plainly when it no longer matches.
//
// This file keeps the REAL route and the REAL event adapter. Only the token
// lookup, the account helpers and the network are fake: an in-memory Google
// Calendar that answers insert and read like the real API (a duplicate id is
// 409, a cancelled event keeps its id). No real Google write happens.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  acknowledgeGoogleCalendarFirstWriteWarningForAccessToken: vi.fn(),
  claimGoogleCalendarApprovalForAccessToken: vi.fn(),
  findGoogleBackedScheduledBlockForTaskForAccessToken: vi.fn(),
  getCalendarBlockForProposalForAccessToken: vi.fn(),
  getGoogleCalendarConfig: vi.fn(),
  getGoogleCalendarStoredConnectionForAccessToken: vi.fn(),
  getTaskForAccessToken: vi.fn(),
  getTimeBlockProposalForAccessToken: vi.fn(),
  readApproval: vi.fn(),
  recordGoogleCalendarPlacementForAccessToken: vi.fn(),
  requireSupabaseServerUser: vi.fn(),
  requireSupabaseServiceRoleClient: vi.fn(),
  resolveGoogleCalendarAccessToken: vi.fn(),
  updateExternalWriteEventResultForAccessToken: vi.fn(),
}));

vi.mock("@/lib/googleCalendar/config", () => ({
  getGoogleCalendarConfig: mocks.getGoogleCalendarConfig,
}));

vi.mock("@/lib/googleCalendar/freebusy", () => ({
  resolveGoogleCalendarAccessToken: mocks.resolveGoogleCalendarAccessToken,
}));

vi.mock("@/lib/googleCalendar/server", () => ({
  acknowledgeGoogleCalendarFirstWriteWarningForAccessToken:
    mocks.acknowledgeGoogleCalendarFirstWriteWarningForAccessToken,
  getGoogleCalendarStoredConnectionForAccessToken:
    mocks.getGoogleCalendarStoredConnectionForAccessToken,
}));

vi.mock("@/lib/externalWrites/server", () => ({
  claimGoogleCalendarApprovalForAccessToken:
    mocks.claimGoogleCalendarApprovalForAccessToken,
  updateExternalWriteEventResultForAccessToken:
    mocks.updateExternalWriteEventResultForAccessToken,
}));

vi.mock("@/lib/planning/server", () => ({
  findGoogleBackedScheduledBlockForTaskForAccessToken:
    mocks.findGoogleBackedScheduledBlockForTaskForAccessToken,
  getCalendarBlockForProposalForAccessToken:
    mocks.getCalendarBlockForProposalForAccessToken,
  getTaskForAccessToken: mocks.getTaskForAccessToken,
  getTimeBlockProposalForAccessToken: mocks.getTimeBlockProposalForAccessToken,
  recordGoogleCalendarPlacementForAccessToken:
    mocks.recordGoogleCalendarPlacementForAccessToken,
}));

vi.mock("@/lib/supabase/server", () => ({
  requireSupabaseServerUser: mocks.requireSupabaseServerUser,
  requireSupabaseServiceRoleClient: mocks.requireSupabaseServiceRoleClient,
}));

import { reconcilePendingGoogleCalendarInsertAuditsForAccessToken } from "@/lib/externalWrites/reconciliation";
import { GOOGLE_EVENT_UNCONFIRMED } from "@/lib/statusVocabulary";
import { POST } from "./route";

const user = { id: "550e8400-e29b-41d4-a716-446655440001" };
const T1_START = "2026-05-10T16:00:00.000Z";
const T1_END = "2026-05-10T17:00:00.000Z";
const T2_START = "2026-05-10T19:00:00.000Z";
const T2_END = "2026-05-10T20:00:00.000Z";
const proposal = {
  id: "550e8400-e29b-41d4-a716-446655440501",
  user_id: user.id,
  area_id: "550e8400-e29b-41d4-a716-446655440101",
  task_id: "550e8400-e29b-41d4-a716-446655440301",
  proposed_start: T1_START,
  proposed_end: T1_END,
  rationale_json: { note: "Synthetic proposal." },
  conflict_flag: false,
  conflict_details_json: null,
  status: "proposed" as const,
  created_at: "2026-05-10T15:00:00.000Z",
};
const EVENT_ID = `lifeos${proposal.id.replace(/-/g, "")}`;
const task = {
  id: proposal.task_id,
  title: "Synthetic task",
  status: "active",
  calendar_blocks: [],
};
const connection = {
  id: "550e8400-e29b-41d4-a716-446655440901",
  user_id: user.id,
  provider: "google_calendar" as const,
  calendar_id: "primary",
  encrypted_access_token: "encrypted-access",
  encrypted_refresh_token: "encrypted-refresh",
  granted_scopes_json: [
    "https://www.googleapis.com/auth/calendar.events.owned",
  ],
  status: "connected" as const,
  first_write_warning_acknowledged_at: "2026-05-09T00:00:00.000Z",
  connected_at: "2026-05-09T00:00:00.000Z",
  credential_verified_at: "2026-05-09T00:00:00.000Z",
  disconnected_at: null,
  token_expires_at: "2026-05-09T01:00:00.000Z",
  token_type: "Bearer",
  created_at: "2026-05-09T00:00:00.000Z",
  updated_at: "2026-05-09T00:00:00.000Z",
};

type FakeEvent = {
  id: string;
  etag: string;
  status: "confirmed" | "cancelled";
  start: { dateTime: string };
  end: { dateTime: string };
  extendedProperties: { private: Record<string, string> };
};

/**
 * In-memory Google Calendar: insert and read only, like the real API. It keeps
 * whole seconds, so a test cannot pass only because its own time came back.
 */
function fakeGoogleCalendar(toSecond: "floor" | "round" = "floor") {
  const stored = (time: string) =>
    new Date(Math[toSecond](Date.parse(time) / 1000) * 1000)
      .toISOString()
      .replace(".000Z", "Z");
  const events = new Map<string, FakeEvent>();
  const requests: Array<{ method: string; url: string }> = [];
  let revision = 1;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    requests.push({ method, url: input });
    const base =
      "https://www.googleapis.com/calendar/v3/calendars/primary/events";
    if (method === "POST" && input === base) {
      const body = JSON.parse(String(init?.body));
      if (events.has(body.id)) {
        return json(409, {
          error: {
            code: 409,
            message: "The requested identifier already exists.",
          },
        });
      }
      const event: FakeEvent = {
        id: body.id,
        etag: `"etag-${revision++}"`,
        status: "confirmed",
        start: { dateTime: stored(body.start.dateTime) },
        end: { dateTime: stored(body.end.dateTime) },
        extendedProperties: body.extendedProperties,
      };
      events.set(event.id, event);
      return json(200, event);
    }
    if (method === "GET" && input.startsWith(`${base}/`)) {
      const id = decodeURIComponent(input.slice(base.length + 1));
      const event = events.get(id);
      return event ? json(200, event) : json(404, { error: { code: 404 } });
    }
    return json(400, { error: { code: 400, message: "unexpected request" } });
  });

  return {
    events,
    requests,
    fetchImpl,
    moveTo(start: string, end: string) {
      const event = events.get(EVENT_ID)!;
      events.set(EVENT_ID, {
        ...event,
        etag: `"etag-${revision++}"`,
        start: { dateTime: stored(start) },
        end: { dateTime: stored(end) },
      });
    },
    cancel() {
      const event = events.get(EVENT_ID)!;
      events.set(EVENT_ID, {
        ...event,
        etag: `"etag-${revision++}"`,
        status: "cancelled",
      });
    },
  };
}

function approveRequest(approved = proposal) {
  return new Request("http://localhost/api/google-calendar/create-event", {
    method: "POST",
    headers: {
      Authorization: "Bearer supabase-access-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      proposal_id: approved.id,
      approved: true,
      approved_start: approved.proposed_start,
      approved_end: approved.proposed_end,
      timezone: "America/Toronto",
    }),
  });
}

function placementAt(start: string, end: string) {
  return {
    block: {
      id: "550e8400-e29b-41d4-a716-446655440601",
      user_id: user.id,
      area_id: proposal.area_id,
      proposal_id: proposal.id,
      task_id: proposal.task_id,
      google_event_id: EVENT_ID,
      start_at: start,
      end_at: end,
      status: "scheduled",
      created_at: "2026-05-10T15:30:00.000Z",
      updated_at: "2026-05-10T15:30:00.000Z",
    },
    proposal: { ...proposal, status: "accepted" },
    task: null,
  };
}

function placeOnRail() {
  const saved = placementAt(T1_START, T1_END);
  const rail = { ...saved.block, google_event_id: null };
  mocks.getTimeBlockProposalForAccessToken.mockResolvedValue(saved.proposal);
  mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue(rail);
  return rail;
}

/** First approval: Google creates the event, the account save fails. */
async function firstApprovalWithAccountSaveFailure() {
  mocks.recordGoogleCalendarPlacementForAccessToken.mockRejectedValueOnce(
    new Error("account write timed out"),
  );
  const response = await POST(approveRequest());
  const body = await response.json();
  expect(response.status).toBe(502);
  expect(body.google_event_created).toBe(true);
  return body;
}

describe("create-event retry after a partial success (W3-16 #2)", () => {
  let google: ReturnType<typeof fakeGoogleCalendar>;

  beforeEach(() => {
    vi.resetAllMocks();
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse(T1_START) - 60_000);
    google = fakeGoogleCalendar();
    vi.stubGlobal("fetch", google.fetchImpl);
    mocks.getGoogleCalendarConfig.mockReturnValue({
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "http://localhost/api/google-calendar/callback",
      tokenEncryptionKey: "token-encryption-key",
    });
    mocks.resolveGoogleCalendarAccessToken.mockResolvedValue(
      "google-access-token",
    );
    mocks.readApproval.mockImplementation(async (id: string) => {
      const saved = await mocks.getTimeBlockProposalForAccessToken(null, id);
      const owner = await mocks.getTaskForAccessToken();
      const own = await mocks.getCalendarBlockForProposalForAccessToken();
      return {
        data: {
          ...saved,
          proposal_blocks: own ? [own] : [],
          task: {
            status: own ? "scheduled" : "active",
            ...owner,
            calendar_blocks: own ? [own] : [],
          },
        },
        error: null,
      };
    });
    const client = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: (_column: string, id: string) => ({
        in: vi.fn().mockReturnThis(),
        maybeSingle: () => mocks.readApproval(id),
      }),
    };
    mocks.requireSupabaseServerUser.mockResolvedValue({ client, user });
    mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
      connection,
    });
    mocks.getTimeBlockProposalForAccessToken.mockResolvedValue(proposal);
    mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue(null);
    mocks.findGoogleBackedScheduledBlockForTaskForAccessToken.mockResolvedValue(
      null,
    );
    mocks.getTaskForAccessToken.mockResolvedValue({
      id: proposal.task_id,
      title: "Synthetic task",
    });
    mocks.claimGoogleCalendarApprovalForAccessToken.mockResolvedValue({
      id: "550e8400-e29b-41d4-a716-446655440701",
    });
    mocks.updateExternalWriteEventResultForAccessToken.mockResolvedValue({
      id: "550e8400-e29b-41d4-a716-446655440701",
    });
    mocks.recordGoogleCalendarPlacementForAccessToken.mockResolvedValue(
      placementAt(T1_START, T1_END),
    );
    return () => {
      clock.mockRestore();
      vi.unstubAllGlobals();
    };
  });

  it.each([false, true])(
    "recovers the same rail block after a lost Google reply (read-only: %s)",
    async (recoverOnly) => {
      const rail = placeOnRail();
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        await google.fetchImpl(url, init);
        throw new Error("Lost reply");
      });
      const unclear = await POST(approveRequest());
      expect(unclear.status).toBe(502);
      // The flag is for a page of now, the words also for an older open tab.
      expect(await unclear.json()).toEqual({
        ok: false,
        google_event_unconfirmed: true,
        error: GOOGLE_EVENT_UNCONFIRMED,
      });
      expect(google.events.size).toBe(1);
      const [, , audit] =
        mocks.updateExternalWriteEventResultForAccessToken.mock.calls[0]!;
      expect(audit.resultSummary).not.toHaveProperty("provider_event_created");

      vi.stubGlobal("fetch", google.fetchImpl);
      const retry = approveRequest();
      if (recoverOnly) retry.headers.set("X-LifeOS-Recover-Only", "1");
      const response = await POST(retry);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        block: { id: rail.id, google_event_id: EVENT_ID },
      });
      expect(google.events.size).toBe(1);
      expect(google.requests.map(({ method }) => method)).toEqual(
        recoverOnly ? ["POST", "GET"] : ["POST", "POST", "GET"],
      );
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).toHaveBeenCalledTimes(1);
    },
  );

  it("converges on one Google event when two tabs approve the same rail block", async () => {
    const rail = placeOnRail();
    // Neither tab sees the other tab's account save before its final check.
    const replies = await Promise.all([
      POST(approveRequest()),
      POST(approveRequest()),
    ]);
    for (const response of replies) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        block: { id: rail.id, google_event_id: EVENT_ID },
      });
    }
    expect(google.events.size).toBe(1);
    expect(google.requests.map(({ method }) => method)).toEqual([
      "POST",
      "POST",
      "GET",
    ]);
  });

  it.each([false, true])(
    "stops a rail retry when another proposal now holds the time (read-only: %s)",
    async (recoverOnly) => {
      const rail = placeOnRail();
      await firstApprovalWithAccountSaveFailure();
      mocks.recordGoogleCalendarPlacementForAccessToken.mockClear();
      mocks.readApproval.mockResolvedValue({
        data: {
          ...proposal,
          status: "accepted",
          proposal_blocks: [],
          task: {
            ...task,
            status: "scheduled",
            calendar_blocks: [
              { ...rail, proposal_id: "550e8400-e29b-41d4-a716-446655440502" },
            ],
          },
        },
        error: null,
      });
      const retry = approveRequest();
      if (recoverOnly) retry.headers.set("X-LifeOS-Recover-Only", "1");
      expect((await POST(retry)).status).toBe(409);
      expect(google.requests.map(({ method }) => method)).toEqual(["POST"]);
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "keeps a finished task closed after a lost Google reply (read-only retry: %s)",
    async (recoverOnly) => {
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        await google.fetchImpl(url, init);
        throw new Error("Lost reply");
      });
      expect((await POST(approveRequest())).status).toBe(502);
      expect(google.events.size).toBe(1);
      const [, , audit] =
        mocks.updateExternalWriteEventResultForAccessToken.mock.calls[0]!;
      expect(audit.resultSummary).not.toHaveProperty("provider_event_created");

      vi.stubGlobal("fetch", google.fetchImpl);
      mocks.readApproval.mockResolvedValue({
        data: {
          ...proposal,
          proposal_blocks: [],
          task: { ...task, status: "done" },
        },
        error: null,
      });
      const retry = approveRequest();
      if (recoverOnly) retry.headers.set("X-LifeOS-Recover-Only", "1");
      const response = await POST(retry);

      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe(
        "This task is already finished. To plan more work on it, add a new task.",
      );
      expect(google.requests.map(({ method }) => method)).toEqual(["POST"]);
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
    },
  );

  it.each(["cancelled", "moved", "not found", "unreadable"])(
    "closes a read-only recovery and reports only a confirmed cancellation (%s)",
    async (change) => {
      await firstApprovalWithAccountSaveFailure();
      if (change === "cancelled") google.cancel();
      else if (change === "moved") google.moveTo(T2_START, T2_END);
      else if (change === "not found") google.events.clear();
      else
        google.fetchImpl.mockImplementationOnce(async (url, init) => {
          google.requests.push({ method: init?.method ?? "GET", url });
          return new Response(null, { status: 503 });
        });
      const retryId = "550e8400-e29b-41d4-a716-446655440702";
      mocks.claimGoogleCalendarApprovalForAccessToken.mockResolvedValueOnce({
        id: retryId,
      });
      const update = mocks.updateExternalWriteEventResultForAccessToken;
      update.mockClear();
      const request = approveRequest();
      request.headers.set("X-LifeOS-Recover-Only", "1");
      const response = await POST(request);
      const body = await response.json();
      expect(response.status).toBe(change === "unreadable" ? 502 : 409);
      expect(body.google_event_gone === true).toBe(change === "cancelled");
      // "Another time" can also mean "once more".
      if (change === "moved" || change === "not found")
        expect(body.error).toContain("before you approve a different time");
      // Nobody moved it, and nobody may say that it was never there.
      if (change === "not found")
        expect(body.error).toContain("couldn’t find this event");
      // The first send is still unclear to the person. Only this read is over.
      if (change === "unreadable")
        expect(body.error).toBe(GOOGLE_EVENT_UNCONFIRMED);
      // A pending row would reserve every other time of the task.
      expect(update).toHaveBeenCalledExactlyOnceWith(
        expect.any(String),
        retryId,
        expect.objectContaining({
          resultStatus: "failed",
          resultSummary: expect.objectContaining({
            no_write_needed: true,
            provider_event_created: false,
          }),
        }),
      );
      expect(google.requests.map(({ method }) => method)).toEqual([
        "POST",
        "GET",
      ]);
    },
  );

  it("logs a read-only attempt that could not be closed", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await firstApprovalWithAccountSaveFailure();
      google.cancel();
      log.mockClear();
      mocks.updateExternalWriteEventResultForAccessToken.mockRejectedValue(
        new Error("account unavailable"),
      );
      const request = approveRequest();
      request.headers.set("X-LifeOS-Recover-Only", "1");
      expect((await POST(request)).status).toBe(409);
      expect(log).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("close attempt failed"),
        expect.any(Error),
      );
    } finally {
      log.mockRestore();
    }
  });

  it("sends just one insert for one approval even if its successful answer is lost", async () => {
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      await google.fetchImpl(url, init);
      throw new Error("Reply lost");
    });
    expect((await POST(approveRequest())).status).toBe(502);
    expect(google.requests.map(({ method }) => method)).toEqual(["POST"]);
    expect([...google.events.keys()]).toEqual([EVENT_ID]);
    expect(
      mocks.claimGoogleCalendarApprovalForAccessToken,
    ).toHaveBeenCalledTimes(1);
    // The lost reply is marked for the health rule. The claim stays pending.
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).toHaveBeenCalledExactlyOnceWith(
      "supabase-access-token",
      "550e8400-e29b-41d4-a716-446655440701",
      expect.objectContaining({
        resultStatus: "pending",
        resultSummary: { provider_reply_uncertain: true },
      }),
    );
  });

  it.each(["done", "dropped", "archived"])(
    "does not dispatch a stale approval when task status is %s",
    async (status) => {
      mocks.getTaskForAccessToken.mockResolvedValue({
        id: proposal.task_id,
        status,
        title: "Fixture",
      });
      expect((await POST(approveRequest())).status).toBe(409);
      expect(google.requests).toEqual([]);
      expect(
        mocks.claimGoogleCalendarApprovalForAccessToken,
      ).not.toHaveBeenCalled();
    },
  );

  it("control: retrying an unchanged event finishes the save with one Google event", async () => {
    await firstApprovalWithAccountSaveFailure();

    const response = await POST(approveRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.google_event_id).toBe(EVENT_ID);
    expect(google.events.size).toBe(1);
    expect(
      google.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(2);
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).toHaveBeenLastCalledWith("supabase-access-token", proposal.id, EVENT_ID);
  });

  describe.each(["floor", "round"] as const)(
    "a planned time with milliseconds that Google keeps in whole seconds (%s)",
    (toSecond) => {
      const planned = {
        ...proposal,
        proposed_start: "2026-05-10T16:03:27.618Z",
        proposed_end: "2026-05-10T17:03:27.618Z",
      };
      const pendingAudit = {
        id: "550e8400-e29b-41d4-a716-446655440701",
        user_id: user.id,
        area_id: planned.area_id,
        provider: "google_calendar",
        operation: "calendar.events.insert",
        target_type: "time_block_proposal",
        target_id: planned.id,
        request_summary_json: {
          claim_connection_id: connection.id,
          claim_connected_at: connection.connected_at,
          calendar_id: connection.calendar_id,
          proposed_start: planned.proposed_start,
          proposed_end: planned.proposed_end,
        },
        result_summary_json: {},
        result_status: "pending",
        error_message: null,
        created_at: "2026-05-10T14:00:00Z",
      };
      const poll = () =>
        reconcilePendingGoogleCalendarInsertAuditsForAccessToken("synthetic");

      beforeEach(async () => {
        google = fakeGoogleCalendar(toSecond);
        vi.stubGlobal("fetch", google.fetchImpl);
        mocks.getTimeBlockProposalForAccessToken.mockResolvedValue(planned);
        mocks.updateExternalWriteEventResultForAccessToken.mockImplementation(
          async (_token, _id, result) => ({
            result_status: result.resultStatus,
          }),
        );
        mocks.requireSupabaseServiceRoleClient.mockReturnValue({
          from: vi.fn().mockReturnThis(),
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          lte: vi.fn().mockReturnThis(),
          order: async () => ({ data: [pendingAudit], error: null }),
        });
      });

      it("accepts the first answer and a retry", async () => {
        expect((await POST(approveRequest(planned))).status).toBe(200);
        expect(google.events.get(EVENT_ID)?.start.dateTime).toBe(
          toSecond === "floor"
            ? "2026-05-10T16:03:27Z"
            : "2026-05-10T16:03:28Z",
        );
        expect((await POST(approveRequest(planned))).status).toBe(200);
        expect(google.requests.map(({ method }) => method)).toEqual([
          "POST",
          "POST",
          "GET",
        ]);
        expect(google.events.size).toBe(1);
      });

      it("lets the poller settle a lost reply", async () => {
        vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
          await google.fetchImpl(url, init);
          throw new Error("Reply lost");
        });
        expect((await POST(approveRequest(planned))).status).toBe(502);
        vi.stubGlobal("fetch", google.fetchImpl);
        expect(await poll()).toEqual({
          checked: 1,
          failed: 0,
          leftPending: 0,
          succeeded: 1,
        });
      });

      it("still sees a real move by one minute", async () => {
        expect((await POST(approveRequest(planned))).status).toBe(200);
        google.moveTo("2026-05-10T16:04:27.618Z", "2026-05-10T17:04:27.618Z");
        const retry = await POST(approveRequest(planned));
        expect(retry.status).toBe(409);
        expect((await retry.json()).error).toContain("moved or cancelled");
        expect(await poll()).toMatchObject({ leftPending: 1, succeeded: 0 });
      });
    },
  );

  it("reuses the approved ID when a timed-out POST arrives after the person's retry", async () => {
    let sendLate!: () => Promise<Response>;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        sendLate = () => google.fetchImpl(url, init);
        return new Response(null, { status: 408 });
      }),
    );
    const first = await POST(approveRequest());
    expect(first.status).toBe(502);
    expect(google.events.size).toBe(0);
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).not.toHaveBeenCalled();
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).toHaveBeenCalledExactlyOnceWith(
      "supabase-access-token",
      "550e8400-e29b-41d4-a716-446655440701",
      expect.objectContaining({ resultStatus: "pending" }),
    );

    vi.stubGlobal("fetch", google.fetchImpl);
    mocks.claimGoogleCalendarApprovalForAccessToken.mockResolvedValueOnce({
      id: "550e8400-e29b-41d4-a716-446655440702",
    });
    expect((await POST(approveRequest())).status).toBe(200);
    expect((await sendLate()).status).toBe(409);
    expect([...google.events.keys()]).toEqual([EVENT_ID]);
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).toHaveBeenCalledExactlyOnceWith(
      "supabase-access-token",
      proposal.id,
      EVENT_ID,
    );
  });

  it.each(["lost reply", "503", "408"])(
    "blocks a new time after a %s and checks Google again after the old time is superseded",
    async (failure) => {
      const later = {
        ...proposal,
        id: "550e8400-e29b-41d4-a716-446655440502",
        proposed_start: T2_START,
        proposed_end: T2_END,
      };
      const audit = {
        id: "550e8400-e29b-41d4-a716-446655440701",
        user_id: user.id,
        area_id: proposal.area_id,
        provider: "google_calendar",
        operation: "calendar.events.insert",
        target_type: "time_block_proposal",
        target_id: proposal.id,
        request_summary_json: {
          claim_task_id: proposal.task_id,
          claim_connection_id: connection.id,
          claim_connected_at: connection.connected_at,
          calendar_id: connection.calendar_id,
          proposed_start: T1_START,
          proposed_end: T1_END,
        },
        result_summary_json: {},
        result_status: "pending",
        error_message: null,
        created_at: "2026-05-10T15:59:00Z",
      };
      let superseded = false;
      mocks.getTimeBlockProposalForAccessToken.mockImplementation(
        async (_, id) =>
          id === later.id
            ? later
            : { ...proposal, status: superseded ? "superseded" : "proposed" },
      );
      mocks.requireSupabaseServiceRoleClient.mockReturnValue({
        from: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        lte: vi.fn().mockReturnThis(),
        order: async () => ({ data: [audit], error: null }),
      });
      // Model the RPC using the actual result saved by the route or poll.
      // A pending claim has no voucher. A finished claim requires its own ID.
      mocks.updateExternalWriteEventResultForAccessToken.mockImplementation(
        async (_, id, result) => {
          if (id === audit.id) audit.result_status = result.resultStatus;
          return { result_status: result.resultStatus };
        },
      );
      mocks.claimGoogleCalendarApprovalForAccessToken.mockImplementation(
        async (_, claim) => {
          if (claim.proposalId === proposal.id) return audit;
          if (
            audit.result_status === "pending" ||
            !claim.absentAttemptIds?.includes(audit.id)
          ) {
            throw Object.assign(new Error("Calendar approval conflict"), {
              code: "CALENDAR_APPROVAL_CONFLICT",
              checkableAttempts:
                audit.result_status === "pending"
                  ? []
                  : [
                      {
                        auditId: audit.id,
                        proposalId: proposal.id,
                        connectionId: connection.id,
                        connectedAt: connection.connected_at,
                        calendarId: connection.calendar_id,
                      },
                    ],
            });
          }
          return { id: "550e8400-e29b-41d4-a716-446655440702" };
        },
      );
      let sendLate!: () => Promise<Response>;
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        sendLate = () => google.fetchImpl(url, init);
        if (failure === "lost reply") throw new Error("connection lost");
        return new Response(null, { status: Number(failure) });
      });
      expect((await POST(approveRequest())).status).toBe(502);
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).toHaveBeenCalledExactlyOnceWith(
        "supabase-access-token",
        audit.id,
        expect.objectContaining({
          resultStatus: "pending",
          resultSummary: { provider_reply_uncertain: true },
        }),
      );
      vi.stubGlobal("fetch", google.fetchImpl);
      expect((await POST(approveRequest(later))).status).toBe(409);
      expect(google.requests).toEqual([]);

      superseded = true;
      vi.mocked(Date.now).mockReturnValue(Date.parse(T1_END));
      expect(
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
          "supabase-access-token",
        ),
      ).toEqual({ checked: 1, failed: 1, leftPending: 0, succeeded: 0 });
      expect(audit.result_status).toBe("failed");
      expect((await sendLate()).status).toBe(200);
      expect((await POST(approveRequest(later))).status).toBe(409);
      expect([...google.events.keys()]).toEqual([EVENT_ID]);
      expect(google.requests.map(({ method }) => method)).toEqual([
        "GET",
        "POST",
        "GET",
      ]);

      google.cancel();
      expect((await POST(approveRequest(later))).status).toBe(200);
      expect(google.requests.slice(-2).map(({ method }) => method)).toEqual([
        "GET",
        "POST",
      ]);
      expect(
        [...google.events.values()].filter((e) => e.status === "confirmed"),
      ).toMatchObject([{ start: { dateTime: "2026-05-10T19:00:00Z" } }]);
    },
  );

  // W3-16 #2: on 409 the adapter reads the existing event and refuses
  // plainly when it no longer holds the approved time.
  it("a retry does not confirm the original time after the event moved on Google", async () => {
    await firstApprovalWithAccountSaveFailure();
    google.moveTo(T2_START, T2_END);
    mocks.recordGoogleCalendarPlacementForAccessToken.mockClear();

    const response = await POST(approveRequest());
    const body = await response.json();

    // Still one remote event: no duplicate was created.
    expect(google.events.size).toBe(1);
    // The event's current state was read before anything was recorded ...
    expect(
      google.requests.some(
        (request) =>
          request.method === "GET" && request.url.endsWith(`/${EVENT_ID}`),
      ),
    ).toBe(true);
    // ... and the original time was not confirmed.
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).not.toHaveBeenCalled();
    expect(body.ok).toBe(false);
  });

  it("a retry does not record a placement for an event cancelled on Google", async () => {
    await firstApprovalWithAccountSaveFailure();
    google.cancel();
    mocks.recordGoogleCalendarPlacementForAccessToken.mockClear();

    const response = await POST(approveRequest());
    const body = await response.json();

    expect(google.events.size).toBe(1);
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).not.toHaveBeenCalled();
    expect(body.ok).toBe(false);
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});
