import "fake-indexeddb/auto";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkflowProvider, useWorkflow } from "@/lib/WorkflowContext";
import {
  ProposalAlreadyDecidedError,
  ProposalSkippedError,
} from "@/lib/workflow/droppedProposal";
import * as writes from "@/lib/durability/durableWrites";
import * as journal from "@/lib/durability/pendingWriteJournal";
import {
  getDeviceAccount,
  setDeviceAccount,
} from "@/lib/durability/deviceAccount";
import { trackSnapshotChanges } from "@/lib/workflowContext/snapshotOwnership";
import { STORAGE_KEY } from "@/lib/workflowContext/reducerCore";
import {
  acceptLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "./helpers/workflowReachability";

const { clearPendingWrites, listPendingWrites, markPendingWriteSynced } =
  journal;

// A tab that already read the account is not paused when the connection drops.
// Its next decision still has to reach the device queue, not a dead request.

const owner = "22222222-2222-4222-8222-222222222222";
const day = "2026-08-01T00:00:00.000Z";
const area = {
  id: "11111111-1111-4111-8111-111111111111",
  user_id: owner,
  name: "Main Job",
  slug: "main-job",
  color: "#4c80cd",
  description: null,
  icon: "briefcase",
  sort_order: 0,
  is_active: true,
  created_at: day,
  updated_at: day,
};
const task = {
  id: "33333333-3333-4333-8333-333333333333",
  user_id: owner,
  area_id: area.id,
  title: "Fold three cranes",
  description: null,
  status: "active",
  first_tiny_step: "Choose paper",
  created_at: day,
  updated_at: day,
};
const proposal = {
  id: "44444444-4444-4444-8444-444444444444",
  user_id: owner,
  area_id: area.id,
  task_id: task.id,
  status: "proposed",
  created_at: day,
  conflict_flag: false,
  proposed_start: "2027-02-04T14:00:00.000Z",
  proposed_end: "2027-02-04T15:00:00.000Z",
  rationale_json: { note: "Practice" },
};

const account = vi.hoisted(() => ({
  readPlanning: vi.fn(),
  savedTime: {} as Partial<typeof proposal>,
  status: "proposed",
  proposalOwner: "",
  /** Rows beyond the fixed one, as the account holds them. */
  drafts: [] as Record<string, unknown>[],
  blocks: [] as Record<string, unknown>[],
  taskStatus: "active",
  failEdits: 0,
  signedIn: true,
  identityRead: null as Promise<void> | null,
  onAuth: null as
    | ((event: string, session: { user: { id: string } } | null) => void)
    | null,
  create: vi.fn(),
  lookup: vi.fn(),
  direct: vi.fn(),
  queued: vi.fn(),
}));
const client = {
  auth: {
    getUser: async () => {
      await account.identityRead;
      return {
        data: { user: account.signedIn ? { id: owner } : null },
        error: null,
      };
    },
    onAuthStateChange: (callback: typeof account.onAuth) => {
      account.onAuth = callback;
      return { data: { subscription: { unsubscribe() {} } } };
    },
  },
};
vi.mock("@/lib/supabase/browser", () => ({
  createSupabaseBrowserClient: () => client,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/",
}));
vi.mock("@/lib/data/workflow", async (original) => ({
  ...(await original<typeof import("@/lib/data/workflow")>()),
  listAreas: async () => ({ provider: "supabase", areas: [area] }),
  listCaptureItems: async () => ({ provider: "supabase", captures: [] }),
  listPlanningItems: async () => {
    account.readPlanning();
    return {
      provider: "supabase",
      proposals: [
        {
          ...proposal,
          ...account.savedTime,
          user_id: account.proposalOwner,
          status: account.status,
        },
        ...account.drafts,
      ],
    };
  },
  listExecutionReviewItems: async () => ({
    provider: "supabase",
    tasks: [{ ...task, status: account.taskStatus }],
    blocks: account.blocks,
    sessions: [],
    reviewEntries: [],
  }),
  listWinRecords: async () => ({ provider: "supabase", winRecords: [] }),
  listOverrideRecords: async () => ({
    provider: "supabase",
    overrideRecords: [],
  }),
  listDurationProfiles: async () => ({
    provider: "supabase",
    durationProfiles: [],
  }),
  listSuggestionRecords: async () => ({
    provider: "supabase",
    suggestionRecords: [],
  }),
  createTimeBlockProposal: async (
    _client: unknown,
    input: unknown,
    onInsertStart?: () => void,
  ) => {
    if (!navigator.onLine) throw new TypeError("Offline");
    onInsertStart?.();
    return account.create(input);
  },
  editTimeBlockProposal: async (
    _client: unknown,
    id: string,
    time: { proposed_start: string; proposed_end: string },
  ) => {
    if (!navigator.onLine) throw new TypeError("Offline");
    const row = account.drafts.find((item) => item.id === id);
    if (account.failEdits > 0) {
      account.failEdits -= 1;
      throw new TypeError("Lost connection");
    }
    if (!row && ["accepted", "rejected"].includes(account.status))
      throw new ProposalAlreadyDecidedError();
    if (!row) throw new Error("Could not confirm this proposed time.");
    Object.assign(row, time, { status: "edited" });
    return { provider: "supabase", proposal: row };
  },
  rejectTimeBlockProposal: async (_client: unknown, id: string) => {
    account.direct();
    if (!navigator.onLine) throw new TypeError("Offline");
    const draft = account.drafts.find((item) => item.id === id);
    if (draft) {
      draft.status = "rejected";
      return { provider: "supabase", proposal: draft };
    }
    account.status = "rejected";
    return { provider: "supabase", proposal };
  },
}));
vi.mock("@/lib/data/workflow/draftAccept", async (original) => ({
  ...(await original<typeof import("@/lib/data/workflow/draftAccept")>()),
  findProposalIdByOwnKey: async (_client: unknown, key: string) => {
    account.lookup(key);
    if (!navigator.onLine) throw new TypeError("Offline");
    return account.drafts.find((item) => item.id === key)?.id ?? null;
  },
}));
vi.mock("@/lib/data/workflow/calendar", async (original) => ({
  ...(await original<typeof import("@/lib/data/workflow/calendar")>()),
  rejectQueuedProposal: async (_client: unknown, id: string, user: string) => {
    account.queued(id, user);
    if (!navigator.onLine) throw new TypeError("Offline");
    const draft = account.drafts.find((item) => item.id === id);
    if (draft) {
      const decided = draft.status !== "proposed" && draft.status !== "edited";
      if (!decided) draft.status = "rejected";
      return { provider: "supabase", decided };
    }
    const decided = account.status === "rejected";
    account.status = "rejected";
    return { provider: "supabase", decided };
  },
}));

let workflow: ReturnType<typeof useWorkflow>;
function Probe() {
  workflow = useWorkflow();
  return null;
}
const shown = () =>
  workflow.state.timeBlockProposals.find((row) => row.id === proposal.id);
function setOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, value });
  act(() => {
    window.dispatchEvent(new Event(value ? "online" : "offline"));
  });
}
async function openVerifiedTab() {
  const view = render(
    <WorkflowProvider>
      <Probe />
    </WorkflowProvider>,
  );
  await waitFor(() => {
    expect(workflow.syncStatus.account).toBe("synced");
    expect(getDeviceAccount()).toBe(owner);
    expect(shown()?.status).toBe("proposed");
  });
  return view;
}

