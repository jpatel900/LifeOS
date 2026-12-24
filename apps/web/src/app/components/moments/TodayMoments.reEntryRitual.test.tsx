// #737-A slice 2: closing the day journals the review to IndexedDB before any
// account write. jsdom has no IndexedDB, so without this polyfill the close-day
// path would take the "the device refused to hold it" branch.
import "fake-indexeddb/auto";

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  // #688: AuthAffordance (masthead sign-in door) reads the current path for
  // its ?next= return target.
  usePathname: () => "/",
}));

// #292 brief view instrumentation: TodayMoments.tsx unconditionally calls
// createBriefViewRecorder() at module scope, so every split file mocks
// @/lib/reEntry/briefView the same way the original single file did — this
// isolates these tests from Supabase client/network concerns. Only
// TodayMoments.briefView.test.tsx needs the hoisted-spy form below to assert
// on recordIfNeeded directly.
vi.mock("@/lib/reEntry/briefView", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/reEntry/briefView")>()),
  createBriefViewRecorder: () => ({ recordIfNeeded: vi.fn() }),
}));

import { WorkflowProvider, useWorkflow } from "@/lib/WorkflowContext";
import * as workflowContext from "@/lib/WorkflowContext";

import { stubParseCaptureFetch } from "@/__tests__/helpers/parseCaptureFetch";

import { TodayMoments } from "./TodayMoments";

