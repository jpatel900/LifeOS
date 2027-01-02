import { CreateGoogleCalendarEventInputSchema } from "@lifeos/schemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GOOGLE_CANCEL_UNCONFIRMED,
  GOOGLE_EVENT_UNCONFIRMED,
} from "../statusVocabulary";
import { createInitialWorkflowState, type WorkflowState } from "../workflow";
import { isKnownTimeZone, openPlacementSince } from "../workflow/planStatus";
import { createCalendarApproval } from "./calendarApproval";

// The browser can lose an answer after Google has already acted. It may then
// say that it does not know. It may not say that the request failed.

const auth = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("../supabase/browser", () => ({
  createSupabaseBrowserClient: () => ({ auth }),
}));
vi.mock("../durability/deliveryReceipts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../durability/deliveryReceipts")>()),
  listReceipts: vi.fn(async () => []),
}));

const ACCOUNT_ID = "550e8400-e29b-41d4-a716-446655440201";
const state = {
  ...createInitialWorkflowState(),
  timeBlockProposals: [
    {
      id: "proposal-1",
      proposed_start: "2999-05-08T14:00:00.000Z",
      proposed_end: "2999-05-08T15:00:00.000Z",
    },
  ],
  calendarBlocks: [
    {
      id: "block-1",
      proposal_id: "proposal-1",
      google_event_id: "lifeos" + "0123456789abcdef".repeat(2),
    },
  ],
} as unknown as WorkflowState;

const applyWorkflowState = vi.fn();
function operations(current = state) {
  return createCalendarApproval({
    stateRef: { current },
    persistedProposalIdByLocalIdRef: {
      current: new Map([["proposal-1", ACCOUNT_ID]]),
    },
    persistedBlockIdByLocalIdRef: {
      current: new Map([["block-1", ACCOUNT_ID]]),
    },
    recordAccountAlias: vi.fn(),
    applyWorkflowState,
    syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
    markPersistedLoadFailure: vi.fn(),
  });
}

const actions = [
  {
    name: "approval",
    act: () => operations().approveProposalGoogleWrite("proposal-1"),
    unconfirmed: GOOGLE_EVENT_UNCONFIRMED,
  },
  {
    name: "cancellation",
    act: () => operations().cancelGoogleCalendarBlock("block-1"),
    unconfirmed: GOOGLE_CANCEL_UNCONFIRMED,
  },
];
const lostAnswers: [string, () => Promise<Response>][] = [
  [
    "a dropped connection",
    async () => {
      throw new TypeError("Failed to fetch");
    },
  ],
  ["an empty 504", async () => new Response(null, { status: 504 })],
  [
    "a 502 page",
    async () => new Response("<html>Bad gateway</html>", { status: 502 }),
  ],
  ["a cut-off 200", async () => new Response('{"ok":true,"goo')],
  ["a cut-off 409", async () => new Response('{"ok":fal', { status: 409 })],
  ["a silent 500", async () => Response.json({ ok: false }, { status: 500 })],
  [
    "a gateway error object",
    async () =>
      Response.json(
        { error: { code: "504", message: "Timed out" } },
        { status: 504 },
      ),
  ],
];