beforeEach(async () => {
  account.readPlanning.mockClear();
  account.savedTime = {};
  account.status = "proposed";
  account.proposalOwner = owner;
  account.drafts = [];
  account.blocks = [];
  account.taskStatus = "active";
  account.failEdits = 0;
  account.signedIn = true;
  account.identityRead = null;
  account.create.mockReset();
  account.lookup.mockClear();
  account.direct.mockClear();
  account.queued.mockClear();
  sessionStorage.clear();
  await clearPendingWrites();
});
afterEach(async () => {
  Reflect.deleteProperty(navigator, "onLine");
  setDeviceAccount(undefined);
  await clearPendingWrites();
});

it("keeps an offline rejection on the device and sends it once on reconnect", async () => {
  const view = await openVerifiedTab();
  try {
    setOnline(false);
    let accepted = false;
    await act(async () => {
      accepted = await workflow.rejectLocalProposal(proposal.id);
    });
    expect(await listPendingWrites("proposal_reject")).toMatchObject([
      {
        owner_user_id: owner,
        payload: { persisted_proposal_id: proposal.id },
      },
    ]);
    expect(accepted).toBe(true);
    expect(shown()?.status).toBe("rejected");
    expect(account.direct).not.toHaveBeenCalled();
    expect(account.status).toBe("proposed");

    setOnline(true);
    await waitFor(async () => {
      expect(account.status).toBe("rejected");
      expect(await listPendingWrites("proposal_reject")).toHaveLength(0);
    });
    expect(account.queued).toHaveBeenCalledExactlyOnceWith(proposal.id, owner);
    expect(shown()?.status).not.toBe("proposed");
    // The account has it. The app must not go on saying that it doesn't.
    await waitFor(() =>
      expect(workflow.syncStatus).toMatchObject({
        account: "synced",
        pendingLocalChanges: false,
      }),
    );
  } finally {
    view.unmount();
  }
});

it("retires the unsent move when Drop closes the original account time", async () => {
  const view = await openVerifiedTab();
  try {
    setOnline(false);
    await act(async () => {
      expect(
        await workflow.editLocalProposal(proposal.id, {
          proposed_start: "2027-02-04T14:30:00.000Z",
          proposed_end: "2027-02-04T15:30:00.000Z",
          rationale: "Practice",
        }),
      ).toBe(true);
    });
    expect(await listPendingWrites("proposal_edit")).toHaveLength(1);
    await act(async () => {
      expect(await workflow.rejectLocalProposal(proposal.id)).toBe(true);
    });
    expect(await listPendingWrites("proposal_reject")).toHaveLength(1);
    setOnline(true);
    await waitFor(async () => {
      expect(account.status).toBe("rejected");
      expect(await listPendingWrites()).toEqual([]);
      expect(shown()).toMatchObject({
        status: "rejected",
        proposed_start: proposal.proposed_start,
        proposed_end: proposal.proposed_end,
      });
      expect(workflow.syncStatus).toMatchObject({
        account: "synced",
        pendingLocalChanges: false,
      });
    });
  } finally {
    view.unmount();
  }
});

