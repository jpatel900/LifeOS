import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CalendarPage from "../app/calendar/page";
import { WorkflowProvider } from "@/lib/WorkflowContext";
import {
  GOOGLE_CALENDAR_NOT_SET_UP,
  GOOGLE_CALENDAR_UNAVAILABLE_HERE,
} from "@/lib/statusVocabulary";
import { applyGoogleCalendarWriteResult } from "@/lib/workflow";
import {
  acceptLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "./helpers/workflowReachability";

vi.mock("next/navigation", () => ({
  usePathname: () => "/calendar",
  useRouter: () => ({ push: vi.fn() }),
}));

const STORAGE_KEY = "lifeos.phase2.workflow";
const PROPOSAL_UUID = "3f2c8a34-9b1e-4c5d-8e2f-1a2b3c4d5e6f";
const BLOCK_UUID = "9d8c7b6a-5f4e-4d3c-9b2a-0f1e2d3c4b5a";
const GOOGLE_EVENT_ID = `lifeos${"a1b2c3d4".repeat(4)}`;
const TASK_TITLE = "Sponsor recap block";

const mocks = vi.hoisted(() => ({
  createSupabaseBrowserClient: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock("@/lib/supabase/browser", () => ({
  createSupabaseBrowserClient: mocks.createSupabaseBrowserClient,
}));

interface FetchCall {
  url: string;
  body: Record<string, unknown> | null;
}

function jsonResponse(status: number, payload: unknown) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function connectedResponse() {
  return jsonResponse(200, {
    ok: true,
    configured: true,
    status: "connected",
    connection: null,
    message: "Google Calendar is connected.",
  });
}

function stubFetch(
  handlers: Record<string, (call: FetchCall, index: number) => Response>,
) {
  const calls: FetchCall[] = [];
  const perUrlCounts = new Map<string, number>();

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : null;
      const call: FetchCall = { url, body };
      calls.push(call);

      const key = Object.keys(handlers).find((candidate) =>
        url.includes(candidate),
      );
      if (!key) {
        return jsonResponse(404, { ok: false, error: `No handler for ${url}` });
      }

      const index = perUrlCounts.get(key) ?? 0;
      perUrlCounts.set(key, index + 1);
      return handlers[key](call, index);
    }),
  );

  return calls;
}

function stateWithSyncedProposal() {
  const state = acceptLatestDraft(captureWorkflow(workflowSeed(), TASK_TITLE));
  // Simulate account-synced rows: persisted proposals arrive with UUID ids.
  return {
    ...state,
    timeBlockProposals: state.timeBlockProposals.map((proposal) => ({
      ...proposal,
      id: PROPOSAL_UUID,
    })),
  };
}

function stateWithGoogleScheduledBlock(eventId: string = GOOGLE_EVENT_ID) {
  const state = applyGoogleCalendarWriteResult(
    stateWithSyncedProposal(),
    PROPOSAL_UUID,
    eventId,
  );
  return {
    ...state,
    calendarBlocks: state.calendarBlocks.map((block) =>
      block.proposal_id === PROPOSAL_UUID
        ? { ...block, id: BLOCK_UUID }
        : block,
    ),
  };
}

// CalendarPage is an async Server Component (Next 15 `searchParams` is a
// Promise) — resolve it before handing the element to `render`.
async function renderPlanStage(
  state: ReturnType<typeof stateWithSyncedProposal>,
) {
  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  const calendarPageElement = await CalendarPage({
    searchParams: Promise.resolve({}),
  });
  return render(<WorkflowProvider>{calendarPageElement}</WorkflowProvider>);
}

// C2-S6 (#687): `/calendar` is a flag-gated redirect shim now — this file
// exercises the LEGACY cockpit plan screen's Google Calendar approval bridge
// directly (the only place this flow has any test coverage — no flag-on e2e
// exists for it yet, see the lane contract), which only renders under the
// #590 rollback (NEXT_PUBLIC_MOMENTS_HOME=false).
const ORIGINAL_MOMENTS_HOME = process.env.NEXT_PUBLIC_MOMENTS_HOME;

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/calendar");
  process.env.NEXT_PUBLIC_MOMENTS_HOME = "false";

  mocks.getSession.mockResolvedValue({
    data: { session: { access_token: "supabase-access-token" } },
    error: null,
  });
  mocks.createSupabaseBrowserClient.mockReturnValue({
    auth: { getSession: mocks.getSession },
  });
});