describe("a Google answer the browser cannot read", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    auth.getSession.mockResolvedValue({
      data: { session: { access_token: "synthetic" } },
      error: null,
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  describe.each(actions)("$name", ({ act, unconfirmed }) => {
    it.each(lostAnswers)("does not guess after %s", async (_name, answer) => {
      vi.stubGlobal("fetch", vi.fn(answer));
      expect(await act()).toMatchObject({
        outcome: "failed",
        message: unconfirmed,
      });
      expect(applyWorkflowState).not.toHaveBeenCalled();
    });

    it("keeps the server's own explanation", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json(
            { ok: false, error: "A clear explanation." },
            { status: 502 },
          ),
        ),
      );
      expect((await act()).message).toBe("A clear explanation.");
    });

    it("still says to sign in when nothing was sent", async () => {
      auth.getSession.mockResolvedValue({
        data: { session: null },
        error: null,
      });
      const fetched = vi.fn();
      vi.stubGlobal("fetch", fetched);
      expect(await act()).toMatchObject({
        outcome: "unavailable",
        message: expect.stringContaining("Sign in"),
      });
      expect(fetched).not.toHaveBeenCalled();
    });
  });

  it.each([
    [-330, "2999-05-08T19:30:00.123456+05:30"],
    [240, "2999-05-08T10:00:00.123456-04:00"],
    [0, "2999-05-08T14:00:00.123456+00:00"],
  ])(
    "sends the approved start with the browser's offset and every digit (%s)",
    async (minutesWest, written) => {
      const clock = vi
        .spyOn(Date.prototype, "getTimezoneOffset")
        .mockReturnValue(minutesWest);
      const fetched = vi.fn(async (_path: string, _init: RequestInit) =>
        Response.json({ ok: false, error: "Synthetic" }, { status: 409 }),
      );
      vi.stubGlobal("fetch", fetched);
      const [proposal] = state.timeBlockProposals;
      try {
        await operations({
          ...state,
          timeBlockProposals: [
            {
              ...proposal!,
              proposed_start: "2999-05-08T14:00:00.123456+00:00",
            },
          ],
        }).approveProposalGoogleWrite("proposal-1");
      } finally {
        clock.mockRestore();
      }
      const body = JSON.parse(String(fetched.mock.calls[0]![1].body));
      expect(body.approved_start).toBe(written);
    },
  );

  it("uses the offset of now when the clocks change before the start", async () => {
    const now = Date.parse("2026-10-31T12:00:00Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    // Toronto: summer time until 1 November 2026, 06:00 UTC.
    const offset = vi
      .spyOn(Date.prototype, "getTimezoneOffset")
      .mockImplementation(function (this: Date) {
        return this.getTime() < Date.parse("2026-11-01T06:00:00Z") ? 240 : 300;
      });
    const fetched = vi.fn(async (_path: string, _init: RequestInit) =>
      Response.json({ ok: false, error: "Synthetic" }, { status: 409 }),
    );
    vi.stubGlobal("fetch", fetched);
    const [proposal] = state.timeBlockProposals;
    try {
      await operations({
        ...state,
        timeBlockProposals: [
          {
            ...proposal!,
            proposed_start: "2026-11-02T15:00:00.000Z",
            proposed_end: "2026-11-02T16:00:00.000Z",
          },
        ],
      }).approveProposalGoogleWrite("proposal-1");
    } finally {
      offset.mockRestore();
      clock.mockRestore();
    }
    const written = JSON.parse(
      String(fetched.mock.calls[0]![1].body),
    ).approved_start;
    expect(Date.parse(written)).toBe(Date.parse("2026-11-02T15:00:00.000Z"));
    expect(
      openPlacementSince(new Date(now), "Etc/Unknown", written).toISOString(),
    ).toBe("2026-10-31T04:00:00.000Z");
  });

  it("sends an unknown zone when the browser names none", async () => {
    const zone = vi
      .spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
      .mockReturnValue({} as Intl.ResolvedDateTimeFormatOptions);
    const fetched = vi.fn(async (_path: string, _init: RequestInit) =>
      Response.json({ ok: false, error: "Synthetic" }, { status: 409 }),
    );
    vi.stubGlobal("fetch", fetched);
    try {
      await operations().approveProposalGoogleWrite("proposal-1");
    } finally {
      zone.mockRestore();
    }
    const body = CreateGoogleCalendarEventInputSchema.parse(
      JSON.parse(String(fetched.mock.calls[0]![1].body)),
    );
    // The server then takes the day from the offset in approved_start.
    expect(isKnownTimeZone(body.timezone)).toBe(false);
  });

  describe("when the start passes before the next press", () => {
    const start = Date.parse(state.timeBlockProposals[0]!.proposed_start);
    const lost = async () => {
      throw new TypeError("Failed to fetch");
    };
    const refusal = async () =>
      Response.json({ ok: false, error: "A clear refusal." }, { status: 409 });

    /** One press per answer. The last ones come after the start. */
    async function press(
      before: (() => Promise<Response>)[],
      after: (() => Promise<Response>)[],
    ) {
      const clock = vi.spyOn(Date, "now").mockReturnValue(start - 60_000);
      const fetched =
        vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
      vi.stubGlobal("fetch", fetched);
      let last;
      try {
        for (const answer of before) {
          fetched.mockImplementationOnce(answer);
          last = await operations().approveProposalGoogleWrite("proposal-1");
        }
        clock.mockReturnValue(start + 60_000);
        for (const answer of after) {
          fetched.mockImplementationOnce(answer);
          last = await operations().approveProposalGoogleWrite("proposal-1");
        }
      } finally {
        clock.mockRestore();
      }
      return {
        last,
        readOnly: fetched.mock.calls.map(
          ([, init]) =>
            new Headers(init.headers).get("X-LifeOS-Recover-Only") === "1",
        ),
      };
    }

    it("only looks in Google for a send that is still unclear", async () => {
      expect(await press([lost], [refusal, refusal])).toMatchObject({
        last: { message: "A clear refusal." },
        readOnly: [false, true, true],
      });
    });

    it("goes by the flag of an unclear answer, not by its words", async () => {
      const unclear = async () =>
        Response.json(
          { ok: false, google_event_unconfirmed: true, error: "New words." },
          { status: 502 },
        );
      expect((await press([unclear], [refusal])).readOnly).toEqual([
        false,
        true,
      ]);
    });

    it("still looks when a later press was refused", async () => {
      expect((await press([lost, refusal], [refusal])).readOnly).toEqual([
        false,
        false,
        true,
      ]);
    });

    it("finds the event of a send that was unclear", async () => {
      const found = async () =>
        Response.json({
          ok: true,
          google_event_id: "lifeos" + ACCOUNT_ID.replace(/-/g, ""),
        });
      expect(await press([lost], [found, refusal])).toMatchObject({
        // The second press has nothing left to look for.
        last: { message: expect.stringContaining("Choose a future time") },
        readOnly: [false, true],
      });
      expect(applyWorkflowState).toHaveBeenCalledTimes(1);
    });

    it.each(["unclear", "retry"])(
      "keeps what it knows when another time is pressed in between (%s)",
      async (kind) => {
        const [proposal] = state.timeBlockProposals;
        const moved = operations({
          ...state,
          timeBlockProposals: [
            {
              ...proposal!,
              proposed_start: "2999-05-09T14:00:00.000Z",
              proposed_end: "2999-05-09T15:00:00.000Z",
            },
          ],
        });
        const answer = async () =>
          kind === "unclear"
            ? lost()
            : Response.json(
                { ok: false, google_event_created: true, error: "Not saved." },
                { status: 502 },
              );
        await press([answer], []);
        vi.stubGlobal("fetch", vi.fn(answer));
        await moved.approveProposalGoogleWrite("proposal-1");
        expect((await press([], [refusal])).readOnly).toEqual([true]);
      },
    );

    it("still honours a note from before an update", async () => {
      window.sessionStorage.setItem(
        "lifeos.google-retry." + ACCOUNT_ID,
        JSON.stringify([start, start + 3_600_000]),
      );
      expect((await press([refusal], [refusal])).readOnly).toEqual([
        true,
        true,
      ]);
    });

    it("sends nothing when this tab cannot keep a note", async () => {
      const keep = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(() => {
          throw new Error("Storage is off");
        });
      try {
        expect(await press([lost], [refusal])).toMatchObject({
          last: { message: expect.stringContaining("Choose a future time") },
          readOnly: [false],
        });
      } finally {
        keep.mockRestore();
      }
    });

    it("removes only notes of times that ended more than a day ago", async () => {
      const note = (id: string, end: number) =>
        window.sessionStorage.setItem(
          "lifeos.google-unclear." + id,
          JSON.stringify([end - 3_600_000, end]),
        );
      note("past", start - 90_000_000);
      note("recent", start - 3_600_000);
      await press([lost], []);
      expect(
        Object.keys(window.sessionStorage)
          .map((name) => name.split(".")[2])
          .sort(),
      ).toEqual([ACCOUNT_ID, "recent"].sort());
    });

    it("sends nothing when the earlier press was clearly refused", async () => {
      expect(await press([refusal], [refusal])).toMatchObject({
        last: { message: expect.stringContaining("Choose a future time") },
        readOnly: [false],
      });
    });
  });

  it("lets the same time be approved again as a normal send", async () => {
    const fetched = vi.fn(async (_path: string, _init: RequestInit) => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetched);
    const ops = operations();
    await ops.approveProposalGoogleWrite("proposal-1");
    await ops.approveProposalGoogleWrite("proposal-1");
    expect(fetched).toHaveBeenCalledTimes(2);
    for (const [, init] of fetched.mock.calls) {
      expect(init.headers).not.toHaveProperty("X-LifeOS-Recover-Only");
    }
  });
});