it.each(["this tab", "another device"] as const)(
  "explains a refused waiting move unless this tab dropped it (%s decided)",
  async (decider) => {
    const view = await openVerifiedTab();
    try {
      account.failEdits = 1;
      await act(async () => {
        expect(
          await workflow.editLocalProposal(proposal.id, {
            proposed_start: "2027-02-04T14:30:00.000Z",
            proposed_end: "2027-02-04T15:30:00.000Z",
            rationale: "Practice",
          }),
        ).toBe(true);
      });
      expect(await listPendingWrites("proposal_edit")).toHaveLength(1);
      if (decider === "this tab")
        await act(async () => {
          expect(await workflow.rejectLocalProposal(proposal.id)).toBe(true);
        });
      else account.status = "rejected";
      expect(account.status).toBe("rejected");
      setOnline(false);
      setOnline(true);
      await waitFor(async () => {
        expect(await listPendingWrites()).toEqual([]);
        expect(shown()?.status).toBe("rejected");
        expect(workflow.syncStatus).toMatchObject({
          account: "synced",
          pendingLocalChanges: false,
        });
      });
      expect(!!workflow.syncStatus.proposalAlreadyDecided).toBe(
        decider === "another device",
      );
    } finally {
      view.unmount();
    }
  },
);

const DRAFT_START = "2027-03-04T14:00:00.000Z";
async function draftOffline() {
  setOnline(false);
  await act(async () => {
    await workflow.createLocalProposalForTask({
      taskId: task.id,
      proposedStart: DRAFT_START,
      proposedEnd: "2027-03-04T15:00:00.000Z",
      rationale: "Practice",
    });
  });
  await waitFor(async () =>
    expect(await listPendingWrites("proposal_create")).toHaveLength(1),
  );
  const [{ client_write_id }] = await listPendingWrites("proposal_create");
  return client_write_id;
}
const openDrafts = () =>
  workflow.state.timeBlockProposals.filter(
    (row) =>
      row.proposed_start === DRAFT_START &&
      ["proposed", "edited"].includes(row.status),
  );

it.each(["journal", "direct"] as const)(
  "keeps a drop through a rerender while the first %s save is held",
  async (path) => {
    const view = await openVerifiedTab();
    const enqueue = writes.journalProposalCreateWrite;
    const initial = vi.spyOn(writes, "journalProposalCreateWrite");
    const revise = vi.spyOn(journal, "reviseUnsentProposal");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    initial.mockImplementationOnce(async (...args) => {
      if (path === "direct") throw new Error("Storage full");
      await held;
      return enqueue(...args);
    });
    account.create.mockImplementation(async (input) => {
      if (path === "direct") await held;
      const row = {
        ...proposal,
        ...input,
        id: input.client_write_id,
      };
      account.drafts = [row];
      return { provider: "supabase", proposal: row };
    });
    try {
      await act(async () => {
        await workflow.createLocalProposalForTask({
          taskId: task.id,
          proposedStart: DRAFT_START,
          proposedEnd: "2027-03-04T15:00:00.000Z",
          rationale: "Practice",
        });
      });
      if (path === "direct")
        await waitFor(() => expect(account.create).toHaveBeenCalledOnce());
      const [{ id }] = openDrafts();
      let dropped: boolean | undefined;
      await act(async () => {
        const dropping = workflow.rejectLocalProposal(id).then((result) => {
          dropped = result;
        });
        // Neither store has a row yet. A successful drop here would be false.
        expect(await listPendingWrites("proposal_create")).toEqual([]);
        expect(account.drafts).toEqual([]);
        expect(revise).not.toHaveBeenCalled();
        expect(account.lookup).not.toHaveBeenCalled();
        expect(dropped).toBeUndefined();
        release();
        await dropping;
      });
      expect(dropped).toBe(true);
      await waitFor(async () => {
        expect(await listPendingWrites()).toHaveLength(0);
        expect(openDrafts()).toEqual([]);
        expect(
          account.drafts.filter((row) => row.status !== "rejected"),
        ).toEqual([]);
      });
      if (path === "direct") expect(account.direct).toHaveBeenCalledOnce();
    } finally {
      release();
      revise.mockRestore();
      initial.mockRestore();
      view.unmount();
    }
  },
);

