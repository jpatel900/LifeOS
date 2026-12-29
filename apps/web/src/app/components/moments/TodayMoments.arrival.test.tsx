import "fake-indexeddb/auto";
import { workflowSeed } from "@/__tests__/helpers/workflowReachability";
import {
  STORAGE_KEY,
  serializeTabSnapshot,
} from "@/lib/workflowContext/reducerCore";
import { bindSnapshotAccount } from "@/lib/workflowContext/snapshotOwnership";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legacyRedirectTarget } from "../../legacyRedirectTarget";
import { requestOnboardingRerun } from "@/lib/onboarding/onboarding";
import {
  pressCaptureShortcut,
  renderToday,
  resetTodayMomentsMountTracking,
} from "@/__tests__/helpers/todayMomentsHarness";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/",
}));

const key = "lifeos.moments.captureDraft";
const box = () => screen.getByTestId("capture-overlay-textarea");
const hook = () => screen.getByTestId("capture-overlay-return-hook");
const enter = (text: string) =>
  fireEvent.input(box(), { target: { value: text } });
const at = (url: string) => history.replaceState(null, "", url);
const share = (part: string) => {
  history.pushState(
    null,
    "",
    "/?capture=1&shared_text=" + encodeURIComponent(part),
  );
  window.dispatchEvent(new PopStateEvent("popstate"));
};
const open = () =>
  renderToday({ initialMoment: "start", deepLink: { overlay: "capture" } });

