import { IDBFactory } from "fake-indexeddb";
import { STORAGE_KEY } from "@/lib/workflowContext/reducerCore";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkflowProvider, useWorkflow } from "@/lib/WorkflowContext";
import { stubParseCaptureFetch } from "@/__tests__/helpers/parseCaptureFetch";
import * as taskMapDraftClient from "@/lib/ai/taskMapDraftClient";
import { TriageSheet } from "./TriageSheet";
import { buildPipelineCounts } from "./pipelineCounts";

const validTaskMapDraft = {
  schema_version: "1.0" as const,
  nodes: [
    { id: "n1", title: "Draft outline", role: "required" as const },
    { id: "n2", title: "Send for review", role: "required" as const },
  ],
  edges: [{ from: "n1", to: "n2" }],
};

/**
 * #703: capture no longer parses, so a seeded capture only becomes a pending
 * draft once something taps Sort. This stands in for that tap — it sorts each
 * newly captured item exactly once, driving the same `sortCaptureIntoDrafts`
 * the Sort button calls, so the journey tests below still exercise the real
 * capture -> sort -> draft path end to end.
 *
 * One sort runs at a time (FR-026: no parse queue), so this re-checks whenever
 * `captureParse` settles and picks up the next unsorted capture then.
 *
 * #752: this used to select the next candidate via a locally-remembered
 * "already attempted" id set, and call `sortCaptureIntoDrafts` directly from
 * the same effect that first observed the new capture in `state.captureItems`.
 * That raced `WorkflowContext`'s `stateRef` (synced via its OWN effect,
 * against the SAME commit): `sortCaptureIntoDrafts` reads `stateRef.current`
 * to find the capture, and same-commit effect ordering between this
 * component's effect and the provider's `stateRef`-sync effect is not
 * reliably deterministic here — confirmed via temporary instrumentation,
 * which caught the provider's sync effect losing the race often enough
 * (~1/20-1/40 runs) to strand the second capture forever with the old
 * attempted-id bookkeeping, and still often enough (~1/65 runs) to strand it
 * with a naive same-effect retry keyed off `item.status` instead.
 *
 * The two-hop shape below sidesteps the ambiguous same-commit ordering
 * entirely: effect A only *stages* the next unsorted capture's id into local
 * state; effect B, which actually calls `sortCaptureIntoDrafts`, only runs on
 * the FOLLOWING commit (triggered by that local state update). React always
 * finishes flushing one commit's passive effects — including the provider's
 * `stateRef` sync — before starting the next commit's, so by the time effect
 * B runs, `stateRef` is guaranteed to already reflect the capture effect A
 * saw. No attempted-id bookkeeping is needed: `item.status === "new"` is the
 * single source of truth for "still needs a sort attempt".
 */
function useAutoSortSeededCaptures() {
  const { state, captureParse, sortCaptureIntoDrafts } = useWorkflow();
  const [pendingCaptureId, setPendingCaptureId] = useState<string | null>(null);

  useEffect(() => {
    if (captureParse.phase === "parsing" || pendingCaptureId) return;
    const next = state.captureItems.find((item) => item.status === "new");
    if (!next) return;
    setPendingCaptureId(next.id);
  }, [state.captureItems, captureParse, pendingCaptureId]);

  useEffect(() => {
    if (!pendingCaptureId) return;
    sortCaptureIntoDrafts(pendingCaptureId);
    setPendingCaptureId(null);
  }, [pendingCaptureId, sortCaptureIntoDrafts]);
}

/**
 * Journey test through the real WorkflowProvider (not a hand-built VM):
 * capture -> Sort -> mock parse -> pending draft shows in the sheet -> accept
 * to backlog moves it out. Mirrors the capture->parse bridge pattern used in
 * TodayMoments.test.tsx.
 */
function CaptureSeedBridge() {
  const { submitCaptureText } = useWorkflow();
  useAutoSortSeededCaptures();
  return (
    <button
      type="button"
      data-testid="seed-submit"
      onClick={() => submitCaptureText("Draft the proposal", null)}
    >
      Seed capture
    </button>
  );
}

