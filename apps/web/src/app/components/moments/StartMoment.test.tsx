import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { StartMoment } from "./StartMoment";
import type { StartVM } from "./momentsViewModel";

const NOW = new Date("2026-07-05T15:00:00.000Z");

function baseVM(overrides: Partial<StartVM> = {}): StartVM {
  return {
    firstMove: null,
    blocks: [],
    waitingOn: [],
    areas: [],
    counts: { pendingTriage: 0, activeTasks: 0, todayBlocks: 0 },
    focusBudget: 3,
    focusDegraded: false,
    focusItems: [],
    deferredItems: [],
    staleProject: null,
    recoveryNudge: null,
    topPendingTriageItem: null,
    backToday: [],
    greeting: "Good morning.",
    daySynthesis: "Nothing on the calendar, and nothing queued yet.",
    ...overrides,
  };
}

const NOOP_HANDLERS = {
  onStartMove: vi.fn(),
  onSnooze: vi.fn(),
  onSwap: vi.fn(),
  onOpenHealth: vi.fn(),
  onOpenAreas: vi.fn(),
  onOpenEverything: vi.fn(),
  onDrillPipeline: vi.fn(),
  onOpenRecovery: vi.fn(),
  onOpenTriage: vi.fn(),
  onMoveToToday: vi.fn(),
};