afterEach(() => {
  if (ORIGINAL_MOMENTS_HOME === undefined) {
    delete process.env.NEXT_PUBLIC_MOMENTS_HOME;
  } else {
    process.env.NEXT_PUBLIC_MOMENTS_HOME = ORIGINAL_MOMENTS_HOME;
  }
});

describe("Google Calendar approval bridge", () => {
  it("disables the approve button with a plain-language reason when Google is not configured", async () => {
    stubFetch({
      "/api/google-calendar/connection": () =>
        jsonResponse(200, {
          ok: true,
          configured: false,
          status: "disconnected",
          message: "Google Calendar is not configured on this server.",
        }),
    });

    await renderPlanStage(stateWithSyncedProposal());

    const approveButton = await screen.findByRole("button", {
      name: `Approve Google event for ${TASK_TITLE}`,
    });
    await waitFor(() => {
      expect(approveButton).toBeDisabled();
    });
    expect(screen.getByText(GOOGLE_CALENDAR_NOT_SET_UP)).toBeDefined();
  });

  it("keeps the bridge disabled when LifeOS has no account connection", async () => {
    mocks.createSupabaseBrowserClient.mockReturnValue(null);
    stubFetch({});

    await renderPlanStage(stateWithSyncedProposal());

    const approveButton = await screen.findByRole("button", {
      name: `Approve Google event for ${TASK_TITLE}`,
    });
    await waitFor(() => {
      expect(approveButton).toBeDisabled();
    });
    expect(screen.getByText(GOOGLE_CALENDAR_UNAVAILABLE_HERE)).toBeDefined();
  });

  it("remembers only an exact Google receipt after reopening the page", async () => {
    const state = stateWithSyncedProposal();
    const proposal = state.timeBlockProposals[0]!;
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse(proposal.proposed_start) - 60000);
    const headers: (string | null)[] = [];
    stubFetch({
      "/api/google-calendar/connection": connectedResponse,
      "/api/google-calendar/create-event": () => {
        const init = vi.mocked(fetch).mock.calls.at(-1)?.[1];
        headers.push(new Headers(init?.headers).get("X-LifeOS-Recover-Only"));
        return jsonResponse(502, {
          ok: false,
          google_event_created: true,
          error: "Synthetic receipt",
        });
      },
    });
    try {
      for (const n of [1, 2]) {
        const mounted = await renderPlanStage(state);
        const button = await screen.findByRole("button", {
          name: "Approve Google event for " + TASK_TITLE,
        });
        await waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
        await screen.findByText("Synthetic receipt");
        expect(headers).toHaveLength(n);
        mounted.unmount();
        clock.mockReturnValue(Date.parse(proposal.proposed_start) + 60000);
      }
      expect(headers).toEqual([null, "1"]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([true, false])(
    "only releases a confirmed gone receipt before the start (future=%s)",
    async (future) => {
      const state = stateWithSyncedProposal();
      const start = Date.parse(state.timeBlockProposals[0]!.proposed_start);
      const clock = vi.spyOn(Date, "now").mockReturnValue(start - 60000);
      const headers: (string | null)[] = [];
      stubFetch({
        "/api/google-calendar/connection": connectedResponse,
        "/api/google-calendar/create-event": () => {
          const init = vi.mocked(fetch).mock.calls.at(-1)?.[1];
          headers.push(new Headers(init?.headers).get("X-LifeOS-Recover-Only"));
          return headers.length === 1
            ? jsonResponse(502, {
                ok: false,
                google_event_created: true,
                error: "Receipt 1",
              })
            : jsonResponse(409, {
                ok: false,
                google_event_gone: true,
                error: "Receipt " + headers.length,
              });
        },
      });
      try {
        for (const n of [1, 2, 3]) {
          if (n === 2 && !future) clock.mockReturnValue(start + 60000);
          const mounted = await renderPlanStage(state);
          const approve = await screen.findByRole("button", {
            name: "Approve Google event for " + TASK_TITLE,
          });
          await waitFor(() => expect(approve).toBeEnabled());
          fireEvent.click(approve);
          await screen.findByText("Receipt " + n);
          expect(headers).toHaveLength(n);
          mounted.unmount();
        }
        expect(headers).toEqual([null, "1", future ? null : "1"]);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("announces the server refusal beside the affected approval", async () => {
    const state = stateWithSyncedProposal();
    const start = Date.parse(state.timeBlockProposals[0]!.proposed_start);
    const clock = vi.spyOn(Date, "now").mockReturnValue(start - 60000);
    const reason = "This task is already finished.";
    stubFetch({
      "/api/google-calendar/connection": connectedResponse,
      "/api/google-calendar/create-event": () =>
        jsonResponse(409, { ok: false, error: reason }),
    });
    try {
      await renderPlanStage(state);
      const approve = await screen.findByRole("button", {
        name: `Approve Google event for ${TASK_TITLE}`,
      });
      await waitFor(() => expect(approve).toBeEnabled());
      fireEvent.click(approve);
      expect(await screen.findByText(reason)).toHaveAttribute("role", "alert");
      expect(approve).toHaveAccessibleDescription(reason);
    } finally {
      clock.mockRestore();
    }
  });

  it("refuses an expired draft without sending a Google event request", async () => {
    const calls = stubFetch({
      "/api/google-calendar/connection": connectedResponse,
    });
    const state = stateWithSyncedProposal();
    state.timeBlockProposals[0]!.proposed_start = new Date(
      Date.now() - 7200000,
    ).toISOString();
    state.timeBlockProposals[0]!.proposed_end = new Date(
      Date.now() - 3600000,
    ).toISOString();
    await renderPlanStage(state);
    const approve = await screen.findByRole("button", {
      name: `Approve Google event for ${TASK_TITLE}`,
    });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    expect(await screen.findByText(/Choose a future time/)).toBeDefined();
    expect(calls.some((call) => call.url.includes("/create-event"))).toBe(
      false,
    );
  });

  it("creates the Google event from an explicit approval and surfaces the cancel control", async () => {
    const calls = stubFetch({
      "/api/google-calendar/connection": connectedResponse,
      "/api/google-calendar/create-event": () =>
        jsonResponse(200, {
          ok: true,
          google_event_id: GOOGLE_EVENT_ID,
          block: { id: BLOCK_UUID },
          proposal: { id: PROPOSAL_UUID },
        }),
    });

    await renderPlanStage(stateWithSyncedProposal());

    const approveButton = await screen.findByRole("button", {
      name: `Approve Google event for ${TASK_TITLE}`,
    });
    await waitFor(() => {
      expect(approveButton).toBeEnabled();
    });
    fireEvent.click(approveButton);

    expect(
      await screen.findByText(
        "Google Calendar event created from your approved proposal.",
      ),
    ).toBeDefined();

    const writeCall = calls.find((call) =>
      call.url.includes("/api/google-calendar/create-event"),
    );
    expect(writeCall?.body).toMatchObject({
      proposal_id: PROPOSAL_UUID,
      approved: true,
      acknowledge_first_write_warning: false,
    });
    // Calendar hunt #4: the approval carries the time shown on screen.
    expect(typeof writeCall?.body?.approved_start).toBe("string");
    expect(typeof writeCall?.body?.approved_end).toBe("string");
    expect(
      new Date(String(writeCall?.body?.approved_end)).getTime(),
    ).toBeGreaterThan(
      new Date(String(writeCall?.body?.approved_start)).getTime(),
    );

    expect(
      await screen.findByRole("button", {
        name: `Cancel Google event for ${TASK_TITLE}`,
      }),
    ).toBeDefined();
  });

  it("walks through the first-write warning acknowledgement before creating the event", async () => {
    const calls = stubFetch({
      "/api/google-calendar/connection": connectedResponse,
      "/api/google-calendar/create-event": (_call, index) =>
        index === 0
          ? jsonResponse(428, {
              ok: false,
              error:
                "Acknowledge the first Google Calendar write warning before creating the first event.",
              first_write_warning_required: true,
            })
          : jsonResponse(200, {
              ok: true,
              google_event_id: GOOGLE_EVENT_ID,
              block: { id: BLOCK_UUID },
              proposal: { id: PROPOSAL_UUID },
            }),
    });

    await renderPlanStage(stateWithSyncedProposal());

    const approveButton = await screen.findByRole("button", {
      name: `Approve Google event for ${TASK_TITLE}`,
    });
    await waitFor(() => {
      expect(approveButton).toBeEnabled();
    });
    fireEvent.click(approveButton);

    const acknowledgeButton = await screen.findByRole("button", {
      name: "Acknowledge and create Google event",
    });
    expect(
      screen.getByText(
        "Acknowledge the first Google Calendar write warning before creating the first event.",
      ),
    ).toBeDefined();

    fireEvent.click(acknowledgeButton);

    expect(
      await screen.findByText(
        "Google Calendar event created from your approved proposal.",
      ),
    ).toBeDefined();

    const writeCalls = calls.filter((call) =>
      call.url.includes("/api/google-calendar/create-event"),
    );
    expect(writeCalls).toHaveLength(2);
    expect(writeCalls[0].body?.acknowledge_first_write_warning).toBe(false);
    expect(writeCalls[1].body?.acknowledge_first_write_warning).toBe(true);
  });

  it("shows the drift message and keeps the block unchanged on a 409 cancel response", async () => {
    const driftMessage =
      "This Google Calendar event does not carry a matching LifeOS provenance marker. Cancel was aborted.";
    const calls = stubFetch({
      "/api/google-calendar/connection": connectedResponse,
      "/api/google-calendar/cancel-event": () =>
        jsonResponse(409, { ok: false, error: driftMessage }),
    });

    await renderPlanStage(stateWithGoogleScheduledBlock());

    const cancelButton = await screen.findByRole("button", {
      name: `Cancel Google event for ${TASK_TITLE}`,
    });
    await waitFor(() => {
      expect(cancelButton).toBeEnabled();
    });
    fireEvent.click(cancelButton);

    expect(await screen.findByText(driftMessage)).toBeDefined();

    const cancelCall = calls.find((call) =>
      call.url.includes("/api/google-calendar/cancel-event"),
    );
    expect(cancelCall?.body).toMatchObject({
      calendar_block_id: BLOCK_UUID,
      approved: true,
    });
    // The block stays scheduled locally, so the cancel control remains.
    expect(
      screen.getByRole("button", {
        name: `Cancel Google event for ${TASK_TITLE}`,
      }),
    ).toBeDefined();
  });

  it.each([
    { notFound: false, expected: "Google Calendar event cancelled." },
    {
      notFound: true,
      expected:
        "LifeOS couldn't find this event on the connected calendar. If you made it with another Google account, delete it there.",
    },
  ])(
    "releases the local task and reports the Google result (not found: $notFound)",
    async ({ notFound, expected }) => {
      stubFetch({
        "/api/google-calendar/connection": connectedResponse,
        "/api/google-calendar/cancel-event": () =>
          jsonResponse(200, {
            ok: true,
            block: { id: BLOCK_UUID },
            event_already_gone: false,
            event_not_found: notFound,
            ...(notFound ? { message: expected } : {}),
          }),
      });

      await renderPlanStage(stateWithGoogleScheduledBlock());

      const cancelButton = await screen.findByRole("button", {
        name: `Cancel Google event for ${TASK_TITLE}`,
      });
      await waitFor(() => {
        expect(cancelButton).toBeEnabled();
      });
      fireEvent.click(cancelButton);

      expect(await screen.findByText(expected)).toBeDefined();
      if (notFound) {
        const alert = screen.getByText(expected).closest('[role="alert"]');
        expect(alert).toHaveClass("bg-[var(--amb-sf)]");
        fireEvent.click(
          screen.getByRole("button", { name: "Dismiss calendar warning" }),
        );
        expect(screen.queryByText(expected)).toBeNull();
      } else {
        expect(screen.getByText(expected)).toHaveAttribute("role", "status");
      }
      expect(
        screen.queryByRole("button", {
          name: `Cancel Google event for ${TASK_TITLE}`,
        }),
      ).toBeNull();
    },
  );

  it("offers no cancel control for events LifeOS does not own", async () => {
    stubFetch({
      "/api/google-calendar/connection": connectedResponse,
    });

    await renderPlanStage(
      stateWithGoogleScheduledBlock("external-event-id-123"),
    );

    expect(await screen.findByTestId("google-approval-bridge")).toBeDefined();
    expect(
      screen.queryByRole("button", {
        name: `Cancel Google event for ${TASK_TITLE}`,
      }),
    ).toBeNull();
  });
});
