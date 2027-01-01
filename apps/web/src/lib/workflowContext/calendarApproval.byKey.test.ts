import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pinPlanningDay } from "@/__tests__/helpers/pinPlanningDay";
import {
  acceptLatestDraft,
  captureWorkflow,
  planLatestActiveTask,
  workflowSeed,
} from "@/__tests__/helpers/workflowReachability";
import { clearReceipts, keepReceipt } from "../durability/deliveryReceipts";
import { GOOGLE_EVENT_ALREADY_SAVED } from "../statusVocabulary";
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
const TASK = "550e8400-e29b-41d4-a716-446655440301";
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

describe("a rail approval in flight", () => {
  pinPlanningDay();

  /** What a refresh does: every row comes back under its account id. */
  function withAccountIds(plan: ReturnType<typeof workflowSeed>) {
    return {
      ...plan,
      tasks: plan.tasks.map((task) => ({ ...task, id: TASK })),
      timeBlockProposals: plan.timeBlockProposals.map((item) => ({
        ...item,
        id: RIGHT,
        task_id: TASK,
      })),
      calendarBlocks: plan.calendarBlocks.map((item) => ({
        ...item,
        id: RIGHT,
        proposal_id: RIGHT,
        task_id: TASK,
      })),
    };
  }

  function signInAfter(change: () => void) {
    auth.getSession.mockImplementationOnce(async () => {
      change();
      return { data: { session: { access_token: "synthetic" } }, error: null };
    });
  }

  function setup(id = RIGHT) {
    const plan = planLatestActiveTask(
      acceptLatestDraft(
        captureWorkflow(workflowSeed(), "Write the grant report"),
      ),
      11,
    );
    const block = plan.calendarBlocks[0]!;
    const proposal = plan.timeBlockProposals.find(
      (item) => item.id === block.proposal_id,
    )!;
    block.proposal_id = id;
    proposal.id = id;
    if (id !== RIGHT) {
      delete block.placement_write_id;
      plan.timeBlockProposals = [proposal];
    }
    const stateRef = { current: plan };
    const applyWorkflowState = vi.fn();
    const syncPersistedWorkflowRows = vi.fn().mockResolvedValue(undefined);
    const ops = createCalendarApproval({
      stateRef,
      persistedProposalIdByLocalIdRef: {
        current: new Map([["proposal-7", RIGHT]]),
      },
      persistedBlockIdByLocalIdRef: { current: new Map() },
      recordAccountAlias: vi.fn(),
      applyWorkflowState,
      syncPersistedWorkflowRows,
      markPersistedLoadFailure: vi.fn(),
    });
    return {
      plan,
      block,
      stateRef,
      applyWorkflowState,
      syncPersistedWorkflowRows,
      approve: () => ops.approveProposalGoogleWrite(id),
    };
  }

  it("stops a local move while the session is loading", async () => {
    const { plan, block, stateRef, approve } = setup();
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    auth.getSession.mockImplementationOnce(async () => {
      const end = new Date(Date.parse(block.end_at) + 60000).toISOString();
      stateRef.current = {
        ...plan,
        calendarBlocks: [{ ...block, end_at: end }],
        timeBlockProposals: plan.timeBlockProposals.map((item) =>
          item.id === RIGHT ? { ...item, proposed_end: end } : item,
        ),
      };
      return { data: { session: { access_token: "synthetic" } }, error: null };
    });

    expect(await approve()).toMatchObject({
      outcome: "failed",
      message:
        "This time changed while you were approving it. Check it in Plan, then press “Approve Google event” again.",
    });
    expect(fetched).not.toHaveBeenCalled();
  });

  it("stops a finished task after a refresh gave it its account id", async () => {
    const { plan, stateRef, approve } = setup("proposal-7");
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    signInAfter(() => {
      const fresh = withAccountIds(plan);
      stateRef.current = {
        ...fresh,
        tasks: fresh.tasks.map((task) => ({
          ...task,
          status: "done" as const,
        })),
      };
    });

    expect(await approve()).toMatchObject({
      outcome: "failed",
      message:
        "This task is already finished. To plan more work on it, add a new task.",
    });
    expect(fetched).not.toHaveBeenCalled();
  });

  it.each([
    ["its own", `lifeos${RIGHT.replace(/-/g, "")}`, "created"],
    ["another", `lifeos${WRONG.replace(/-/g, "")}`, "failed"],
  ])(
    "counts only the approval's own event as saved while signing in (%s)",
    async (_whose, eventId, outcome) => {
      const { plan, stateRef, approve } = setup("proposal-7");
      const fetched = vi.fn();
      vi.stubGlobal("fetch", fetched);
      signInAfter(() => {
        const fresh = withAccountIds(plan);
        stateRef.current = {
          ...fresh,
          calendarBlocks: fresh.calendarBlocks.map((item) => ({
            ...item,
            google_event_id: eventId,
          })),
        };
      });

      const result = await approve();
      expect(result.outcome).toBe(outcome);
      expect(result.message === GOOGLE_EVENT_ALREADY_SAVED).toBe(
        outcome === "created",
      );
      expect(fetched).not.toHaveBeenCalled();
    },
  );

  it.each([true, undefined])(
    "says created only for an event that was sent or checked now (saved before: %s)",
    async (saved) => {
      const { approve, syncPersistedWorkflowRows } = setup("proposal-7");
      signInAfter(() => {});
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({
            ok: true,
            google_event_already_saved: saved,
            google_event_id: "synthetic-event",
          }),
        ),
      );
      const result = await approve();
      expect(result.outcome).toBe("created");
      expect(result.message === GOOGLE_EVENT_ALREADY_SAVED).toBe(
        saved === true,
      );
      expect(syncPersistedWorkflowRows).toHaveBeenCalledTimes(1);
    },
  );

  it("still sends an unchanged plan after a refresh gave it its account id", async () => {
    const { plan, stateRef, approve } = setup("proposal-7");
    const fetched = vi.fn(async (_url: string, _init: { body: string }) =>
      Response.json({ ok: false }, { status: 500 }),
    );
    vi.stubGlobal("fetch", fetched);
    signInAfter(() => {
      stateRef.current = withAccountIds(plan);
    });

    await approve();
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetched.mock.calls[0]![1].body).proposal_id).toBe(RIGHT);
  });

  it("still sends it when the refresh has not got the block yet", async () => {
    const { plan, block, stateRef, approve, applyWorkflowState } =
      setup("proposal-7");
    const fetched = vi.fn(async () =>
      Response.json({ ok: true, google_event_id: "synthetic-event" }),
    );
    vi.stubGlobal("fetch", fetched);
    signInAfter(() => {
      // The block is unsent, so it keeps its own id and both old names.
      stateRef.current = {
        ...withAccountIds(plan),
        calendarBlocks: plan.calendarBlocks,
        accountIdByLocalId: {
          ...plan.accountIdByLocalId,
          tasks: { [block.task_id!]: TASK },
          proposals: { "proposal-7": RIGHT },
        },
      };
    });

    expect(await approve()).toMatchObject({ outcome: "created" });
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(applyWorkflowState).toHaveBeenCalledWith(
      expect.objectContaining({
        calendarBlocks: [
          expect.objectContaining({
            id: block.id,
            google_event_id: "synthetic-event",
          }),
        ],
      }),
    );
  });

  it.each(["has its account id", "has left the page"])(
    "shows the event when the row %s by the time Google answers",
    async (change) => {
      const {
        plan,
        stateRef,
        approve,
        applyWorkflowState,
        syncPersistedWorkflowRows,
      } = setup("proposal-7");
      signInAfter(() => {});
      vi.stubGlobal("fetch", async () => {
        stateRef.current =
          change === "has left the page"
            ? createInitialWorkflowState()
            : withAccountIds(plan);
        return Response.json({ ok: true, google_event_id: "synthetic-event" });
      });

      expect(await approve()).toMatchObject({
        outcome: "created",
        message: expect.stringContaining("created from your approved proposal"),
      });
      expect(syncPersistedWorkflowRows).toHaveBeenCalledTimes(1);
      if (change === "has its account id")
        expect(applyWorkflowState).toHaveBeenCalledWith(
          expect.objectContaining({
            calendarBlocks: [
              expect.objectContaining({
                id: RIGHT,
                google_event_id: "synthetic-event",
              }),
            ],
          }),
        );
    },
  );

  it("does not speak of a newer plan when a refresh already brought the event", async () => {
    const { plan, stateRef, approve } = setup("proposal-7");
    signInAfter(() => {});
    vi.stubGlobal("fetch", async () => {
      const fresh = withAccountIds(plan);
      stateRef.current = {
        ...fresh,
        calendarBlocks: fresh.calendarBlocks.map((item) => ({
          ...item,
          google_event_id: "synthetic-event",
        })),
      };
      return Response.json({ ok: true, google_event_id: "synthetic-event" });
    });

    expect(await approve()).toMatchObject({
      outcome: "created",
      message: expect.stringContaining("created from your approved proposal"),
    });
  });

  it("keeps a local finish when an older server returns success", async () => {
    const {
      plan,
      stateRef,
      approve,
      applyWorkflowState,
      syncPersistedWorkflowRows,
    } = setup();
    auth.getSession.mockResolvedValueOnce({
      data: { session: { access_token: "synthetic" } },
      error: null,
    });
    vi.stubGlobal("fetch", async () => {
      stateRef.current = {
        ...plan,
        tasks: plan.tasks.map((task) => ({ ...task, status: "done" as const })),
      };
      return Response.json({ ok: true, google_event_id: "synthetic-event" });
    });

    expect(await approve()).toMatchObject({
      outcome: "created",
      message: expect.stringContaining("kept your latest plan"),
    });
    expect(stateRef.current.tasks[0]?.status).toBe("done");
    expect(applyWorkflowState).not.toHaveBeenCalled();
    expect(syncPersistedWorkflowRows).not.toHaveBeenCalled();
  });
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
