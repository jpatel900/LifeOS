import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CalendarPage from "../app/calendar/page";
import { WorkflowProvider } from "@/lib/WorkflowContext";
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

// CalendarPage is an async Server Component (Next 15 `searchParams` is a
// Promise) — resolve it before handing the element to `render`.
async function renderCalendarWithStoredJourney(proposedStart?: string) {
  let state = workflowSeed();
  state = captureWorkflow(
    state,
    "Draft agenda for tomorrow's project check-in.",
  );
  state = acceptLatestDraft(state);
  if (proposedStart) {
    state.timeBlockProposals = state.timeBlockProposals.map((proposal) => ({
      ...proposal,
      proposed_start: proposedStart,
      proposed_end: new Date(Date.parse(proposedStart) + 3600000).toISOString(),
    }));
  }
  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));

  const calendarPageElement = await CalendarPage({
    searchParams: Promise.resolve({}),
  });
  return render(<WorkflowProvider>{calendarPageElement}</WorkflowProvider>);
}

// C2-S6 (#687): `/calendar` is a flag-gated redirect shim now — this file
// exercises the LEGACY cockpit plan screen directly, which only renders
// under the #590 rollback (NEXT_PUBLIC_MOMENTS_HOME=false). Without this, the
// live default (flag on) would call `redirect()`, which this file's
// `next/navigation` mock does not define.
const ORIGINAL_MOMENTS_HOME = process.env.NEXT_PUBLIC_MOMENTS_HOME;

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/calendar");
  process.env.NEXT_PUBLIC_MOMENTS_HOME = "false";
});

afterEach(() => {
  if (ORIGINAL_MOMENTS_HOME === undefined) {
    delete process.env.NEXT_PUBLIC_MOMENTS_HOME;
  } else {
    process.env.NEXT_PUBLIC_MOMENTS_HOME = ORIGINAL_MOMENTS_HOME;
  }
});

// The row's hour and its label are separate inline spans. The real page puts a
// gap between them with `grid`, which jsdom does not apply, so whether the
// computed name has a space there depends on the jsdom version (25 adds one, 27
// does not). The name must still start with this row's own hour.
const EMPTY_TEN_AM_ROW = /^10a\s*Drop here$/i;
const PLACED_TEN_AM_ROW = /^10a\s*Draft agenda/i;

describe("cockpit plan flow", () => {
  it("names the local day of an older proposal before acceptance", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-09-16T00:01:00"));
      const start = new Date("2026-09-15T23:59:00");
      const view = await renderCalendarWithStoredJourney(start.toISOString());
      expect(await screen.findByTestId("proposal-duration")).toHaveTextContent(
        start.toLocaleDateString(undefined, {
          month: "short",
          day: "numeric",
          year: "numeric",
        }),
      );
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves the duration when moving through the repeated hour", async () => {
    const view = await renderCalendarWithStoredJourney(
      "2026-11-01T05:45:00.000Z",
    );
    fireEvent.click(await screen.findByRole("button", { name: "Move later" }));
    const snapshot = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!);
    expect(snapshot.timeBlockProposals[0]).toMatchObject({
      proposed_start: "2026-11-01T06:15:00.000Z",
      proposed_end: "2026-11-01T07:15:00.000Z",
    });
    view.unmount();
  });

  it("does not announce placement for an expired proposal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-09-16T14:00:00Z"));
      const view = await renderCalendarWithStoredJourney(
        "2026-09-15T14:00:00.000Z",
      );
      fireEvent.click(
        await screen.findByRole("button", { name: "Accept local" }),
      );
      const snapshot = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!);
      expect(snapshot.calendarBlocks).toHaveLength(0);
      expect(screen.getByTestId("cockpit-toast")).toHaveTextContent(
        "That time has passed. Pick an open hour instead.",
      );
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drafts the current minute instead of a passed hour in the afternoon", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const now = new Date("2026-09-16T16:55:00");
      vi.setSystemTime(now);
      const view = await renderCalendarWithStoredJourney();
      fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
      fireEvent.click(screen.getByRole("button", { name: "Draft block" }));
      const accept = await screen.findByRole("button", {
        name: "Accept local",
      });
      const snapshot = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!);
      expect(snapshot.timeBlockProposals).toContainEqual(
        expect.objectContaining({
          proposed_start: now.toISOString(),
          status: "proposed",
        }),
      );
      fireEvent.click(accept);
      expect(
        await screen.findByRole("button", { name: "Start focusing" }),
      ).toBeVisible();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers no past draft when the last rail hour has ended", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-09-16T19:05:00"));
      const view = await renderCalendarWithStoredJourney();
      expect(
        await screen.findByRole("button", { name: "Draft block" }),
      ).toBeDisabled();
      expect(screen.getByText("No open hours left today.")).toBeVisible();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the minutes for a proposal between hour marks", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-09-16T16:55:00"));
      const view = await renderCalendarWithStoredJourney();
      expect(await screen.findByTestId("proposal-duration")).toHaveTextContent(
        "5:55p",
      );
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("schedules the only ready task from the hour rail without selecting it first", async () => {
    await renderCalendarWithStoredJourney();

    // To place, Proposals, launch-step commitment display, and Google approvals
    // each show the ready task context.
    expect(await screen.findAllByText(/Draft agenda/i)).toHaveLength(4);
    expect(screen.getAllByText("Drop here")).toHaveLength(11);

    fireEvent.click(screen.getByRole("button", { name: EMPTY_TEN_AM_ROW }));

    const tenAmSlot = screen.getByRole("button", {
      name: PLACED_TEN_AM_ROW,
    });
    expect(within(tenAmSlot).getByText("Tap to unplan")).toBeDefined();
    expect(screen.queryByText(/No do-today tasks waiting/i)).toBeDefined();
  });

  // #580: mobile task-first Plan — the hour rail collapses empty hours
  // behind a disclosure below `sm:`; at `sm:` and up every row stays
  // visible via a `sm:grid` override, so this only asserts class state
  // (jsdom doesn't evaluate the media query itself).
  it("collapses empty hour rows behind a 'show empty hours' disclosure until toggled", async () => {
    await renderCalendarWithStoredJourney();
    await screen.findAllByText(/Draft agenda/i);

    const emptyRow = screen.getByTestId("hour-row-11");
    expect(emptyRow).toHaveClass("hidden");
    expect(emptyRow).toHaveClass("sm:grid");

    const toggle = screen.getByTestId("show-empty-hours-toggle");
    expect(toggle).toHaveClass("sm:hidden");
    expect(toggle).toHaveTextContent("Show 11 empty hours");

    fireEvent.click(toggle);

    expect(screen.getByTestId("hour-row-11")).not.toHaveClass("hidden");
    expect(screen.queryByTestId("show-empty-hours-toggle")).toBeNull();
  });

  it("never collapses an hour row that already has a placed block", async () => {
    await renderCalendarWithStoredJourney();
    await screen.findAllByText(/Draft agenda/i);

    fireEvent.click(screen.getByRole("button", { name: EMPTY_TEN_AM_ROW }));

    const placedRow = screen.getByTestId("hour-row-10");
    expect(placedRow).not.toHaveClass("hidden");
    // The remaining ten empty hours are still collapsible.
    expect(screen.getByTestId("show-empty-hours-toggle")).toHaveTextContent(
      "Show 10 empty hours",
    );
  });
});