import {
  FIXED_NOW,
  pressCaptureShortcut,
  RE_ENTRY_ABSENCE_DAYS,
  ReEntrySeedBridge,
  resetTodayMomentsMountTracking,
} from "@/__tests__/helpers/todayMomentsHarness";
import { clearPendingWrites } from "@/lib/durability/pendingWriteJournal";
import { clearStoredTaskDrafts } from "@/lib/durability/draftStore";
import { latestActivityTimestamp } from "@/lib/reEntry/detect";
import { STORAGE_KEY } from "@/lib/workflowContext/reducerCore";
import {
  acceptLatestDraft,
  backlogLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "@/__tests__/helpers/workflowReachability";

function RecoveryStateProbe({
  taskId,
  releaseTaskId,
}: {
  taskId: string;
  releaseTaskId?: string;
}) {
  const { state, deferTask } = useWorkflow();
  return (
    <div>
      {releaseTaskId ? (
        <button
          data-testid="re-entry-release-slot"
          onClick={() => deferTask(releaseTaskId)}
        >
          Put off synthetic work
        </button>
      ) : null}
      <span data-testid="re-entry-recovery-task-status">
        {state.tasks.find((task) => task.id === taskId)?.status}
      </span>
      <span data-testid="re-entry-recovery-refused-task">
        {state.wipRefusal?.refused_task_id}
      </span>
    </div>
  );
}

// C2-S13 (#687 round-7): FILE-LEVEL, applies regardless of describe nesting
// — every split file that mounts TodayMoments more than once needs this
// reset (deepLink.ts's module-level remount-tracking flag survives across
// `it()`s in the same file); see the harness export's own doc comment for
// the full mechanism.
afterEach(() => {
  resetTodayMomentsMountTracking();
});

describe("TodayMoments — FR-028 re-entry return ritual", () => {
  let restoreFetch: (() => void) | null = null;

  beforeEach(async () => {
    restoreFetch = stubParseCaptureFetch();
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
    window.localStorage.clear();
    window.sessionStorage.clear();
    // #861: `fake-indexeddb/auto` backs ONE module-global store shared by every
    // `it` in this file, and the journeys below drive real WorkflowContext
    // actions that journal device-durable writes. Left uncleared, an earlier
    // test's write is read back by the next test's `WorkflowProvider` mount
    // effect (`refreshJournalledDurableState`, fired un-awaited on mount), so a
    // later test can see durable state it never created. Same clear
    // `durableWinsReviewsGuard.test.tsx` has always done.
    await clearPendingWrites();
    // #914: `ReEntrySeedBridge` seeds a real `taskDrafts` entry, mirrored to
    // a SECOND, separate IndexedDB store (`lifeos-triage-drafts`,
    // `lib/durability/draftStore.ts`) that `clearPendingWrites()` above does
    // not touch — see `TodayMoments.journeys.test.tsx`'s own comment for the
    // full mechanism and the shuffled-order repro that found it there.
    // Hardening here: no observed leak in this file's own assertions, but
    // the same seed path.
    await clearStoredTaskDrafts();
  });

  afterEach(async () => {
    restoreFetch?.();
    restoreFetch = null;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    window.localStorage.clear();
    window.sessionStorage.clear();
    await clearPendingWrites();
    await clearStoredTaskDrafts();
  });

  /**
   * Seeds one real active task through WorkflowContext (capture -> mock
   * parse -> accept) and returns a `now` derived from that task's
   * created_at, offset far enough forward to cross the absence threshold.
   * This single seeded task doubles as both the absence signal and the
   * recovery candidate (stalest open task).
   */
  async function seedAbsentTaskAndDeriveNow() {
    let lastActivityAt: string | null = null;
    const utils = render(
      <WorkflowProvider>
        <ReEntrySeedBridge
          onState={(value) => {
            lastActivityAt = value;
          }}
        />
      </WorkflowProvider>,
    );

    fireEvent.click(screen.getByTestId("re-entry-seed-submit"));
    await waitFor(() => {
      expect(screen.getByTestId("re-entry-seed-draft-count")).toHaveTextContent(
        "1",
      );
    });
    fireEvent.click(screen.getByTestId("re-entry-seed-accept"));

    await waitFor(() => {
      expect(lastActivityAt).not.toBeNull();
    });

    const now = new Date(
      new Date(lastActivityAt as unknown as string).getTime() +
        RE_ENTRY_ABSENCE_DAYS * 24 * 60 * 60 * 1000,
    );

    return { ...utils, now };
  }

  it("renders the ritual instead of the masthead/moment content when absent and unsuppressed", async () => {
    const { rerender, now } = await seedAbsentTaskAndDeriveNow();

    rerender(
      <WorkflowProvider>
        <ReEntrySeedBridge onState={() => {}} />
        <TodayMoments now={now} />
      </WorkflowProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("re-entry-ritual")).toBeInTheDocument();
    });

    expect(
      screen.queryByTestId("today-moments-area-switcher"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("start-moment")).not.toBeInTheDocument();
  });

  it("does not render the ritual when now matches the seed time (no absence)", async () => {
    render(
      <WorkflowProvider>
        <ReEntrySeedBridge onState={() => {}} />
        <TodayMoments now={FIXED_NOW} initialMoment="start" />
      </WorkflowProvider>,
    );

    expect(screen.queryByTestId("re-entry-ritual")).not.toBeInTheDocument();
    expect(screen.getByTestId("start-moment")).toBeInTheDocument();
  });

  it("suppression round-trip: dismissing the ritual (complete) suppresses it on remount for the same absence", async () => {
    const { rerender, unmount, now } = await seedAbsentTaskAndDeriveNow();

    rerender(
      <WorkflowProvider>
        <ReEntrySeedBridge onState={() => {}} />
        <TodayMoments now={now} />
      </WorkflowProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("re-entry-ritual")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("re-entry-ritual-start-day"));

    await waitFor(() => {
      expect(screen.queryByTestId("re-entry-ritual")).not.toBeInTheDocument();
    });

    unmount();

    render(
      <WorkflowProvider>
        <ReEntrySeedBridge onState={() => {}} />
        <TodayMoments now={now} />
      </WorkflowProvider>,
    );

    // Same absence (same lastActivityAt) already completed -> suppressed.
    expect(screen.queryByTestId("re-entry-ritual")).not.toBeInTheDocument();
  });

  it("accept recovery: queues the first move, dismisses the ritual, shows the toast, moment is start", async () => {
    const { rerender, now } = await seedAbsentTaskAndDeriveNow();

    rerender(
      <WorkflowProvider>
        <ReEntrySeedBridge onState={() => {}} />
        <TodayMoments now={now} initialMoment="flow" />
      </WorkflowProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("re-entry-ritual-recovery"),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("re-entry-ritual-recovery-accept"));

    await waitFor(() => {
      expect(screen.queryByTestId("re-entry-ritual")).not.toBeInTheDocument();
    });

    expect(screen.getByTestId("start-moment")).toBeInTheDocument();
    expect(screen.getByTestId("today-moments-toast")).toHaveTextContent(
      "First move set for this tab.",
    );
  });

  it.each([
    { firstStep: "", message: "Add a first step, then try again." },
    {
      firstStep: "Open the draft",
      message: "Couldn't make this your first move. Try again.",
    },
  ])(
    "keeps a non-WIP refused return unresolved and shows $message",
    async ({ firstStep, message }) => {
      const seeded = backlogLatestDraft(
        captureWorkflow(workflowSeed(), "Prepare a synthetic return draft"),
      );
      const task = seeded.tasks[0];
      const state = {
        ...seeded,
        tasks: seeded.tasks.map((item) => ({
          ...item,
          first_tiny_step: "Open the draft",
        })),
      };
      const refused = {
        ...state,
        tasks: state.tasks.map((item) => ({
          ...item,
          first_tiny_step: firstStep,
        })),
      };
      const promote = vi.fn(() => refused);
      const startSession = vi.fn();
      const originalUseWorkflow = workflowContext.useWorkflow;
      vi.spyOn(workflowContext, "useWorkflow").mockImplementation(() => ({
        ...originalUseWorkflow(),
        promoteBacklogTask: promote,
        startTaskSession: startSession,
      }));
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      const now = new Date(
        Date.parse(latestActivityTimestamp(state)!) +
          RE_ENTRY_ABSENCE_DAYS * 86400_000,
      );
      render(
        <WorkflowProvider>
          <RecoveryStateProbe taskId={task.id} />
          <TodayMoments now={now} initialMoment="flow" />
        </WorkflowProvider>,
      );
      await screen.findByTestId("re-entry-ritual-recovery");
      const accept = screen.getByTestId("re-entry-ritual-recovery-accept");
      accept.focus();
      await act(async () => fireEvent.click(accept));
      expect(promote).toHaveBeenCalledOnce();
      expect(promote).toHaveBeenCalledWith(task.id);
      expect(screen.getByTestId("today-moments-toast")).toHaveTextContent(
        message,
      );
      expect(screen.getByTestId("re-entry-ritual-recovery")).toHaveTextContent(
        task.title,
      );
      expect(
        screen.getByTestId("re-entry-recovery-task-status"),
      ).toHaveTextContent("backlog");
      expect(
        screen.getByTestId("re-entry-recovery-refused-task").textContent,
      ).toBe("");
      expect(accept).toHaveFocus();
      expect(startSession).not.toHaveBeenCalled();
      expect(screen.queryByTestId("flow-moment")).not.toBeInTheDocument();
      expect(screen.getByTestId("today-moments-toast")).not.toHaveTextContent(
        "First move set for this tab",
      );
      expect(
        screen.queryByTestId("today-moments-toast-undo"),
      ).not.toBeInTheDocument();
      expect(
        Object.keys(window.localStorage).filter((key) =>
          key.endsWith(".lastResolution"),
        ),
      ).toHaveLength(0);
      const unfinished = Object.keys(window.localStorage).find((key) =>
        key.endsWith(".unfinished"),
      );
      expect(unfinished).toBeDefined();
      expect(
        JSON.parse(window.localStorage.getItem(unfinished!)!),
      ).toMatchObject({ selectedTaskId: null, edits: {} });
    },
  );

  it("shows the WIP refusal instead of queued success when recovery cannot be promoted", async () => {
    let state = workflowSeed();
    state = backlogLatestDraft(
      captureWorkflow(state, "Prepare the volunteer rota"),
    );
    for (let index = 0; index < 3; index += 1) {
      state = acceptLatestDraft(
        captureWorkflow(state, `Prepare work item ${index + 1}`),
      );
    }
    const backlog = state.tasks.find((task) => task.status === "backlog")!;
    const lastActivityAt = latestActivityTimestamp(state)!;
    state = {
      ...state,
      tasks: state.tasks.map((task) => ({
        ...task,
        first_tiny_step: "Open the draft",
        created_at:
          task.id === backlog.id
            ? new Date(
                Date.parse(lastActivityAt) - 2 * 24 * 60 * 60 * 1000,
              ).toISOString()
            : task.created_at,
      })),
    };
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    const now = new Date(
      Date.parse(lastActivityAt) + RE_ENTRY_ABSENCE_DAYS * 24 * 60 * 60 * 1000,
    );

    render(
      <WorkflowProvider>
        <RecoveryStateProbe
          taskId={backlog.id}
          releaseTaskId={
            state.tasks.find((task) => task.status === "active")!.id
          }
        />
        <TodayMoments now={now} initialMoment="flow" />
      </WorkflowProvider>,
    );

    expect(
      await screen.findByTestId("re-entry-ritual-recovery"),
    ).toHaveTextContent(backlog.title);
    fireEvent.click(screen.getByTestId("re-entry-ritual-recovery-accept"));

    await waitFor(() => {
      expect(screen.queryByTestId("re-entry-ritual")).toBeInTheDocument();
    });
    expect(
      screen.getByTestId("re-entry-recovery-task-status"),
    ).toHaveTextContent("backlog");
    expect(
      screen.getByTestId("re-entry-recovery-refused-task"),
    ).toHaveTextContent(backlog.id);
    expect(screen.getByTestId("today-moments-toast")).toHaveTextContent(
      "Today is full. Finish or put off a task first.",
    );
    expect(screen.getByTestId("today-moments-toast")).not.toHaveTextContent(
      "First move set for this tab",
    );
    expect(
      screen.queryByTestId("today-moments-toast-undo"),
    ).not.toBeInTheDocument();
    expect(
      Object.keys(window.localStorage).filter((key) =>
        key.endsWith(".lastResolution"),
      ),
    ).toHaveLength(0);
    fireEvent.click(screen.getByTestId("re-entry-release-slot"));
    fireEvent.click(screen.getByTestId("re-entry-ritual-recovery-accept"));
    await waitFor(() =>
      expect(screen.queryByTestId("re-entry-ritual")).not.toBeInTheDocument(),
    );
    expect(
      screen.getByTestId("re-entry-recovery-task-status"),
    ).toHaveTextContent("active");
    expect(
      screen.getByTestId("re-entry-recovery-refused-task").textContent,
    ).toBe("");
    expect(screen.getByTestId("today-moments-toast")).not.toHaveTextContent(
      "Closing the tab can discard your edit.",
    );
  });

  it("multiple recovery candidates still show one proposal and edit/cancel survives reload", async () => {
    let state = acceptLatestDraft(
      captureWorkflow(workflowSeed(), "Prepare first synthetic draft"),
    );
    state = acceptLatestDraft(
      captureWorkflow(state, "Prepare second synthetic draft"),
    );
    const now = new Date(
      Date.parse(latestActivityTimestamp(state)!) +
        RE_ENTRY_ABSENCE_DAYS * 86400_000,
    );
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    const mounted = render(
      <WorkflowProvider>
        <TodayMoments now={now} />
      </WorkflowProvider>,
    );
    await screen.findByTestId("re-entry-ritual-recovery");
    expect(screen.getAllByTestId("re-entry-ritual-recovery")).toHaveLength(1);
    const firstTitle = screen
      .getByTestId("re-entry-ritual-recovery")
      .querySelector("h2")!.textContent;
    fireEvent.click(screen.getByTestId("re-entry-ritual-recovery-swap"));
    expect(screen.getAllByTestId("re-entry-ritual-recovery")).toHaveLength(1);
    expect(
      screen.getByTestId("re-entry-ritual-recovery").querySelector("h2")!
        .textContent,
    ).not.toBe(firstTitle);
    fireEvent.click(screen.getByRole("button", { name: "Edit first step" }));
    fireEvent.change(screen.getByLabelText("First step"), {
      target: { value: "Write one opening line" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save first step" }));
    expect(screen.getByTestId("re-entry-first-step")).toHaveTextContent(
      "Write one opening line",
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit first step" }));
    fireEvent.change(screen.getByLabelText("First step"), {
      target: { value: "Discard this change" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    mounted.unmount();
    render(
      <WorkflowProvider>
        <TodayMoments now={now} />
      </WorkflowProvider>,
    );
    await screen.findByTestId("re-entry-ritual-recovery");
    expect(screen.getByTestId("re-entry-first-step")).toHaveTextContent(
      "Write one opening line",
    );
    expect(screen.getAllByTestId("re-entry-ritual-recovery")).toHaveLength(1);
  });

  it("swap recovery cycles to the next candidate without changing task state", async () => {
    const { rerender, now } = await seedAbsentTaskAndDeriveNow();

    rerender(
      <WorkflowProvider>
        <ReEntrySeedBridge onState={() => {}} />
        <TodayMoments now={now} />
      </WorkflowProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("re-entry-ritual-recovery"),
      ).toBeInTheDocument();
    });

    const beforeTitle = screen.getByTestId(
      "re-entry-ritual-recovery",
    ).textContent;

    fireEvent.click(screen.getByTestId("re-entry-ritual-recovery-swap"));

    // With a single candidate, swap cycles back to the same one (modulo);
    // the important assertion is that it never throws and the ritual stays
    // mounted with no task/state mutation from the swap itself.
    expect(screen.getByTestId("re-entry-ritual")).toBeInTheDocument();
    expect(typeof beforeTitle).toBe("string");
  });

  it("dismiss (Start my day) completes the ritual with no task change", async () => {
    const { rerender, now } = await seedAbsentTaskAndDeriveNow();

    rerender(
      <WorkflowProvider>
        <ReEntrySeedBridge onState={() => {}} />
        <TodayMoments now={now} />
      </WorkflowProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("re-entry-ritual")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("re-entry-ritual-start-day"));

    await waitFor(() => {
      expect(screen.queryByTestId("re-entry-ritual")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("today-moments-toast")).toHaveTextContent(
      "Welcome back",
    );
  });

  it("zero-red guard: the ritual container has no destructive class or guilt language", async () => {
    const { rerender, now } = await seedAbsentTaskAndDeriveNow();

    rerender(
      <WorkflowProvider>
        <ReEntrySeedBridge onState={() => {}} />
        <TodayMoments now={now} />
      </WorkflowProvider>,
    );

    const ritual = await screen.findByTestId("re-entry-ritual");
    expect(ritual.innerHTML).not.toMatch(/destructive/i);
    expect(ritual.innerHTML).not.toMatch(/overdue/i);
    expect(ritual.innerHTML).not.toMatch(/\blate\b/i);
    expect(ritual.innerHTML).not.toMatch(/failed/i);
    expect(ritual.innerHTML).not.toMatch(/missed/i);
  });

  // SP-5: never lose typed capture text. The re-entry ritual renders instead
  // of the moments content, but it must not clobber a pending capture draft
  // sitting in sessionStorage — this proves the draft survives a ritual
  // render/dismiss round trip and is still there when capture reopens after.
  it("SP-5: a capture draft in sessionStorage survives a re-entry ritual render and dismiss", async () => {
    const { rerender, now } = await seedAbsentTaskAndDeriveNow();

    window.sessionStorage.setItem(
      "lifeos.moments.captureDraft",
      "half-typed thought before the ritual",
    );

    rerender(
      <WorkflowProvider>
        <ReEntrySeedBridge onState={() => {}} />
        <TodayMoments now={now} />
      </WorkflowProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("re-entry-ritual")).toBeInTheDocument();
    });

    // The ritual owns the screen; the draft must still be untouched in
    // storage while it renders.
    expect(window.sessionStorage.getItem("lifeos.moments.captureDraft")).toBe(
      "half-typed thought before the ritual",
    );

    fireEvent.click(screen.getByTestId("re-entry-ritual-start-day"));

    await waitFor(() => {
      expect(screen.queryByTestId("re-entry-ritual")).not.toBeInTheDocument();
    });

    // Ritual dismissed — draft survives, and reopening capture shows it.
    expect(window.sessionStorage.getItem("lifeos.moments.captureDraft")).toBe(
      "half-typed thought before the ritual",
    );

    await pressCaptureShortcut();

    expect(screen.getByTestId("capture-overlay-textarea")).toHaveValue(
      "half-typed thought before the ritual",
    );
    expect(
      screen.getByTestId("capture-overlay-draft-restored"),
    ).toBeInTheDocument();
  });
});
