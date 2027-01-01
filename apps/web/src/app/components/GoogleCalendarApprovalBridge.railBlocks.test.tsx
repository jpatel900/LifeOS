import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acceptLatestDraft,
  captureWorkflow,
  planLatestActiveTask,
  workflowSeed,
} from "@/__tests__/helpers/workflowReachability";

/**
 * Calendar hunt #8 (owner decision, option B): a block put on the hour rail
 * is created already accepted, and the bridge only offered proposed/edited
 * proposals — so rail blocks could never reach Google, although the Plan
 * copy promises "Nothing reaches your Google Calendar until you approve it
 * here, one block at a time". A rail block with no Google event must offer
 * the same explicit "Approve Google event" step.
 */
const { approveProposalGoogleWrite, cancelGoogleCalendarBlock } = vi.hoisted(
  () => ({
    approveProposalGoogleWrite: vi.fn(async () => ({
      outcome: "created" as const,
      message: "Google Calendar event created from your approved proposal.",
    })),
    cancelGoogleCalendarBlock: vi.fn(),
  }),
);

let railPlan: ReturnType<typeof workflowSeed>;

vi.mock("@/lib/WorkflowContext", () => ({
  useWorkflow: () => ({
    state: railPlan,
    approveProposalGoogleWrite,
    cancelGoogleCalendarBlock,
  }),
}));

vi.mock("@/lib/supabase/browser", () => ({
  createSupabaseBrowserClient: () => ({
    auth: {
      getSession: async () => ({
        data: { session: { access_token: "token" } },
        error: null,
      }),
    },
  }),
}));

import { GoogleCalendarApprovalBridge } from "./GoogleCalendarApprovalBridge";