it.each(["offline", "lost reply"] as const)(
  "remembers a refused device save across provider renders (%s)",
  async (cause) => {
    const view = await openVerifiedTab();
    if (cause === "offline") setOnline(false);
    const open = vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    });
    account.create.mockRejectedValueOnce(new TypeError("Lost reply"));
    try {
      await act(async () => {
        await workflow.createLocalProposalForTask({
          taskId: task.id,
          proposedStart: DRAFT_START,
          proposedEnd: "2027-03-04T15:00:00.000Z",
          rationale: "Practice",
        });
      });
      expect(open).toHaveBeenCalled();
      view.rerender(
        <WorkflowProvider>
          <Probe />
        </WorkflowProvider>,
      );
      const [draft] = openDrafts();
      if (cause === "lost reply") {
        expect(account.create).toHaveBeenCalledOnce();
        await act(async () => {
          expect(await workflow.rejectLocalProposal(draft.id)).toBe(false);
        });
        expect(openDrafts()).toHaveLength(1);
        expect(account.lookup).toHaveBeenCalledOnce();
        account.drafts = [
          {
            ...proposal,
            ...account.create.mock.calls[0][0],
            id: account.create.mock.calls[0][0].client_write_id,
          },
        ];
      } else {
        expect(account.create).not.toHaveBeenCalled();
      }
      await act(async () => {
        expect(await workflow.rejectLocalProposal(draft.id)).toBe(true);
      });
      expect(openDrafts()).toEqual([]);
      if (cause === "lost reply")
        expect(account.drafts[0].status).toBe("rejected");
      else expect(account.lookup).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      view.unmount();
    }
  },
);

it("shows a drafted time as saved once reconnecting delivered it", async () => {
  const view = await openVerifiedTab();
  try {
    const key = await draftOffline();
    account.create.mockImplementation(async (input: typeof proposal) => {
      const row = {
        ...proposal,
        id: key,
        client_write_id: key,
        proposed_start: input.proposed_start,
        proposed_end: input.proposed_end,
      };
      account.drafts = [row];
      return { provider: "supabase", proposal: row };
    });
    setOnline(true);
    await waitFor(() => {
      expect(openDrafts().map((row) => row.id)).toEqual([key]);
      expect(workflow.syncStatus).toMatchObject({
        account: "synced",
        pendingLocalChanges: false,
      });
    });
  } finally {
    view.unmount();
  }
});

it("refreshes the sending provider after a reconnect reply takes twenty seconds", async () => {
  const view = await openVerifiedTab();
  let start!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    start = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const key = await draftOffline();
    account.create.mockImplementationOnce(async (input) => {
      start();
      await held;
      const row = { ...proposal, ...input, id: key };
      account.drafts = [row];
      return { provider: "supabase", proposal: row };
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    setOnline(true);
    await act(async () => {
      await entered;
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(await listPendingWrites("proposal_create")).toHaveLength(1);
    expect(openDrafts()[0].id).toBe(`proposal-${key}`);
    vi.useRealTimers();
    release();
    await waitFor(async () => {
      expect(await listPendingWrites("proposal_create")).toEqual([]);
      expect(openDrafts().map((row) => row.id)).toEqual([key]);
      expect(workflow.syncStatus).toMatchObject({
        account: "synced",
        pendingLocalChanges: false,
      });
    });
    expect(account.create).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    release();
    view.unmount();
  }
});

it("clears a moved offline draft when its first insert confirms both times as proposed", async () => {
  const view = await openVerifiedTab();
  try {
    const key = await draftOffline();
    const [{ id }] = openDrafts();
    const later = {
      proposed_start: "2027-03-04T14:30:00.000Z",
      proposed_end: "2027-03-04T15:30:00.000Z",
    };
    await act(async () => {
      expect(
        await workflow.editLocalProposal(id, {
          ...later,
          rationale: "Practice",
        }),
      ).toBe(true);
    });
    await waitFor(async () =>
      expect(await listPendingWrites("proposal_create")).toMatchObject([
        {
          client_write_id: key,
          payload: { ...later, proposal_change: "edit" },
        },
      ]),
    );
    const accountId = "66666666-6666-4666-8666-666666666666";
    account.create.mockImplementation(async (input) => {
      const row = { ...proposal, ...input, id: accountId, status: "proposed" };
      account.drafts = [row];
      return { provider: "supabase", proposal: row };
    });
    setOnline(true);
    await waitFor(async () => {
      expect(account.create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...later, client_write_id: key }),
      );
      expect(await listPendingWrites()).toEqual([]);
      expect(workflow.state.timeBlockProposals).toContainEqual(
        expect.objectContaining({
          ...later,
          id: accountId,
          status: "proposed",
        }),
      );
      expect(workflow.syncStatus).toMatchObject({
        account: "synced",
        pendingLocalChanges: false,
      });
    });
  } finally {
    view.unmount();
  }
});

/** Another tab sends the queued draft; this tab has not read since. */
async function draftSentByAnotherTab() {
  const key = await draftOffline();
  const [shown] = openDrafts();
  await markPendingWriteSynced(key);
  const row = {
    ...proposal,
    id: key,
    client_write_id: key,
    proposed_start: shown.proposed_start,
    proposed_end: shown.proposed_end,
  };
  account.drafts = [row];
  setOnline(true);
  return { key, id: shown.id, row: row as Record<string, unknown> };
}

it.each(["edit", "reject"] as const)(
  "reads once when a peer delivers an existing proposal %s",
  async (action) => {
    const view = await openVerifiedTab();
    try {
      setOnline(false);
      const later = {
        proposed_start: "2027-02-04T14:30:00.000Z",
        proposed_end: "2027-02-04T15:30:00.000Z",
      };
      await act(async () => {
        const held =
          action === "edit"
            ? await workflow.editLocalProposal(proposal.id, {
                ...later,
                rationale: "Practice",
              })
            : await workflow.rejectLocalProposal(proposal.id);
        expect(held).toBe(true);
      });
      expect(await listPendingWrites()).toMatchObject([
        { entity: `proposal_${action}`, owner_user_id: owner },
      ]);
      account.readPlanning.mockClear();
      // No reconnect event or provider replay. Only a peer drains the queue.
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: true,
      });
      await writes.replayDurableWrites({
        syncWin: vi.fn(),
        syncReview: vi.fn(),
        syncProposalEdit: async ({ proposed_start, proposed_end }) => {
          account.savedTime = { proposed_start, proposed_end };
          account.status = "edited";
          return { provider: "supabase" };
        },
        syncQueuedProposalReject: async () => {
          account.status = "rejected";
          return { provider: "supabase", decided: false };
        },
      });
      await waitFor(() => {
        expect(account.readPlanning).toHaveBeenCalledOnce();
        expect(shown()?.status).toBe(action === "edit" ? "edited" : "rejected");
        expect(workflow.syncStatus).toMatchObject({
          account: "synced",
          pendingLocalChanges: false,
        });
      });
      expect(await listPendingWrites()).toEqual([]);
    } finally {
      view.unmount();
    }
  },
);

