// #737-A slice 2: closing the day journals the review to IndexedDB before any
// account write. jsdom has no IndexedDB, so without this polyfill the close-day
// path would take the "the device refused to hold it" branch.
import "fake-indexeddb/auto";

import { fireEvent, screen, waitFor } from "@testing-library/react";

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

import { stubParseCaptureFetch } from "@/__tests__/helpers/parseCaptureFetch";
import { workflowSeed } from "@/__tests__/helpers/workflowReachability";
import {
  STORAGE_KEY,
  serializeTabSnapshot,
} from "@/lib/workflowContext/reducerCore";
import { bindSnapshotAccount } from "@/lib/workflowContext/snapshotOwnership";

import {
  pressCaptureShortcut,
  renderToday,
  resetTodayMomentsMountTracking,
} from "@/__tests__/helpers/todayMomentsHarness";

// C2-S13 (#687 round-7): FILE-LEVEL, applies regardless of describe nesting
// — every split file that mounts TodayMoments more than once needs this
// reset (deepLink.ts's module-level remount-tracking flag survives across
// `it()`s in the same file); see the harness export's own doc comment for
// the full mechanism.
afterEach(() => {
  resetTodayMomentsMountTracking();
});

/**
 * SP-5: never lose typed capture text. Unsaved capture input must survive
 * an accidental close/reopen within a session via sessionStorage (not
 * localStorage, so it does not haunt a brand-new session), and must be
 * cleared only on a successful save. Palette persistence is explicitly out
 * of scope — palettes conventionally reset — so no equivalent test exists
 * for CommandPalette.
 */
describe("TodayMoments — SP-5 capture draft preservation", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it.each(["usual", "storage full"] as const)(
    "never restores the previous owner's Capture text to a guest (%s)",
    async (condition) => {
      const owner = "11111111-1111-4111-8111-111111111111";
      const prior = "Pick the blue folder";
      const primary = serializeTabSnapshot(
        bindSnapshotAccount(workflowSeed(), owner),
      );
      window.sessionStorage.setItem(STORAGE_KEY, primary);
      const legacy = "lifeos.moments.captureDraft";
      window.sessionStorage.setItem(legacy, prior);
      const write = Storage.prototype.setItem;
      const denied = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(function (
          this: Storage,
          key: string,
          text: string,
        ) {
          if (condition === "storage full" && text === prior)
            throw new DOMException("No space", "QuotaExceededError");
          write.call(this, key, text);
        });
      const view = renderToday({ initialMoment: "start" });
      try {
        await pressCaptureShortcut();
        expect(screen.getByTestId("capture-overlay-textarea")).toHaveValue("");
        if (condition === "storage full") {
          expect(window.sessionStorage.getItem(legacy)).toBe(prior);
          expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe(primary);
        }
      } finally {
        denied.mockRestore();
        view.unmount();
      }
      resetTodayMomentsMountTracking();
      renderToday({ initialMoment: "start" });
      await pressCaptureShortcut();
      expect(screen.getByTestId("capture-overlay-textarea")).toHaveValue("");
      expect(window.sessionStorage.getItem(legacy + ".owner." + owner)).toBe(
        prior,
      );
    },
  );

  it.each(["{", "{}"])(
    "never guesses a guest from an unreadable Capture owner (%s)",
    async (broken) => {
      const key = "lifeos.moments.captureDraft";
      window.sessionStorage.setItem(STORAGE_KEY, broken);
      window.sessionStorage.setItem(key, "Not assigned to the guest");
      renderToday({ initialMoment: "start" });
      await pressCaptureShortcut();
      expect(screen.getByTestId("capture-overlay-textarea")).toHaveValue("");
      expect(window.sessionStorage.getItem(key)).toBe(
        "Not assigned to the guest",
      );
      expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe(broken);
    },
  );

  it("restores a signed-out Capture note when the client is unavailable", async () => {
    const local = "lifeos.moments.captureDraft.local";
    window.sessionStorage.setItem(local, "Return to the green folder");
    renderToday({ initialMoment: "start" });
    await pressCaptureShortcut();
    expect(screen.getByTestId("capture-overlay-textarea")).toHaveValue(
      "Return to the green folder",
    );
  });

  it("preserves typed text through Esc/close and reopen, with the cursor at the end and a restored hint", async () => {
    renderToday({ initialMoment: "start" });

    await pressCaptureShortcut();
    const textarea = screen.getByTestId(
      "capture-overlay-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: { value: "three words lost" },
    });

    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByTestId("capture-overlay")).not.toBeInTheDocument();

    // Sessions-worth persistence: the draft is in sessionStorage, not
    // localStorage, per the SP-5 contract.
    expect(window.sessionStorage.getItem("lifeos.moments.captureDraft")).toBe(
      "three words lost",
    );
    expect(
      window.localStorage.getItem("lifeos.moments.captureDraft"),
    ).toBeNull();

    await pressCaptureShortcut();
    const reopened = screen.getByTestId(
      "capture-overlay-textarea",
    ) as HTMLTextAreaElement;

    await waitFor(() => {
      expect(reopened).toHaveFocus();
    });
    expect(reopened.value).toBe("three words lost");
    expect(reopened.selectionStart).toBe("three words lost".length);
    expect(
      screen.getByTestId("capture-overlay-draft-restored"),
    ).toBeInTheDocument();
  });

  it("clears the draft only after a successful save, and the captured text reaches workflow state", async () => {
    const restoreFetch = stubParseCaptureFetch();
    renderToday({ initialMoment: "start" });

    await pressCaptureShortcut();
    const textarea = screen.getByTestId("capture-overlay-textarea");
    fireEvent.change(textarea, {
      target: { value: "Follow up with Alex about the contract" },
    });
    fireEvent.keyDown(textarea, { key: "Enter" });

    // Held in context through the wait — the draft is cleared and the
    // overlay closes only once the parse truly resolves, never the instant
    // Enter is pressed.
    expect(screen.getByTestId("capture-overlay")).toBeInTheDocument();

    await waitFor(
      () => {
        expect(screen.queryByTestId("capture-overlay")).not.toBeInTheDocument();
      },
      { timeout: 5000 },
    );
    expect(screen.getByTestId("today-moments-toast")).toHaveTextContent(
      "Captured",
    );
    expect(
      window.sessionStorage.getItem("lifeos.moments.captureDraft"),
    ).toBeNull();

    await pressCaptureShortcut();
    const reopened = screen.getByTestId(
      "capture-overlay-textarea",
    ) as HTMLTextAreaElement;
    expect(reopened.value).toBe("");
    expect(
      screen.queryByTestId("capture-overlay-draft-restored"),
    ).not.toBeInTheDocument();

    restoreFetch();
  });

  it("fresh mount with empty sessionStorage shows an empty box and no false restored hint", async () => {
    renderToday({ initialMoment: "start" });

    await pressCaptureShortcut();
    const textarea = screen.getByTestId(
      "capture-overlay-textarea",
    ) as HTMLTextAreaElement;

    expect(textarea.value).toBe("");
    expect(
      screen.queryByTestId("capture-overlay-draft-restored"),
    ).not.toBeInTheDocument();
  });
});
