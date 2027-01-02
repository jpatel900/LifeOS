import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireSupabaseServerUser: vi.fn(),
  requireSupabaseServiceRoleClient: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  requireSupabaseServerUser: mocks.requireSupabaseServerUser,
  requireSupabaseServiceRoleClient: mocks.requireSupabaseServiceRoleClient,
}));

import {
  claimGoogleCalendarApprovalForAccessToken,
  createPendingExternalWriteEventForAccessToken,
  updateExternalWriteEventResultForAccessToken,
} from "./server";

const user = { id: "550e8400-e29b-41d4-a716-446655440001" };
const auditRow = {
  id: "550e8400-e29b-41d4-a716-446655440701",
  user_id: user.id,
  area_id: null,
  provider: "google_calendar",
  operation: "calendar.events.insert",
  target_type: "time_block_proposal",
  target_id: "550e8400-e29b-41d4-a716-446655440501",
  request_summary_json: { proposal_id: "550e8400-e29b-41d4-a716-446655440501" },
  result_summary_json: {},
  result_status: "pending",
  error_message: null,
  created_at: "2026-05-09T00:00:00.000Z",
};

function makeUpdate(status: "failed" | "succeeded") {
  const single = vi.fn().mockResolvedValue({
    data: {
      ...auditRow,
      result_status: status,
      created_at: "2026-05-09T00:20:00.000Z",
    },
    error: null,
  });
  const select = vi.fn().mockReturnValue({ single });
  const eq = vi.fn();
  const chain = { eq, select };
  eq.mockReturnValue(chain);
  return { eq, update: vi.fn().mockReturnValue(chain) };
}

function makeIncidentEq() {
  const eq = vi.fn();
  const chain = { eq };
  eq.mockReturnValue(chain);
  return eq;
}