/**
 * #689: seeds a raw capture (no parse — the exact state where the owner's
 * thought used to vanish from every triage surface).
 *
 * #703: `submitCaptureRaw` is gone because there is only one capture path
 * now, and it is this one — `submitCaptureText` persists the thought verbatim
 * and never parses. Unlike CaptureSeedBridge above, this bridge deliberately
 * does NOT auto-sort, so the capture stays unsorted and the #689 read-path
 * claim is still exactly what is under test.
 */
function RawCaptureSeedBridge() {
  const { state, submitCaptureText } = useWorkflow();
  return (
    <button
      type="button"
      data-testid="seed-submit-raw"
      // Seed into a real area explicitly so this read-path test also proves
      // the thought keeps that area when All areas is selected.
      onClick={() =>
        submitCaptureText(
          "Buy milk and call the dentist",
          state.areas[0]?.id ?? null,
        )
      }
    >
      Seed raw capture
    </button>
  );
}

/**
 * Seeds a capture in each of two distinct (already-seeded demo) areas, so
 * All areas can show both drafts while an explicit area remains scoped. The
 * demo WorkflowProvider ships with several areas, so no addArea call is needed.
 */
function TwoAreaCaptureSeedBridge() {
  const { state, submitCaptureText } = useWorkflow();
  useAutoSortSeededCaptures();
  return (
    <div>
      <span data-testid="seed-draft-count">{state.taskDrafts.length}</span>
      <button
        type="button"
        data-testid="seed-submit-first-area"
        onClick={() =>
          submitCaptureText("First area capture", state.areas[0]?.id ?? null)
        }
      >
        Seed first-area capture
      </button>
      <button
        type="button"
        data-testid="seed-submit-second-area"
        onClick={() =>
          submitCaptureText("Second area capture", state.areas[1]?.id ?? null)
        }
      >
        Seed second-area capture
      </button>
    </div>
  );
}

function CaptureScopeProbe({
  selectedAreaId,
}: {
  selectedAreaId: string | null;
}) {
  const { state, syncPersistedAreas } = useWorkflow();
  return (
    <>
      <button data-testid="clear-areas" onClick={() => syncPersistedAreas([])}>
        Clear synthetic areas
      </button>
      <output data-testid="scope-area-count">{state.areas.length}</output>
      <output data-testid="scope-capture-count">
        {buildPipelineCounts(state, selectedAreaId).capture}
      </output>
    </>
  );
}
function renderSheet(open = true) {
  return render(
    <WorkflowProvider>
      <CaptureSeedBridge />
      <TriageSheet open={open} selectedAreaId={null} onClose={vi.fn()} />
    </WorkflowProvider>,
  );
}

