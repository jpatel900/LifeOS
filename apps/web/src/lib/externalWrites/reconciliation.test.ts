import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createCalendarBlockForProposalForAccessToken: vi.fn(),
  getCalendarBlockForProposalForAccessToken: vi.fn(),
  getGoogleCalendarEventForConnection: vi.fn(),
  getGoogleCalendarStoredConnectionForAccessToken: vi.fn(),
  getTimeBlockProposalForAccessToken: vi.fn(),
  requireSupabaseServerUser: vi.fn(),
  requireSupabaseServiceRoleClient: vi.fn(),
  updateCalendarBlockGoogleEventForAccessToken: vi.fn(),
  updateExternalWriteEventResultForAccessToken: vi.fn(),
  recordGoogleCalendarPlacementForAccessToken: vi.fn(),
}));

vi.mock("@/lib/googleCalendar/server", () => ({
  getGoogleCalendarStoredConnectionForAccessToken:
    mocks.getGoogleCalendarStoredConnectionForAccessToken,
}));
vi.mock("@/lib/googleCalendar/events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/googleCalendar/events")>()),
  getGoogleCalendarEventForConnection:
    mocks.getGoogleCalendarEventForConnection,
}));
vi.mock("@/lib/planning/server", () => ({
  createCalendarBlockForProposalForAccessToken:
    mocks.createCalendarBlockForProposalForAccessToken,
  getCalendarBlockForProposalForAccessToken:
    mocks.getCalendarBlockForProposalForAccessToken,
  getTimeBlockProposalForAccessToken: mocks.getTimeBlockProposalForAccessToken,
  updateCalendarBlockGoogleEventForAccessToken:
    mocks.updateCalendarBlockGoogleEventForAccessToken,
  recordGoogleCalendarPlacementForAccessToken:
    mocks.recordGoogleCalendarPlacementForAccessToken,
}));
vi.mock("@/lib/supabase/server", () => ({
  requireSupabaseServerUser: mocks.requireSupabaseServerUser,
  requireSupabaseServiceRoleClient: mocks.requireSupabaseServiceRoleClient,
}));
vi.mock("./server", () => ({
  updateExternalWriteEventResultForAccessToken:
    mocks.updateExternalWriteEventResultForAccessToken,
}));

import { reconcilePendingGoogleCalendarInsertAuditsForAccessToken } from "./reconciliation";

const user = { id: "550e8400-e29b-41d4-a716-446655440001" };
const proposal = {
  id: "550e8400-e29b-41d4-a716-446655440501",
  user_id: user.id,
  area_id: "550e8400-e29b-41d4-a716-446655440101",
  task_id: null,
  proposed_start: "2026-05-10T16:00:00.000Z",
  proposed_end: "2026-05-10T17:00:00.000Z",
  rationale_json: {},
  conflict_flag: false,
  conflict_details_json: null,
  status: "accepted",
  created_at: "2026-05-10T15:00:00.000Z",
};
const connection = {
  id: "550e8400-e29b-41d4-a716-446655440801",
  calendar_id: "primary",
  connected_at: "2026-05-09T00:00:00.000Z",
  status: "connected",
};
const auditRow = {
  id: "550e8400-e29b-41d4-a716-446655440701",
  user_id: user.id,
  area_id: proposal.area_id,
  provider: "google_calendar",
  operation: "calendar.events.insert",
  target_type: "time_block_proposal",
  target_id: proposal.id,
  request_summary_json: {
    proposal_id: proposal.id,
    claim_connection_id: connection.id,
    claim_connected_at: "2026-05-09T00:00:00+00:00",
    calendar_id: connection.calendar_id,
    proposed_start: proposal.proposed_start,
    proposed_end: proposal.proposed_end,
  },
  result_summary_json: {},
  result_status: "pending",
  error_message: null,
  created_at: "2026-05-10T14:00:00.000Z",
};

function mockPendingRows(rows: unknown[]) {
  const order = vi.fn().mockResolvedValue({ data: rows, error: null });
  const lte = vi.fn().mockReturnValue({ order });
  const eq = vi.fn();
  eq.mockReturnValue({ eq, lte });
  const select = vi.fn().mockReturnValue({ eq });
  mocks.requireSupabaseServiceRoleClient.mockReturnValue({
    from: vi.fn().mockReturnValue({ select }),
  });
  return { lte, eq };
}