it("reads a peer's delivery again when the first read fails", async () => {
  const view = await openVerifiedTab();
  try {
    setOnline(false);
    const later = {
      proposed_start: "2027-02-04T14:30:00.000Z",
      proposed_end: "2027-02-04T15:30:00.000Z",
    };
    await act(async () => {
      expect(
        await workflow.editLocalProposal(proposal.id, {
          ...later,
          rationale: "Practice",
        }),
      ).toBe(true);
    });
    account.readPlanning.mockClear();
    account.readPlanning.mockImplementationOnce(() => {
      throw new TypeError("Connection lost");
    });
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
    await writes.replayDurableWrites({
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalEdit: async ({ proposed_start, proposed_end }) => {
        account.savedTime = { proposed_start, proposed_end };
        account.status = "edited";
        return { provider: "supabase" };
      },
    });
    await waitFor(() => {
      expect(account.readPlanning).toHaveBeenCalledOnce();
      expect(workflow.syncStatus.account).toBe("sync-error");
    });
    // Coming back to the tab twice still needs only one more read.
    act(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() =>
      expect(workflow.syncStatus).toMatchObject({
        account: "synced",
        pendingLocalChanges: false,
      }),
    );
    expect(shown()).toMatchObject({ ...later, status: "edited" });
    expect(account.readPlanning).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
  }
});

it("shows a peer delivery once without a manual account refresh", async () => {
  const view = await openVerifiedTab();
  try {
    const key = await draftOffline();
    const [draft] = openDrafts();
    // No reconnect event, local alias hook or manual read to mask a lost
    // peer notification. Only the journal announces the delivery.
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
    await writes.replayDurableWrites({
      syncWin: vi.fn(),
      syncReview: vi.fn(),
      syncProposalCreate: async () => {
        account.drafts = [
          {
            ...proposal,
            id: key,
            client_write_id: key,
            proposed_start: draft.proposed_start,
            proposed_end: draft.proposed_end,
          },
        ];
        return { provider: "supabase", persistedProposalId: key };
      },
    });
    await waitFor(() => {
      expect(openDrafts().map((row) => row.id)).toEqual([key]);
      expect(workflow.syncStatus).toMatchObject({
        account: "synced",
        pendingLocalChanges: false,
      });
    });
  } finally {
    view.unmount();
  }
});