describe("Text arriving in Capture", () => {
  it("opens the named editor even when the offline shell has no deep-link props", () => {
    sessionStorage.setItem(key, "Check receipt");
    at("/?capture=1");
    renderToday({ initialMoment: "start" });
    expect(box()).toHaveValue("Check receipt");
  });

  it("consumes the C shortcut so it cannot type itself into the editor", () => {
    renderToday({ initialMoment: "start" });
    expect(fireEvent.keyDown(window, { key: "c", cancelable: true })).toBe(
      false,
    );
    expect(box()).toHaveValue("");
  });

  it("starts the next share separately during the previous conclusion", async () => {
    open();
    enter("Submitted before the next one");
    fireEvent.change(hook(), { target: { value: "Before" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    act(() => share("New list"));
    await waitFor(() => expect(box()).toHaveValue("New list"));
    expect(hook()).toHaveValue("");
    expect(sessionStorage.getItem(key)).toBe("New list");
  });

  it("leaves unreadable storage alone and tells the person to copy", () => {
    sessionStorage.setItem(key + ".local", "An earlier line");
    const original = Storage.prototype.getItem;
    const spy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(function (this: Storage, name) {
        if (this === sessionStorage && name.startsWith(key))
          throw new DOMException("Unavailable", "SecurityError");
        return original.call(this, name);
      });
    at("/?shared_text=New%20folder");
    open();
    expect(box()).toHaveValue("New folder");
    enter("Updated folder");
    spy.mockRestore();
    expect(sessionStorage.getItem(key + ".local")).toBe("An earlier line");
    expect(
      screen.getByRole("dialog", { name: "Capture a thought" }),
    ).toHaveTextContent(/copy.*before.*reload/i);
  });

  it.each([false, true])(
    "keeps another owner's text and return line away from a guest share and the next visit, full=%s",
    (full) => {
      const owner = "11111111-1111-4111-8111-111111111111";
      sessionStorage.setItem(
        STORAGE_KEY,
        serializeTabSnapshot(bindSnapshotAccount(workflowSeed(), owner)),
      );
      sessionStorage.setItem(key, "Private note");
      sessionStorage.setItem(key + ".return", "Private line");
      const original = Storage.prototype.setItem;
      const spy = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(function (this: Storage, name, value) {
          if (full && name.startsWith(key + ".owner."))
            throw new DOMException("Full", "QuotaExceededError");
          return original.call(this, name, value);
        });
      at("/?capture=1&shared_text=Guest%20link");
      const first = open();
      expect(box()).toHaveValue("Guest link");
      expect(hook()).toHaveValue("");
      fireEvent.change(hook(), { target: { value: "Guest line" } });
      first.unmount();
      spy.mockRestore();
      resetTodayMomentsMountTracking();
      open();
      expect(box()).toHaveValue("Guest link");
      expect(hook()).toHaveValue("Guest line");
      expect(sessionStorage.getItem(key + ".owner." + owner)).toBe(
        "Private note",
      );
      expect(sessionStorage.getItem(key + ".owner." + owner + ".return")).toBe(
        "Private line",
      );
      expect(sessionStorage.getItem(key + ".return")).toBeNull();
    },
  );

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
    sessionStorage.clear();
    localStorage.clear();
    at("/");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetTodayMomentsMountTracking();
    at("/");
  });

  it("carries all shared parts through /capture but drops unrelated query keys", () => {
    const target = legacyRedirectTarget(
      { shared_text: ["Card", "https://example.org/card"], extra: "ignore" },
      { capture: "1" },
    );
    expect(target).toBe(
      "/?capture=1&shared_text=Card&shared_text=https%3A%2F%2Fexample.org%2Fcard",
    );
  });

  it("keeps the exact formatting of the current draft", async () => {
    sessionStorage.setItem(key, "  one\n    two  ");
    at("/?shared_text=Link");
    renderToday();
    expect(await screen.findByTestId("capture-overlay-textarea")).toHaveValue(
      "  one\n    two  \n\nLink",
    );
  });

  it("keeps two quick shares in order while the editor is already open", async () => {
    open();
    enter("Check rows");
    act(() => {
      share("Row 3");
      share("Row 8");
    });
    await waitFor(() =>
      expect(box()).toHaveValue("Check rows\n\nRow 3\n\nRow 8"),
    );
    expect(sessionStorage.getItem(key)).toBe("Check rows\n\nRow 3\n\nRow 8");
    expect(location.search).not.toContain("shared_text");
  });

  it("does not replace a share with a trip to setup", async () => {
    requestOnboardingRerun();
    at("/?shared_text=Blue%20list");
    renderToday();
    expect(await screen.findByTestId("capture-overlay-textarea")).toHaveValue(
      "Blue list",
    );
    expect(localStorage.getItem("lifeos.onboarding.rerun")).toBe("true");
  });

  it("gives the shortcut's first keystroke to the editor and returns focus on Escape", () => {
    const view = renderToday({ initialMoment: "start" });
    const opener = view.container.querySelector("button")!;
    opener.focus();
    pressCaptureShortcut();
    expect(box()).toHaveFocus();
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(opener).toHaveFocus();
  });

  it.each(["paste", "dictation"])(
    "keeps multiline %s on input, after reopening and a day later",
    (kind) => {
      const text = "Start 🟢\n続きを書く\nhttps://example.org/?a=b&c=d";
      const view = open();
      fireEvent.input(box(), {
        inputType: kind === "paste" ? "insertFromPaste" : "insertText",
        target: { value: text },
      });
      expect(sessionStorage.getItem(key)).toBe(text);
      view.unmount();
      resetTodayMomentsMountTracking();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(Date.now() + 86400000);
        open();
        expect(box()).toHaveValue(text);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps the optional return line through a reload and clears it after saving", () => {
    const view = open();
    enter("Find folder");
    fireEvent.change(hook(), { target: { value: "Writing the draft" } });
    view.unmount();
    resetTodayMomentsMountTracking();
    open();
    expect(hook()).toHaveValue("Writing the draft");
    fireEvent.keyDown(box(), { key: "Enter" });
    fireEvent.click(screen.getByTestId("capture-overlay-conclusion"));
    pressCaptureShortcut();
    expect(hook()).toHaveValue("");
    expect(box()).toHaveValue("");
  });

  it("does not submit or close while an input method is choosing text", () => {
    open();
    enter("に");
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    expect(box()).not.toHaveAttribute("readonly");
    fireEvent.keyDown(box(), { key: "Escape", keyCode: 229 });
    expect(box()).toHaveValue("に");
  });

  it.each(["QuotaExceededError", "SecurityError"])(
    "warns about %s and appends a share to the in-memory edit",
    async (failure) => {
      const original = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        name,
        value,
      ) {
        if (this === sessionStorage && name.startsWith(key))
          throw new DOMException("Unavailable", failure);
        return original.call(this, name, value);
      });
      open();
      enter("Not on disk");
      expect(
        screen.getByRole("dialog", { name: "Capture a thought" }),
      ).toHaveTextContent(/copy.*before.*reload/i);
      act(() => share("Map"));
      await waitFor(() => expect(box()).toHaveValue("Not on disk\n\nMap"));
      fireEvent.keyDown(box(), { key: "Escape" });
      pressCaptureShortcut();
      expect(box()).toHaveValue("Not on disk\n\nMap");
      expect(sessionStorage.getItem(key)).toBeNull();
    },
  );
});