function railBlock() {
  const state = planLatestActiveTask(
    acceptLatestDraft(
      captureWorkflow(workflowSeed(), "Write the grant report"),
    ),
    10,
  );
  const block = state.calendarBlocks.find((b) => b.status === "scheduled")!;
  const task = state.tasks.find((t) => t.id === block.task_id)!;
  railPlan = state;
  expect(block.google_event_id ?? null).toBeNull();
  return { block, task };
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({ ok: true, configured: true, status: "connected" }),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("GoogleCalendarApprovalBridge — rail blocks (calendar hunt #8)", () => {
  it("keeps a running block eligible for its own approval", async () => {
    const { block, task } = railBlock();
    block.status = "running";
    render(
      <GoogleCalendarApprovalBridge
        cancelAreaId={null}
        proposals={[]}
        planned={[{ block, task }]}
      />,
    );
    const approve = await screen.findByRole("button", {
      name: `Approve Google event for ${task.title}`,
    });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    await waitFor(() =>
      expect(approveProposalGoogleWrite).toHaveBeenCalledWith(
        block.proposal_id,
        { acknowledgeFirstWriteWarning: false },
      ),
    );
  });

  it("approves a block that names its proposal by the id from before a refresh", async () => {
    const { block, task } = railBlock();
    const accountId = "550e8400-e29b-41d4-a716-446655440201";
    const oldId = block.proposal_id!;
    railPlan.accountIdByLocalId.proposals[oldId] = accountId;
    railPlan.timeBlockProposals.find((item) => item.id === oldId)!.id =
      accountId;
    render(
      <GoogleCalendarApprovalBridge
        cancelAreaId={null}
        proposals={[]}
        planned={[{ block, task }]}
      />,
    );
    const approve = await screen.findByRole("button", {
      name: `Approve Google event for ${task.title}`,
    });
    await waitFor(() => expect(approve).toBeEnabled());
    fireEvent.click(approve);
    await waitFor(() =>
      expect(approveProposalGoogleWrite).toHaveBeenCalledWith(accountId, {
        acknowledgeFirstWriteWarning: false,
      }),
    );
  });

  it("explains a closed task beside the disabled approve button", async () => {
    const { block, task } = railBlock();
    render(
      <GoogleCalendarApprovalBridge
        cancelAreaId={null}
        proposals={[]}
        planned={[{ block, task: { ...task, status: "done" } }]}
      />,
    );
    const approve = await screen.findByRole("button", {
      name: `Approve Google event for ${task.title}`,
    });
    await waitFor(() =>
      expect(
        screen.queryByText("Checking Google Calendar availability."),
      ).toBeNull(),
    );
    expect(approve).toBeDisabled();
    expect(approve).toHaveAccessibleDescription(
      "This task is already finished. To plan more work on it, add a new task.",
    );
    fireEvent.click(approve);
    expect(approveProposalGoogleWrite).not.toHaveBeenCalled();
  });

  it.each(["missing", "moved"])(
    "keeps a %s rail proposal from sending the wrong time",
    async (change) => {
      const { block, task } = railBlock();
      if (change === "missing") railPlan.timeBlockProposals = [];
      else
        block.end_at = new Date(Date.parse(block.end_at) + 60000).toISOString();
      render(
        <GoogleCalendarApprovalBridge
          cancelAreaId={null}
          proposals={[]}
          planned={[{ block, task }]}
        />,
      );
      const button = await screen.findByRole("button", {
        name: `Approve Google event for ${task.title}`,
      });
      await waitFor(() =>
        expect(
          screen.queryByText("Checking Google Calendar availability."),
        ).toBeNull(),
      );
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(
        change === "missing"
          ? "This proposal is no longer available."
          : "This block moved, so check the time before approving again.",
      );
      fireEvent.click(button);
      expect(approveProposalGoogleWrite).not.toHaveBeenCalled();
    },
  );

  it("checks other proposals even when they are outside today's rail", async () => {
    const { block, task } = railBlock();
    railPlan.calendarBlocks.push({
      ...block,
      id: "block-other",
      proposal_id: "proposal-other",
      start_at: new Date(Date.parse(block.start_at) + 86400000).toISOString(),
      end_at: new Date(Date.parse(block.end_at) + 86400000).toISOString(),
    });
    render(
      <GoogleCalendarApprovalBridge
        cancelAreaId={null}
        proposals={[]}
        planned={[{ block, task }]}
      />,
    );
    const button = await screen.findByRole("button", {
      name: `Approve Google event for ${task.title}`,
    });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("This task already has a time.");
    fireEvent.click(button);
    expect(approveProposalGoogleWrite).not.toHaveBeenCalled();
  });

  it("offers today's time again when yesterday's was left unfinished", async () => {
    const { block, task } = railBlock();
    const yesterday = new Date(block.start_at);
    yesterday.setDate(yesterday.getDate() - 1);
    railPlan.calendarBlocks.push({
      ...block,
      id: "block-yesterday",
      proposal_id: "proposal-yesterday",
      start_at: yesterday.toISOString(),
      end_at: new Date(yesterday.getTime() + 3600000).toISOString(),
    });
    render(
      <GoogleCalendarApprovalBridge
        cancelAreaId={null}
        proposals={[]}
        planned={[{ block, task }]}
      />,
    );
    const button = await screen.findByRole("button", {
      name: `Approve Google event for ${task.title}`,
    });
    await waitFor(() => expect(button).toBeEnabled());
    expect(button).not.toHaveAccessibleDescription();
  });

  it("lets the server ask Google about an older event of the same task", async () => {
    const { block, task } = railBlock();
    railPlan.calendarBlocks.push({
      ...block,
      id: "block-on-google",
      proposal_id: "proposal-on-google",
      google_event_id: `lifeos${"0".repeat(32)}`,
    });
    render(
      <GoogleCalendarApprovalBridge
        cancelAreaId={null}
        proposals={[]}
        planned={[{ block, task }]}
      />,
    );
    const button = await screen.findByRole("button", {
      name: `Approve Google event for ${task.title}`,
    });
    await waitFor(() => expect(button).toBeEnabled());
    expect(button).not.toHaveAccessibleDescription();
  });

  it("offers 'Approve Google event' for a rail block and approves its own proposal", async () => {
    const { block, task } = railBlock();

    render(
      <GoogleCalendarApprovalBridge
        cancelAreaId={null}
        proposals={[]}
        planned={[{ block, task }]}
      />,
    );

    const approve = await screen.findByRole("button", {
      name: `Approve Google event for ${task.title}`,
    });
    await waitFor(() => expect(approve).not.toBeDisabled());
    // A new button on the Plan sheet keeps the 44px touch target rule.
    expect(approve.className).toContain("min-h-[44px]");
    fireEvent.click(approve);

    await waitFor(() =>
      expect(approveProposalGoogleWrite).toHaveBeenCalledWith(
        block.proposal_id,
        { acknowledgeFirstWriteWarning: false },
      ),
    );
    // Not offered as a Google event to cancel: it is not on Google yet.
    expect(
      screen.queryByRole("button", {
        name: `Cancel Google event for ${task.title}`,
      }),
    ).toBeNull();
  });
});
