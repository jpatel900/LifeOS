import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestRollupProseResult } from "@/lib/ai/rollupProseClient";
import { useRollupProseSummaries } from "./useRollupProseSummaries";
import type { RollupDraftVM } from "./momentsViewModel";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  requestProse: vi.fn(),
}));
vi.mock("@/lib/supabase/browser", () => ({
  createSupabaseBrowserClient: () => ({
    auth: { getSession: mocks.getSession },
  }),
}));
vi.mock("@/lib/ai/rollupProseClient", () => ({
  requestRollupProse: mocks.requestProse,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function draft(areaId: string): RollupDraftVM {
  return {
    areaId,
    areaLabel: areaId,
    periodStart: "2026-07-20",
    periodEnd: "2026-07-26",
    periodLabel: "July 20–26",
    summary: {
      highlights: [`Private summary for ${areaId}`],
      misses: [],
      counts: { completed: 1 },
    },
  };
}

beforeEach(() => {
  mocks.getSession.mockReset();
  mocks.requestProse.mockReset();
});

describe.each(["week", "month"] as const)("%s queued prose auth", (period) => {
  it("keeps signed-out summaries on this device", async () => {
    mocks.getSession.mockResolvedValue({ data: { session: null } });
    const drafts = [draft("private")];
    await act(async () => {
      renderHook(() => useRollupProseSummaries(drafts, period));
    });
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
    expect(mocks.requestProse).not.toHaveBeenCalled();
  });

  it("handles a later batch's session rejection while the first request is pending", async () => {
    mocks.getSession
      .mockResolvedValueOnce({
        data: { session: { access_token: "test-token-a" } },
      })
      .mockRejectedValue(new Error("Session unavailable"));
    const first = deferred<RequestRollupProseResult>();
    mocks.requestProse.mockReturnValue(first.promise);
    const firstDraft = draft("first");
    const { rerender } = renderHook(
      (drafts) => useRollupProseSummaries(drafts, period),
      { initialProps: [firstDraft] },
    );
    await waitFor(() => expect(mocks.requestProse).toHaveBeenCalledTimes(1));
    rerender([firstDraft, draft("queued")]);
    await waitFor(() => expect(mocks.getSession).toHaveBeenCalledTimes(2));
    expect(mocks.requestProse).toHaveBeenCalledTimes(1);
    await act(async () =>
      first.resolve({ enhanced: true, summary: firstDraft.summary }),
    );
    expect(mocks.requestProse).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "keeps queued A drafts on A's token after switching to B (refresh: %s)",
    async (refresh) => {
      let accessToken = "test-token-account-a";
      mocks.getSession.mockImplementation(async () => ({
        data: { session: { access_token: accessToken } },
      }));
      const first = deferred<RequestRollupProseResult>();
      mocks.requestProse
        .mockReturnValueOnce(first.promise)
        .mockImplementation(async (input) => ({
          enhanced: true,
          summary: input.draft,
        }));
      const accountADrafts = [draft("a-first"), draft("a-queued")];
      const { rerender } = renderHook(
        (drafts) => useRollupProseSummaries(drafts, period),
        { initialProps: accountADrafts },
      );
      await waitFor(() => expect(mocks.requestProse).toHaveBeenCalledTimes(1));
      expect(mocks.requestProse.mock.calls[0][1]).toEqual({
        accessToken: "test-token-account-a",
      });

      // Both A drafts remain mounted while authentication changes to B.
      accessToken = "test-token-account-b";
      if (refresh) rerender([...accountADrafts]);
      await act(async () =>
        first.resolve({ enhanced: true, summary: accountADrafts[0].summary }),
      );
      await waitFor(() => expect(mocks.requestProse).toHaveBeenCalledTimes(2));
      expect(mocks.requestProse.mock.calls[1]).toEqual([
        {
          areaLabel: "a-queued",
          periodType: period,
          periodLabel: "July 20–26",
          draft: accountADrafts[1].summary,
        },
        { accessToken: "test-token-account-a" },
      ]);

      // A later batch must capture B's token, not reuse a mount-wide token.
      const accountBDraft = draft("b-new");
      rerender([accountBDraft]);
      await waitFor(() => expect(mocks.requestProse).toHaveBeenCalledTimes(3));
      expect(mocks.requestProse.mock.calls[2][0].draft).toEqual(
        accountBDraft.summary,
      );
      expect(mocks.requestProse.mock.calls[2][1]).toEqual({
        accessToken: "test-token-account-b",
      });
    },
  );
});

describe.each(["week", "month"] as const)("%s queued prose owner", (period) => {
  const session = (id: string, token = `test-token-${id}`) => ({
    data: { session: { access_token: token, user: { id } } },
  });

  async function changeAccountWhileWaiting(next: unknown) {
    mocks.getSession.mockResolvedValue(session("account-a"));
    const first = deferred<RequestRollupProseResult>();
    mocks.requestProse
      .mockReturnValueOnce(first.promise)
      .mockImplementation(async (input) => ({
        enhanced: true,
        summary: input.draft,
      }));
    const drafts = [draft("a-first"), draft("a-queued"), draft("a-last")];
    renderHook(() => useRollupProseSummaries(drafts, period));
    await waitFor(() => expect(mocks.requestProse).toHaveBeenCalledTimes(1));
    if (next instanceof Error) mocks.getSession.mockRejectedValue(next);
    else mocks.getSession.mockResolvedValue(next);
    await act(async () =>
      first.resolve({ enhanced: true, summary: drafts[0].summary }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }

  it.each([
    ["signing out", { data: { session: null } }],
    ["switching to account B", session("account-b")],
    ["losing the session read", new Error("Session unavailable")],
  ])("sends no waiting text after %s", async (_name, next) => {
    await changeAccountWhileWaiting(next);
    expect(mocks.requestProse).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.requestProse.mock.calls)).not.toContain(
      "a-queued",
    );
  });

  it("sends the rest of the same person's batch with their current token", async () => {
    await changeAccountWhileWaiting(session("account-a", "test-token-renewed"));
    expect(
      mocks.requestProse.mock.calls.map((call) => call[1].accessToken),
    ).toEqual([
      "test-token-account-a",
      "test-token-renewed",
      "test-token-renewed",
    ]);
  });
});
