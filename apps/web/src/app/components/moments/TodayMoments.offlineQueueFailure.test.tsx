import "fake-indexeddb/auto";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/",
}));

vi.mock("@/lib/reEntry/briefView", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/reEntry/briefView")>()),
  createBriefViewRecorder: () => ({ recordIfNeeded: vi.fn() }),
}));

const { mockEnqueueCapture, tab } = vi.hoisted(() => ({
  mockEnqueueCapture: vi.fn(),
  tab: { canStage: true },
}));

// The tab refuses a late copy when its session is no longer the same one.
vi.mock("@/lib/workflowContext/captureParse", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/lib/workflowContext/captureParse")>();
  return {
    ...original,
    createCaptureParseOps: (
      deps: Parameters<typeof original.createCaptureParseOps>[0],
    ) =>
      original.createCaptureParseOps({
        ...deps,
        canStageFallback: () =>
          tab.canStage && (deps.canStageFallback?.() ?? true),
      }),
  };
});

vi.mock("@/lib/capture/offlineQueue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/capture/offlineQueue")>()),
  enqueueCapture: mockEnqueueCapture,
}));

import {
  pressCaptureShortcut,
  renderToday,
  resetTodayMomentsMountTracking,
} from "@/__tests__/helpers/todayMomentsHarness";

function setOnline(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value,
  });
}

/**
 * Bug hunt #4 (what the person reads): when the offline device queue
 * refuses the thought, the toast must not claim it is saved on this device.
 */
