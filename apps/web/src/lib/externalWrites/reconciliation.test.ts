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
  credential_verified_at: "2026-05-09T00:00:00.000Z",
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

function mockPendingRows(rows: Record<string, unknown>[]) {
  let selected = rows;
  const lte = vi.fn((column: string, value: string) => ({
    order: async () => ({
      data: selected.filter(
        (row) => Date.parse(String(row[column])) <= Date.parse(value),
      ),
      error: null,
    }),
  }));
  const eq = vi.fn();
  eq.mockImplementation((column: string, value: string) => {
    selected = selected.filter((row) => row[column] === value);
    return { eq, lte };
  });
  const select = vi.fn(() => {
    selected = rows;
    return { eq };
  });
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
    vi.resetAllMocks();
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse("2026-05-10T16:00:00Z"));
    mocks.requireSupabaseServerUser.mockResolvedValue({ user });
    mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
      connection,
    });
    mocks.getTimeBlockProposalForAccessToken.mockResolvedValue(proposal);
    mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue(null);
    mocks.updateExternalWriteEventResultForAccessToken.mockImplementation(
      async (_token, _id, result) => ({ result_status: result.resultStatus }),
    );
    mocks.createCalendarBlockForProposalForAccessToken.mockResolvedValue({
      id: "550e8400-e29b-41d4-a716-446655440601",
    });
    mocks.recordGoogleCalendarPlacementForAccessToken.mockResolvedValue({
      block: { id: "550e8400-e29b-41d4-a716-446655440601" },
      proposal,
      task: null,
    });
    return () => {
      clock.mockRestore();
    };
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
    ["one-second move", { end: { dateTime: "2026-05-10T17:00:01Z" } }],
    ["one-minute move", { start: { dateTime: "2026-05-10T16:01:00Z" } }],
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

  it.each(["rejected", "superseded"])(
    "records a verified late event without placing a %s proposal",
    async (status) => {
      mockPendingRows([auditRow]);
      mocks.getTimeBlockProposalForAccessToken.mockResolvedValue({
        ...proposal,
        status,
      });
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue(
        liveEvent(proposal.id),
      );
      const reconcile =
        reconcilePendingGoogleCalendarInsertAuditsForAccessToken;
      expect(await reconcile("synthetic")).toEqual({
        checked: 1,
        failed: 0,
        leftPending: 0,
        succeeded: 1,
      });
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).toHaveBeenCalledExactlyOnceWith(
        "synthetic",
        auditRow.id,
        expect.objectContaining({
          resultStatus: "succeeded",
          resultSummary: {
            follow_up: "proposal_closed",
            google_event_id_stored: false,
            provider_event_id_present: true,
            reconciled: true,
          },
        }),
      );
    },
  );

  it("rechecks a shared sender without replaying a retry's completed placement", async () => {
    mockPendingRows([auditRow]);
    const remote = liveEvent(proposal.id);
    mocks.getGoogleCalendarEventForConnection.mockResolvedValue(remote);
    const blockId = "550e8400-e29b-41d4-a716-446655440601";
    mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue({
      id: blockId,
      user_id: user.id,
      area_id: proposal.area_id,
      proposal_id: proposal.id,
      task_id: proposal.task_id,
      google_event_id: remote.googleEventId,
      start_at: proposal.proposed_start,
      end_at: proposal.proposed_end,
      status: "completed",
    });
    mocks.updateExternalWriteEventResultForAccessToken.mockResolvedValueOnce({
      result_status: "pending",
    });
    const poll = () =>
      reconcilePendingGoogleCalendarInsertAuditsForAccessToken("synthetic", {
        now: () => new Date("2026-05-11T16:00:00Z"),
      });
    expect(await poll()).toEqual({
      checked: 1,
      failed: 0,
      leftPending: 1,
      succeeded: 0,
    });
    const [, , saved] =
      mocks.updateExternalWriteEventResultForAccessToken.mock.calls[0]!;
    expect(saved.resultSummary).toMatchObject({
      calendar_block_id: blockId,
      reconciled: true,
      google_event_id_stored: true,
    });
    mockPendingRows([
      { ...auditRow, result_summary_json: saved.resultSummary },
    ]);
    expect(await poll()).toEqual({
      checked: 1,
      failed: 0,
      leftPending: 0,
      succeeded: 1,
    });
    expect(mocks.getGoogleCalendarEventForConnection).toHaveBeenCalledTimes(2);
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).not.toHaveBeenCalled();
  });

  it.each([
    { status: "cancelled" },
    { google_event_id: "another-event" },
    { status: "completed", google_event_id: "another-event" },
    { start_at: "2026-05-10T16:00:00.000001Z" },
  ])("does not relink a conflicting placement (%o)", async (change) => {
    mockPendingRows([auditRow]);
    const remote = liveEvent(proposal.id);
    mocks.getGoogleCalendarEventForConnection.mockResolvedValue(remote);
    mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue({
      id: "550e8400-e29b-41d4-a716-446655440601",
      user_id: user.id,
      area_id: proposal.area_id,
      proposal_id: proposal.id,
      task_id: proposal.task_id,
      google_event_id: remote.googleEventId,
      start_at: proposal.proposed_start,
      end_at: proposal.proposed_end,
      status: "scheduled",
      ...change,
    });
    expect(
      await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
        "synthetic",
        { now: () => new Date("2026-05-11T16:00:00Z") },
      ),
    ).toEqual({ checked: 1, failed: 0, leftPending: 1, succeeded: 0 });
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).not.toHaveBeenCalled();
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).not.toHaveBeenCalled();
  });

  it.each(["completed", "cancelled", "missed", "task closed"])(
    "records a verified event once its local time is %s, without linking it",
    async (kind) => {
      mockPendingRows([auditRow]);
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue(
        liveEvent(proposal.id),
      );
      const closed = kind !== "task closed";
      mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue({
        id: "550e8400-e29b-41d4-a716-446655440601",
        user_id: user.id,
        area_id: proposal.area_id,
        proposal_id: proposal.id,
        task_id: proposal.task_id,
        google_event_id: null,
        start_at: proposal.proposed_start,
        end_at: proposal.proposed_end,
        status: closed ? kind : "scheduled",
      });
      mocks.recordGoogleCalendarPlacementForAccessToken.mockRejectedValue(
        Object.assign(new Error("Calendar placement closed."), {
          code: "PCA01",
        }),
      );
      expect(
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
          "synthetic",
        ),
      ).toEqual({ checked: 1, failed: 0, leftPending: 0, succeeded: 1 });
      // An older database would reopen a closed block, so do not even ask.
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).toHaveBeenCalledTimes(closed ? 0 : 1);
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).toHaveBeenCalledExactlyOnceWith("synthetic", auditRow.id, {
        errorMessage: null,
        resultStatus: "succeeded",
        resultSummary: {
          follow_up: "proposal_closed",
          google_event_id_stored: false,
          provider_event_id_present: true,
          reconciled: true,
        },
      });
    },
  );

  it("keeps the claim pending when the account save fails for another reason", async () => {
    mockPendingRows([auditRow]);
    mocks.getGoogleCalendarEventForConnection.mockResolvedValue(
      liveEvent(proposal.id),
    );
    mocks.recordGoogleCalendarPlacementForAccessToken.mockRejectedValue(
      new Error("This task already has a Google Calendar event."),
    );
    expect(
      await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
        "synthetic",
      ),
    ).toEqual({ checked: 1, failed: 0, leftPending: 1, succeeded: 0 });
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).not.toHaveBeenCalled();
  });

  it("skips young claims, polls at one hour and heals a late insert after two retryable misses", async () => {
    const { lte } = mockPendingRows([
      auditRow,
      { ...auditRow, result_status: "failed" },
      { ...auditRow, user_id: "550e8400-e29b-41d4-a716-446655440002" },
      { ...auditRow, created_at: "2026-05-10T14:10:00Z" },
    ]);
    mocks.getGoogleCalendarEventForConnection
      .mockResolvedValueOnce({ exists: false, notFound: true })
      .mockResolvedValueOnce({ exists: false })
      .mockResolvedValueOnce(liveEvent(proposal.id));
    const poll = (time: string) =>
      reconcilePendingGoogleCalendarInsertAuditsForAccessToken("synthetic", {
        now: () => new Date(time),
      });

    expect(await poll("2026-05-10T14:59:59.999Z")).toEqual({
      checked: 0,
      leftPending: 0,
      failed: 0,
      succeeded: 0,
    });
    expect(mocks.getGoogleCalendarEventForConnection).not.toHaveBeenCalled();
    for (const time of ["2026-05-10T15:00:30Z", "2026-05-10T15:00:00Z"]) {
      expect(await poll(time)).toEqual({
        checked: 1,
        leftPending: 1,
        failed: 0,
        succeeded: 0,
      });
    }
    expect(lte).toHaveBeenLastCalledWith("created_at", auditRow.created_at);
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).not.toHaveBeenCalled();
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).not.toHaveBeenCalled();

    expect(await poll("2026-05-10T15:01:00Z")).toEqual({
      checked: 1,
      leftPending: 0,
      failed: 0,
      succeeded: 1,
    });
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).toHaveBeenCalledTimes(1);
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).toHaveBeenCalledWith(
      "synthetic",
      auditRow.id,
      expect.objectContaining({ resultStatus: "succeeded" }),
    );
  });

  it.each([
    { exists: false },
    { exists: true, status: "cancelled" },
    { exists: true, status: "cancelled", googleEventId: "unrelated" },
    { exists: false, notFound: true },
  ])(
    "keeps a retryable approval pending without a matching cancellation (%o)",
    async (remote) => {
      mockPendingRows([auditRow]);
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue(remote);

      const result =
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
          "supabase-access-token",
          { now: () => new Date("2026-05-10T15:59:59.999Z") },
        );

      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).not.toHaveBeenCalled();
      expect(result).toEqual({
        checked: 1,
        failed: 0,
        leftPending: 1,
        succeeded: 0,
      });
    },
  );

  it.each([
    ["superseded", "not_retryable"],
    ["rejected", "not_retryable"],
    ["at the start", "not_retryable"],
    ["past", "not_retryable"],
    ["linked", "not_retryable"],
    ["unplanned", "not_retryable"],
    ["cancelled", "cancelled"],
    ["410", "cancelled"],
  ])(
    "makes a %s attempt checkable without claiming a refusal",
    async (kind, reason) => {
      mockPendingRows([auditRow]);
      if (kind === "superseded" || kind === "rejected") {
        mocks.getTimeBlockProposalForAccessToken.mockResolvedValue({
          ...proposal,
          status: kind,
        });
      }
      const googleEventId = liveEvent(proposal.id).googleEventId;
      if (kind === "linked") {
        mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue({
          google_event_id: googleEventId,
        });
      }
      if (kind === "unplanned") {
        mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue({
          status: "cancelled",
          google_event_id: null,
        });
      }
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue(
        kind === "cancelled"
          ? { exists: true, status: "cancelled", googleEventId }
          : { exists: false, notFound: kind !== "410", googleEventId },
      );
      const at =
        kind === "at the start"
          ? proposal.proposed_start
          : kind === "past"
            ? proposal.proposed_end
            : "2026-05-10T15:01:00Z";
      expect(
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
          "synthetic",
          { now: () => new Date(at) },
        ),
      ).toEqual({ checked: 1, failed: 1, leftPending: 0, succeeded: 0 });
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).toHaveBeenCalledExactlyOnceWith(
        "synthetic",
        auditRow.id,
        expect.objectContaining({
          resultStatus: "failed",
          resultSummary: {
            provider_event_id_present: false,
            reconciled: true,
            release_reason: reason,
          },
        }),
      );
    },
  );

  it.each(["absent", "still live", "read failed", "reconnected"])(
    "checks a deleted proposal against the audited calendar (%s)",
    async (kind) => {
      mockPendingRows([
        {
          ...auditRow,
          request_summary_json: {
            ...auditRow.request_summary_json,
            claim_task_id: "550e8400-e29b-41d4-a716-446655440301",
          },
        },
      ]);
      if (kind === "read failed") {
        mocks.getTimeBlockProposalForAccessToken.mockRejectedValue(
          new Error("Account read failed"),
        );
      } else {
        mocks.getTimeBlockProposalForAccessToken.mockResolvedValue(null);
      }
      if (kind === "reconnected") {
        mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue(
          {
            connection: { ...connection, id: "replacement" },
          },
        );
      }
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue(
        kind === "still live"
          ? liveEvent(proposal.id)
          : { exists: false, notFound: true },
      );
      const result =
        await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
          "synthetic",
        );
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
      if (kind === "absent") {
        expect(result).toEqual({
          checked: 1,
          failed: 1,
          leftPending: 0,
          succeeded: 0,
        });
        expect(
          mocks.updateExternalWriteEventResultForAccessToken,
        ).toHaveBeenCalledExactlyOnceWith(
          "synthetic",
          auditRow.id,
          expect.objectContaining({
            resultStatus: "failed",
            resultSummary: {
              provider_event_id_present: false,
              reconciled: true,
              release_reason: "not_retryable",
            },
          }),
        );
      } else {
        expect(result).toEqual({
          checked: 1,
          failed: 0,
          leftPending: 1,
          succeeded: 0,
        });
        expect(
          mocks.updateExternalWriteEventResultForAccessToken,
        ).not.toHaveBeenCalled();
      }
    },
  );

  it("shares one Google read per poll but checks the origin of every attempt", async () => {
    mockPendingRows([
      auditRow,
      {
        ...auditRow,
        id: "550e8400-e29b-41d4-a716-446655440702",
        request_summary_json: {
          ...auditRow.request_summary_json,
          calendar_id: "other",
        },
      },
    ]);
    mocks.getGoogleCalendarEventForConnection.mockResolvedValue({
      exists: false,
      notFound: true,
    });
    const reconcile = reconcilePendingGoogleCalendarInsertAuditsForAccessToken;
    expect(await reconcile("synthetic")).toEqual({
      checked: 2,
      failed: 1,
      leftPending: 1,
      succeeded: 0,
    });
    expect(mocks.getGoogleCalendarEventForConnection).toHaveBeenCalledTimes(1);
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).toHaveBeenCalledExactlyOnceWith(
      "synthetic",
      auditRow.id,
      expect.objectContaining({ resultStatus: "failed" }),
    );
  });

  it("counts a release refused by the database clock as pending", async () => {
    mockPendingRows([auditRow]);
    mocks.getGoogleCalendarEventForConnection.mockResolvedValue({
      exists: false,
      notFound: true,
    });
    mocks.updateExternalWriteEventResultForAccessToken.mockResolvedValueOnce({
      result_status: "pending",
    });
    const reconcile = reconcilePendingGoogleCalendarInsertAuditsForAccessToken;
    expect(
      await reconcile("synthetic", {
        now: () => new Date("2026-05-11T14:00:00Z"),
      }),
    ).toEqual({ checked: 1, failed: 0, leftPending: 1, succeeded: 0 });
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).toHaveBeenCalledTimes(1);
  });

  it.each([null, "2026-05-09T00:00:00.000001Z"])(
    "does not release a cancellation with unverified credentials (%s)",
    async (verifiedAt) => {
      mockPendingRows([auditRow]);
      mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
        connection: { ...connection, credential_verified_at: verifiedAt },
      });
      mocks.getGoogleCalendarEventForConnection.mockResolvedValue({
        exists: true,
        status: "cancelled",
        googleEventId: liveEvent(proposal.id).googleEventId,
      });
      const reconcile =
        reconcilePendingGoogleCalendarInsertAuditsForAccessToken;
      expect(await reconcile("synthetic")).toEqual({
        checked: 1,
        failed: 0,
        leftPending: 1,
        succeeded: 0,
      });
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).not.toHaveBeenCalled();
    },
  );

  it("keeps the claim when the connection has expired", async () => {
    mockPendingRows([auditRow]);
    mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
      connection: { ...connection, status: "error" },
    });
    expect(
      await reconcilePendingGoogleCalendarInsertAuditsForAccessToken(
        "synthetic",
        { now: () => new Date("2026-05-10T16:00:00Z") },
      ),
    ).toEqual({ checked: 1, failed: 0, leftPending: 1, succeeded: 0 });
    expect(mocks.getGoogleCalendarEventForConnection).not.toHaveBeenCalled();
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).not.toHaveBeenCalled();
  });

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
