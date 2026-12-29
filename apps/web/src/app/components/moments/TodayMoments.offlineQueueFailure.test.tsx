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

const { mockEnqueueCapture } = vi.hoisted(() => ({
  mockEnqueueCapture: vi.fn(),
}));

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
});