describe("TodayMoments — offline capture the device refused (bug hunt #4)", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockEnqueueCapture.mockRejectedValue(
      new DOMException("Quota exceeded", "QuotaExceededError"),
    );
  });

  afterEach(() => {
    resetTodayMomentsMountTracking();
    tab.canStage = true;
    vi.unstubAllEnvs();
    setOnline(true);
    window.sessionStorage.clear();
  });

  it.each(["device", "tab", "new share", "new edit"])(
    "keeps the exact draft through reconnect until there is a copy (%s)",
    async (outcome) => {
      let complete!: () => void;
      let fail!: () => void;
      mockEnqueueCapture.mockReturnValueOnce(
        new Promise<void>((resolve, reject) => {
          complete = resolve;
          fail = () => reject(new DOMException("Full", "QuotaExceededError"));
        }),
      );
      renderToday({ initialMoment: "start" });
      setOnline(false);
      await pressCaptureShortcut();
      const key = "lifeos.moments.captureDraft";
      const box = () => screen.getByTestId("capture-overlay-textarea");
      const hook = () => screen.getByTestId("capture-overlay-return-hook");
      const toast = screen.getByTestId("today-moments-toast");
      fireEvent.change(box(), { target: { value: "  First thought  " } });
      fireEvent.change(hook(), { target: { value: "Desk" } });
      fireEvent.keyDown(box(), { key: "Enter" });
      expect(mockEnqueueCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          rawText: "First thought",
          returnHook: "Desk",
        }),
      );
      act(() => {
        setOnline(true);
        window.dispatchEvent(new Event("online"));
      });
      expect(
        screen.getByRole("dialog", { name: "Capture a thought" }),
      ).toHaveTextContent(/Saving.*Keep this tab open/i);
      if (outcome === "new share") {
        act(() => {
          history.pushState(null, "", "/?capture=1&shared_text=New%20thought");
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
        await waitFor(() => expect(box()).toHaveValue("New thought"));
        expect(hook()).toHaveValue("");
      } else {
        fireEvent.click(screen.getByTestId("capture-overlay-conclusion"));
        expect(toast).toHaveTextContent(/Saving.*Keep this tab open/i);
        expect(toast).not.toHaveTextContent(/saved|in your triage pile/i);
        expect(sessionStorage.getItem(key)).toBe("  First thought  ");
        expect(sessionStorage.getItem(key + ".return")).toBe("Desk");
        if (outcome === "new edit") {
          await pressCaptureShortcut();
          fireEvent.change(box(), { target: { value: "  First thought  " } });
          fireEvent.change(hook(), { target: { value: "Shelf" } });
        }
      }
      await act(async () => {
        if (outcome === "tab") fail();
        else complete();
      });
      if (outcome === "new share" || outcome === "new edit") {
        expect(sessionStorage.getItem(key)).toBe(
          outcome === "new share" ? "New thought" : "  First thought  ",
        );
        expect(sessionStorage.getItem(key + ".return")).toBe(
          outcome === "new share" ? null : "Shelf",
        );
        return;
      }
      expect(sessionStorage.getItem(key)).toBeNull();
      expect(sessionStorage.getItem(key + ".return")).toBeNull();
      if (outcome === "tab") {
        expect(toast).toHaveTextContent(/only in this tab/i);
        expect(toast).not.toHaveTextContent(/saved on this device/i);
      } else expect(toast).toHaveTextContent(/saved on this device/i);
    },
  );

  it("says the thought is only in this tab instead of 'saved on this device'", async () => {
    renderToday({ initialMoment: "start" });
    setOnline(false);

    await pressCaptureShortcut();
    const textarea = screen.getByTestId("capture-overlay-textarea");
    fireEvent.change(textarea, { target: { value: "Book physio" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(
      () =>
        expect(screen.queryByTestId("capture-overlay")).not.toBeInTheDocument(),
      { timeout: 5000 },
    );
    const toast = screen.getByTestId("today-moments-toast");
    expect(toast).not.toHaveTextContent("saved on this device");
    expect(toast).toHaveTextContent("only in this tab");
  });

  const key = "lifeos.moments.captureDraft";
  const box = () => screen.getByTestId("capture-overlay-textarea");
  /** Send a thought and move on before the device answers. */
  async function sendAndContinue(text: string) {
    let settle!: { saved(): void; refused(): void };
    mockEnqueueCapture.mockReturnValueOnce(
      new Promise<void>((resolve, reject) => {
        settle = {
          saved: resolve,
          refused: () => reject(new DOMException("Full", "QuotaExceededError")),
        };
      }),
    );
    if (!screen.queryByTestId("capture-overlay")) await pressCaptureShortcut();
    fireEvent.change(box(), { target: { value: text } });
    fireEvent.keyDown(box(), { key: "Enter" });
    fireEvent.click(screen.getByTestId("capture-overlay-conclusion"));
    await waitFor(() =>
      expect(screen.queryByTestId("capture-overlay")).not.toBeInTheDocument(),
    );
    return settle;
  }

  it.each(["before", "after"])(
    "gives the first thought back when it fails %s the second one is saved",
    async (order) => {
      renderToday({ initialMoment: "start" });
      setOnline(false);
      const toast = screen.getByTestId("today-moments-toast");
      const first = await sendAndContinue("Call the plumber");
      const second = await sendAndContinue("Buy stamps");
      // Until both receipts arrive, a reload would still offer both.
      expect(sessionStorage.getItem(key)).toBe(
        "Buy stamps\n\nCall the plumber",
      );

      tab.canStage = false;
      for (const settle of order === "before"
        ? [first.refused, second.saved]
        : [second.saved, first.refused])
        await act(async () => settle());

      // A later "saved" may cover the warning for a moment, never replace it.
      await waitFor(
        () => expect(toast).toHaveTextContent("Couldn’t keep this capture"),
        { timeout: 5000 },
      );
      expect(sessionStorage.getItem(key)).toBe("Call the plumber");
      fireEvent.click(screen.getByRole("button", { name: "Open Capture" }));
      await waitFor(() => expect(box()).toHaveValue("Call the plumber"));
      expect(toast).not.toHaveTextContent("Couldn’t keep this capture");
    },
    15000,
  );

  it("never puts a failed thought into the middle of newer typing", async () => {
    renderToday({ initialMoment: "start" });
    setOnline(false);
    const first = await sendAndContinue("Call the plumber");
    await pressCaptureShortcut();
    fireEvent.change(box(), { target: { value: "Buy sta" } });
    tab.canStage = false;
    await act(async () => first.refused());

    expect(box()).toHaveValue("Buy sta");
    expect(
      screen.getByRole("dialog", { name: "Capture a thought" }),
    ).toHaveTextContent("Couldn’t keep an earlier capture");
    fireEvent.change(box(), { target: { value: "Buy stamps" } });
    // Both are on this device while only one of them is in the box.
    expect(sessionStorage.getItem(key)).toBe("Buy stamps\n\nCall the plumber");
    fireEvent.keyDown(box(), { key: "Escape" });
    await waitFor(() =>
      expect(screen.getByTestId("today-moments-toast")).toHaveTextContent(
        "Reopen Capture",
      ),
    );
    await pressCaptureShortcut();
    expect(box()).toHaveValue("Buy stamps\n\nCall the plumber");
  });

  it.each(["before", "after"])(
    "still says the first thought is only in this tab when that is known %s the second is saved",
    async (order) => {
      renderToday({ initialMoment: "start" });
      setOnline(false);
      const toast = screen.getByTestId("today-moments-toast");
      const first = await sendAndContinue("Call the plumber");
      const second = await sendAndContinue("Buy stamps");
      if (order === "after") await act(async () => second.saved());
      await act(async () => first.refused());
      // Also while the second one is still being saved.
      expect(toast).toHaveTextContent("only in this tab");
      if (order === "before") await act(async () => second.saved());
      expect(toast).toHaveTextContent("only in this tab");
      expect(sessionStorage.getItem(key)).toBeNull();
    },
  );
});