function liveEvent(proposalId: string, changes: Record<string, unknown> = {}) {
  const googleEventId = "lifeos" + proposalId.replace(/-/g, "");
  return {
    exists: true,
    status: "confirmed",
    googleEventId,
    lifeosProposalId: proposalId,
    eventSnapshot: {
      id: googleEventId,
      status: "confirmed",
      start: { dateTime: "2026-05-10T12:00:00-04:00" },
      end: { dateTime: "2026-05-10T13:00:00-04:00" },
      extendedProperties: { private: { lifeos_proposal_id: proposalId } },
      ...changes,
    },
  };
}

describe("external write reconciliation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireSupabaseServerUser.mockResolvedValue({ user });
    mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
      connection,
    });
    mocks.getTimeBlockProposalForAccessToken.mockResolvedValue(proposal);
    mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue(null);
    mocks.createCalendarBlockForProposalForAccessToken.mockResolvedValue({
      id: "550e8400-e29b-41d4-a716-446655440601",
    });
    mocks.recordGoogleCalendarPlacementForAccessToken.mockResolvedValue({
      block: { id: "550e8400-e29b-41d4-a716-446655440601" },
      proposal,
      task: null,
    });
  });

  it.each([
    { claim_connection_id: "another-connection" },
    { claim_connected_at: "2026-05-08T00:00:00Z" },
    { calendar_id: "another-calendar" },
    { claim_connection_id: null, claim_connected_at: null },
  ])(
    "leaves the insert pending if the original calendar cannot be verified (%o)",
    async (overrides) => {
      mockPendingRows([
        {
          ...auditRow,
          request_summary_json: {
            ...auditRow.request_summary_json,
            ...overrides,
          },
        },
      ]);
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue({
        exists: false,
        notFound: true,
      });
      const result =
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
          "supabase-access-token",
          { now: () => new Date("2026-05-10T16:00:00.000Z") },
        );
      expect(result).toEqual({
        checked: 1,
        failed: 0,
        leftPending: 1,
        succeeded: 0,
      });
      expect(mocks.getGoogleCalendarEventForConnection).toHaveBeenCalledTimes(
        1,
      );
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      name: "reconnected",
      claim: {
        ...auditRow.request_summary_json,
        claim_connected_at: "2026-05-08T00:00:00Z",
      },
    },
    { name: "legacy", claim: {} },
    { name: "legacy proposal", claim: { proposal_id: proposal.id } },
  ])(
    "recovers a verified event after a connection change ($name)",
    async ({ claim }) => {
      mockPendingRows([{ ...auditRow, request_summary_json: claim }]);
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue(
        liveEvent(proposal.id),
      );
      const result =
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
          "synthetic",
        );
      expect(result).toEqual({
        checked: 1,
        failed: 0,
        leftPending: 0,
        succeeded: 1,
      });
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).toHaveBeenCalledWith(
        "synthetic",
        proposal.id,
        "lifeos550e8400e29b41d4a716446655440501",
      );
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).toHaveBeenCalledWith(
        "synthetic",
        auditRow.id,
        expect.objectContaining({ resultStatus: "succeeded" }),
      );
    },
  );

  it.each([
    { exists: false, notFound: true },
    { exists: true, status: "cancelled", lifeosProposalId: proposal.id },
    { exists: true, status: "confirmed", lifeosProposalId: "another" },
    { exists: true, status: "confirmed", lifeosProposalId: null },
  ])(
    "cannot settle an unverified insert from an inconclusive read (%o)",
    async (remote) => {
      mockPendingRows([{ ...auditRow, request_summary_json: {} }]);
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue(remote);
      const result =
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
          "synthetic",
        );
      expect(mocks.getGoogleCalendarEventForConnection).toHaveBeenCalledTimes(
        1,
      );
      expect(result).toEqual({
        checked: 1,
        failed: 0,
        leftPending: 1,
        succeeded: 0,
      });
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).not.toHaveBeenCalled();
    },
  );

  it.each([
    { exists: true, status: "confirmed", lifeosProposalId: "another" },
    { exists: true, status: "confirmed", lifeosProposalId: null },
  ])(
    "keeps an ambiguous event pending even on the original connection (%o)",
    async (remote) => {
      mockPendingRows([auditRow]);
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue(remote);
      const result =
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
          "synthetic",
        );
      expect(result).toEqual({
        checked: 1,
        failed: 0,
        leftPending: 1,
        succeeded: 0,
      });
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).not.toHaveBeenCalled();
    },
  );

  it("resolves a crash-window pending insert as succeeded when the deterministic remote event exists", async () => {
    const { lte } = mockPendingRows([auditRow]);
    mocks.getGoogleCalendarEventForConnection.mockResolvedValue(
      liveEvent(proposal.id),
    );

    const result =
      await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
        "supabase-access-token",
        { now: () => new Date("2026-05-10T16:00:00.000Z") },
      );

    expect(lte).toHaveBeenCalledWith("created_at", "2026-05-10T15:00:00.000Z");
    expect(mocks.getGoogleCalendarEventForConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: "lifeos550e8400e29b41d4a716446655440501",
      }),
    );
    // Healed with the same one-transaction placement the route uses
    // (calendar hunt #1/#7), so the task is scheduled too.
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).toHaveBeenCalledWith(
      "supabase-access-token",
      proposal.id,
      "lifeos550e8400e29b41d4a716446655440501",
    );
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).toHaveBeenCalledWith(
      "supabase-access-token",
      auditRow.id,
      expect.objectContaining({ resultStatus: "succeeded" }),
    );
    expect(result).toEqual({
      checked: 1,
      failed: 0,
      leftPending: 0,
      succeeded: 1,
    });
  });

  it.each([
    { claim_connection_id: "550e8400-e29b-41d4-a716-446655440902" },
    { claim_connected_at: "2026-05-09T00:00:00.000001Z" },
    { calendar_id: "secondary" },
    { claim_connected_at: null },
    { claim_connection_id: null },
    { calendar_id: null },
  ])(
    "checks Google and keeps a mismatched claim pending on a miss for %j",
    async (change) => {
      mockPendingRows([
        {
          ...auditRow,
          request_summary_json: { ...auditRow.request_summary_json, ...change },
        },
      ]);
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue({
        exists: false,
      });
      expect(
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
          "synthetic-b",
        ),
      ).toEqual({ checked: 1, leftPending: 1, succeeded: 0, failed: 0 });
      expect(mocks.getGoogleCalendarEventForConnection).toHaveBeenCalledTimes(
        1,
      );
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).not.toHaveBeenCalled();
    },
  );

  it("heals only the matching account's interval and leaves the other account's moved event pending", async () => {
    const other = {
      ...proposal,
      id: "550e8400-e29b-41d4-a716-446655440502",
      user_id: "550e8400-e29b-41d4-a716-446655440002",
    };
    for (const [token, row] of [
      ["synthetic-a", proposal],
      ["synthetic-b", other],
    ] as const) {
      const { eq } = mockPendingRows([
        {
          ...auditRow,
          user_id: row.user_id,
          target_id: row.id,
          request_summary_json: {
            ...auditRow.request_summary_json,
            proposal_id: row.id,
          },
        },
      ]);
      mocks.requireSupabaseServerUser.mockResolvedValue({
        user: { id: row.user_id },
      });
      mocks.getTimeBlockProposalForAccessToken.mockImplementation(
        async (incoming, id) => {
          expect([incoming, id]).toEqual([token, row.id]);
          return row;
        },
      );
      mocks.getGoogleCalendarEventForConnection.mockImplementation(
        async ({ supabaseAccessToken }) => {
          expect(supabaseAccessToken).toBe(token);
          return liveEvent(
            row.id,
            row === other
              ? { end: { dateTime: "2026-05-10T13:30:00-04:00" } }
              : {},
          );
        },
      );
      const result =
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(token);
      expect(eq).toHaveBeenCalledWith("user_id", row.user_id);
      expect(result).toMatchObject({
        succeeded: row === other ? 0 : 1,
        leftPending: row === other ? 1 : 0,
        failed: 0,
      });
    }
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).toHaveBeenCalledTimes(1);
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["moved start", { start: { dateTime: "2026-05-10T16:05:00Z" } }],
    [
      "all-day event",
      { start: { date: "2026-05-10" }, end: { date: "2026-05-11" } },
    ],
    ["missing start", { start: null }],
    [
      "different proposal",
      { extendedProperties: { private: { lifeos_proposal_id: "other" } } },
    ],
    ["missing offset", { end: { dateTime: "2026-05-10T17:00:00" } }],
    [
      "submillisecond move",
      { end: { dateTime: "2026-05-10T17:00:00.000001Z" } },
    ],
  ] as const)("holds the pending audit for a %s", async (_name, changes) => {
    mockPendingRows([auditRow]);
    mocks.getGoogleCalendarEventForConnection.mockResolvedValue(
      liveEvent(proposal.id, changes),
    );
    expect(
      await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
        "synthetic-a",
      ),
    ).toMatchObject({ leftPending: 1, succeeded: 0, failed: 0 });
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).not.toHaveBeenCalled();
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).not.toHaveBeenCalled();
  });

  it.each([
    { proposal_id: proposal.id, proposed_start: proposal.proposed_start },
    { claim_connection_id: connection.id },
    { ...auditRow.request_summary_json, proposed_end: "2026-05-10T16:45:00Z" },
  ])(
    "keeps an unverified original interval pending even if the proposal now matches Google",
    async (summary) => {
      mockPendingRows([{ ...auditRow, request_summary_json: summary }]);
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue(
        liveEvent(proposal.id),
      );
      expect(
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
          "synthetic-a",
        ),
      ).toMatchObject({ leftPending: 1, succeeded: 0, failed: 0 });
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).not.toHaveBeenCalled();
    },
  );

  it("keeps a moved event pending even when the legacy audit has no claim", async () => {
    mockPendingRows([{ ...auditRow, request_summary_json: {} }]);
    mocks.getGoogleCalendarEventForConnection.mockResolvedValue(
      liveEvent(proposal.id, { end: { dateTime: "2026-05-10T18:00:00Z" } }),
    );
    expect(
      await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
        "synthetic",
      ),
    ).toEqual({ checked: 1, leftPending: 1, succeeded: 0, failed: 0 });
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).not.toHaveBeenCalled();
  });

  it("marks a missing remote event failed without creating a placement", async () => {
    mockPendingRows([auditRow]);
    mocks.getGoogleCalendarEventForConnection.mockResolvedValue({
      exists: false,
    });
    expect(
      await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
        "synthetic-a",
      ),
    ).toMatchObject({ failed: 1, leftPending: 0, succeeded: 0 });
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).not.toHaveBeenCalled();
  });

  // Calendar hunt #7: a cancelled Google event is not an event that exists.
  it.each([
    { exists: true, status: "cancelled" },
    { exists: false, notFound: false },
    { exists: false, notFound: true },
  ])(
    "treats confirmed removal on the original connection as a failed insert (%o)",
    async (remote) => {
      mockPendingRows([auditRow]);
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue(remote);

      const result =
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
          "supabase-access-token",
          { now: () => new Date("2026-05-10T16:00:00.000Z") },
        );

      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).toHaveBeenCalledWith(
        "supabase-access-token",
        auditRow.id,
        expect.objectContaining({
          resultStatus: "failed",
          resultSummary: {
            google_event_id_stored: false,
            provider_event_id_present: false,
            reconciled: true,
          },
        }),
      );
      expect(result.succeeded).toBe(0);
      expect(result.failed).toBe(1);
    },
  );

  it("leaves stale pending rows pending when Google is unreachable", async () => {
    mockPendingRows([auditRow]);
    mocks.getGoogleCalendarEventForConnection.mockRejectedValue(
      new Error("Google Calendar event read failed."),
    );

    const result =
      await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
        "supabase-access-token",
        { now: () => new Date("2026-05-10T16:00:00.000Z") },
      );

    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).not.toHaveBeenCalled();
    expect(result.leftPending).toBe(1);
  });
});
