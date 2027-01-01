import "fake-indexeddb/auto";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LifeOSCockpit } from "../app/components/LifeOSCockpit";
import { moveNotice } from "../app/components/cockpit/shared";
import { WorkflowProvider, useWorkflow } from "@/lib/WorkflowContext";
import * as writes from "@/lib/durability/durableWrites";
import * as journal from "@/lib/durability/pendingWriteJournal";
import { createLocalProposalFromTask } from "@/lib/workflow/planning";
import { STORAGE_KEY } from "@/lib/workflowContext/reducerCore";
import { trackSnapshotChanges } from "@/lib/workflowContext/snapshotOwnership";
import {
  acceptLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "./helpers/workflowReachability";

vi.mock("next/navigation", () => ({
  usePathname: () => "/plan",
  useRouter: () => ({ push: vi.fn() }),
}));

const success = "Moved 30 minutes later";
const failure = "Couldn’t save the new time. Try again.";

beforeEach(() => {
  const empty = workflowSeed();
  const made = acceptLatestDraft(captureWorkflow(empty, "Fold paper cranes"));
  const task = { ...made.tasks[0], first_tiny_step: "Choose paper" };
  const placed = { ...made, tasks: [task], timeBlockProposals: [] };
  const start = new Date();
  start.setDate(start.getDate() + 1);
  start.setHours(10, 0, 0, 0);
  const drafted = createLocalProposalFromTask(placed, task.id, {
    proposed_start: start.toISOString(),
    proposed_end: new Date(start.getTime() + 30 * 60_000).toISOString(),
    rationale: "Practice",
  });
  sessionStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(trackSnapshotChanges(empty, drafted)),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  sessionStorage.clear();
  await journal.clearPendingWrites();
});

it.each([true, false])(
  "waits for the device before it announces a move (saved: %s)",
  async (saved) => {
    let settle!: () => void;
    const change = vi
      .spyOn(journal, "reviseUnsentProposal")
      .mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            settle = () =>
              saved ? resolve(true) : reject(new Error("Device full"));
          }),
      );
    render(
      <WorkflowProvider>
        <LifeOSCockpit initialStage="plan" />
      </WorkflowProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Move later" }));
    await waitFor(() => expect(change).toHaveBeenCalledOnce());
    expect(screen.queryByText(/moved/i)).not.toBeInTheDocument();
    expect(screen.queryByText(failure)).not.toBeInTheDocument();
    settle();
    expect(
      await screen.findByText(saved ? success : failure),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(saved ? failure : success),
    ).not.toBeInTheDocument();
  },
);

async function openDraft() {
  sessionStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(captureWorkflow(workflowSeed(), "Fold paper cranes")),
  );
  let workflow!: ReturnType<typeof useWorkflow>;
  const Probe = () => {
    workflow = useWorkflow();
    return null;
  };
  render(
    <WorkflowProvider>
      <Probe />
      <LifeOSCockpit initialStage="plan" />
    </WorkflowProvider>,
  );
  await waitFor(() => expect(workflow.state.taskDrafts).toHaveLength(1));
  return {
    proposals: () => workflow.state.timeBlockProposals,
    doToday: () =>
      act(async () => {
        workflow.acceptTaskDraft(workflow.state.taskDrafts[0].id);
      }),
  };
}

it("moves the time a task got from Do today, with no account at all", async () => {
  const page = await openDraft();
  await page.doToday();
  // At once, so also before the device has stored the decision.
  fireEvent.click(await screen.findByRole("button", { name: "Move later" }));
  expect(await screen.findByText(success)).toBeInTheDocument();
  const [moved] = page.proposals();
  expect(await journal.listPendingWrites()).toMatchObject([
    {
      entity: "task_draft_accept",
      payload: { proposed_start: moved.proposed_start },
    },
  ]);
});

it("moves and drops a time after the device was full at Do today", async () => {
  const page = await openDraft();
  const decision = vi
    .spyOn(writes, "journalTaskDraftAcceptWrite")
    .mockRejectedValueOnce(new DOMException("Full", "QuotaExceededError"));
  await page.doToday();
  await waitFor(() => expect(decision).toHaveBeenCalledOnce());
  expect(await journal.listPendingWrites()).toEqual([]);

  fireEvent.click(await screen.findByRole("button", { name: "Move later" }));
  expect(await screen.findByText(success)).toBeInTheDocument();
  const [moved] = page.proposals();
  expect(await journal.listPendingWrites()).toMatchObject([
    {
      entity: "task_draft_accept",
      payload: { proposed_start: moved.proposed_start },
    },
  ]);

  fireEvent.click(screen.getByRole("button", { name: "Reject" }));
  await waitFor(async () =>
    expect(await journal.listPendingWrites()).toMatchObject([
      { entity: "task_draft_accept", payload: { proposed_start: null } },
    ]),
  );
});

it("stays silent when something else already speaks for the move", () => {
  expect(moveNotice(undefined)).toBeNull();
});