describe("StartMoment — S5 focus budget (#257)", () => {
  it("renders FirstMoveCard for the #1 focus item, unchanged from before S5", () => {
    const vm = baseVM({
      firstMove: {
        title: "Write report",
        why: "Oldest active commitment",
        areaLabel: "Work",
        estMinutes: 25,
        taskId: "t1",
      },
      focusItems: [
        {
          title: "Write report",
          why: "Oldest active commitment",
          areaLabel: "Work",
          estMinutes: 25,
          taskId: "t1",
        },
      ],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByTestId("first-move-card")).toBeInTheDocument();
    expect(screen.getByText("Write report")).toBeInTheDocument();
  });

  it("does not render a 'Today's focus' section when there is only firstMove and nothing deferred", () => {
    const vm = baseVM({
      firstMove: {
        title: "Only task",
        why: "Oldest active commitment",
        areaLabel: "Work",
        estMinutes: 25,
        taskId: "t1",
      },
      focusItems: [
        {
          title: "Only task",
          why: "Oldest active commitment",
          areaLabel: "Work",
          estMinutes: 25,
          taskId: "t1",
        },
      ],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.queryByText("Today's focus")).not.toBeInTheDocument();
    expect(screen.queryByTestId("focus-list")).not.toBeInTheDocument();
  });

  it("renders remaining in-budget focus items (items 2..N) below FirstMoveCard", () => {
    const first = {
      title: "First item",
      why: "Scheduled now",
      areaLabel: "Work",
      estMinutes: 30,
      taskId: "t1",
    };
    const second = {
      title: "Second item",
      why: "Oldest active commitment",
      areaLabel: "Home",
      estMinutes: 25,
      taskId: "t2",
    };

    const vm = baseVM({
      firstMove: first,
      focusBudget: 2,
      focusItems: [first, second],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByText("Today's focus")).toBeInTheDocument();
    expect(screen.getByText("Second item")).toBeInTheDocument();
    // First item is only rendered once, via FirstMoveCard, not duplicated
    // in the FocusList body.
    expect(screen.getAllByText("First item")).toHaveLength(1);
  });

  it("renders deferred items visibly, marked Deferred, not hidden", () => {
    const first = {
      title: "First item",
      why: "Scheduled now",
      areaLabel: "Work",
      estMinutes: 30,
      taskId: "t1",
    };
    const deferred = {
      title: "Deferred item",
      why: "Oldest active commitment",
      areaLabel: "Work",
      estMinutes: 25,
      taskId: "t3",
    };

    const vm = baseVM({
      firstMove: first,
      focusBudget: 1,
      focusItems: [first],
      deferredItems: [deferred],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByText("Deferred item")).toBeInTheDocument();
    expect(screen.getByTestId("focus-list-deferred-pill")).toHaveTextContent(
      "Deferred",
    );
  });

  it("shows the focus budget count", () => {
    const first = {
      title: "First item",
      why: "Scheduled now",
      areaLabel: "Work",
      estMinutes: 30,
      taskId: "t1",
    };
    const deferred = {
      title: "Deferred item",
      why: "Oldest active commitment",
      areaLabel: "Work",
      estMinutes: 25,
      taskId: "t3",
    };
    const vm = baseVM({
      firstMove: first,
      focusBudget: 1,
      focusItems: [first],
      deferredItems: [deferred],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByTestId("focus-budget-label")).toHaveTextContent("1");
  });

  it("shows a quiet degraded note (no guilt language) when focusDegraded is true", () => {
    const first = {
      title: "First item",
      why: "Scheduled now",
      areaLabel: "Work",
      estMinutes: 30,
      taskId: "t1",
    };
    const deferred = {
      title: "Deferred item",
      why: "Oldest active commitment",
      areaLabel: "Work",
      estMinutes: 25,
      taskId: "t3",
    };
    const vm = baseVM({
      firstMove: first,
      focusBudget: 2,
      focusDegraded: true,
      focusItems: [first],
      deferredItems: [deferred],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const note = screen.getByTestId("focus-degraded-note");
    expect(note).toHaveTextContent("default focus budget is in use");
    expect(note.textContent?.toLowerCase()).not.toMatch(
      /you failed|you didn't|blame|should have/,
    );
  });

  it("does not show the degraded note when focusDegraded is false", () => {
    const first = {
      title: "First item",
      why: "Scheduled now",
      areaLabel: "Work",
      estMinutes: 30,
      taskId: "t1",
    };
    const deferred = {
      title: "Deferred item",
      why: "Oldest active commitment",
      areaLabel: "Work",
      estMinutes: 25,
      taskId: "t3",
    };
    const vm = baseVM({
      firstMove: first,
      focusBudget: 1,
      focusDegraded: false,
      focusItems: [first],
      deferredItems: [deferred],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.queryByTestId("focus-degraded-note")).not.toBeInTheDocument();
  });

  it("still renders the existing truthful empty state when there is no firstMove", () => {
    const vm = baseVM();

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByTestId("start-moment-empty")).toBeInTheDocument();
  });
});

describe("StartMoment — S6 daily brief (#258)", () => {
  it("omits the stale-project line entirely when staleProject is null", () => {
    const vm = baseVM({ staleProject: null });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.queryByTestId("start-stale-project")).not.toBeInTheDocument();
  });

  it("renders a calm 'hasn't moved in N days' line when staleProject is present", () => {
    const vm = baseVM({
      staleProject: { id: "p1", name: "Q2 planning doc", ageDays: 12 },
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const line = screen.getByTestId("start-stale-project");
    expect(line).toBeInTheDocument();
    expect(line.textContent).toContain("Hasn't moved in 12 days");
    expect(line.textContent).toContain("Q2 planning doc");
  });

  it("omits the recovery-nudge card entirely when recoveryNudge is null", () => {
    const vm = baseVM({ recoveryNudge: null });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(
      screen.queryByTestId("start-recovery-nudge"),
    ).not.toBeInTheDocument();
  });

  it("renders the recovery-nudge card with --state-watch (never --state-risk) and a single forward action", () => {
    const vm = baseVM({
      recoveryNudge: {
        blockTitle: "Draft the proposal",
        taskId: "t1",
        reason: "partial",
      },
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const card = screen.getByTestId("start-recovery-nudge");
    expect(card).toBeInTheDocument();
    expect(card.textContent).toContain("Draft the proposal");
    expect(card).toHaveTextContent("not finished");
    expect(card).not.toHaveTextContent("missed");
    expect(
      screen.getByRole("button", { name: "Open in Review" }),
    ).toBeVisible();
    // Side-tab antipattern removal (#483): the card no longer carries an
    // inline border accent. Impeccable follow-up: the "Yesterday" eyebrow is
    // gone too (the body copy already says "yesterday") — the --state-watch
    // signal is carried entirely by the whole-card background tint class.
    expect(card.className).toContain("moments-card--tint-watch");
    expect(card.innerHTML).not.toContain("--state-risk");
    expect(
      card.querySelector(".workflow-page-eyebrow"),
    ).not.toBeInTheDocument();

    expect(screen.getByTestId("start-recovery-nudge-open")).toBeInTheDocument();
  });

  it("recovery-nudge action calls onOpenRecovery with the task id and does not mutate any local state itself", () => {
    const onOpenRecovery = vi.fn();
    const vm = baseVM({
      recoveryNudge: {
        blockTitle: "Draft the proposal",
        taskId: "t1",
        reason: "missed",
      },
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
        onOpenRecovery={onOpenRecovery}
      />,
    );

    screen.getByTestId("start-recovery-nudge-open").click();
    expect(onOpenRecovery).toHaveBeenCalledTimes(1);
    expect(onOpenRecovery).toHaveBeenCalledWith("t1");
  });

  it("renders both sections together without interfering with the schedule/focus sections", () => {
    const vm = baseVM({
      staleProject: { id: "p1", name: "Side project", ageDays: 20 },
      recoveryNudge: {
        blockTitle: "Review notes",
        taskId: "t2",
        reason: "missed",
      },
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByTestId("start-stale-project")).toBeInTheDocument();
    expect(screen.getByTestId("start-recovery-nudge")).toBeInTheDocument();
    expect(screen.getByTestId("start-moment-empty")).toBeInTheDocument();
  });
});

describe("StartMoment — D-2 start-moment hero (#483)", () => {
  it("renders the injected greeting verbatim", () => {
    const vm = baseVM({ greeting: "Good afternoon, Jay." });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByTestId("start-greeting")).toHaveTextContent(
      "Good afternoon, Jay.",
    );
  });

  it("renders the injected day-synthesis sentence verbatim", () => {
    const vm = baseVM({
      daySynthesis:
        "3 blocks on the calendar today — 2 of 3 focus slots filled.",
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByTestId("start-day-synthesis")).toHaveTextContent(
      "3 blocks on the calendar today — 2 of 3 focus slots filled.",
    );
  });

  it("renders the hero ahead of the first-move card", () => {
    const vm = baseVM({
      firstMove: {
        title: "Write report",
        why: "Oldest active commitment",
        areaLabel: "Work",
        estMinutes: 25,
        taskId: "t1",
      },
      focusItems: [
        {
          title: "Write report",
          why: "Oldest active commitment",
          areaLabel: "Work",
          estMinutes: 25,
          taskId: "t1",
        },
      ],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const hero = screen.getByTestId("start-hero");
    const firstMoveCard = screen.getByTestId("first-move-card");
    expect(
      hero.compareDocumentPosition(firstMoveCard) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("still renders the target 'Start now / Snooze 10m / Not this' first-move microcopy unchanged", () => {
    const vm = baseVM({
      firstMove: {
        title: "Write report",
        why: "Oldest active commitment",
        areaLabel: "Work",
        estMinutes: 25,
        taskId: "t1",
      },
      focusItems: [
        {
          title: "Write report",
          why: "Oldest active commitment",
          areaLabel: "Work",
          estMinutes: 25,
          taskId: "t1",
        },
      ],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByTestId("first-move-start")).toHaveTextContent(
      "Start now",
    );
    expect(screen.getByTestId("first-move-snooze")).toHaveTextContent(
      "Snooze 10m",
    );
    expect(screen.getByTestId("first-move-swap")).toHaveTextContent("Not this");
  });
});

describe("StartMoment — state truth for pending triage (#551)", () => {
  it("renders the truthful empty state and no pending-triage line when pendingTriage is 0 and there is no firstMove", () => {
    const vm = baseVM({
      counts: { pendingTriage: 0, activeTasks: 0, todayBlocks: 0 },
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByTestId("start-moment-empty")).toBeInTheDocument();
    expect(
      screen.queryByTestId("start-pending-triage"),
    ).not.toBeInTheDocument();
  });

  it("promotes the top pending-triage item into an accent hero card when pendingTriage is 1 and there is no firstMove", () => {
    const vm = baseVM({
      counts: { pendingTriage: 1, activeTasks: 0, todayBlocks: 0 },
      topPendingTriageItem: {
        id: "c1",
        summary: "Reply to the vendor email",
        areaLabel: "Work",
      },
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const card = screen.getByTestId("start-pending-triage-card");
    expect(card).toBeInTheDocument();
    expect(card).toHaveTextContent("Reply to the vendor email");
    // Impeccable follow-up: the "Decide this next" eyebrow is gone; the
    // area rides the count line instead.
    expect(card).toHaveTextContent("1 thought waiting for a decision · Work");
    expect(
      card.querySelector(".workflow-page-eyebrow"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("start-moment-empty")).not.toBeInTheDocument();
  });

  it("renders the plural pending-triage line alongside the first-move card when pendingTriage is 3 and firstMove is present", () => {
    const vm = baseVM({
      counts: { pendingTriage: 3, activeTasks: 0, todayBlocks: 0 },
      firstMove: {
        title: "Write report",
        why: "Oldest active commitment",
        areaLabel: "Work",
        estMinutes: 25,
        taskId: "t1",
      },
      focusItems: [
        {
          title: "Write report",
          why: "Oldest active commitment",
          areaLabel: "Work",
          estMinutes: 25,
          taskId: "t1",
        },
      ],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByTestId("first-move-card")).toBeInTheDocument();
    expect(screen.getByTestId("start-pending-triage")).toHaveTextContent(
      "3 thoughts waiting for a decision.",
    );
  });

  it("calls onOpenTriage when the pending-triage line is clicked (firstMove present)", () => {
    const onOpenTriage = vi.fn();
    const vm = baseVM({
      counts: { pendingTriage: 2, activeTasks: 0, todayBlocks: 0 },
      firstMove: {
        title: "Write report",
        why: "Oldest active commitment",
        areaLabel: "Work",
        estMinutes: 25,
        taskId: "t1",
      },
      focusItems: [
        {
          title: "Write report",
          why: "Oldest active commitment",
          areaLabel: "Work",
          estMinutes: 25,
          taskId: "t1",
        },
      ],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
        onOpenTriage={onOpenTriage}
      />,
    );

    screen.getByTestId("start-pending-triage").click();
    expect(onOpenTriage).toHaveBeenCalledTimes(1);
  });

  it("calls onOpenTriage from the promoted hero card's action when there is no firstMove", () => {
    const onOpenTriage = vi.fn();
    const vm = baseVM({
      counts: { pendingTriage: 2, activeTasks: 0, todayBlocks: 0 },
      topPendingTriageItem: {
        id: "c1",
        summary: "Reply to the vendor email",
        areaLabel: "Work",
      },
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
        onOpenTriage={onOpenTriage}
      />,
    );

    screen.getByTestId("start-pending-triage-action").click();
    expect(onOpenTriage).toHaveBeenCalledTimes(1);
  });

  it("never implies the promoted item is scheduled — no 'scheduled'/'booked' copy", () => {
    const vm = baseVM({
      counts: { pendingTriage: 1, activeTasks: 0, todayBlocks: 0 },
      topPendingTriageItem: {
        id: "c1",
        summary: "Reply to the vendor email",
        areaLabel: "Work",
      },
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const card = screen.getByTestId("start-pending-triage-card");
    expect(card.textContent?.toLowerCase()).not.toMatch(
      /scheduled|booked|on your calendar/,
    );
  });
});

describe("StartMoment — D-8 hero composition (#483)", () => {
  it("never collapses the hero to a bare text line: fully-empty state renders an accent hero card, not a bare paragraph", () => {
    const vm = baseVM();

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const card = screen.getByTestId("start-moment-empty");
    expect(card.className).toContain("workflow-flagship-card");
    expect(card.className).toContain("moments-card--emphasis");
    expect(card.textContent?.toLowerCase()).not.toMatch(
      /you failed|you didn't|blame|should have/,
    );
  });

  it("renders the Pipeline rail above the two-column grid, directly under the hero", () => {
    const vm = baseVM();

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const hero = screen.getByTestId("start-hero");
    const pipelineRail = screen.getByTestId("start-moment-pipeline-rail");
    const scheduleHeading = screen.getByText("Today's schedule");

    // Hero -> Pipeline -> everything else (the two-column grid).
    expect(
      hero.compareDocumentPosition(pipelineRail) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      pipelineRail.compareDocumentPosition(scheduleHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("the promoted pending-triage hero card carries the same visual weight as FirstMoveCard", () => {
    const vm = baseVM({
      counts: { pendingTriage: 1, activeTasks: 0, todayBlocks: 0 },
      topPendingTriageItem: {
        id: "c1",
        summary: "Reply to the vendor email",
        areaLabel: "Work",
      },
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const card = screen.getByTestId("start-pending-triage-card");
    expect(card.className).toContain("workflow-flagship-card");
    expect(card.className).toContain("moments-card--emphasis");
  });
});

describe("StartMoment — R2-B empty-state copy is not a restatement of the day-synthesis line (#483 round 2)", () => {
  it("the empty-state hero card's copy does not echo vm.daySynthesis", () => {
    const daySynthesis = "Nothing on the calendar, and nothing queued yet.";
    const vm = baseVM({ daySynthesis });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const synthesisLine = screen.getByTestId("start-day-synthesis");
    expect(synthesisLine).toHaveTextContent(daySynthesis);

    const card = screen.getByTestId("start-moment-empty");
    // The card must not restate the sentence that already ran above it —
    // neither the whole sentence nor its constituent facts ("nothing
    // queued", "nothing on the calendar").
    expect(card.textContent).not.toContain(daySynthesis);
    expect(card.textContent?.toLowerCase()).not.toContain("nothing queued");
    expect(card.textContent?.toLowerCase()).not.toContain(
      "nothing on the calendar",
    );
  });

  it("the empty-state hero card spends its content on the single capture action, not a fact restatement", () => {
    const vm = baseVM();

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const card = screen.getByTestId("start-moment-empty");
    // Impeccable follow-up: no "Quick capture" eyebrow — the title IS the
    // action.
    expect(card).not.toHaveTextContent("Quick capture");
    expect(card).toHaveTextContent("Capture a thought");
    expect(card).toHaveTextContent("C");
    expect(
      card.querySelector(".workflow-page-eyebrow"),
    ).not.toBeInTheDocument();
  });
});

describe("StartMoment — eyebrow discipline (#483 impeccable follow-up)", () => {
  it("section headers keep the eyebrow class, but no CARD inside the main column carries one — the eyebrow-per-card grammar is gone", () => {
    const first = {
      title: "Write report",
      why: "Oldest active commitment",
      areaLabel: "Work",
      estMinutes: 25,
      taskId: "t1",
    };
    const deferred = {
      title: "Second task",
      why: "Next up",
      areaLabel: "Work",
      estMinutes: 15,
      taskId: "t2",
    };
    const vm = baseVM({
      firstMove: first,
      focusItems: [first],
      deferredItems: [deferred],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const focusHeading = screen.getByText("Today's focus");
    const scheduleHeading = screen.getByText("Today's schedule");

    // Section headers are navigation — they keep the quiet uppercase class.
    expect(focusHeading.className).toContain("workflow-page-eyebrow");
    expect(focusHeading.className).not.toContain("moments-label");
    expect(scheduleHeading.className).toContain("workflow-page-eyebrow");
    expect(scheduleHeading.className).not.toContain("moments-label");

    // Cards must NOT wear label eyebrows. Label grammar was always a <p>
    // (First move / Decide this next / Quick capture / Yesterday); section
    // headers are real headings — so the guard is: no <p> eyebrows anywhere
    // in the main column.
    const mainColumn = screen.getByTestId("start-moment-main-column");
    expect(mainColumn.querySelectorAll("p.workflow-page-eyebrow")).toHaveLength(
      0,
    );
  });
});

describe("StartMoment — D-8-POLISH composition (#483)", () => {
  it("never lets the two-column grid stretch a column's cards to match the other column's height (items-start on both the grid and the main column)", () => {
    const vm = baseVM();

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    // This is the fix for the hollow-hero-card / oversized-label-gap defects:
    // the default grid `align-items: stretch` was forcing the shorter
    // column's nested `grid` rows to absorb the taller column's leftover
    // height, padding out the hero card and the schedule label's gap
    // instead of landing anywhere deliberate.
    expect(screen.getByTestId("start-moment-grid").className).toContain(
      "items-start",
    );
    expect(screen.getByTestId("start-moment-main-column").className).toContain(
      "items-start",
    );
  });

  it("wraps Today's schedule in the same moments-card surface treatment SideRail's cards use, so the column ends at a boxed edge instead of trailing off as bare text", () => {
    const vm = baseVM();

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const scheduleCard = screen.getByTestId("start-schedule-card");
    expect(scheduleCard).toBeInTheDocument();
    expect(scheduleCard.className).toContain("moments-card");
    expect(scheduleCard).toHaveTextContent("Today's schedule");
    expect(scheduleCard).toHaveTextContent("Nothing on today's schedule yet");
  });

  it("keeps the schedule card in place (after the hero, before SideRail) whether the hero is FirstMoveCard or the empty state", () => {
    const vm = baseVM({
      firstMove: {
        title: "Write report",
        why: "Oldest active commitment",
        areaLabel: "Work",
        estMinutes: 25,
        taskId: "t1",
      },
      focusItems: [
        {
          title: "Write report",
          why: "Oldest active commitment",
          areaLabel: "Work",
          estMinutes: 25,
          taskId: "t1",
        },
      ],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const firstMoveCard = screen.getByTestId("first-move-card");
    const scheduleCard = screen.getByTestId("start-schedule-card");
    const sideRail = screen.getByTestId("side-rail");

    expect(
      firstMoveCard.compareDocumentPosition(scheduleCard) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      scheduleCard.compareDocumentPosition(sideRail) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe("StartMoment — pipeline rail (#483 round 4, post-LoopOrientation)", () => {
  // R4-A: LoopOrientation (and the `vm.dayIsEmpty` gate that rendered it)
  // is deleted — the ratified orientation content now lives inside
  // PipelineOverview itself as an empty-pipeline state driven by
  // `pipelineCounts`, not by a day-level VM flag. See
  // PipelineOverview.test.tsx for that behaviour's coverage. StartMoment's
  // own job is just to always render the rail and forward the live counts,
  // regardless of the hero state (empty, promoted-triage, or a real
  // firstMove) — proven once here rather than three times per hero state.
  it("always renders exactly one pipeline rail, forwarding pipelineCounts through untouched", () => {
    const vm = baseVM({
      firstMove: {
        title: "Write report",
        why: "Oldest active commitment",
        areaLabel: "Work",
        estMinutes: 25,
        taskId: "t1",
      },
      focusItems: [
        {
          title: "Write report",
          why: "Oldest active commitment",
          areaLabel: "Work",
          estMinutes: 25,
          taskId: "t1",
        },
      ],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{
          capture: 2,
          triage: 0,
          plan: 0,
          execute: 0,
          review: 0,
        }}
        {...NOOP_HANDLERS}
      />,
    );

    expect(
      screen.getByTestId("start-moment-pipeline-rail"),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId("pipeline-overview")).toHaveLength(1);
    expect(
      screen.getByTestId("pipeline-overview-count-capture"),
    ).toHaveTextContent("2");
  });

  it("the empty hero and the rail's own empty-pipeline caption mode can coexist without a second, duplicate diagram", () => {
    const vm = baseVM();

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByTestId("start-moment-empty")).toBeInTheDocument();
    // Exactly one rail, in its own caption/explain mode (no counts prop
    // means every stage defaults to 0) — never a second stacked element.
    expect(screen.getAllByTestId("pipeline-overview")).toHaveLength(1);
    expect(
      screen.getByTestId("pipeline-overview-caption-capture"),
    ).toBeInTheDocument();
  });
});

describe("StartMoment — FR-049 Back today (#1025)", () => {
  it("renders nothing when backToday is empty", () => {
    const vm = baseVM({ backToday: [] });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.queryByTestId("start-back-today")).not.toBeInTheDocument();
  });

  it("renders title, area, and description for each item", () => {
    const vm = baseVM({
      backToday: [
        {
          taskId: "t1",
          title: "Call the plumber",
          areaLabel: "Personal",
          description: "Ask about the quote",
          canMoveToToday: true,
        },
      ],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const row = screen.getByTestId("start-back-today-row-t1");
    expect(row.textContent).toContain("Call the plumber");
    expect(row.textContent).toContain("Personal");
    expect(row.textContent).toContain("Ask about the quote");
    // Plain copy only — no guilt/urgency language (FR-049 non-goal).
    expect(screen.getByTestId("start-back-today").textContent).not.toMatch(
      /overdue|late|behind/i,
    );
  });

  it("Move to today calls onMoveToToday with the task id", () => {
    const onMoveToToday = vi.fn();
    const vm = baseVM({
      backToday: [
        {
          taskId: "t1",
          title: "Call the plumber",
          areaLabel: "Personal",
          description: null,
          canMoveToToday: true,
        },
      ],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
        onMoveToToday={onMoveToToday}
      />,
    );

    screen.getByTestId("start-back-today-move-t1").click();
    expect(onMoveToToday).toHaveBeenCalledTimes(1);
    expect(onMoveToToday).toHaveBeenCalledWith("t1");
  });

  it("disables Move to today when the task has no first move yet, with a plain reason", () => {
    const vm = baseVM({
      backToday: [
        {
          taskId: "t1",
          title: "Call the plumber",
          areaLabel: "Personal",
          description: null,
          canMoveToToday: false,
        },
      ],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    const button = screen.getByTestId(
      "start-back-today-move-t1",
    ) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId("start-back-today-row-t1").textContent).toMatch(
      /first move/i,
    );
  });

  it("renders one row per item and never mixes rows across items", () => {
    const vm = baseVM({
      backToday: [
        {
          taskId: "t1",
          title: "First",
          areaLabel: "Personal",
          description: null,
          canMoveToToday: true,
        },
        {
          taskId: "t2",
          title: "Second",
          areaLabel: "Main Job",
          description: null,
          canMoveToToday: true,
        },
      ],
    });

    render(
      <StartMoment
        vm={vm}
        timeDisplay="clock"
        now={NOW}
        pipelineCounts={{}}
        {...NOOP_HANDLERS}
      />,
    );

    expect(screen.getByTestId("start-back-today-row-t1")).toBeInTheDocument();
    expect(screen.getByTestId("start-back-today-row-t2")).toBeInTheDocument();
  });
});
