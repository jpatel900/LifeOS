import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireSupabaseServiceRoleClient: vi.fn(),
  getGoogleCalendarEventForConnection: vi.fn(),
  acknowledgeGoogleCalendarFirstWriteWarningForAccessToken: vi.fn(),
  createCalendarBlockForProposalForAccessToken: vi.fn(),
  createPendingExternalWriteEventForAccessToken: vi.fn(),
  claimGoogleCalendarApprovalForAccessToken: vi.fn(),
  getCalendarBlockForProposalForAccessToken: vi.fn(),
  getGoogleCalendarConfig: vi.fn(),
  getGoogleCalendarStoredConnectionForAccessToken: vi.fn(),
  getTaskForAccessToken: vi.fn(),
  readApproval: vi.fn(),
  rpc: vi.fn(),
  getTimeBlockProposalForAccessToken: vi.fn(),
  insertGoogleCalendarEventForConnection: vi.fn(),
  resolveGoogleCalendarWriteAccessToken: vi.fn(),
  markTimeBlockProposalAcceptedForAccessToken: vi.fn(),
  recordGoogleCalendarPlacementForAccessToken: vi.fn(),
  findGoogleBackedScheduledBlockForTaskForAccessToken: vi.fn(),
  requireSupabaseServerUser: vi.fn(),
  updateCalendarBlockGoogleEventForAccessToken: vi.fn(),
  updateExternalWriteEventResultForAccessToken: vi.fn(),
  InsertRejected: class GoogleCalendarInsertRejectedError extends Error {},
  isProposalEventGoneFromGoogle: vi.fn(),
  ExistingEventMismatch: class GoogleCalendarExistingEventMismatchError extends Error {},
}));

vi.mock("@/lib/googleCalendar/config", () => ({
  getGoogleCalendarConfig: mocks.getGoogleCalendarConfig,
}));

vi.mock("@/lib/googleCalendar/server", () => ({
  acknowledgeGoogleCalendarFirstWriteWarningForAccessToken:
    mocks.acknowledgeGoogleCalendarFirstWriteWarningForAccessToken,
  getGoogleCalendarStoredConnectionForAccessToken:
    mocks.getGoogleCalendarStoredConnectionForAccessToken,
}));

vi.mock("@/lib/googleCalendar/events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/googleCalendar/events")>()),
  getGoogleCalendarEventForConnection:
    mocks.getGoogleCalendarEventForConnection,
  insertGoogleCalendarEventForConnection:
    mocks.insertGoogleCalendarEventForConnection,
  resolveGoogleCalendarWriteAccessToken:
    mocks.resolveGoogleCalendarWriteAccessToken,
  GoogleCalendarInsertRejectedError: mocks.InsertRejected,
  isProposalEventGoneFromGoogle: mocks.isProposalEventGoneFromGoogle,
  GoogleCalendarExistingEventMismatchError: mocks.ExistingEventMismatch,
}));

vi.mock("@/lib/externalWrites/server", () => ({
  claimGoogleCalendarApprovalForAccessToken:
    mocks.claimGoogleCalendarApprovalForAccessToken,
  createPendingExternalWriteEventForAccessToken:
    mocks.createPendingExternalWriteEventForAccessToken,
  updateExternalWriteEventResultForAccessToken:
    mocks.updateExternalWriteEventResultForAccessToken,
}));

vi.mock("@/lib/planning/server", () => ({
  createCalendarBlockForProposalForAccessToken:
    mocks.createCalendarBlockForProposalForAccessToken,
  getCalendarBlockForProposalForAccessToken:
    mocks.getCalendarBlockForProposalForAccessToken,
  getTaskForAccessToken: mocks.getTaskForAccessToken,
  getTimeBlockProposalForAccessToken: mocks.getTimeBlockProposalForAccessToken,
  markTimeBlockProposalAcceptedForAccessToken:
    mocks.markTimeBlockProposalAcceptedForAccessToken,
  recordGoogleCalendarPlacementForAccessToken:
    mocks.recordGoogleCalendarPlacementForAccessToken,
  findGoogleBackedScheduledBlockForTaskForAccessToken:
    mocks.findGoogleBackedScheduledBlockForTaskForAccessToken,
  updateCalendarBlockGoogleEventForAccessToken:
    mocks.updateCalendarBlockGoogleEventForAccessToken,
}));

vi.mock("@/lib/supabase/server", () => ({
  requireSupabaseServiceRoleClient: mocks.requireSupabaseServiceRoleClient,
  requireSupabaseServerUser: mocks.requireSupabaseServerUser,
}));

import { POST } from "./route";

function authRejected(message: string) {
  const error = new Error(message);
  error.name = "SupabaseAuthRejectedError";
  return error;
}