it.each(["edit", "reject"] as const)(
  "queues an offline %s from a peer's delivery receipt before account refresh",
  async (action) => {
    const view = await openVerifiedTab();
    try {
      const key = await draftOffline();
      const [draft] = openDrafts();
      const row = {
        ...proposal,
        id: key,
        client_write_id: key,
        proposed_start: draft.proposed_start,
        proposed_end: draft.proposed_end,
      };
      account.drafts = [row];
      // The peer runs the real journal handler without this provider's alias hook.
      await writes.replayDurableWrites({
        syncWin: vi.fn(),
        syncReview: vi.fn(),
        syncProposalCreate: async () => ({
          provider: "supabase",
          persistedProposalId: key,
        }),
      });
      expect(await listPendingWrites()).toEqual([]);
      const later = {
        proposed_start: "2027-03-05T14:00:00.000Z",
        proposed_end: "2027-03-05T15:00:00.000Z",
      };
      await act(async () => {
        if (action === "reject")
          expect(await workflow.rejectLocalProposal(draft.id)).toBe(true);
        else
          expect(
            await workflow.editLocalProposal(draft.id, {
              ...later,
              rationale: "Practice",
            }),
          ).toBe(true);
      });
      await waitFor(async () =>
        expect(await listPendingWrites()).toMatchObject([
          {
            entity: `proposal_${action}`,
            owner_user_id: owner,
            payload: { persisted_proposal_id: key },
          },
        ]),
      );
      expect(account.lookup).not.toHaveBeenCalled();
      setOnline(true);
      await waitFor(async () => {
        expect(row).toMatchObject(
          action === "reject"
            ? { status: "rejected" }
            : { ...later, status: "edited" },
        );
        expect(await listPendingWrites()).toEqual([]);
      });
    } finally {
      view.unmount();
    }
  },
);

it("matches a peer's moved draft by its original key on account read", async () => {
  const view = await openVerifiedTab();
  try {
    const { id, key, row } = await draftSentByAnotherTab();
    Object.assign(row, {
      proposed_start: "2027-03-05T14:00:00.000Z",
      proposed_end: "2027-03-05T15:00:00.000Z",
      status: "edited",
    });
    await act(async () => workflow.refreshPersistedWorkflow());
    expect(workflow.state.timeBlockProposals.map((p) => p.id).sort()).toEqual(
      [proposal.id, key].sort(),
    );
    expect(workflow.state.accountIdByLocalId.proposals[id]).toBe(key);
    expect(openDrafts()).toEqual([]);
  } finally {
    view.unmount();
  }
});

it("moves a draft that another tab has already sent", async () => {
  const view = await openVerifiedTab();
  try {
    const { id, row } = await draftSentByAnotherTab();
    const later = {
      proposed_start: "2027-03-05T14:00:00.000Z",
      proposed_end: "2027-03-05T15:00:00.000Z",
    };
    await act(async () => {
      expect(
        await workflow.editLocalProposal(id, {
          ...later,
          rationale: "Practice",
        }),
      ).toBe(true);
    });
    await waitFor(() => expect(row).toMatchObject(later));
    // One task, one proposed time: the old one is gone.
    await waitFor(() =>
      expect(
        workflow.state.timeBlockProposals
          .filter((item) => ["proposed", "edited"].includes(item.status))
          .map((item) => item.proposed_start)
          .sort(),
      ).toEqual([proposal.proposed_start, later.proposed_start]),
    );
    expect(workflow.syncStatus.account).toBe("synced");
  } finally {
    view.unmount();
  }
});

it("drops a draft that another tab has already sent", async () => {
  const view = await openVerifiedTab();
  try {
    const { id, row } = await draftSentByAnotherTab();
    let dropped: unknown;
    await act(async () => {
      dropped = await workflow.rejectLocalProposal(id);
    });
    expect(dropped).toBe(true);
    expect(row.status).toBe("rejected");
    expect(openDrafts()).toEqual([]);
    expect(workflow.syncStatus.account).toBe("synced");
  } finally {
    view.unmount();
  }
});