describe("external write audit helpers", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireSupabaseServerUser.mockResolvedValue({ user });
  });

  const approval = {
    userId: user.id,
    proposalId: "550e8400-e29b-41d4-a716-446655440501",
    taskId: "550e8400-e29b-41d4-a716-446655440301",
    proposedStart: "2026-05-10T16:00:00.000Z",
    proposedEnd: "2026-05-10T17:00:00.000Z",
    connectionId: "550e8400-e29b-41d4-a716-446655440901",
    connectedAt: "2026-05-09T00:00:00.000Z",
    calendarId: "primary",
    requestSummary: { timezone: "America/Toronto" },
  };

  it("reserves approval and its pending audit in one service-only RPC", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: auditRow, error: null });
    mocks.requireSupabaseServiceRoleClient.mockReturnValue({ rpc });
    expect(
      await claimGoogleCalendarApprovalForAccessToken("token", approval),
    ).toEqual(auditRow);
    expect(rpc).toHaveBeenCalledWith("claim_google_calendar_approval", {
      p_user_id: user.id,
      p_proposal_id: approval.proposalId,
      p_task_id: approval.taskId,
      p_start: approval.proposedStart,
      p_end: approval.proposedEnd,
      p_connection_id: approval.connectionId,
      p_connected_at: approval.connectedAt,
      p_calendar_id: "primary",
      p_request_summary: approval.requestSummary,
    });
  });

  it("rejects a forged owner before obtaining the privileged client", async () => {
    await expect(
      claimGoogleCalendarApprovalForAccessToken("token", {
        ...approval,
        userId: "550e8400-e29b-41d4-a716-446655440002",
      }),
    ).rejects.toThrow("user mismatch");
    expect(mocks.requireSupabaseServiceRoleClient).not.toHaveBeenCalled();
  });

  it("propagates a typed conflict without leaking database copy", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { code: "PCA01", message: "private database detail" },
    });
    mocks.requireSupabaseServiceRoleClient.mockReturnValue({ rpc });
    await expect(
      claimGoogleCalendarApprovalForAccessToken("token", approval),
    ).rejects.toMatchObject({
      code: "CALENDAR_APPROVAL_CONFLICT",
      message: "Calendar approval conflict.",
    });
  });

  it("preserves exact attempt identity and origin in provider absence evidence", async () => {
    const attempt = {
      auditId: "550e8400-e29b-41d4-a716-446655440711",
      proposalId: "550e8400-e29b-41d4-a716-446655440511",
      connectionId: approval.connectionId,
      connectedAt: approval.connectedAt,
      calendarId: "primary",
    };
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        data: null,
        error: {
          code: "PCA01",
          details: `checkable-v2:${JSON.stringify([attempt])}`,
        },
      })
      .mockResolvedValueOnce({ data: auditRow, error: null });
    mocks.requireSupabaseServiceRoleClient.mockReturnValue({ rpc });
    await expect(
      claimGoogleCalendarApprovalForAccessToken("token", approval),
    ).rejects.toMatchObject({ checkableAttempts: [attempt] });
    await claimGoogleCalendarApprovalForAccessToken("token", {
      ...approval,
      absentAttemptIds: [attempt.auditId],
    });
    expect(rpc).toHaveBeenLastCalledWith(
      "claim_google_calendar_approval",
      expect.objectContaining({ p_absent_attempt_ids: [attempt.auditId] }),
    );
  });

  it.each([
    "checkable-v2:not-json",
    "checkable-v2:[]",
    'checkable-v2:[{"auditId":"invalid"}]',
    "checkable:550e8400-e29b-41d4-a716-446655440511",
  ])("refuses incomplete or legacy absence evidence: %s", async (details) => {
    mocks.requireSupabaseServiceRoleClient.mockReturnValue({
      rpc: vi
        .fn()
        .mockResolvedValue({ data: null, error: { code: "PCA01", details } }),
    });
    await expect(
      claimGoogleCalendarApprovalForAccessToken("token", approval),
    ).rejects.toMatchObject({ checkableAttempts: [] });
  });

  // Review round 3: the conflict names finished sibling attempts the route
  // may check against Google, and a vouched retry passes them back.
  it("exposes every checkable attempt and forwards exact vouched absences", async () => {
    const first = "550e8400-e29b-41d4-a716-446655440511";
    const second = "550e8400-e29b-41d4-a716-446655440512";
    const attempts = [first, second].map((auditId) => ({
      auditId,
      proposalId: approval.proposalId,
      connectionId: approval.connectionId,
      connectedAt: approval.connectedAt,
      calendarId: approval.calendarId,
    }));
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        data: null,
        error: {
          code: "PCA01",
          message: "Calendar approval conflict",
          details: `checkable-v2:${JSON.stringify(attempts)}`,
        },
      })
      .mockResolvedValueOnce({ data: auditRow, error: null });
    mocks.requireSupabaseServiceRoleClient.mockReturnValue({ rpc });
    await expect(
      claimGoogleCalendarApprovalForAccessToken("token", approval),
    ).rejects.toMatchObject({
      code: "CALENDAR_APPROVAL_CONFLICT",
      checkableAttempts: attempts,
    });
    await claimGoogleCalendarApprovalForAccessToken("token", {
      ...approval,
      absentAttemptIds: [first, second],
    });
    expect(rpc).toHaveBeenLastCalledWith(
      "claim_google_calendar_approval",
      expect.objectContaining({ p_absent_attempt_ids: [first, second] }),
    );
  });

  it("does not expose checkable ids for a conflict without them", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { code: "PCA01", message: "Calendar approval conflict" },
    });
    mocks.requireSupabaseServiceRoleClient.mockReturnValue({ rpc });
    await expect(
      claimGoogleCalendarApprovalForAccessToken("token", approval),
    ).rejects.toMatchObject({ checkableAttempts: [] });
  });

  describe("when a conflict names nothing to check", () => {
    const sibling = "550e8400-e29b-41d4-a716-446655440502";
    const origin = {
      claim_task_id: approval.taskId,
      claim_connection_id: approval.connectionId,
      claim_connected_at: "2026-05-09T00:00:00+00:00",
      calendar_id: "primary",
    };
    const replaced = { ...origin, claim_connected_at: "2026-05-01T00:00:00Z" };
    const attempt = (changes: Record<string, unknown> = {}) => ({
      ...auditRow,
      target_id: sibling,
      request_summary_json: replaced,
      ...changes,
    });
    const block = (status: string) => ({
      user_id: user.id,
      task_id: approval.taskId,
      google_event_id: "lifeos" + sibling.replace(/-/g, ""),
      status,
    });

    async function heldAfter(tables: {
      external_write_events: unknown;
      calendar_blocks?: Record<string, unknown>[];
    }) {
      const rows: Record<string, unknown> = {
        time_block_proposals: [
          { id: sibling, user_id: user.id, task_id: approval.taskId },
        ],
        calendar_blocks: [],
        ...tables,
      };
      const from = (table: string) => {
        let selected = rows[table] as Record<string, unknown>[];
        const query = {
          select: () => query,
          order: () => query,
          eq: (column: string, value: string) => {
            selected = selected.filter((row) => row[column] === value);
            return query;
          },
          then: (done: (answer: unknown) => unknown) =>
            Promise.resolve({ data: selected, error: null }).then(done),
        };
        return query;
      };
      mocks.requireSupabaseServiceRoleClient.mockReturnValue({
        from,
        rpc: vi
          .fn()
          .mockResolvedValue({ data: null, error: { code: "PCA01" } }),
      });
      const error = await claimGoogleCalendarApprovalForAccessToken(
        "token",
        approval,
      ).catch((reason) => reason);
      expect(error.code).toBe("CALENDAR_APPROVAL_CONFLICT");
      return error.heldByEarlierConnection;
    }

    it.each([
      ["a lost reply for another time", attempt()],
      ["a lost reply for the same time", { target_id: approval.proposalId }],
      [
        "an event that was confirmed",
        {
          result_status: "succeeded",
          result_summary_json: { provider_event_id_present: true },
        },
      ],
      [
        "another calendar",
        { request_summary_json: { ...origin, calendar_id: "other" } },
      ],
      [
        "another connection row",
        { request_summary_json: { ...origin, claim_connection_id: "other" } },
      ],
      ["a draft that was deleted", { target_id: auditRow.id }],
      ["an attempt without a recorded origin", { request_summary_json: {} }],
    ])("sees that reconnecting locked the task: %s", async (_name, changes) => {
      const row = attempt(changes);
      expect(await heldAfter({ external_write_events: [row] })).toBe(
        row.result_status === "succeeded" ? "finished" : "pending",
      );
    });

    // The poller can still settle a pending attempt. It cannot release a
    // finished one, so that answer wins when a task has both.
    it.each([
      ["another time", {}],
      ["the same time", { target_id: approval.proposalId }],
    ])(
      "calls the task locked for good if one of two attempts finished: %s",
      async (_name, changes) => {
        const finished = attempt({ ...changes, result_status: "succeeded" });
        const pending = attempt({ target_id: auditRow.id });
        for (const attempts of [
          [finished, pending],
          [pending, finished],
        ]) {
          expect(await heldAfter({ external_write_events: attempts })).toBe(
            "finished",
          );
        }
      },
    );

    it("does not call it locked for good if the finished event is over", async () => {
      expect(
        await heldAfter({
          external_write_events: [
            attempt({ result_status: "succeeded" }),
            attempt({ target_id: approval.proposalId }),
          ],
          calendar_blocks: [block("completed")],
        }),
      ).toBe("pending");
    });

    it.each([
      ["no attempt at all", []],
      ["the current connection", [attempt({ request_summary_json: origin })]],
      [
        "a real refusal",
        [
          attempt({
            result_status: "failed",
            result_summary_json: { provider_event_created: false },
          }),
        ],
      ],
      [
        "another task",
        [
          attempt({
            request_summary_json: { ...replaced, claim_task_id: "other" },
          }),
        ],
      ],
      [
        "another account",
        [attempt({ user_id: "550e8400-e29b-41d4-a716-446655440002" })],
      ],
    ])("does not blame a reconnect for %s", async (_name, attempts) => {
      expect(await heldAfter({ external_write_events: attempts })).toBe(false);
    });

    it.each([
      ["completed", false],
      ["missed", false],
      ["scheduled", "finished"],
      ["cancelled", "finished"],
    ])(
      "follows the claim for a linked block that is %s",
      async (status, held) => {
        const confirmed = attempt({ result_status: "succeeded" });
        expect(
          await heldAfter({
            external_write_events: [confirmed],
            calendar_blocks: [block(status)],
          }),
        ).toBe(held);
      },
    );

    it("does not guess when the earlier attempts cannot be read", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await heldAfter({ external_write_events: null })).toBeNull();
      expect(log).toHaveBeenCalledTimes(1);
      log.mockRestore();
    });
  });

  it.each([
    { data: null, error: { message: "database unavailable" } },
    { data: null, error: null },
    { data: {}, error: null },
  ])(
    "fails closed on a failed or malformed claim response: %j",
    async (result) => {
      mocks.requireSupabaseServiceRoleClient.mockReturnValue({
        rpc: vi.fn().mockResolvedValue(result),
      });
      await expect(
        claimGoogleCalendarApprovalForAccessToken("token", approval),
      ).rejects.toThrow();
    },
  );

  it("creates audit rows through the service-role client after matching the authenticated user", async () => {
    const single = vi.fn().mockResolvedValue({ data: auditRow, error: null });
    const select = vi.fn().mockReturnValue({ single });
    const insert = vi.fn().mockReturnValue({ select });
    const serviceClient = {
      from: vi.fn().mockReturnValue({ insert }),
    };
    mocks.requireSupabaseServiceRoleClient.mockReturnValue(serviceClient);

    const result = await createPendingExternalWriteEventForAccessToken(
      "supabase-access-token",
      {
        areaId: null,
        operation: "calendar.events.insert",
        requestSummary: {
          proposal_id: "550e8400-e29b-41d4-a716-446655440501",
        },
        targetId: "550e8400-e29b-41d4-a716-446655440501",
        targetType: "time_block_proposal",
        userId: user.id,
      },
    );

    expect(result.id).toBe(auditRow.id);
    expect(mocks.requireSupabaseServiceRoleClient).toHaveBeenCalled();
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: user.id,
        result_status: "pending",
      }),
    );
  });

  it("updates only the authenticated user's audit row through the service-role client", async () => {
    const { eq, update } = makeUpdate("failed");
    const incidentEq = makeIncidentEq();
    const incidentUpdate = vi.fn().mockReturnValue({ eq: incidentEq });
    const historyOrder = vi.fn().mockResolvedValue({ data: [], error: null });
    const historyGte = vi.fn().mockReturnValue({ order: historyOrder });
    const historyEq = vi.fn();
    historyEq.mockReturnValue({ eq: historyEq, gte: historyGte });
    const historySelect = vi.fn().mockReturnValue({ eq: historyEq });
    const serviceClient = {
      from: vi.fn((table: string) => {
        if (table === "health_incidents") {
          return {
            insert: vi.fn().mockResolvedValue({ error: null }),
            update: incidentUpdate,
          };
        }
        return { select: historySelect, update };
      }),
    };
    mocks.requireSupabaseServiceRoleClient.mockReturnValue(serviceClient);

    await updateExternalWriteEventResultForAccessToken(
      "supabase-access-token",
      auditRow.id,
      {
        errorMessage: "Google Calendar event insert failed.",
        resultStatus: "failed",
        resultSummary: {
          google_event_id_stored: false,
          provider_event_created: false,
        },
      },
    );

    expect(eq).toHaveBeenCalledWith("id", auditRow.id);
    expect(eq).toHaveBeenCalledWith("user_id", user.id);
    expect(eq).toHaveBeenCalledWith("result_status", "pending");
  });

  it("counts three lost replies while keeping the claims pending, excluding in-flight writes", async () => {
    const lost = {
      ...auditRow,
      result_summary_json: { provider_reply_uncertain: true },
    };
    const insert = vi.fn().mockResolvedValue({ error: null });
    const history = vi
      .fn()
      .mockResolvedValueOnce({ data: [lost, auditRow, lost], error: null })
      .mockResolvedValueOnce({ data: [lost, lost, lost], error: null });
    const events = {
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: lost, error: null }),
      gte: vi.fn().mockReturnThis(),
      order: history,
    };
    mocks.requireSupabaseServiceRoleClient.mockReturnValue({
      from: (table: string) =>
        table === "health_incidents" ? { insert } : events,
    });
    const recordTimeout = () =>
      updateExternalWriteEventResultForAccessToken("token", auditRow.id, {
        resultStatus: "pending",
        errorMessage: "Google Calendar did not confirm the write.",
        resultSummary: lost.result_summary_json,
      });
    await recordTimeout();
    expect(insert).not.toHaveBeenCalled();
    expect((await recordTimeout()).result_status).toBe("pending");
    expect(events.eq).toHaveBeenCalledWith("result_status", "pending");
    expect(events.gte).toHaveBeenCalledWith(
      "created_at",
      "2026-05-08T23:30:00.000Z",
    );
    expect(insert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        status: "open",
        user_id: user.id,
        details_json: expect.objectContaining({ consecutive_failure_count: 3 }),
      }),
    );
  });

  const look = {
    result_status: "failed",
    result_summary_json: {
      no_write_needed: true,
      provider_event_created: false,
    },
  };
  const failure = { result_status: "failed", result_summary_json: {} };
  it.each([
    ["three looks", look, [look, look, look], 0],
    ["a failure after two looks", failure, [failure, look, look], 0],
    ["a look after three failures", look, [look, failure, failure, failure], 0],
    [
      "three failures with a look in between",
      failure,
      [failure, look, failure, failure],
      1,
    ],
  ])(
    "counts only attempts that needed a write as failures: %s",
    async (_name, latest, history, incidents) => {
      const insert = vi.fn().mockResolvedValue({ error: null });
      const order = vi.fn().mockResolvedValue({ data: history, error: null });
      const chain = { eq: vi.fn(), gte: vi.fn().mockReturnValue({ order }) };
      chain.eq.mockReturnValue(chain);
      const single = vi
        .fn()
        .mockResolvedValue({ data: { ...auditRow, ...latest }, error: null });
      const row = { eq: vi.fn(), select: vi.fn().mockReturnValue({ single }) };
      row.eq.mockReturnValue(row);
      mocks.requireSupabaseServiceRoleClient.mockReturnValue({
        from: (table: string) =>
          table === "health_incidents"
            ? { insert }
            : {
                select: vi.fn().mockReturnValue(chain),
                update: vi.fn().mockReturnValue(row),
              },
      });
      await updateExternalWriteEventResultForAccessToken(
        "supabase-access-token",
        auditRow.id,
        {
          errorMessage: "Synthetic",
          resultStatus: "failed",
          resultSummary: latest.result_summary_json,
        },
      );
      expect(insert).toHaveBeenCalledTimes(incidents);
    },
  );

  it("opens incidents only after three consecutive failures and closes them on success", async () => {
    const insertIncident = vi.fn().mockResolvedValue({ error: null });
    const incidentEq = makeIncidentEq();
    const incidentUpdate = vi.fn().mockReturnValue({ eq: incidentEq });
    const historyOrder = vi
      .fn()
      .mockResolvedValueOnce({
        data: [
          { result_status: "failed" },
          { result_status: "failed" },
          { result_status: "succeeded" },
        ],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [
          { result_status: "failed" },
          { result_status: "failed" },
          { result_status: "failed" },
        ],
        error: null,
      });
    const historyGte = vi.fn().mockReturnValue({ order: historyOrder });
    const historyEq = vi.fn();
    historyEq.mockReturnValue({ eq: historyEq, gte: historyGte });
    const historySelect = vi.fn().mockReturnValue({ eq: historyEq });
    let current = makeUpdate("failed");
    const serviceClient = {
      from: vi.fn((table: string) => {
        if (table === "health_incidents") {
          return { insert: insertIncident, update: incidentUpdate };
        }
        return { select: historySelect, update: current.update };
      }),
    };
    mocks.requireSupabaseServiceRoleClient.mockReturnValue(serviceClient);

    await updateExternalWriteEventResultForAccessToken(
      "supabase-access-token",
      auditRow.id,
      { errorMessage: "failed", resultStatus: "failed", resultSummary: {} },
    );
    expect(insertIncident).not.toHaveBeenCalled();

    await updateExternalWriteEventResultForAccessToken(
      "supabase-access-token",
      auditRow.id,
      { errorMessage: "failed", resultStatus: "failed", resultSummary: {} },
    );
    expect(insertIncident).toHaveBeenCalledWith(
      expect.objectContaining({ status: "open" }),
    );

    current = makeUpdate("succeeded");
    await updateExternalWriteEventResultForAccessToken(
      "supabase-access-token",
      auditRow.id,
      { errorMessage: null, resultStatus: "succeeded", resultSummary: {} },
    );
    expect(incidentUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ status: "closed" }),
    );
  });
});
