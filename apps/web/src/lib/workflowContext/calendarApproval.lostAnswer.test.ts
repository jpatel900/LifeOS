import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GOOGLE_CANCEL_UNCONFIRMED,
  GOOGLE_EVENT_UNCONFIRMED,
} from "../statusVocabulary";
import { createInitialWorkflowState, type WorkflowState } from "../workflow";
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
function operations() {
  return createCalendarApproval({
    stateRef: { current: state },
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