it("owes the account nothing after an unsent draft is dropped", async () => {
  const view = await openVerifiedTab();
  try {
    await draftOffline();
    const [{ id }] = openDrafts();
    await act(async () => {
      await workflow.rejectLocalProposal(id);
    });
    expect(openDrafts()).toEqual([]);
    expect(await listPendingWrites()).toHaveLength(0);
    setOnline(true);
    await act(async () => {
      await workflow.refreshPersistedWorkflow();
    });
    await waitFor(() =>
      expect(workflow.syncStatus).toMatchObject({
        account: "synced",
        pendingLocalChanges: false,
      }),
    );
    expect(account.create).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
});

it("drops a draft that neither this device nor the account holds", async () => {
  const view = await openVerifiedTab();
  try {
    const { id } = await draftSentByAnotherTab();
    account.drafts = [];
    let dropped: unknown;
    await act(async () => {
      dropped = await workflow.rejectLocalProposal(id);
    });
    expect(dropped).toBe(true);
    expect(openDrafts()).toEqual([]);
    await act(async () => {
      await workflow.refreshPersistedWorkflow();
    });
    // Nothing is left to send, so nothing may claim to be unsent.
    await waitFor(() =>
      expect(workflow.syncStatus).toMatchObject({
        account: "synced",
        pendingLocalChanges: false,
      }),
    );
  } finally {
    view.unmount();
  }
});

/** Drafts a time for a task made on this device, then an account arrives.
 * A signed-out tab refuses a draft the device cannot hold. Before the first
 * identity read it keeps that draft in the tab. */
async function draftThenSignIn(
  storage: "working" | "failing at sign-in" | "failing at the draft",
) {
  const unread = storage === "failing at the draft";
  let identify = () => {};
  account.signedIn = false;
  if (unread)
    account.identityRead = new Promise((resolve) => {
      identify = resolve;
    });
  const empty = workflowSeed();
  const made = acceptLatestDraft(
    captureWorkflow(empty, "Plan the paper cranes"),
  );
  const seeded = trackSnapshotChanges(empty, {
    ...made,
    tasks: made.tasks.map((row) => ({
      ...row,
      first_tiny_step: "Choose paper",
    })),
  });
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(seeded));
  const view = render(
    <WorkflowProvider>
      <Probe />
    </WorkflowProvider>,
  );
  await waitFor(() => {
    if (!unread) expect(workflow.syncStatus.signedOut).toBe(true);
    expect(workflow.state.tasks).toHaveLength(1);
  });
  const fail = () =>
    vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    });
  let failing = unread ? fail() : null;
  let drafted = false;
  await act(async () => {
    drafted = await workflow.createLocalProposalForTask({
      taskId: workflow.state.tasks[0].id,
      proposedStart: DRAFT_START,
      proposedEnd: "2027-03-04T15:00:00.000Z",
      rationale: "Practice",
    });
  });
  failing?.mockRestore();
  expect(drafted).toBe(true);
  expect(await listPendingWrites("proposal_create")).toHaveLength(
    unread ? 0 : 1,
  );
  failing = storage === "failing at sign-in" ? fail() : null;
  account.signedIn = true;
  await act(async () => {
    identify();
    account.onAuth?.("SIGNED_IN", { user: { id: owner } });
  });
  try {
    await waitFor(() => {
      expect(getDeviceAccount()).toBe(owner);
      expect(shown()?.status).toBe("proposed");
    });
  } finally {
    failing?.mockRestore();
  }
  return view;
}

it.each(["working", "failing at sign-in", "failing at the draft"] as const)(
  "keeps a drafted time through the first sign-in with device storage %s",
  async (storage) => {
    const view = await draftThenSignIn(storage);
    try {
      expect(openDrafts()).toHaveLength(1);
      const [{ id }] = openDrafts();
      const later = {
        proposed_start: "2027-03-05T14:00:00.000Z",
        proposed_end: "2027-03-05T15:00:00.000Z",
      };
      await act(async () => {
        expect(
          await workflow.editLocalProposal(id, {
            ...later,
            rationale: "Practice",
          }),
        ).toBe(true);
      });
      expect(await listPendingWrites("proposal_create")).toMatchObject([
        { client_write_id: id.replace("proposal-", ""), payload: later },
      ]);
    } finally {
      view.unmount();
    }
  },
);

it("does not queue a change for a draft another tab has retired", async () => {
  const view = await openVerifiedTab();
  try {
    const { id, key } = await draftSentByAnotherTab();
    const original = openDrafts()[0];
    account.drafts = [];
    await act(async () => {
      expect(
        await workflow.editLocalProposal(id, {
          proposed_start: "2027-03-05T14:00:00.000Z",
          proposed_end: "2027-03-05T15:00:00.000Z",
          rationale: "Practice",
        }),
      ).toBe(false);
    });
    expect(account.lookup).toHaveBeenCalledExactlyOnceWith(key);
    // The next relative move must start from the original time.
    expect(openDrafts()[0]).toEqual(original);
    await waitFor(() =>
      expect(workflow.syncStatus.message).toContain("was not saved"),
    );
    expect(await listPendingWrites()).toHaveLength(0);
  } finally {
    view.unmount();
  }
});

it("takes a drafted time off the plan when the account already has one", async () => {
  const view = await openVerifiedTab();
  try {
    await draftOffline();
    expect(openDrafts()).toHaveLength(1);
    account.taskStatus = "scheduled";
    account.create.mockRejectedValue(new ProposalSkippedError("placed"));
    setOnline(true);
    await waitFor(() => {
      expect(openDrafts()).toEqual([]);
      expect(workflow.syncStatus.proposalSkipped).toEqual({
        reason: "placed",
        taskTitle: task.title,
      });
    });
    expect(workflow.state.tasks[0]?.status).toBe("scheduled");
    expect(await listPendingWrites("proposal_create")).toHaveLength(0);
    expect(workflow.syncStatus.account).toBe("synced");
  } finally {
    view.unmount();
  }
});

it("still sends an online rejection straight to the account", async () => {
  const view = await openVerifiedTab();
  try {
    await act(async () => {
      expect(await workflow.rejectLocalProposal(proposal.id)).toBe(true);
    });
    expect(account.direct).toHaveBeenCalledOnce();
    expect(await listPendingWrites("proposal_reject")).toHaveLength(0);
  } finally {
    view.unmount();
  }
});

it("does not queue a rejection for a row that belongs to someone else", async () => {
  account.proposalOwner = "55555555-5555-4555-8555-555555555555";
  const view = await openVerifiedTab();
  try {
    setOnline(false);
    await act(async () => {
      expect(await workflow.rejectLocalProposal(proposal.id)).toBe(false);
    });
    expect(await listPendingWrites("proposal_reject")).toHaveLength(0);
    expect(shown()?.status).toBe("proposed");
  } finally {
    view.unmount();
  }
});