describe("TriageSheet", () => {
  beforeEach(() => {
    // WorkflowProvider persists its state to sessionStorage (WorkflowContext
    // STORAGE_KEY) and re-reads it at init. Within one test file all tests
    // share the jsdom sessionStorage, so a draft one test seeds leaks into the
    // next test's provider at mount. Reset before AND after every test so each
    // one starts from the clean demo seed and can't inherit a sibling's draft
    // (this is what flaked the "All areas" scoping test under full-suite load —
    // it inherited a leaked draft and saw 2 items instead of 1).
    window.sessionStorage.clear();
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    window.sessionStorage.clear();
  });

  // #689 (read path): a raw capture persists only as a capture item — no
  // task draft — and used to be invisible here while the Start moment said
  // "1 thought waiting for a decision". It must show as an unsorted row.
  it("shows a raw (unparsed) capture as a 'Captured, not sorted yet' row", async () => {
    render(
      <WorkflowProvider>
        <RawCaptureSeedBridge />
        <TriageSheet open selectedAreaId={null} onClose={vi.fn()} />
      </WorkflowProvider>,
    );

    fireEvent.click(screen.getByTestId("seed-submit-raw"));

    await waitFor(() => {
      expect(screen.getByTestId("triage-sheet-captures")).toBeInTheDocument();
    });
    expect(
      screen.getByText("Buy milk and call the dentist"),
    ).toBeInTheDocument();
    // The sheet must not simultaneously claim to be empty.
    expect(screen.queryByTestId("triage-sheet-empty")).not.toBeInTheDocument();
  });

  it.each([false, true])(
    "lists captures for a stale area scope with zero areas=%s",
    async (zeroAreas) => {
      const staleAreaId = "area-deleted";
      render(
        <WorkflowProvider>
          <CaptureScopeProbe selectedAreaId={staleAreaId} />
          <RawCaptureSeedBridge />
          <TriageSheet open selectedAreaId={staleAreaId} onClose={vi.fn()} />
        </WorkflowProvider>,
      );
      if (zeroAreas) {
        fireEvent.click(screen.getByTestId("clear-areas"));
        expect(screen.getByTestId("scope-area-count")).toHaveTextContent("0");
      }
      fireEvent.click(screen.getByTestId("seed-submit-raw"));
      await waitFor(() =>
        expect(screen.getByTestId("scope-capture-count")).toHaveTextContent(
          "1",
        ),
      );
      expect(
        screen.queryByTestId("triage-sheet-empty"),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("triage-sheet-captures")).toHaveTextContent(
        "Buy milk and call the dentist",
      );
      expect(screen.getByRole("button", { name: "Sort" })).toBeEnabled();
    },
  );
  it("renders nothing when closed", () => {
    renderSheet(false);
    expect(screen.queryByTestId("moment-sheet")).not.toBeInTheDocument();
  });

  it("shows the empty state when there are no pending drafts", () => {
    renderSheet(true);
    expect(screen.getByTestId("triage-sheet-empty")).toBeInTheDocument();
  });

  // SP-8: the empty state names the filling action (capture) instead of
  // being a dead end, and avoids the banned dead-end phrasing.
  //
  // C2-S10 (#687 round-4): re-anchored, not deleted — "press C" used to be
  // the ONLY wording, which is untrue on a touch viewport (no keyboard).
  // jsdom renders both `sm:hidden`/`hidden sm:block` variants at once (CSS
  // media queries do not apply there), so this still finds both children
  // of the same wrapping `data-testid` and pins that EACH names its own
  // correct filling action for its own input modality.
  it("empty state names the capture action as the filling action, for both touch and keyboard", () => {
    renderSheet(true);
    const empty = screen.getByTestId("triage-sheet-empty");
    expect(empty).toHaveTextContent("tap Capture below to add the first thing");
    expect(empty).toHaveTextContent("press C to capture the first thing");
    expect(empty.textContent?.toLowerCase()).not.toMatch(
      /nothing here|empty|no data|\bnone\b/,
    );
  });

  it("shows a pending capture draft and accept-to-backlog moves it out of the list", async () => {
    const restoreFetch = stubParseCaptureFetch();
    renderSheet(true);

    fireEvent.click(screen.getByTestId("seed-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("triage-sheet-list")).toBeInTheDocument();
    });

    const acceptButtons = screen.getAllByTestId(/^triage-sheet-accept-/);
    expect(acceptButtons.length).toBeGreaterThan(0);

    fireEvent.click(acceptButtons[0]);

    await waitFor(() => {
      expect(screen.getByTestId("triage-sheet-empty")).toBeInTheDocument();
    });

    restoreFetch();
  });

  it("renders the parsed draft's substance — area dot/name, type, estimate range, first move", async () => {
    const restoreFetch = stubParseCaptureFetch();
    renderSheet(true);

    fireEvent.click(screen.getByTestId("seed-submit"));
    await waitFor(() => {
      expect(screen.getByTestId("triage-sheet-list")).toBeInTheDocument();
    });

    const item = screen.getByTestId(/^triage-sheet-item-/);
    const draftId = item.dataset.testid?.replace("triage-sheet-item-", "");

    const area = screen.getByTestId(`triage-sheet-area-${draftId}`);
    expect(area).toBeInTheDocument();
    expect(area.querySelector("span")).toHaveClass("rounded-full");

    // The deterministic mock parser (AI off) always fills task_type "task",
    // an estimate range, and a first_tiny_step — so all three render.
    expect(
      screen.getByTestId(`triage-sheet-type-${draftId}`),
    ).toHaveTextContent("Task");
    expect(
      screen.getByTestId(`triage-sheet-estimate-${draftId}`),
    ).toHaveTextContent(/^~\d+.\d+m$/);
    expect(
      screen.getByTestId(`triage-sheet-first-move-${draftId}`),
    ).toHaveTextContent("First move:");

    restoreFetch();
  });

  it("omits the first-move line when first_tiny_step is absent", async () => {
    const restoreFetch = stubParseCaptureFetch();

    function EditBridge() {
      const { state, submitCaptureText, editTaskDraft } = useWorkflow();
      useAutoSortSeededCaptures();
      const draft = state.taskDrafts[0];
      return (
        <div>
          <button
            type="button"
            data-testid="seed"
            onClick={() => submitCaptureText("Draft the proposal", null)}
          >
            Seed
          </button>
          <button
            type="button"
            data-testid="clear-first-step"
            onClick={() =>
              draft && editTaskDraft(draft.id, { first_tiny_step: null })
            }
          >
            Clear first step
          </button>
        </div>
      );
    }

    render(
      <WorkflowProvider>
        <EditBridge />
        <TriageSheet open selectedAreaId={null} onClose={vi.fn()} />
      </WorkflowProvider>,
    );

    fireEvent.click(screen.getByTestId("seed"));
    await waitFor(() => {
      expect(screen.getByTestId("triage-sheet-list")).toBeInTheDocument();
    });
    const item = screen.getByTestId(/^triage-sheet-item-/);
    const draftId = item.dataset.testid?.replace("triage-sheet-item-", "");
    expect(
      screen.getByTestId(`triage-sheet-first-move-${draftId}`),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("clear-first-step"));

    await waitFor(() => {
      expect(
        screen.queryByTestId(`triage-sheet-first-move-${draftId}`),
      ).not.toBeInTheDocument();
    });

    restoreFetch();
  });

  it("Do today routes the draft the same way the cockpit's onToday action does (accepted, active status)", async () => {
    const restoreFetch = stubParseCaptureFetch();

    function StateBridge() {
      const { state, submitCaptureText } = useWorkflow();
      useAutoSortSeededCaptures();
      const draft = state.taskDrafts[0];
      return (
        <div>
          <span data-testid="draft-status">{draft?.status ?? "none"}</span>
          <span data-testid="task-count">{state.tasks.length}</span>
          <button
            type="button"
            data-testid="seed"
            onClick={() => submitCaptureText("Draft the proposal", null)}
          >
            Seed
          </button>
        </div>
      );
    }

    render(
      <WorkflowProvider>
        <StateBridge />
        <TriageSheet open selectedAreaId={null} onClose={vi.fn()} />
      </WorkflowProvider>,
    );

    fireEvent.click(screen.getByTestId("seed"));
    await waitFor(() => {
      expect(screen.getByTestId("triage-sheet-list")).toBeInTheDocument();
    });

    const todayButtons = screen.getAllByTestId(/^triage-sheet-today-/);
    expect(todayButtons.length).toBeGreaterThan(0);
    fireEvent.click(todayButtons[0]);

    // acceptTaskDraft (the same action LifeOSCockpit's TriageView wires to
    // onToday) marks the draft accepted and creates a real task — the same
    // state change as "active" acceptance, distinct from backlogTaskDraft.
    await waitFor(() => {
      expect(screen.getByTestId("draft-status")).toHaveTextContent("accepted");
    });
    expect(screen.getByTestId("task-count")).toHaveTextContent("1");

    restoreFetch();
  });

  describe("FR-031 slice F3 — map-it offer at triage-accept (#664)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("does not offer a map, and never calls requestTaskMapDraft, before 'Do today' is tapped", async () => {
      const requestSpy = vi.spyOn(taskMapDraftClient, "requestTaskMapDraft");
      const restoreFetch = stubParseCaptureFetch();
      renderSheet(true);

      fireEvent.click(screen.getByTestId("seed-submit"));
      await waitFor(() => {
        expect(screen.getByTestId("triage-sheet-list")).toBeInTheDocument();
      });

      expect(screen.queryByTestId("triage-map-offer")).not.toBeInTheDocument();
      expect(requestSpy).not.toHaveBeenCalled();

      restoreFetch();
    });

    it("offers 'Map it' for exactly the task 'Do today' just created, and tapping it calls requestTaskMapDraft with that task", async () => {
      const requestSpy = vi
        .spyOn(taskMapDraftClient, "requestTaskMapDraft")
        .mockResolvedValue({
          ok: true,
          draft: validTaskMapDraft,
          suggestionRecordId: null,
        });
      const restoreFetch = stubParseCaptureFetch();

      function StateBridge() {
        const { state } = useWorkflow();
        return (
          <span data-testid="task-id">{state.tasks[0]?.id ?? "none"}</span>
        );
      }

      render(
        <WorkflowProvider>
          <CaptureSeedBridge />
          <StateBridge />
          <TriageSheet open selectedAreaId={null} onClose={vi.fn()} />
        </WorkflowProvider>,
      );

      fireEvent.click(screen.getByTestId("seed-submit"));
      await waitFor(() => {
        expect(screen.getByTestId("triage-sheet-list")).toBeInTheDocument();
      });

      fireEvent.click(screen.getAllByTestId(/^triage-sheet-today-/)[0]);

      const offer = await screen.findByTestId("triage-map-offer");
      expect(offer).toHaveTextContent("Draft the proposal");
      expect(offer).toHaveTextContent("Map it out?");

      fireEvent.click(screen.getByTestId("triage-map-offer-accept"));

      await waitFor(() => {
        expect(requestSpy).toHaveBeenCalledTimes(1);
      });
      const taskId = screen.getByTestId("task-id").textContent;
      expect(requestSpy.mock.calls[0][0]).toMatchObject({ taskId });

      // Draft resolves to "ready" -> the one-pass approve review renders
      // inline, reusing TaskMapDraftReview rather than a new surface.
      await waitFor(() => {
        expect(screen.getByTestId("taskmap-draft-review")).toBeInTheDocument();
      });

      restoreFetch();
    });

    it("'Not now' clears the offer without ever calling requestTaskMapDraft — declining costs nothing", async () => {
      const requestSpy = vi.spyOn(taskMapDraftClient, "requestTaskMapDraft");
      const restoreFetch = stubParseCaptureFetch();
      renderSheet(true);

      fireEvent.click(screen.getByTestId("seed-submit"));
      await waitFor(() => {
        expect(screen.getByTestId("triage-sheet-list")).toBeInTheDocument();
      });

      fireEvent.click(screen.getAllByTestId(/^triage-sheet-today-/)[0]);
      await screen.findByTestId("triage-map-offer");

      fireEvent.click(screen.getByTestId("triage-map-offer-dismiss"));

      expect(screen.queryByTestId("triage-map-offer")).not.toBeInTheDocument();
      expect(requestSpy).not.toHaveBeenCalled();

      restoreFetch();
    });

    it("closing the sheet clears a not-yet-acted-on offer (no stale offer on reopen)", async () => {
      const restoreFetch = stubParseCaptureFetch();
      const { rerender } = render(
        <WorkflowProvider>
          <CaptureSeedBridge />
          <TriageSheet open selectedAreaId={null} onClose={vi.fn()} />
        </WorkflowProvider>,
      );

      fireEvent.click(screen.getByTestId("seed-submit"));
      await waitFor(() => {
        expect(screen.getByTestId("triage-sheet-list")).toBeInTheDocument();
      });
      fireEvent.click(screen.getAllByTestId(/^triage-sheet-today-/)[0]);
      await screen.findByTestId("triage-map-offer");

      rerender(
        <WorkflowProvider>
          <CaptureSeedBridge />
          <TriageSheet open={false} selectedAreaId={null} onClose={vi.fn()} />
        </WorkflowProvider>,
      );
      rerender(
        <WorkflowProvider>
          <CaptureSeedBridge />
          <TriageSheet open selectedAreaId={null} onClose={vi.fn()} />
        </WorkflowProvider>,
      );

      expect(screen.queryByTestId("triage-map-offer")).not.toBeInTheDocument();

      restoreFetch();
    });
  });

  // #687: the "Open full view →" link to /triage was removed — that route now
  // redirects back to this sheet, so the link had become a circular hop.
  it("no longer links out to the legacy /triage route", () => {
    renderSheet(true);
    expect(
      screen.queryByTestId("triage-sheet-open-full"),
    ).not.toBeInTheDocument();
  });

  // SP-9: the accept/reject actions reach a >=44px effective hit area and
  // drop the 300ms double-tap delay on coarse pointers. (sessionStorage
  // isolation is handled at the describe level — see beforeEach/afterEach.)
  it("accept/reject buttons carry hit-area and touch-manipulation utilities", async () => {
    const restoreFetch = stubParseCaptureFetch();
    renderSheet(true);

    fireEvent.click(screen.getByTestId("seed-submit"));
    await waitFor(() => {
      expect(screen.getByTestId("triage-sheet-list")).toBeInTheDocument();
    });

    const acceptButtons = screen.getAllByTestId(/^triage-sheet-accept-/);
    expect(acceptButtons[0]).toHaveClass("min-h-[44px]");
    expect(acceptButtons[0]).toHaveClass("min-w-[44px]");
    expect(acceptButtons[0]).toHaveClass("touch-manipulation");

    const rejectButtons = screen.getAllByTestId(/^triage-sheet-reject-/);
    expect(rejectButtons[0]).toHaveClass("min-h-[44px]");
    expect(rejectButtons[0]).toHaveClass("touch-manipulation");

    restoreFetch();
  });

  // #752: unlike most TriageSheet tests, this one drives TWO real
  // capture -> sort round trips (each through the actual parse-capture route
  // handler via stubParseCaptureFetch, not a canned response), back to back.
  // That's real async work, not a single microtask hop, so under full-suite
  // CPU contention it can legitimately take longer than testing-library's
  // default 1000ms `waitFor` budget — confirmed by reproducing the exact
  // same timeout deterministically with an injected artificial delay. Both
  // waits get the same generous `{ timeout: 5000 }` already used for real
  // route-handler round trips elsewhere (capture.test.tsx, triage.test.tsx,
  // TodayMoments.test.tsx). That alone isn't enough here though: with two
  // such waits chained in one test, vitest's own default 5000ms PER-TEST
  // timeout can clip the second wait before its own budget is reached — the
  // same failure mode triage.test.tsx documents for JOURNEY_TEST_TIMEOUT_MS.
  // The explicit 15s timeout below is the ceiling raised to match; no
  // assertion is relaxed or removed.
  it("shows both drafts in All areas and only the selected area when scoped", async () => {
    const restoreFetch = stubParseCaptureFetch();
    const { rerender } = render(
      <WorkflowProvider>
        <TwoAreaCaptureSeedBridge />
        <TriageSheet open selectedAreaId={null} onClose={vi.fn()} />
      </WorkflowProvider>,
    );

    fireEvent.click(screen.getByTestId("seed-submit-first-area"));
    await waitFor(
      () => {
        expect(screen.getByTestId("triage-sheet-list")).toBeInTheDocument();
      },
      { timeout: 5000 },
    );
    expect(screen.getAllByTestId(/^triage-sheet-item-/)).toHaveLength(1);

    fireEvent.click(screen.getByTestId("seed-submit-second-area"));

    // Wait for the second area's capture to become a pending draft, then
    // assert the All areas sheet shows both drafts.
    await waitFor(
      () => {
        expect(screen.getByTestId("seed-draft-count")).toHaveTextContent("2");
      },
      { timeout: 5000 },
    );
    expect(screen.getAllByTestId(/^triage-sheet-item-/)).toHaveLength(2);

    rerender(
      <WorkflowProvider>
        <TwoAreaCaptureSeedBridge />
        <TriageSheet open selectedAreaId="area-main-job" onClose={vi.fn()} />
      </WorkflowProvider>,
    );
    expect(screen.getAllByTestId(/^triage-sheet-item-/)).toHaveLength(1);

    restoreFetch();
  }, 15_000);

  // #703 — the Sort action: the app's parse trigger, relocated to this sheet.
  describe("#703 Sort action", () => {
    /** Captures without sorting, so the row sits in the unsorted list. */
    function RawCaptureBridge() {
      const { state, submitCaptureText } = useWorkflow();
      return (
        <div>
          <span data-testid="raw-draft-count">{state.taskDrafts.length}</span>
          <button
            type="button"
            data-testid="raw-capture"
            onClick={() => submitCaptureText("Draft the proposal", null)}
          >
            Capture
          </button>
        </div>
      );
    }

    function renderRawSheet() {
      return render(
        <WorkflowProvider>
          <RawCaptureBridge />
          <TriageSheet open selectedAreaId={null} onClose={vi.fn()} />
        </WorkflowProvider>,
      );
    }

    it("lists a capture that has not been sorted yet, with a Sort action", async () => {
      renderRawSheet();
      fireEvent.click(screen.getByTestId("raw-capture"));

      await waitFor(() => {
        expect(screen.getByTestId("triage-sheet-captures")).toBeInTheDocument();
      });
      // The thought is shown as written, and it is not a draft yet.
      expect(screen.getByTestId("triage-sheet-captures")).toHaveTextContent(
        "Draft the proposal",
      );
      expect(screen.getByTestId("raw-draft-count")).toHaveTextContent("0");
      expect(screen.getAllByTestId(/^triage-sheet-sort-/)).toHaveLength(1);
    });

    it("does not sort on its own — nothing parses until the action is tapped", async () => {
      const fetchSpy = vi.fn(
        async () => ({ ok: true, json: async () => ({}) }) as Response,
      );
      vi.stubGlobal("fetch", fetchSpy);

      renderRawSheet();
      fireEvent.click(screen.getByTestId("raw-capture"));
      await waitFor(() => {
        expect(screen.getByTestId("triage-sheet-captures")).toBeInTheDocument();
      });

      expect(fetchSpy).not.toHaveBeenCalledWith(
        "/api/parse-capture",
        expect.anything(),
      );
      expect(screen.getByTestId("raw-draft-count")).toHaveTextContent("0");
      vi.unstubAllGlobals();
    });

    it("Sort turns the capture into a pending draft and moves it out of the unsorted list", async () => {
      const restoreFetch = stubParseCaptureFetch();
      renderRawSheet();
      fireEvent.click(screen.getByTestId("raw-capture"));

      const sortButton = await screen.findByTestId(/^triage-sheet-sort-/);
      fireEvent.click(sortButton);

      // A draft appears for review...
      await waitFor(() => {
        expect(screen.getByTestId("triage-sheet-list")).toBeInTheDocument();
      });
      expect(screen.getAllByTestId(/^triage-sheet-item-/)).toHaveLength(1);

      // ...and the same thought is no longer listed as unsorted, so it is
      // never shown twice.
      expect(
        screen.queryByTestId("triage-sheet-captures"),
      ).not.toBeInTheDocument();

      restoreFetch();
    });

    it("preserves the failed sort and asks for a copy when storage is unavailable", async () => {
      const set = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key,
        value,
      ) {
        if (key === STORAGE_KEY)
          throw new DOMException("Full", "QuotaExceededError");
        set.call(this, key, value);
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({
          ok: false,
          json: async () => ({
            ok: false,
            status: "ai_unavailable",
            can_retry_with_mock: true,
            error: "Parsing is unavailable right now.",
          }),
        })),
      );
      try {
        renderRawSheet();
        fireEvent.click(screen.getByTestId("raw-capture"));
        fireEvent.click(await screen.findByTestId(/^triage-sheet-sort-/));
        const row = await screen.findByTestId(/^triage-sheet-sort-failed-/);
        expect(row).toHaveTextContent("AI sorting is unavailable");
        expect(row).toHaveTextContent("Parsing is unavailable right now.");
        expect(row).toHaveTextContent(
          "Copy your text before closing this tab.",
        );
        const list = screen.getByTestId("triage-sheet-captures");
        expect(list).toHaveTextContent("Draft the proposal");
        expect(list).not.toHaveTextContent(/saved/i);
        expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("when the AI can't be reached it says so plainly and the capture stays listed and safe", async () => {
      // #740: `ai_unavailable` — the AI could not be reached at all. The
      // route-level `error` text is deliberately different from the glance
      // vocabulary here to prove the glance line is driven by `status`, not
      // by echoing whatever string the server sent.
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            ({
              ok: false,
              json: async () => ({
                ok: false,
                error: "Parsing is unavailable right now.",
                can_retry_with_mock: true,
                status: "ai_unavailable",
              }),
            }) as Response,
        ),
      );

      // These receipts require a working device store and a written snapshot.
      vi.stubGlobal("indexedDB", new IDBFactory());
      renderRawSheet();
      fireEvent.click(screen.getByTestId("raw-capture"));
      const sortButton = await screen.findByTestId(/^triage-sheet-sort-/);
      expect(sessionStorage.getItem(STORAGE_KEY)).toContain(
        "Draft the proposal",
      );
      fireEvent.click(sortButton);

      const failure = await screen.findByTestId(/^triage-sheet-sort-failed-/);
      // Glance line: truthful for the unreachable-AI state, reused verbatim
      // from `lib/statusVocabulary.ts` (#739), not a new sentence.
      expect(failure.querySelector("p")?.textContent).toBe(
        "AI sorting is unavailable right now, so this one hasn't been sorted. Your thought is still saved, exactly as you wrote it. This build has no account set up.",
      );
      // Detail layer ("What happened?") still carries the server's literal
      // wording, which this test deliberately made different from the
      // glance line above.
      expect(failure).toHaveTextContent("Parsing is unavailable right now.");

      // Nothing was lost: the capture is still listed and verbatim.
      // This demo fixture cannot call an authenticated basic-sorting route.
      expect(screen.getByTestId("triage-sheet-captures")).toHaveTextContent(
        "Draft the proposal",
      );
      expect(screen.getByTestId("raw-draft-count")).toHaveTextContent("0");
      // This fixture has no configured account. Mock parsing still needs auth.
      expect(screen.queryAllByTestId(/^triage-sheet-sort-basic-/)).toHaveLength(
        0,
      );

      vi.unstubAllGlobals();
    });

    it("when the AI was reached but sorting failed it says THAT plainly, not that sorting is unavailable", async () => {
      // #740: `ai_configured` (AI reachable, this attempt failed) must read
      // as "didn't work", never as "isn't available" — the two are different
      // claims and the previous shared copy asserted the wrong one here.
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            ({
              ok: false,
              json: async () => ({
                ok: false,
                error: "The AI returned something LifeOS couldn't use.",
                can_retry_with_mock: true,
                status: "ai_configured",
              }),
            }) as Response,
        ),
      );

      // These receipts require a working device store and a written snapshot.
      vi.stubGlobal("indexedDB", new IDBFactory());
      renderRawSheet();
      fireEvent.click(screen.getByTestId("raw-capture"));
      const sortButton = await screen.findByTestId(/^triage-sheet-sort-/);
      expect(sessionStorage.getItem(STORAGE_KEY)).toContain(
        "Draft the proposal",
      );
      fireEvent.click(sortButton);

      const failure = await screen.findByTestId(/^triage-sheet-sort-failed-/);
      // Glance line: truthful for the reached-but-failed state, reused
      // verbatim from `lib/statusVocabulary.ts` (#739).
      expect(failure.querySelector("p")?.textContent).toBe(
        "LifeOS couldn't sort this one just now. Your thought is still saved, exactly as you wrote it. This build has no account set up.",
      );
      // It must NOT show the "unavailable" line — that would be the #740 bug.
      expect(failure).not.toHaveTextContent(
        "AI sorting is unavailable right now",
      );
      // Detail layer carries the server's literal wording.
      expect(failure).toHaveTextContent(
        "The AI returned something LifeOS couldn't use.",
      );

      // Nothing was lost: the capture is still listed and verbatim.
      // This demo fixture cannot call an authenticated basic-sorting route.
      expect(screen.getByTestId("triage-sheet-captures")).toHaveTextContent(
        "Draft the proposal",
      );
      expect(screen.getByTestId("raw-draft-count")).toHaveTextContent("0");
      // This fixture has no configured account. Mock parsing still needs auth.
      expect(screen.queryAllByTestId(/^triage-sheet-sort-basic-/)).toHaveLength(
        0,
      );

      vi.unstubAllGlobals();
    });
  });
});
