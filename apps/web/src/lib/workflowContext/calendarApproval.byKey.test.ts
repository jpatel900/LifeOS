import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { clearReceipts, keepReceipt } from "../durability/deliveryReceipts";
import { createInitialWorkflowState, type WorkflowState } from "../workflow";
import { createCalendarApproval } from "./calendarApproval";

// Google approval waits for the session first. A refresh in that wait takes the
// row off the page, and its key with it. The number it had may name another
// tab's row, so the row that the person approved must be the one that is sent.

const auth = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("../supabase/browser", () => ({
  createSupabaseBrowserClient: () => ({ auth }),
}));

const RIGHT = "550e8400-e29b-41d4-a716-446655440201";
const WRONG = "550e8400-e29b-41d4-a716-446655440202";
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
      placement_write_id: "placement",
      google_event_id: "lifeos" + "0123456789abcdef".repeat(2),
    },
  ],
} as unknown as WorkflowState;

afterEach(async () => {
  vi.unstubAllGlobals();
  await clearReceipts();
});

it.each([
  [
    "approves",
    "proposal_id",
    (ops: ReturnType<typeof createCalendarApproval>) =>
      ops.approveProposalGoogleWrite("proposal-1"),
  ],
  [
    "cancels",
    "calendar_block_id",
    (ops: ReturnType<typeof createCalendarApproval>) =>
      ops.cancelGoogleCalendarBlock("block-1"),
  ],
] as const)(
  "%s only the row that was on the page",
  async (_name, field, act) => {
    const fetched = vi.fn<
      (url: string, init: { body: string }) => Promise<Response>
    >(async () => new Response(JSON.stringify({ ok: false }), { status: 500 }));
    vi.stubGlobal("fetch", fetched);
    const sent = () =>
      fetched.mock.calls.map(([, { body }]) => JSON.parse(body)[field]);
    const stateRef = { current: state };
    const wrong = {
      current: new Map([
        ["proposal-1", WRONG],
        ["block-1", WRONG],
      ]),
    };
    const run = () => {
      stateRef.current = state;
      auth.getSession.mockImplementationOnce(async () => {
        stateRef.current = createInitialWorkflowState();
        return {
          data: { session: { access_token: "synthetic" } },
          error: null,
        };
      });
      return act(
        createCalendarApproval({
          stateRef,
          persistedProposalIdByLocalIdRef: wrong,
          persistedBlockIdByLocalIdRef: wrong,
          recordAccountAlias: vi.fn(),
          applyWorkflowState: vi.fn(),
          syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
          markPersistedLoadFailure: vi.fn(),
        }),
      );
    };
    expect(await run()).toMatchObject({ outcome: "unavailable" });
    expect(sent()).toEqual([]);

    await keepReceipt({
      key: "placement",
      parent: "plan_placement",
      ids: { proposalId: RIGHT, blockId: RIGHT },
      owner: null,
      not_for: [],
      delivered_at: new Date().toISOString(),
    });
    await run();
    expect(sent()).toEqual([RIGHT]);
  },
);

// A reload empties what the tab remembers. The receipt is still on the device,
// and the person can press the button before the page has read it again.
it.each([
  [
    "approves",
    (ops: ReturnType<typeof createCalendarApproval>) =>
      ops.approveProposalGoogleWrite("proposal-1"),
  ],
  [
    "cancels",
    (ops: ReturnType<typeof createCalendarApproval>) =>
      ops.cancelGoogleCalendarBlock("block-1"),
  ],
] as const)("%s right after a reload", async (_name, act) => {
  await keepReceipt({
    key: "placement",
    parent: "plan_placement",
    ids: { proposalId: RIGHT, blockId: RIGHT },
    owner: null,
    not_for: [],
    delivered_at: new Date().toISOString(),
  });
  vi.resetModules();
  const reloaded = await import("./calendarApproval");
  const fetched = vi.fn(
    async (_url: string, _init: { body: string }) =>
      new Response(JSON.stringify({ ok: false }), { status: 500 }),
  );
  vi.stubGlobal("fetch", fetched);
  auth.getSession.mockResolvedValueOnce({
    data: { session: { access_token: "synthetic" } },
    error: null,
  });
  await act(
    reloaded.createCalendarApproval({
      stateRef: { current: state },
      persistedProposalIdByLocalIdRef: { current: new Map() },
      persistedBlockIdByLocalIdRef: { current: new Map() },
      recordAccountAlias: vi.fn(),
      applyWorkflowState: vi.fn(),
      syncPersistedWorkflowRows: vi.fn().mockResolvedValue(undefined),
      markPersistedLoadFailure: vi.fn(),
    }),
  );
  expect(fetched).toHaveBeenCalledTimes(1);
  expect(fetched.mock.calls[0]![1].body).toContain(RIGHT);
});