it.each(["not in the account", "already in the account"] as const)(
  "starts a retried move from the right time after a refresh during the save (%s)",
  async (seen) => {
    const view = await openVerifiedTab();
    const journalEdit = vi.spyOn(writes, "journalProposalEditWrite");
    let refuse!: () => void;
    journalEdit.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          refuse = () => reject(new DOMException("Full", "QuotaExceededError"));
        }),
    );
    try {
      const moved = {
        proposed_start: "2027-02-04T14:30:00.000Z",
        proposed_end: "2027-02-04T15:30:00.000Z",
      };
      let held: unknown = "waiting";
      let moving!: Promise<void>;
      await act(async () => {
        moving = workflow
          .editLocalProposal(proposal.id, { ...moved, rationale: "Practice" })
          .then((result) => {
            held = result;
          });
        await vi.waitFor(() => expect(journalEdit).toHaveBeenCalledOnce());
      });
      expect(shown()).toMatchObject(moved);
      // The reply can get lost after the account took the new time.
      if (seen === "already in the account") {
        account.savedTime = moved;
        account.status = "edited";
      }
      const optimistic = shown();
      await act(async () => {
        await workflow.refreshPersistedWorkflow();
      });
      expect(held).toBe("waiting");
      // The refresh put a new row object in place of the moved one.
      expect(shown()).toMatchObject(moved);
      expect(shown()).not.toBe(optimistic);
      await act(async () => {
        refuse();
        await moving;
      });
      expect(held).toBe(seen === "not in the account" ? false : undefined);
      // "Move later" adds 30 minutes to the time on screen.
      expect(shown()).toMatchObject(
        seen === "not in the account"
          ? {
              status: "proposed",
              proposed_start: proposal.proposed_start,
              proposed_end: proposal.proposed_end,
            }
          : { status: "edited", ...moved },
      );
    } finally {
      journalEdit.mockRestore();
      view.unmount();
    }
  },
);

it("does not ask for another try when a peer already accepted the time", async () => {
  const view = await openVerifiedTab();
  try {
    account.status = "accepted";
    let held: boolean | undefined = false;
    await act(async () => {
      held = await workflow.editLocalProposal(proposal.id, {
        proposed_start: "2027-02-04T14:30:00.000Z",
        proposed_end: "2027-02-04T15:30:00.000Z",
        rationale: "Practice",
      });
    });
    // Plan says "Try again" for false. The notice alone has the real answer.
    expect(held).toBeUndefined();
    expect(workflow.syncStatus.proposalAlreadyDecided).toBe(true);
    expect(shown()).toMatchObject({
      status: "accepted",
      proposed_start: proposal.proposed_start,
      proposed_end: proposal.proposed_end,
    });
    expect(await listPendingWrites()).toEqual([]);
  } finally {
    view.unmount();
  }
});

it("can still move and drop a task that a full device refused at Do today", async () => {
  const empty = workflowSeed();
  sessionStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      ...trackSnapshotChanges(
        empty,
        captureWorkflow(empty, "Plan the paper cranes"),
      ),
      // The draft was made signed out, so a signed-out tab shows it.
      draftOwner: null,
    }),
  );
  account.signedIn = false;
  const view = render(
    <WorkflowProvider>
      <Probe />
    </WorkflowProvider>,
  );
  try {
    await waitFor(() => {
      expect(workflow.syncStatus.signedOut).toBe(true);
      expect(workflow.state.taskDrafts).toHaveLength(1);
    });
    const decision = vi
      .spyOn(writes, "journalTaskDraftAcceptWrite")
      .mockRejectedValueOnce(new DOMException("Full", "QuotaExceededError"));
    const { id: draft } = workflow.state.taskDrafts[0];
    await act(async () => {
      workflow.acceptTaskDraft(draft);
    });
    await waitFor(() => expect(decision).toHaveBeenCalledOnce());
    expect(await listPendingWrites()).toEqual([]);
    const drafted = () => workflow.state.timeBlockProposals[0];
    const later = {
      proposed_start: "2027-03-05T14:00:00.000Z",
      proposed_end: "2027-03-05T15:00:00.000Z",
    };
    await act(async () => {
      expect(
        await workflow.editLocalProposal(drafted().id, {
          ...later,
          rationale: "Practice",
        }),
      ).toBe(true);
    });
    expect(drafted()).toMatchObject(later);
    expect(await listPendingWrites()).toMatchObject([
      { entity: "task_draft_accept", payload: later },
    ]);
    await act(async () => {
      expect(await workflow.rejectLocalProposal(drafted().id)).toBe(true);
    });
    expect(await listPendingWrites()).toMatchObject([
      { entity: "task_draft_accept", payload: { proposed_start: null } },
    ]);
  } finally {
    view.unmount();
  }
});