const user = { id: "550e8400-e29b-41d4-a716-446655440001" };
const proposal = {
  id: "550e8400-e29b-41d4-a716-446655440501",
  user_id: user.id,
  area_id: "550e8400-e29b-41d4-a716-446655440101",
  task_id: "550e8400-e29b-41d4-a716-446655440301",
  proposed_start: "2026-05-10T16:00:00.000Z",
  proposed_end: "2026-05-10T17:00:00.000Z",
  rationale_json: {
    note: "Local planning proposal created from task duration.",
  },
  conflict_flag: false,
  conflict_details_json: null,
  status: "proposed" as const,
  created_at: "2026-05-10T15:00:00.000Z",
};
const task = {
  id: proposal.task_id,
  title: "Call dentist tomorrow",
  status: "active",
  calendar_blocks: [],
};
const approval = {
  proposal_id: proposal.id,
  approved: true,
  approved_start: proposal.proposed_start,
  approved_end: proposal.proposed_end,
};
const block = {
  id: "550e8400-e29b-41d4-a716-446655440601",
  user_id: user.id,
  area_id: proposal.area_id,
  proposal_id: proposal.id,
  task_id: proposal.task_id,
  google_event_id: "google-event-1",
  start_at: proposal.proposed_start,
  end_at: proposal.proposed_end,
  status: "scheduled" as const,
  created_at: "2026-05-10T15:30:00.000Z",
  updated_at: "2026-05-10T15:30:00.000Z",
};
const rail = { ...block, google_event_id: null };
const otherTime = {
  ...rail,
  id: "550e8400-e29b-41d4-a716-446655440602",
  proposal_id: "550e8400-e29b-41d4-a716-446655440502",
};
const railApproval = {
  ...proposal,
  status: "accepted",
  proposal_blocks: [rail],
  task: { ...task, status: "scheduled", calendar_blocks: [rail] },
};
const connection = {
  id: "550e8400-e29b-41d4-a716-446655440901",
  user_id: user.id,
  provider: "google_calendar" as const,
  calendar_id: "primary",
  encrypted_access_token: "encrypted-access",
  encrypted_refresh_token: "encrypted-refresh",
  granted_scopes_json: [
    "https://www.googleapis.com/auth/calendar.freebusy",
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

function request(
  body: Record<string, unknown>,
  token = "supabase-access-token",
) {
  return new Request("http://localhost/api/google-calendar/create-event", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

/** The account half runs in Postgres, so these tests read its source. */
function latestPlacementFunction() {
  const folder = resolve(__dirname, "../../../../../../../supabase/migrations");
  const sql = readdirSync(folder)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => readFileSync(resolve(folder, file), "utf8"))
    .join("\n")
    .replace(/--[^\n]*/g, " ")
    .replace(/\s+/g, " ");
  return sql.slice(
    sql.lastIndexOf(
      "create or replace function public.record_google_calendar_placement(",
    ),
  );
}

describe("google-calendar create-event route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse("2026-05-09T12:00:00Z"));
    mocks.getGoogleCalendarConfig.mockReturnValue({
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "http://localhost:3000/api/google-calendar/callback",
      tokenEncryptionKey: "token-encryption-key",
    });
    // Feed the original row fixtures into the joined approval read. A
    // successful absence claim retires the stale sibling in that transaction.
    mocks.readApproval.mockImplementation(async (id: string) => {
      const saved = await mocks.getTimeBlockProposalForAccessToken(null, id);
      const owner = await mocks.getTaskForAccessToken(null, saved.task_id);
      const own = await mocks.getCalendarBlockForProposalForAccessToken(
        null,
        id,
      );
      const sibling =
        await mocks.findGoogleBackedScheduledBlockForTaskForAccessToken(
          null,
          saved.task_id,
        );
      const retired =
        mocks.claimGoogleCalendarApprovalForAccessToken.mock.calls.some(
          ([, claim]) => claim.absentAttemptIds?.length,
        );
      return {
        ...saved,
        proposal_blocks: own ? [own] : [],
        task: {
          ...owner,
          // A Google time leaves its task "scheduled", also once retired.
          status: own || sibling ? "scheduled" : "active",
          calendar_blocks: [own, !retired && sibling].filter(Boolean),
        },
      };
    });
    const client = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: (column: string, id: string) => ({
        in: vi.fn().mockReturnThis(),
        maybeSingle: async () => ({
          data:
            column === "proposal_id"
              ? await mocks.getCalendarBlockForProposalForAccessToken(null, id)
              : { proposal_blocks: [], ...(await mocks.readApproval(id)) },
          error: null,
        }),
        single: async () => ({
          data: await mocks.getTimeBlockProposalForAccessToken(null, id),
          error: null,
        }),
      }),
      rpc: mocks.rpc,
    };
    mocks.requireSupabaseServerUser.mockResolvedValue({ client, user });
    mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
      connection,
    });
    mocks.getTimeBlockProposalForAccessToken.mockResolvedValue(proposal);
    mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue(null);
    mocks.getTaskForAccessToken.mockResolvedValue({
      id: proposal.task_id,
      title: "Call dentist tomorrow",
    });
    mocks.createPendingExternalWriteEventForAccessToken.mockResolvedValue({
      id: "550e8400-e29b-41d4-a716-446655440701",
    });
    mocks.claimGoogleCalendarApprovalForAccessToken.mockResolvedValue({
      id: "550e8400-e29b-41d4-a716-446655440701",
    });
    mocks.insertGoogleCalendarEventForConnection.mockResolvedValue({
      googleEventId: "google-event-1",
    });
    mocks.resolveGoogleCalendarWriteAccessToken.mockResolvedValue(
      "google-access-token",
    );
    mocks.createCalendarBlockForProposalForAccessToken.mockResolvedValue(block);
    mocks.markTimeBlockProposalAcceptedForAccessToken.mockResolvedValue({
      ...proposal,
      status: "accepted",
    });
    mocks.updateExternalWriteEventResultForAccessToken.mockResolvedValue({
      id: "550e8400-e29b-41d4-a716-446655440701",
      result_status: "succeeded",
    });
    mocks.findGoogleBackedScheduledBlockForTaskForAccessToken.mockResolvedValue(
      null,
    );
    mocks.recordGoogleCalendarPlacementForAccessToken.mockResolvedValue({
      proposal: { ...proposal, status: "accepted" },
      block,
      task: { id: proposal.task_id, status: "scheduled" },
    });
    return () => {
      clock.mockRestore();
    };
  });

  describe("stale task approvals", () => {
    it("never guesses the time for an older client that omitted it", async () => {
      mocks.readApproval.mockResolvedValue(railApproval);
      const response = await POST(
        request({ proposal_id: proposal.id, approved: true }),
      );
      expect(response.status).toBe(400);
      expect(mocks.readApproval).not.toHaveBeenCalled();
      expect(
        mocks.claimGoogleCalendarApprovalForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).not.toHaveBeenCalled();
    });

    async function expectRefusal(reason: string) {
      const response = await POST(request(approval));
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ ok: false, error: reason });
      expect(
        mocks.acknowledgeGoogleCalendarFirstWriteWarningForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.resolveGoogleCalendarWriteAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.claimGoogleCalendarApprovalForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).not.toHaveBeenCalled();
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
    }

    it.each([
      [
        "done",
        "This task is already finished. To plan more work on it, add a new task.",
      ],
      ...["backlog", "blocked", "draft"].map((status) => [
        status,
        "This task is not on today’s list. If you put it off, press “Move to today” in Plan first.",
      ]),
      ["dropped", "This task was dropped."],
      ["archived", "This task was archived."],
    ])("refuses a stale approval for %s", async (status, reason) => {
      mocks.readApproval.mockResolvedValue({
        ...proposal,
        task: { ...task, status },
      });
      await expectRefusal(reason);
    });

    it("refuses a proposal detached by deleting its task", async () => {
      mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
        connection: {
          ...connection,
          first_write_warning_acknowledged_at: null,
        },
      });
      mocks.readApproval.mockResolvedValue({
        ...proposal,
        task_id: null,
        task: null,
      });
      await expectRefusal("This task is no longer available.");
    });

    it("refuses a task that disappeared after reading the proposal", async () => {
      mocks.readApproval.mockResolvedValue({ ...proposal, task: null });
      await expectRefusal("This task is no longer available.");
    });

    it("respects an open local block even if the task still says active", async () => {
      mocks.readApproval.mockResolvedValue({
        ...proposal,
        task: {
          ...task,
          calendar_blocks: [{ ...rail, proposal_id: null }],
        },
      });
      await expectRefusal("This task already has a time.");
    });

    // A session that ended partial, skipped or missed, and a cancelled Google
    // event, close the block and leave the task "scheduled" in the account.
    it.each(["active", "scheduled"])(
      "approves a new proposal for a task marked %s that has no open time",
      async (status) => {
        mocks.readApproval.mockResolvedValue({
          ...proposal,
          task: { ...task, status },
        });
        const response = await POST(request(approval));
        expect(response.status).toBe(200);
        expect(
          mocks.insertGoogleCalendarEventForConnection,
        ).toHaveBeenCalledTimes(1);
      },
    );

    it.each(["scheduled", "running"])(
      "refuses a new proposal beside another proposal's %s time",
      async (status) => {
        mocks.readApproval.mockResolvedValue({
          ...proposal,
          task: {
            ...task,
            status: "scheduled",
            calendar_blocks: [{ ...otherTime, status }],
          },
        });
        await expectRefusal("This task already has a time.");
      },
    );

    it.each(["scheduled", "running"])(
      "refuses another proposal's %s time even when the times match",
      async (status) => {
        const other = { ...otherTime, status };
        mocks.readApproval.mockResolvedValue({
          ...railApproval,
          task: { ...railApproval.task, calendar_blocks: [rail, other] },
        });
        await expectRefusal("This task already has a time.");
      },
    );

    describe("with an unfinished time from late last night", () => {
      // 11:30 PM on 8 May in Toronto. In UTC it is already 9 May, today.
      const lastNight = {
        ...rail,
        id: "550e8400-e29b-41d4-a716-446655440602",
        proposal_id: "550e8400-e29b-41d4-a716-446655440502",
        start_at: "2026-05-09T03:30:00Z",
        end_at: "2026-05-09T04:30:00Z",
      };
      const again = {
        "on the rail": {
          ...railApproval,
          task: { ...railApproval.task, calendar_blocks: [rail, lastNight] },
        },
        "as a proposal": {
          ...proposal,
          task: { ...task, status: "scheduled", calendar_blocks: [lastNight] },
        },
      };

      it.each(["on the rail", "as a proposal"] as const)(
        "approves the new time %s",
        async (place) => {
          const planning = await vi.importActual<
            typeof import("@/lib/planning/server")
          >("@/lib/planning/server");
          mocks.recordGoogleCalendarPlacementForAccessToken.mockImplementationOnce(
            planning.recordGoogleCalendarPlacementForAccessToken,
          );
          mocks.rpc.mockResolvedValue({
            data: { proposal: { ...proposal, status: "accepted" }, block },
            error: null,
          });
          mocks.readApproval.mockResolvedValue(again[place]);

          const response = await POST(
            request({ ...approval, timezone: "America/Toronto" }),
          );
          expect(response.status).toBe(200);
          expect(
            mocks.insertGoogleCalendarEventForConnection,
          ).toHaveBeenCalledTimes(1);
          expect(mocks.rpc).toHaveBeenCalledTimes(1);
        },
      );

      it("still counts it where that hour is today", async () => {
        mocks.readApproval.mockResolvedValue(again["on the rail"]);
        await expectRefusal("This task already has a time.");
      });

      it("still counts it when the browser does not know its time zone", async () => {
        mocks.readApproval.mockResolvedValue(again["on the rail"]);
        const response = await POST(
          request({ ...approval, timezone: "Etc/Unknown" }),
        );
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({
          ok: false,
          error: "This task already has a time.",
        });
      });

      it("lets it go by the browser's own offset when the zone is unknown", async () => {
        mocks.readApproval.mockResolvedValue(again["on the rail"]);
        const response = await POST(
          request({
            ...approval,
            approved_start: "2026-05-10T12:00:00-04:00",
            timezone: "Etc/Unknown",
          }),
        );
        expect(response.status).toBe(200);
      });

      it("never ignores an old time that is on Google", async () => {
        const onGoogle = { ...lastNight, google_event_id: "older-event" };
        mocks.readApproval.mockResolvedValue({
          ...railApproval,
          task: { ...railApproval.task, calendar_blocks: [rail, onGoogle] },
        });
        const response = await POST(
          request({ ...approval, timezone: "America/Toronto" }),
        );
        expect(response.status).toBe(409);
        expect((await response.json()).error).toContain(
          "Press “Cancel Google event” for it",
        );
        expect(
          mocks.insertGoogleCalendarEventForConnection,
        ).not.toHaveBeenCalled();
      });
    });

    it.each(["done", "dropped", "archived"])(
      "refuses a rail block when the task is %s, even on an old client",
      async (status) => {
        mocks.readApproval.mockResolvedValue({
          ...railApproval,
          task: { ...railApproval.task, status },
        });
        const response = await POST(request(approval));
        expect(response.status).toBe(409);
        expect(
          mocks.claimGoogleCalendarApprovalForAccessToken,
        ).not.toHaveBeenCalled();
        expect(
          mocks.insertGoogleCalendarEventForConnection,
        ).not.toHaveBeenCalled();
      },
    );

    it.each([
      { start_at: "2026-05-10T16:15:00Z" },
      { end_at: "2026-05-10T17:00:00.000001Z" },
    ])("refuses a rail block moved on another device (%j)", async (change) => {
      const moved = { ...rail, ...change };
      mocks.readApproval.mockResolvedValue({
        ...railApproval,
        proposal_blocks: [moved],
        task: { ...railApproval.task, calendar_blocks: [moved] },
      });
      await expectRefusal(
        "This block moved, so check the time before approving again.",
      );
    });

    it.each(["cancelled", "completed", "missed"])(
      "refuses a %s block even if its task is still scheduled",
      async (status) => {
        mocks.readApproval.mockResolvedValue({
          ...railApproval,
          proposal_blocks: [{ ...rail, status }],
          task: { ...railApproval.task, calendar_blocks: [] },
        });
        await expectRefusal(
          "This time is no longer on your plan. Choose a new time in Plan, then press “Approve Google event”.",
        );
      },
    );

    it("refuses an accepted proposal that lost its block", async () => {
      mocks.readApproval.mockResolvedValue({
        ...railApproval,
        proposal_blocks: [],
        task,
      });
      await expectRefusal(
        "This time is no longer on your plan. Choose a new time in Plan, then press “Approve Google event”.",
      );
    });

    it("refuses a rail block detached from its task", async () => {
      mocks.readApproval.mockResolvedValue({
        ...railApproval,
        proposal_blocks: [{ ...rail, task_id: null }],
        task: { ...railApproval.task, calendar_blocks: [] },
      });
      await expectRefusal(
        "This time is no longer on your plan. Choose a new time in Plan, then press “Approve Google event”.",
      );
    });

    it.each([
      { start_at: "2026-05-10T16:15:00Z" },
      { end_at: "2026-05-10T17:30:00Z" },
      { id: "550e8400-e29b-41d4-a716-446655440602" },
      { google_event_id: "event-saved-in-another-tab" },
      { status: "completed" },
    ])(
      "stops an unsent rail claim if its block changes (%j)",
      async (change) => {
        const changed = { ...rail, ...change };
        mocks.readApproval
          .mockResolvedValueOnce(railApproval)
          .mockResolvedValue({
            ...railApproval,
            proposal_blocks: [changed],
            task: { ...railApproval.task, calendar_blocks: [changed] },
          });

        const response = await POST(request(approval));
        expect(response.status).toBe(409);
        expect(
          mocks.insertGoogleCalendarEventForConnection,
        ).not.toHaveBeenCalled();
        expect(
          mocks.updateExternalWriteEventResultForAccessToken,
        ).toHaveBeenCalledWith(
          "supabase-access-token",
          expect.any(String),
          expect.objectContaining({
            resultStatus: "failed",
            resultSummary: expect.objectContaining({
              provider_event_created: false,
            }),
          }),
        );
      },
    );

    it("records a running block at the same instant with the real placement helper", async () => {
      const planning = await vi.importActual<
        typeof import("@/lib/planning/server")
      >("@/lib/planning/server");
      const running = {
        ...rail,
        status: "running",
        start_at: "2026-05-10T12:00:00-04:00",
      };
      mocks.readApproval.mockResolvedValue({
        ...railApproval,
        proposal_blocks: [running],
        task: { ...railApproval.task, calendar_blocks: [running] },
      });
      mocks.rpc.mockResolvedValue({
        data: {
          proposal: { ...proposal, status: "accepted" },
          block: { ...running, google_event_id: block.google_event_id },
          task: null,
        },
        error: null,
      });
      mocks.recordGoogleCalendarPlacementForAccessToken.mockImplementationOnce(
        planning.recordGoogleCalendarPlacementForAccessToken,
      );
      const response = await POST(request(approval));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        block: {
          id: rail.id,
          status: "running",
          google_event_id: "google-event-1",
        },
      });
      expect(mocks.rpc).toHaveBeenCalledTimes(1);
      expect(mocks.rpc).toHaveBeenCalledWith(
        "record_google_calendar_placement",
        {
          p_proposal_id: proposal.id,
          p_google_event_id: block.google_event_id,
        },
      );
    });

    it.each(["done", "dropped", "archived", "moved", "detached"])(
      "keeps the successful Google audit if the rail task changes during the insert (%s)",
      async (change) => {
        const planning = await vi.importActual<
          typeof import("@/lib/planning/server")
        >("@/lib/planning/server");
        mocks.readApproval.mockResolvedValue(railApproval);
        mocks.recordGoogleCalendarPlacementForAccessToken.mockImplementationOnce(
          planning.recordGoogleCalendarPlacementForAccessToken,
        );
        mocks.insertGoogleCalendarEventForConnection.mockImplementationOnce(
          async () => {
            const moved = { ...rail, end_at: "2026-05-10T17:30:00Z" };
            const changed =
              change === "moved"
                ? {
                    proposal_blocks: [moved],
                    task: { ...railApproval.task, calendar_blocks: [moved] },
                  }
                : change === "detached"
                  ? { task_id: null, task: null }
                  : { task: { ...railApproval.task, status: change } };
            mocks.readApproval.mockResolvedValue({
              ...railApproval,
              ...changed,
            });
            return { googleEventId: block.google_event_id };
          },
        );

        const response = await POST(request(approval));
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          google_event_created: true,
          error: expect.stringContaining("created after this plan closed"),
        });
        expect(mocks.rpc).not.toHaveBeenCalled();
        expect(
          mocks.updateExternalWriteEventResultForAccessToken,
        ).toHaveBeenCalledWith(
          "supabase-access-token",
          expect.any(String),
          expect.objectContaining({
            resultStatus: "succeeded",
            resultSummary: expect.objectContaining({
              follow_up: "proposal_closed",
              provider_event_id_present: true,
            }),
          }),
        );
      },
    );

    it.each([
      { ...proposal, task: { ...task, status: "done" } },
      {
        ...proposal,
        task: { ...task, status: "scheduled", calendar_blocks: [otherTime] },
      },
      { ...proposal, task_id: null, task: null },
      { ...proposal, status: "superseded", task },
    ])("rechecks after another tab changes the plan (%#)", async (row) => {
      mocks.claimGoogleCalendarApprovalForAccessToken.mockImplementationOnce(
        async () => {
          mocks.readApproval.mockResolvedValue(row);
          return { id: "this-attempt" };
        },
      );

      const response = await POST(request(approval));
      expect(response.status).toBe(409);
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).not.toHaveBeenCalled();
      expect(
        mocks.recordGoogleCalendarPlacementForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).toHaveBeenCalledWith(
        "supabase-access-token",
        "this-attempt",
        expect.objectContaining({
          resultStatus: "failed",
          resultSummary: expect.objectContaining({
            provider_event_created: false,
          }),
        }),
      );
    });

    it.each([false, true])(
      "releases the attempt if the last read before Google fails (read-only: %s)",
      async (recoverOnly) => {
        mocks.claimGoogleCalendarApprovalForAccessToken.mockImplementationOnce(
          async () => {
            mocks.readApproval.mockRejectedValue(new Error("Lost connection"));
            return { id: "this-attempt" };
          },
        );
        const sent = request(approval);
        if (recoverOnly) sent.headers.set("X-LifeOS-Recover-Only", "1");
        const response = await POST(sent);
        expect(response.status).toBe(502);
        // Nothing left LifeOS, so this is not an unclear send.
        expect((await response.json()).error).toContain("is unchanged");
        expect(
          mocks.insertGoogleCalendarEventForConnection,
        ).not.toHaveBeenCalled();
        expect(
          mocks.updateExternalWriteEventResultForAccessToken,
        ).toHaveBeenCalledExactlyOnceWith(
          "supabase-access-token",
          "this-attempt",
          expect.objectContaining({
            resultStatus: "failed",
            resultSummary: expect.objectContaining({
              provider_event_created: false,
            }),
          }),
        );
      },
    );

    it("names a closed plan with the database's own code", async () => {
      const planning = await vi.importActual<
        typeof import("@/lib/planning/server")
      >("@/lib/planning/server");
      mocks.readApproval.mockResolvedValue({
        ...proposal,
        task: { ...task, status: "done" },
      });
      // The recovery job settles the audit by this code. Without it, the
      // confirmed event stays pending and keeps the task reserved.
      await expect(
        planning.recordGoogleCalendarPlacementForAccessToken(
          "supabase-access-token",
          proposal.id,
          "google-event-1",
        ),
      ).rejects.toMatchObject({ code: "PCA01" });
      expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it("returns a matching saved receipt without rescheduling after a lost reply", async () => {
      const planning = await vi.importActual<
        typeof import("@/lib/planning/server")
      >("@/lib/planning/server");
      const accepted = { ...proposal, status: "accepted" };
      mocks.readApproval.mockResolvedValue({
        ...accepted,
        task: { ...task, status: "done" },
      });
      mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue(block);
      mocks.getTimeBlockProposalForAccessToken.mockResolvedValue(accepted);
      const recover = (eventId: string) =>
        planning.recordGoogleCalendarPlacementForAccessToken(
          "supabase-access-token",
          proposal.id,
          eventId,
        );

      await expect(recover(block.google_event_id)).resolves.toEqual({
        block,
        proposal: accepted,
        task: null,
      });
      await expect(recover("another-event")).rejects.toThrow(
        "already finished",
      );
      expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it("preserves a Google success without reopening work finished during the insert", async () => {
      const planning = await vi.importActual<
        typeof import("@/lib/planning/server")
      >("@/lib/planning/server");
      mocks.recordGoogleCalendarPlacementForAccessToken.mockImplementationOnce(
        planning.recordGoogleCalendarPlacementForAccessToken,
      );
      mocks.insertGoogleCalendarEventForConnection.mockImplementationOnce(
        async () => {
          mocks.readApproval.mockResolvedValue({
            ...proposal,
            task: { ...task, status: "done" },
          });
          return { googleEventId: "google-event-1" };
        },
      );

      const response = await POST(request(approval));
      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body).toMatchObject({
        ok: false,
        google_event_created: true,
        error: expect.stringContaining("created after this plan closed"),
      });
      // LifeOS shows no such event, so it has no button for it either.
      expect(body.error).toContain("check Google Calendar and remove it there");
      expect(mocks.rpc).not.toHaveBeenCalled();
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).toHaveBeenCalledWith(
        "supabase-access-token",
        expect.any(String),
        expect.objectContaining({
          resultStatus: "succeeded",
          resultSummary: expect.objectContaining({
            follow_up: "proposal_closed",
            provider_event_id_present: true,
          }),
        }),
      );
    });
  });

  it("refuses a late first attempt but forwards recovery as read-only", async () => {
    vi.mocked(Date.now).mockReturnValue(
      Date.parse(proposal.proposed_start) + 60_000,
    );
    const body = {
      proposal_id: proposal.id,
      approved: true,
      approved_start: proposal.proposed_start,
      approved_end: proposal.proposed_end,
    };
    expect((await POST(request(body))).status).toBe(409);
    expect(
      mocks.claimGoogleCalendarApprovalForAccessToken,
    ).not.toHaveBeenCalled();
    const retry = request(body);
    retry.headers.set("X-LifeOS-Recover-Only", "1");
    expect((await POST(retry)).status).toBe(200);
    expect(mocks.insertGoogleCalendarEventForConnection).toHaveBeenCalledWith(
      expect.objectContaining({ recoverOnly: true }),
    );
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).toHaveBeenCalledTimes(1);
  });

  it("requires explicit approval", async () => {
    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: false,
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(
      mocks.claimGoogleCalendarApprovalForAccessToken,
    ).not.toHaveBeenCalled();
    expect(mocks.insertGoogleCalendarEventForConnection).not.toHaveBeenCalled();
  });

  describe("W7-6 absence evidence", () => {
    const sibling = "550e8400-e29b-41d4-a716-446655440599";
    const attempt = {
      auditId: "550e8400-e29b-41d4-a716-446655440799",
      proposalId: sibling,
      connectionId: connection.id,
      connectedAt: connection.connected_at,
      calendarId: connection.calendar_id,
    };
    const conflict = (attempts = [attempt]) =>
      Object.assign(new Error("Calendar approval conflict."), {
        code: "CALENDAR_APPROVAL_CONFLICT",
        checkableAttempts: attempts,
      });
    const approve = () =>
      POST(
        request({
          proposal_id: proposal.id,
          approved: true,
          approved_start: proposal.proposed_start,
          approved_end: proposal.proposed_end,
        }),
      );

    it("refuses existing unverified token pairs before probing or writing", async () => {
      mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
        connection: {
          ...connection,
          credential_verified_at: null,
          encrypted_access_token: "account-b-access",
          encrypted_refresh_token: "account-a-refresh",
        },
      });
      mocks.isProposalEventGoneFromGoogle.mockResolvedValue(true);
      expect((await approve()).status).toBe(409);
      expect(
        mocks.resolveGoogleCalendarWriteAccessToken,
      ).not.toHaveBeenCalled();
      expect(mocks.isProposalEventGoneFromGoogle).not.toHaveBeenCalled();
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).not.toHaveBeenCalled();
    });

    it("passes exact checked attempt IDs and stops when a newer attempt makes reclaim conflict", async () => {
      mocks.claimGoogleCalendarApprovalForAccessToken
        .mockRejectedValueOnce(conflict())
        .mockRejectedValueOnce(
          conflict([
            { ...attempt, auditId: "550e8400-e29b-41d4-a716-446655440798" },
          ]),
        );
      mocks.isProposalEventGoneFromGoogle.mockResolvedValue(true);
      const response = await approve();
      expect(response.status).toBe(409);
      expect(
        mocks.claimGoogleCalendarApprovalForAccessToken,
      ).toHaveBeenCalledTimes(2);
      expect(
        mocks.claimGoogleCalendarApprovalForAccessToken,
      ).toHaveBeenLastCalledWith(
        "supabase-access-token",
        expect.objectContaining({ absentAttemptIds: [attempt.auditId] }),
      );
      expect(mocks.isProposalEventGoneFromGoogle).toHaveBeenCalledWith(
        expect.objectContaining({ providerAccessToken: "google-access-token" }),
      );
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).not.toHaveBeenCalled();
    });

    it.each([
      { connectedAt: "2026-05-08T00:00:00.000Z" },
      { connectedAt: "2026-05-09T00:00:00.000001Z" },
      { calendarId: "different-calendar" },
      { connectionId: "550e8400-e29b-41d4-a716-446655440999" },
    ])("never probes a different origin: %j", async (differentOrigin) => {
      const error = Object.assign(
        conflict([{ ...attempt, ...differentOrigin }]),
        {
          // Old proposal-only details must never override origin-bound evidence.
          checkableProposalIds: [sibling],
        },
      );
      mocks.claimGoogleCalendarApprovalForAccessToken.mockRejectedValueOnce(
        error,
      );
      mocks.isProposalEventGoneFromGoogle.mockResolvedValue(true);
      const response = await approve();
      expect(response.status).toBe(409);
      expect((await response.json()).error).toContain("stays locked");
      expect(mocks.isProposalEventGoneFromGoogle).not.toHaveBeenCalled();
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).not.toHaveBeenCalled();
    });

    it.each([
      ["scheduled", "a proposal"],
      ["running", "a proposal"],
      ["scheduled", "a rail block"],
    ])(
      "lets the atomic claim reconcile a stale %s sibling block for %s",
      async (status, place) => {
        if (place === "a rail block") {
          mocks.getTimeBlockProposalForAccessToken.mockResolvedValue({
            ...proposal,
            status: "accepted",
          });
          mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue(
            rail,
          );
        }
        mocks.findGoogleBackedScheduledBlockForTaskForAccessToken.mockResolvedValue(
          {
            ...block,
            proposal_id: sibling,
            status,
            google_event_id: `lifeos${sibling.replace(/-/g, "")}`,
          },
        );
        mocks.claimGoogleCalendarApprovalForAccessToken.mockRejectedValueOnce(
          conflict(),
        );
        mocks.isProposalEventGoneFromGoogle.mockResolvedValue(true);
        const response = await approve();
        expect(response.status).toBe(200);
        expect(
          mocks.claimGoogleCalendarApprovalForAccessToken,
        ).toHaveBeenCalledTimes(2);
        expect(
          mocks.insertGoogleCalendarEventForConnection,
        ).toHaveBeenCalledTimes(1);
      },
    );
  });

  // Review round 3: a finished sibling attempt is released only after Google
  // itself confirms that sibling's event is gone (cases 2 and 3).
  describe("asking Google about a finished sibling attempt", () => {
    const sibling = "550e8400-e29b-41d4-a716-446655440599";
    const auditId = "550e8400-e29b-41d4-a716-446655440799";
    const conflict = () =>
      Object.assign(new Error("Calendar approval conflict."), {
        code: "CALENDAR_APPROVAL_CONFLICT",
        checkableAttempts: [
          {
            auditId,
            proposalId: sibling,
            connectionId: connection.id,
            connectedAt: connection.connected_at,
            calendarId: connection.calendar_id,
          },
        ],
      });
    const approve = () =>
      POST(
        request({
          proposal_id: proposal.id,
          approved: true,
          approved_start: proposal.proposed_start,
          approved_end: proposal.proposed_end,
        }),
      );

    it("keeps a second tab from reserving a later time after the first insert's 404", async () => {
      const {
        reconcilePendingGoogleCalendarInsertAuditsForAccessToken: reconcile,
      } = await import("@/lib/externalWrites/reconciliation");
      const events = await vi.importActual<
        typeof import("@/lib/googleCalendar/events")
      >("@/lib/googleCalendar/events");
      const earlier = {
        ...proposal,
        id: sibling,
        proposed_start: "2026-05-10T13:00:00Z",
        proposed_end: "2026-05-10T14:00:00Z",
      };
      const audit = {
        id: auditId,
        user_id: user.id,
        area_id: proposal.area_id,
        provider: "google_calendar",
        operation: "calendar.events.insert",
        target_type: "time_block_proposal",
        target_id: sibling,
        request_summary_json: {
          claim_task_id: proposal.task_id,
          claim_connection_id: connection.id,
          claim_connected_at: connection.connected_at,
          calendar_id: connection.calendar_id,
        },
        result_summary_json: {},
        result_status: "pending",
        error_message: null,
        created_at: "2026-05-09T09:00:00Z",
      };
      const query = {
        from: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        lte: vi.fn().mockReturnThis(),
        order: async () => ({ data: [audit], error: null }),
      };
      mocks.requireSupabaseServiceRoleClient.mockReturnValue(query);
      mocks.getTimeBlockProposalForAccessToken.mockResolvedValueOnce(earlier);
      mocks.updateExternalWriteEventResultForAccessToken.mockImplementationOnce(
        async (_, id, result) => {
          if (id === auditId) audit.result_status = result.resultStatus;
        },
      );
      // Model the claim RPC boundary. Pending attempts cannot be vouched absent.
      mocks.claimGoogleCalendarApprovalForAccessToken.mockImplementation(
        async (_, claim) => {
          if (audit.result_status === "pending")
            throw Object.assign(conflict(), { checkableAttempts: [] });
          if (!claim.absentAttemptIds?.includes(auditId)) throw conflict();
          return { id: "550e8400-e29b-41d4-a716-446655440701" };
        },
      );
      const read = vi.fn(async () => new Response(null, { status: 404 }));
      vi.stubGlobal("fetch", read);
      try {
        mocks.getGoogleCalendarEventForConnection.mockImplementationOnce(
          (params) =>
            events.getGoogleCalendarEventForConnection({
              ...params,
              providerAccessToken: "synthetic",
            }),
        );
        mocks.isProposalEventGoneFromGoogle.mockImplementationOnce(
          events.isProposalEventGoneFromGoogle,
        );
        expect(
          await reconcile("synthetic", {
            now: () => new Date("2026-05-09T12:00:00Z"),
          }),
        ).toEqual({ checked: 1, failed: 0, leftPending: 1, succeeded: 0 });
        expect(audit.result_status).toBe("pending");
        expect((await approve()).status).toBe(409);
        expect(read).toHaveBeenCalledTimes(1);
        expect(mocks.isProposalEventGoneFromGoogle).not.toHaveBeenCalled();
        expect(
          mocks.claimGoogleCalendarApprovalForAccessToken,
        ).toHaveBeenCalledTimes(1);
        expect(
          mocks.insertGoogleCalendarEventForConnection,
        ).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });
    it("retries the claim with the sibling vouched absent when Google says it is gone", async () => {
      mocks.claimGoogleCalendarApprovalForAccessToken
        .mockRejectedValueOnce(conflict())
        .mockResolvedValueOnce({ id: "550e8400-e29b-41d4-a716-446655440701" });
      mocks.isProposalEventGoneFromGoogle.mockResolvedValue(true);
      const response = await approve();
      expect(response.status).toBe(200);
      expect(mocks.isProposalEventGoneFromGoogle).toHaveBeenCalledWith({
        connection,
        proposalId: sibling,
        providerAccessToken: "google-access-token",
        supabaseAccessToken: "supabase-access-token",
      });
      expect(
        mocks.claimGoogleCalendarApprovalForAccessToken,
      ).toHaveBeenLastCalledWith(
        "supabase-access-token",
        expect.objectContaining({ absentAttemptIds: [auditId] }),
      );
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["on the plan", "Press “Cancel Google event” for it"],
      ["not on the plan", "cancel that event first"],
    ])(
      "keeps refusing when the sibling's event still exists on Google and is %s",
      async (place, step) => {
        if (place === "on the plan")
          mocks.findGoogleBackedScheduledBlockForTaskForAccessToken.mockResolvedValue(
            { ...block, proposal_id: sibling },
          );
        mocks.claimGoogleCalendarApprovalForAccessToken.mockRejectedValue(
          conflict(),
        );
        mocks.isProposalEventGoneFromGoogle.mockResolvedValue(false);
        const response = await approve();
        expect(response.status).toBe(409);
        expect((await response.json()).error).toContain(step);
        expect(
          mocks.claimGoogleCalendarApprovalForAccessToken,
        ).toHaveBeenCalledTimes(1);
        expect(
          mocks.insertGoogleCalendarEventForConnection,
        ).not.toHaveBeenCalled();
      },
    );

    it("does not ask Google when the conflict names nothing checkable", async () => {
      mocks.claimGoogleCalendarApprovalForAccessToken.mockRejectedValue(
        Object.assign(conflict(), { checkableAttempts: [] }),
      );
      const response = await approve();
      expect(response.status).toBe(409);
      expect(mocks.isProposalEventGoneFromGoogle).not.toHaveBeenCalled();
    });
  });

  it("allows only one sibling past the durable claim when both prechecks see no block", async () => {
    const sibling = {
      ...proposal,
      id: "550e8400-e29b-41d4-a716-446655440502",
      proposed_start: "2026-05-10T18:00:00.000Z",
      proposed_end: "2026-05-10T19:00:00.000Z",
    };
    mocks.getTimeBlockProposalForAccessToken.mockImplementation(
      async (_token, id) => (id === sibling.id ? sibling : proposal),
    );
    let releasePrechecks!: () => void;
    const bothPrechecked = new Promise<void>((resolve) => {
      releasePrechecks = resolve;
    });
    let prechecks = 0;
    mocks.getCalendarBlockForProposalForAccessToken.mockImplementation(
      async () => {
        if (++prechecks === 2) releasePrechecks();
        await bothPrechecked;
        return null;
      },
    );
    let winner: string | null = null;
    mocks.claimGoogleCalendarApprovalForAccessToken.mockImplementation(
      async (_token, row) => {
        if (winner && winner !== row.proposalId) {
          throw Object.assign(new Error("Calendar approval conflict"), {
            code: "CALENDAR_APPROVAL_CONFLICT",
          });
        }
        winner = row.proposalId;
        return { id: "550e8400-e29b-41d4-a716-446655440701" };
      },
    );
    const approve = (p: typeof proposal) =>
      POST(
        request({
          proposal_id: p.id,
          approved: true,
          approved_start: p.proposed_start,
          approved_end: p.proposed_end,
        }),
      );
    const responses = await Promise.all([approve(proposal), approve(sibling)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(mocks.insertGoogleCalendarEventForConnection).toHaveBeenCalledTimes(
      1,
    );
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).toHaveBeenCalledTimes(1);
    expect(mocks.insertGoogleCalendarEventForConnection).toHaveBeenCalledWith(
      expect.objectContaining({ proposalId: winner }),
    );
  });

  it("requires first-write warning acknowledgement before the first write", async () => {
    mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
      connection: {
        ...connection,
        first_write_warning_acknowledged_at: null,
      },
    });

    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(428);
    expect(body.first_write_warning_required).toBe(true);
    expect(
      mocks.claimGoogleCalendarApprovalForAccessToken,
    ).not.toHaveBeenCalled();
    expect(mocks.insertGoogleCalendarEventForConnection).not.toHaveBeenCalled();
  });

  it("reports a late success without recommending another approval for a closed plan", async () => {
    mocks.recordGoogleCalendarPlacementForAccessToken.mockRejectedValueOnce(
      Object.assign(new Error("Placement closed"), { code: "PCA01" }),
    );
    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      ok: false,
      google_event_created: true,
      error: expect.stringContaining("check Google Calendar"),
    });
    expect(mocks.insertGoogleCalendarEventForConnection).toHaveBeenCalledTimes(
      1,
    );
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).toHaveBeenCalledExactlyOnceWith(
      "supabase-access-token",
      "550e8400-e29b-41d4-a716-446655440701",
      expect.objectContaining({
        resultStatus: "succeeded",
        resultSummary: expect.objectContaining({
          follow_up: "proposal_closed",
          google_event_id_stored: false,
        }),
      }),
    );
  });

  it.each([
    ["rejected", 409, "created after this plan closed"],
    ["superseded", 409, "created after this plan closed"],
    ["accepted", 502, "Approve it again to finish"],
  ])(
    "only suggests approving again if the draft is still there (%s)",
    async (status, expectedStatus, words) => {
      // The draft changes while Google answers. The account then refuses with
      // the code that the placement function in the newest migration gives.
      const refusal =
        latestPlacementFunction().match(
          new RegExp(
            `status in \\([^)]*'${status}'[^)]*\\) then raise exception using errcode = '(\\w+)'`,
          ),
        )?.[1] ?? "P0001";
      mocks.recordGoogleCalendarPlacementForAccessToken.mockRejectedValueOnce(
        Object.assign(new Error("Placement refused"), { code: refusal }),
      );
      const response = await POST(
        request({
          proposal_id: proposal.id,
          approved: true,
          approved_start: proposal.proposed_start,
          approved_end: proposal.proposed_end,
        }),
      );
      expect(response.status).toBe(expectedStatus);
      expect((await response.json()).error).toContain(words);
    },
  );

  it("fails closed before Google if the durable claim cannot be saved", async () => {
    mocks.claimGoogleCalendarApprovalForAccessToken.mockRejectedValue(
      new Error("database unavailable"),
    );
    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );
    expect(response.status).toBe(502);
    expect(mocks.insertGoogleCalendarEventForConnection).not.toHaveBeenCalled();
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).not.toHaveBeenCalled();
  });

  it.each(["approval expired", "start passed"])(
    "does not dispatch a delayed claim after the %s",
    async (reason) => {
      const elapsed = vi.spyOn(performance, "now").mockReturnValue(0);
      try {
        mocks.claimGoogleCalendarApprovalForAccessToken.mockImplementationOnce(
          async () => {
            if (reason === "approval expired") {
              elapsed.mockReturnValue(60 * 60 * 1000);
            } else {
              vi.mocked(Date.now).mockReturnValue(
                Date.parse(proposal.proposed_start),
              );
            }
            return { id: "550e8400-e29b-41d4-a716-446655440701" };
          },
        );
        const response = await POST(
          request({
            proposal_id: proposal.id,
            approved: true,
            approved_start: proposal.proposed_start,
            approved_end: proposal.proposed_end,
          }),
        );
        expect(response.status).toBe(409);
        expect((await response.json()).error).toContain("took too long");
        expect(
          mocks.insertGoogleCalendarEventForConnection,
        ).not.toHaveBeenCalled();
        expect(
          mocks.updateExternalWriteEventResultForAccessToken,
        ).toHaveBeenCalledWith(
          "supabase-access-token",
          "550e8400-e29b-41d4-a716-446655440701",
          expect.objectContaining({
            resultStatus: "failed",
            resultSummary: expect.objectContaining({
              provider_event_created: false,
            }),
          }),
        );
      } finally {
        elapsed.mockRestore();
      }
    },
  );

  // Review fix: a Google sign-in that cannot be refreshed means no request
  // reached Google. Reserving the approval first would keep the task blocked
  // after the person reconnects (a new connection generation), with nothing
  // on their calendar to cancel.
  it("does not reserve the approval when Google access cannot be refreshed", async () => {
    mocks.resolveGoogleCalendarWriteAccessToken.mockRejectedValue(
      new Error("Google Calendar token refresh failed."),
    );
    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );
    expect(response.status).toBe(502);
    expect(
      mocks.claimGoogleCalendarApprovalForAccessToken,
    ).not.toHaveBeenCalled();
    expect(mocks.insertGoogleCalendarEventForConnection).not.toHaveBeenCalled();
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).not.toHaveBeenCalled();
  });

  // Review fix round 2: a definitive Google rejection proves no event exists,
  // so the failed audit says so and the claim can stop reserving the task.
  it.each([
    ["a definitive Google rejection", true],
    ["an ambiguous failure", false],
  ])(
    "records whether %s proved no event was created",
    async (_label, definitive) => {
      mocks.insertGoogleCalendarEventForConnection.mockRejectedValue(
        definitive
          ? new mocks.InsertRejected("Google Calendar event insert failed.")
          : new Error("timeout after possible insert"),
      );
      const response = await POST(
        request({
          proposal_id: proposal.id,
          approved: true,
          approved_start: proposal.proposed_start,
          approved_end: proposal.proposed_end,
        }),
      );
      expect(response.status).toBe(502);
      if (definitive) {
        const [, , result] =
          mocks.updateExternalWriteEventResultForAccessToken.mock.calls[0]!;
        expect(result.resultStatus).toBe("failed");
        expect(result.resultSummary).toMatchObject({
          provider_event_created: false,
        });
      } else {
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
      }
    },
  );

  it("sends the access token resolved before the claim to the Google insert", async () => {
    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );
    expect(response.status).toBe(200);
    expect(mocks.resolveGoogleCalendarWriteAccessToken).toHaveBeenCalledWith({
      connection,
      supabaseAccessToken: "supabase-access-token",
    });
    expect(
      mocks.resolveGoogleCalendarWriteAccessToken.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mocks.claimGoogleCalendarApprovalForAccessToken.mock
        .invocationCallOrder[0]!,
    );
    expect(mocks.insertGoogleCalendarEventForConnection).toHaveBeenCalledWith(
      expect.objectContaining({ providerAccessToken: "google-access-token" }),
    );
  });

  it.each(["provider timeout", "placement failure"])(
    "keeps siblings blocked after %s and lets the winning proposal retry",
    async (failure) => {
      const sibling = {
        ...proposal,
        id: "550e8400-e29b-41d4-a716-446655440502",
      };
      mocks.getTimeBlockProposalForAccessToken.mockImplementation(
        async (_token, id) => (id === sibling.id ? sibling : proposal),
      );
      let winner: string | null = null;
      mocks.claimGoogleCalendarApprovalForAccessToken.mockImplementation(
        async (_token, row) => {
          if (winner && winner !== row.proposalId) {
            throw Object.assign(new Error("Calendar approval conflict"), {
              code: "CALENDAR_APPROVAL_CONFLICT",
            });
          }
          winner = row.proposalId;
          return { id: "550e8400-e29b-41d4-a716-446655440701" };
        },
      );
      if (failure === "provider timeout") {
        mocks.insertGoogleCalendarEventForConnection.mockRejectedValueOnce(
          new Error("timeout after possible insert"),
        );
      } else {
        mocks.recordGoogleCalendarPlacementForAccessToken.mockRejectedValueOnce(
          new Error("account unavailable"),
        );
      }
      const approve = (id: string) =>
        POST(
          request({
            proposal_id: id,
            approved: true,
            approved_start: proposal.proposed_start,
            approved_end: proposal.proposed_end,
          }),
        );
      expect((await approve(proposal.id)).status).toBe(502);
      expect((await approve(sibling.id)).status).toBe(409);
      expect((await approve(proposal.id)).status).toBe(200);
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).toHaveBeenCalledTimes(2);
      for (const [params] of mocks.insertGoogleCalendarEventForConnection.mock
        .calls) {
        expect(params.proposalId).toBe(proposal.id);
      }
    },
  );

  it("inserts an approved event, stores google_event_id, and logs success", async () => {
    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        timezone: "America/Toronto",
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.google_event_id).toBe("google-event-1");
    expect(
      mocks.claimGoogleCalendarApprovalForAccessToken,
    ).toHaveBeenCalledWith("supabase-access-token", {
      userId: user.id,
      proposalId: proposal.id,
      taskId: proposal.task_id,
      proposedStart: proposal.proposed_start,
      proposedEnd: proposal.proposed_end,
      connectionId: connection.id,
      connectedAt: connection.connected_at,
      calendarId: connection.calendar_id,
      requestSummary: expect.objectContaining({
        proposal_id: proposal.id,
        proposed_start: proposal.proposed_start,
        proposed_end: proposal.proposed_end,
        calendar_id: connection.calendar_id,
        first_write_warning_acknowledged: true,
      }),
    });
    expect(
      mocks.claimGoogleCalendarApprovalForAccessToken.mock
        .invocationCallOrder[0],
    ).toBeLessThan(
      mocks.insertGoogleCalendarEventForConnection.mock.invocationCallOrder[0]!,
    );
    expect(mocks.insertGoogleCalendarEventForConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        proposedEnd: proposal.proposed_end,
        proposedStart: proposal.proposed_start,
        title: "Call dentist tomorrow",
        timezone: "America/Toronto",
      }),
    );
    // Calendar hunt #1: the account side of an approved event lands in ONE
    // transactional call, with the same semantics as placing a block: the
    // proposal is accepted, sibling proposals are superseded, and the task is
    // scheduled.
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).toHaveBeenCalledWith(
      "supabase-access-token",
      proposal.id,
      "google-event-1",
    );
    expect(body.task).toEqual(expect.objectContaining({ status: "scheduled" }));
    expect(
      mocks.createCalendarBlockForProposalForAccessToken,
    ).not.toHaveBeenCalled();
    expect(
      mocks.markTimeBlockProposalAcceptedForAccessToken,
    ).not.toHaveBeenCalled();
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).toHaveBeenCalledWith(
      "supabase-access-token",
      "550e8400-e29b-41d4-a716-446655440701",
      expect.objectContaining({
        errorMessage: null,
        resultStatus: "succeeded",
      }),
    );
  });

  it("creates the event when the browser does not know its time zone", async () => {
    const response = await POST(
      request({ ...approval, timezone: "Etc/Unknown" }),
    );
    expect(response.status).toBe(200);
    // Google refuses a zone that it does not know.
    expect(mocks.insertGoogleCalendarEventForConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        proposedStart: proposal.proposed_start,
        timezone: "UTC",
      }),
    );
  });

  it("keeps the original claim pending when Google might have received the write", async () => {
    mocks.insertGoogleCalendarEventForConnection.mockRejectedValue(
      new Error("Google Calendar event insert failed."),
    );

    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body.ok).toBe(false);
    expect(body.error).toContain("couldn’t confirm");
    expect(body.error).toContain("Approve Google event");
    expect(body.error).toContain("same time");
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
  });

  // Calendar hunt #6: once Google has the event, the write SUCCEEDED. A
  // later account failure must not be logged as a failed write or told to the
  // person as "Local proposal data is unchanged" while the event exists.
  it("says the event exists when Google insert succeeds but the account record fails", async () => {
    mocks.recordGoogleCalendarPlacementForAccessToken.mockRejectedValue(
      new Error("calendar_blocks insert failed."),
    );

    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body.ok).toBe(false);
    expect(body.google_event_created).toBe(true);
    expect(body.error).toContain("is on your Google Calendar");
    expect(body.error).not.toContain("unchanged");
    expect(mocks.insertGoogleCalendarEventForConnection).toHaveBeenCalled();
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).toHaveBeenCalledWith(
      "supabase-access-token",
      "550e8400-e29b-41d4-a716-446655440701",
      expect.objectContaining({
        resultStatus: "succeeded",
        resultSummary: expect.objectContaining({
          google_event_id_stored: false,
          provider_event_id_present: true,
          follow_up: "account_record_failed",
        }),
      }),
    );
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ resultStatus: "failed" }),
    );
  });

  it("still reports success when only the audit follow-up throws after everything landed", async () => {
    mocks.updateExternalWriteEventResultForAccessToken.mockRejectedValueOnce(
      new Error("incident rule failed"),
    );

    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.google_event_id).toBe("google-event-1");
    expect(
      mocks.updateExternalWriteEventResultForAccessToken,
    ).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ resultStatus: "failed" }),
    );
  });

  it.each(["cancelled", "completed", "missed"])(
    "refuses a stale tab's approval after a local block is %s",
    async (status) => {
      mocks.getTimeBlockProposalForAccessToken.mockResolvedValue({
        ...proposal,
        status: "accepted",
      });
      mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue({
        ...block,
        google_event_id: null,
        status,
      });
      const response = await POST(
        request({
          proposal_id: proposal.id,
          approved: true,
          approved_start: proposal.proposed_start,
          approved_end: proposal.proposed_end,
        }),
      );
      expect(response.status).toBe(409);
      expect((await response.json()).error).toContain("no longer on your plan");
      expect(
        mocks.claimGoogleCalendarApprovalForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).not.toHaveBeenCalled();
    },
  );

  it("blocks duplicate event creation when a google_event_id already exists", async () => {
    mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue(block);

    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );

    expect(response.status).toBe(409);
    expect(
      mocks.claimGoogleCalendarApprovalForAccessToken,
    ).not.toHaveBeenCalled();
    expect(mocks.insertGoogleCalendarEventForConnection).not.toHaveBeenCalled();
  });

  const approvalConflict = () =>
    Object.assign(new Error("Calendar approval conflict."), {
      code: "CALENDAR_APPROVAL_CONFLICT",
      checkableAttempts: [],
      heldByEarlierConnection: false,
    });

  // The account gives the same conflict for all of these.
  it.each([
    [
      "the task was finished",
      { ...proposal, task: { ...task, status: "done" } },
      "already finished",
    ],
    [
      "the time moved",
      { ...proposal, proposed_end: "2026-05-10T17:30:00.000Z", task },
      "changed while you were approving it. Check it in Plan",
    ],
    ["nothing changed", { ...proposal, task }, "with an earlier approval"],
  ])("names why the claim was refused when %s", async (_why, row, words) => {
    mocks.claimGoogleCalendarApprovalForAccessToken.mockImplementationOnce(
      async () => {
        mocks.readApproval.mockResolvedValue(row);
        throw approvalConflict();
      },
    );
    const response = await POST(request(approval));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain(words);
    expect(mocks.insertGoogleCalendarEventForConnection).not.toHaveBeenCalled();
  });

  it("keeps the conflict when the second look fails", async () => {
    mocks.claimGoogleCalendarApprovalForAccessToken.mockImplementationOnce(
      async () => {
        mocks.readApproval.mockRejectedValue(new Error("Lost connection"));
        throw approvalConflict();
      },
    );
    const response = await POST(request(approval));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain("with an earlier approval");
  });

  describe("when the account already holds this approval's own event", () => {
    const saved = {
      ...block,
      google_event_id: `lifeos${proposal.id.replace(/-/g, "")}`,
    };
    const savedApproval = {
      ...railApproval,
      proposal_blocks: [saved],
      task: { ...railApproval.task, calendar_blocks: [saved] },
    };

    it("answers that it is done after a lost answer or in an older tab", async () => {
      mocks.readApproval.mockResolvedValue(savedApproval);
      const response = await POST(request(approval));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        // Nobody asked Google, so this is not a new or a confirmed event.
        google_event_already_saved: true,
        google_event_id: saved.google_event_id,
        block: { id: saved.id },
      });
      expect(
        mocks.claimGoogleCalendarApprovalForAccessToken,
      ).not.toHaveBeenCalled();
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).not.toHaveBeenCalled();
    });

    it("answers that it is done when the claim lost to another tab", async () => {
      mocks.claimGoogleCalendarApprovalForAccessToken.mockImplementationOnce(
        async () => {
          mocks.readApproval.mockResolvedValue(savedApproval);
          throw approvalConflict();
        },
      );
      const response = await POST(request(approval));
      expect(response.status).toBe(200);
      expect((await response.json()).google_event_id).toBe(
        saved.google_event_id,
      );
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).not.toHaveBeenCalled();
    });

    it("closes its own attempt when another tab saved the event first", async () => {
      mocks.claimGoogleCalendarApprovalForAccessToken.mockImplementationOnce(
        async () => {
          mocks.readApproval.mockResolvedValue(savedApproval);
          return { id: "this-attempt" };
        },
      );
      const response = await POST(request(approval));
      expect(response.status).toBe(200);
      expect((await response.json()).ok).toBe(true);
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).not.toHaveBeenCalled();
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).toHaveBeenCalledExactlyOnceWith(
        "supabase-access-token",
        "this-attempt",
        expect.objectContaining({
          resultStatus: "failed",
          resultSummary: expect.objectContaining({
            no_write_needed: true,
            provider_event_created: false,
          }),
        }),
      );
    });

    it("does not call it done for another time than the person approved", async () => {
      mocks.readApproval.mockResolvedValue(savedApproval);
      const response = await POST(
        request({
          ...approval,
          approved_start: "2026-05-10T18:00:00.000Z",
          approved_end: "2026-05-10T19:00:00.000Z",
        }),
      );
      expect(response.status).toBe(409);
      expect((await response.json()).error).toContain("time you approved");
    });

    // "Cancel Google event" and a finished session keep the event id.
    it.each(["cancelled", "completed", "missed"])(
      "does not call a %s event done",
      async (status) => {
        mocks.readApproval.mockResolvedValue({
          ...savedApproval,
          proposal_blocks: [{ ...saved, status }],
          task: { ...railApproval.task, calendar_blocks: [] },
        });
        const response = await POST(request(approval));
        expect(response.status).toBe(409);
        expect((await response.json()).error).toContain(
          "no longer on your plan",
        );
        expect(
          mocks.insertGoogleCalendarEventForConnection,
        ).not.toHaveBeenCalled();
      },
    );
  });

  it("refuses a second Google event for a task that already has one (calendar hunt #1)", async () => {
    mocks.claimGoogleCalendarApprovalForAccessToken.mockRejectedValue(
      Object.assign(new Error("Calendar approval conflict"), {
        code: "CALENDAR_APPROVAL_CONFLICT",
      }),
    );

    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error).toContain("conflicts with an earlier approval");
    expect(body.error).toContain("Approve Google event");
    expect(body.error).toContain("Drop it");
    expect(body.error).toContain("reopen Plan an hour");
    expect(
      mocks.claimGoogleCalendarApprovalForAccessToken,
    ).toHaveBeenCalledTimes(1);
    expect(mocks.insertGoogleCalendarEventForConnection).not.toHaveBeenCalled();
  });

  it.each([
    [
      "finished",
      ["stays locked", "before you last reconnected", "second event"],
    ],
    [
      "pending",
      ["may stay locked", "before you last reconnected", "hasn’t confirmed"],
    ],
    [null, ["couldn’t check an earlier approval", "sent nothing this time"]],
  ])(
    "does not promise that waiting helps after a reconnect (%s)",
    async (heldByEarlierConnection, words) => {
      mocks.claimGoogleCalendarApprovalForAccessToken.mockRejectedValue(
        Object.assign(new Error("Calendar approval conflict"), {
          code: "CALENDAR_APPROVAL_CONFLICT",
          checkableAttempts: [],
          heldByEarlierConnection,
        }),
      );
      const response = await POST(
        request({
          proposal_id: proposal.id,
          approved: true,
          approved_start: proposal.proposed_start,
          approved_end: proposal.proposed_end,
        }),
      );
      const { error } = await response.json();
      expect(response.status).toBe(409);
      for (const word of words) expect(error).toContain(word);
      expect(error).toContain("You can still plan this task in LifeOS");
      expect(error).not.toMatch(/hour/);
      expect(
        mocks.insertGoogleCalendarEventForConnection,
      ).not.toHaveBeenCalled();
      expect(
        mocks.updateExternalWriteEventResultForAccessToken,
      ).not.toHaveBeenCalled();
    },
  );

  it("refuses when the approved time is not the time the account holds (calendar hunt #4)", async () => {
    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        // The person moved it later on this device; the account never got it.
        approved_start: "2026-05-10T18:00:00.000Z",
        approved_end: "2026-05-10T19:00:00.000Z",
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error).toContain("time you approved");
    // The account may be a moment behind, or hold a newer time.
    expect(body.error).toContain("Wait a moment and approve again");
    expect(body.error).toContain("reload the page and check the time");
    expect(
      mocks.claimGoogleCalendarApprovalForAccessToken,
    ).not.toHaveBeenCalled();
    expect(mocks.insertGoogleCalendarEventForConnection).not.toHaveBeenCalled();
  });

  it("accepts the same instant written with a numeric offset", async () => {
    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: "2026-05-10T12:00:00.000-04:00",
        approved_end: "2026-05-10T13:00:00.000-04:00",
      }),
    );

    expect(response.status).toBe(200);
  });

  // Calendar hunt #8 (owner option B): a block put on the hour rail is an
  // ACCEPTED proposal that already has a block with no Google event. It goes
  // through the same explicit approval and the same transactional record.
  it("creates the Google event for an accepted rail block that has no event yet", async () => {
    mocks.getTimeBlockProposalForAccessToken.mockResolvedValue({
      ...proposal,
      status: "accepted",
    });
    mocks.getCalendarBlockForProposalForAccessToken.mockResolvedValue({
      ...block,
      google_event_id: null,
    });

    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.insertGoogleCalendarEventForConnection).toHaveBeenCalled();
    expect(
      mocks.recordGoogleCalendarPlacementForAccessToken,
    ).toHaveBeenCalledWith(
      "supabase-access-token",
      proposal.id,
      "google-event-1",
    );
  });

  it("blocks unauthenticated requests", async () => {
    const response = await POST(
      new Request("http://localhost/api/google-calendar/create-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          proposal_id: proposal.id,
          approved: true,
        }),
      }),
    );

    expect(response.status).toBe(401);
    expect(
      mocks.claimGoogleCalendarApprovalForAccessToken,
    ).not.toHaveBeenCalled();
  });

  it("handles unconnected calendar state safely", async () => {
    mocks.getGoogleCalendarStoredConnectionForAccessToken.mockResolvedValue({
      connection: null,
    });

    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );

    expect(response.status).toBe(409);
    expect(mocks.insertGoogleCalendarEventForConnection).not.toHaveBeenCalled();
  });

  it("logs an unexpected failure server-side without echoing it (#670)", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.getTaskForAccessToken.mockRejectedValue(
      new Error("permission denied for table tasks"),
    );

    const response = await POST(
      request({
        proposal_id: proposal.id,
        approved: true,
        approved_start: proposal.proposed_start,
        approved_end: proposal.proposed_end,
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body.error).toBe(
      "Google Calendar write failed. Local proposal data is unchanged. Review connection status and retry.",
    );
    expect(spy).toHaveBeenCalledWith(
      "google-calendar/create-event failed:",
      expect.objectContaining({ message: "permission denied for table tasks" }),
    );
    spy.mockRestore();
  });

  it("returns fixed sign-in copy for a typed auth rejection (#670)", async () => {
    mocks.requireSupabaseServerUser.mockRejectedValue(
      authRejected("invalid claim: missing sub claim"),
    );

    const response = await POST(
      request({ proposal_id: proposal.id, approved: true }),
    );
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body.error).toBe("Sign in before creating Google Calendar events.");
  });
});
