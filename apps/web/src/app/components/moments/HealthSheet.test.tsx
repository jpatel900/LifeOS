import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { WorkflowProvider } from "@/lib/WorkflowContext";
import * as WorkflowContext from "@/lib/WorkflowContext";
import { STORAGE_KEY } from "@/lib/workflowContext/reducerCore";
import type { HealthDashboardCheck } from "@/lib/data/health";
import type { WorkflowSyncStatus } from "@/lib/workflowContext/types";
import * as pendingWriteJournal from "@/lib/durability/pendingWriteJournal";
import type { PendingWrite } from "@/lib/durability/pendingWriteJournal";
import {
  ACCOUNT_SAVE_FAILED,
  ACCOUNT_NEEDS_APP_UPDATE,
  DEVICE_STORAGE_BLOCKED,
  SIGNED_OUT_SAVING_ON_THIS_DEVICE,
} from "@/lib/statusVocabulary";
import {
  GOLDEN_AREA_ID,
  acceptLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "@/__tests__/helpers/workflowReachability";
import { BANNED_ON_USER_SURFACE } from "@/__tests__/helpers/plainLanguageVocabulary";

/**
 * C2-S4 (#687) — the ported Health surface.
 *
 * Red-first on `origin/main` @ 9909da8e: `HealthSheet` does not exist there and
 * the moments home has no Health surface at all — `SideRail`'s "View area
 * health →" pushes the browser to the legacy `/health` route. Every assertion
 * below fails on that base.
 *
 * The check runner is mocked, deliberately: what this file proves is WHEN the
 * check runs, what the surface says about its result, and that every legacy
 * capability is on screen. What the check itself concludes is `lib/data/health`'s
 * own job and is pinned in `lib/data/health.test.ts`.
 */

const mocks = vi.hoisted(() => ({
  createSupabaseBrowserClient: vi.fn(),
  getHealthDashboard: vi.fn(),
  readPurposeGaugeSamples: vi.fn(),
}));

vi.mock("@/lib/supabase/browser", () => ({
  createSupabaseBrowserClient: mocks.createSupabaseBrowserClient,
}));

vi.mock("@/lib/data/health", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/data/health")>()),
  getHealthDashboard: mocks.getHealthDashboard,
}));

vi.mock("@/lib/data/purposeGaugeSamples", () => ({
  readPurposeGaugeSamples: mocks.readPurposeGaugeSamples,
}));

// Imported AFTER the mocks so the component picks them up.
const { HealthSheet } = await import("./HealthSheet");

const AREA = GOLDEN_AREA_ID;
const NOW = new Date("2026-08-06T18:00:00");

function check(over: Partial<HealthDashboardCheck>): HealthDashboardCheck {
  return {
    id: "health-areas",
    subsystem: "areas",
    status: "healthy",
    score: 100,
    summary: "Your areas loaded.",
    details: {},
    ...over,
  } as HealthDashboardCheck;
}

const ALL_HEALTHY: HealthDashboardCheck[] = [
  check({ id: "health-areas", subsystem: "areas" }),
  check({ id: "health-google-calendar", subsystem: "google_calendar" }),
  check({ id: "health-observability-sentry", subsystem: "sentry" }),
];

function seedState() {
  let state = workflowSeed();
  state = captureWorkflow(state, "Something open");
  return acceptLatestDraft(state);
}

function spySyncStatus(
  syncStatus: WorkflowSyncStatus,
  // #967 manual retry: defaults to a benign resolved no-op so every
  // existing test above, which never clicks the retry action, is
  // unaffected by its presence.
  retryPendingAccountWrites: () => Promise<void> = vi
    .fn()
    .mockResolvedValue(undefined),
) {
  vi.spyOn(WorkflowContext, "useWorkflow").mockReturnValue({
    state: seedState(),
    syncStatus,
    retryPendingAccountWrites,
  } as unknown as ReturnType<typeof WorkflowContext.useWorkflow>);
}

function renderSheet(
  options: {
    open?: boolean;
    state?: ReturnType<typeof workflowSeed>;
  } = {},
): ReturnType<typeof render> & { onClose: ReturnType<typeof vi.fn> } {
  const onClose = vi.fn();
  window.sessionStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(options.state ?? seedState()),
  );
  const rendered = render(
    <WorkflowProvider>
      <HealthSheet
        open={options.open ?? true}
        onClose={onClose}
        selectedAreaId={AREA}
        now={NOW}
      />
    </WorkflowProvider>,
  );
  return { ...rendered, onClose };
}

function renderSheetWithSyncStatus(
  syncStatus: WorkflowSyncStatus,
  checksOverride?: HealthDashboardCheck[],
  open = true,
): ReturnType<typeof render> & { onClose: ReturnType<typeof vi.fn> } {
  spySyncStatus(syncStatus);
  if (checksOverride) {
    mocks.getHealthDashboard.mockResolvedValue({
      provider: "supabase",
      checkedAt: NOW.toISOString(),
      checks: checksOverride,
      persistence: "persisted",
      persistenceMessage: null,
    });
  }

  return renderSheet({ open, state: seedState() });
}

const SIGNED_OUT_WITH_LOCAL_ONLY_PENDING_SAVE_FAILED: WorkflowSyncStatus = {
  storage: "available",
  account: "local-only",
  message: null,
  signedOut: true,
  pendingLocalChanges: true,
  pendingSaveFailed: true,
};

const BLOCKED_STORAGE_PENDING_SAVE_FAILED: WorkflowSyncStatus = {
  storage: "blocked",
  account: "local-only",
  message: "blocked",
  pendingLocalChanges: true,
  pendingSaveFailed: true,
};

const APP_UPDATE_PENDING_SAVE_FAILED: WorkflowSyncStatus = {
  storage: "available",
  account: "local-only",
  message: ACCOUNT_NEEDS_APP_UPDATE,
  pendingLocalChanges: true,
  pendingSaveFailed: true,
};

// #967 typed failure category: no pre-set `message` here — the app-update
// wording must come from `resolveDeviceSaveNotice` reading the NEW
// `pendingSaveFailureKind` aggregate alone, proving `HealthSheet.tsx` needs
// no edit of its own: it only ever reads the already-resolved notice.
const KNOWN_ONLY_KIND_PENDING_SAVE_FAILED: WorkflowSyncStatus = {
  storage: "available",
  account: "local-only",
  message: null,
  pendingLocalChanges: true,
  pendingSaveFailed: true,
  pendingSaveFailureKind: "server-capability-missing",
};

beforeEach(() => {
  window.sessionStorage.clear();
  vi.clearAllMocks();
  mocks.readPurposeGaugeSamples.mockResolvedValue([]);
  mocks.getHealthDashboard.mockResolvedValue({
    provider: "supabase",
    checkedAt: NOW.toISOString(),
    checks: ALL_HEALTHY,
    persistence: "persisted",
    persistenceMessage: null,
  });
  // A real client, so the component takes the account branch.
  mocks.createSupabaseBrowserClient.mockReturnValue({ from: vi.fn() });
});

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe("HealthSheet — the ported Health surface", () => {
  it("adds retained failed-save concern to the user-facing glance and keeps developer raw metrics check-only", async () => {
    renderSheetWithSyncStatus(
      {
        storage: "available",
        account: "local-only",
        message: null,
        pendingLocalChanges: true,
        pendingSaveFailed: true,
      },
      [
        check({ id: "health-areas", subsystem: "areas", score: 100 }),
        check({
          id: "health-capture-persistence",
          subsystem: "capture_persistence",
          status: "critical",
          score: 0,
          summary: "Captures could not be saved.",
        }),
      ],
    );

    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-headline")).toHaveTextContent(
        "2 things need a look",
      ),
    );
    expect(screen.getByTestId("health-sheet-needs-you")).toHaveTextContent(
      "Needs a look: Thoughts you capture, Saving your work.",
    );
    expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
      "Saving your work",
    );
    expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
      ACCOUNT_SAVE_FAILED,
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("health-sheet-developer-details"),
      ).toHaveTextContent(
        "overall score 50/100 · 1 healthy · 0 watch · 1 critical",
      ),
    );
  });

  it("acknowledges a retained failed save while all server checks are healthy", async () => {
    renderSheetWithSyncStatus(
      {
        storage: "available",
        account: "synced",
        message: "This is ignored for the known failed save concern.",
        pendingLocalChanges: true,
        pendingSaveFailed: true,
      },
      [
        check({ id: "health-areas", subsystem: "areas", score: 100 }),
        check({
          id: "health-google-calendar",
          subsystem: "google_calendar",
          score: 100,
          status: "healthy",
          summary: "Google Calendar is healthy.",
        }),
        check({
          id: "health-observability-sentry",
          subsystem: "sentry",
          score: 100,
          status: "healthy",
          summary: "Sentry is healthy.",
        }),
      ],
    );

    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-headline")).toHaveTextContent(
        "1 thing needs a look",
      ),
    );
    expect(screen.getByTestId("health-sheet-needs-you")).toHaveTextContent(
      "Needs a look: Saving your work.",
    );
    expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
      "Saving your work",
    );
    expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
      ACCOUNT_SAVE_FAILED,
    );
    expect(
      screen.getByTestId("health-sheet-group-work").querySelector("summary"),
    ).toHaveTextContent("1 thing needs a look.");
    await waitFor(() =>
      expect(
        screen.getByTestId("health-sheet-developer-details"),
      ).toHaveTextContent(
        "overall score 100/100 · 3 healthy · 0 watch · 0 critical",
      ),
    );
  });

  it("does not add local concern without pendingSaveFailed even when sync status stays local-only", async () => {
    renderSheetWithSyncStatus({
      storage: "available",
      account: "local-only",
      message: "LifeOS can't reach your account RIGHT NOW.",
      pendingLocalChanges: false,
      pendingSaveFailed: false,
    });

    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-headline")).toHaveTextContent(
        "Everything is working",
      ),
    );
    expect(screen.queryByText("Saving your work")).not.toBeInTheDocument();
    expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
      "Your areas",
    );
  });

  it("switches cleanly from concern to baseline when pendingSaveFailed clears", async () => {
    const flagged = renderSheetWithSyncStatus(
      {
        storage: "available",
        account: "local-only",
        message: "LifeOS can't reach your account RIGHT NOW.",
        pendingLocalChanges: true,
        pendingSaveFailed: true,
      },
      [
        check({ id: "health-areas", subsystem: "areas", score: 100 }),
        check({
          id: "health-capture-persistence",
          subsystem: "capture_persistence",
          status: "critical",
          score: 0,
          summary: "Captures could not be saved.",
        }),
      ],
    );
    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-headline")).toHaveTextContent(
        "2 things need a look",
      ),
    );
    flagged.unmount();
    renderSheetWithSyncStatus(
      {
        storage: "available",
        account: "local-only",
        message: "LifeOS can't reach your account RIGHT NOW.",
        pendingLocalChanges: false,
        pendingSaveFailed: false,
      },
      [
        check({ id: "health-areas", subsystem: "areas", score: 100 }),
        check({
          id: "health-capture-persistence",
          subsystem: "capture_persistence",
          status: "healthy",
          score: 100,
          summary: "Capture saves have stabilized.",
        }),
      ],
    );

    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-headline")).toHaveTextContent(
        "Everything is working",
      ),
    );
    expect(screen.queryByText("Saving your work")).not.toBeInTheDocument();
  });

  it.each([
    [
      "signed out",
      SIGNED_OUT_WITH_LOCAL_ONLY_PENDING_SAVE_FAILED,
      SIGNED_OUT_SAVING_ON_THIS_DEVICE,
    ],
    [
      "storage blocked",
      BLOCKED_STORAGE_PENDING_SAVE_FAILED,
      DEVICE_STORAGE_BLOCKED,
    ],
    [
      "app update needed",
      APP_UPDATE_PENDING_SAVE_FAILED,
      ACCOUNT_NEEDS_APP_UPDATE,
    ],
    [
      "app update needed, resolved purely from the typed failure category",
      KNOWN_ONLY_KIND_PENDING_SAVE_FAILED,
      ACCOUNT_NEEDS_APP_UPDATE,
    ],
  ])(
    "uses resolver-priority output for %s without forcing account-save wording",
    async (_label, status, message) => {
      renderSheetWithSyncStatus(status, []);
      await waitFor(() =>
        expect(screen.getByTestId("health-sheet-headline")).toHaveTextContent(
          "1 thing needs a look",
        ),
      );
      expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
        "Saving your work",
      );
      expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
        message,
      );
      expect(screen.queryByText(ACCOUNT_SAVE_FAILED)).not.toBeInTheDocument();
      // #967 manual retry: none of these three is an unclassified failed
      // pending write — a retry fixes none of them, so it must not appear.
      expect(
        screen.queryByTestId("health-sheet-retry-save"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Download a copy" }),
      ).not.toBeInTheDocument();
    },
  );

  it("keeps the work group visible for a retained save concern even with no work checks", async () => {
    renderSheetWithSyncStatus(
      {
        storage: "available",
        account: "local-only",
        message: null,
        pendingLocalChanges: true,
        pendingSaveFailed: true,
      },
      [
        check({
          id: "health-google-calendar",
          status: "watch",
          score: 50,
          summary: "Google Calendar needs attention.",
          subsystem: "google_calendar",
        }),
      ],
    );

    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-headline")).toHaveTextContent(
        "2 things need a look",
      ),
    );
    expect(screen.getByTestId("health-sheet-group-work")).toBeInTheDocument();
  });

  it("renders nothing when closed", () => {
    renderSheet({ open: false });
    expect(screen.queryByTestId("health-sheet")).not.toBeInTheDocument();
  });

  /**
   * The load-bearing difference from the legacy screen, and the reason this
   * port is safe to mount on every home render.
   *
   * `HealthView` ran its check in a MOUNT effect, which is correct for a route
   * you navigate to. `TodayMoments` mounts every sheet unconditionally, so an
   * ungated mount effect would fire the whole probe suite — four deliberate
   * 400s and a `health_checks` write — on every visit to the home, for every
   * user, asked for or not. That would also make every `@signed-in` spec in the
   * suite trip the account-failure guard.
   */
  it("does not run the system check while it is closed — the probes and the health_checks write are asked-only", async () => {
    renderSheet({ open: false });
    await waitFor(() =>
      expect(screen.queryByTestId("health-sheet")).toBeNull(),
    );
    expect(mocks.getHealthDashboard).not.toHaveBeenCalled();
    expect(mocks.readPurposeGaugeSamples).not.toHaveBeenCalled();
  });

  it("runs the system check once when it is opened", async () => {
    renderSheet();
    await waitFor(() =>
      expect(mocks.getHealthDashboard).toHaveBeenCalledTimes(1),
    );
  });

  it("says everything is working, and that nothing needs the person, when every check is healthy", async () => {
    renderSheet();
    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-headline")).toHaveTextContent(
        "Everything is working",
      ),
    );
    expect(screen.getByTestId("health-sheet-needs-you")).toHaveTextContent(
      "Nothing needs you right now.",
    );
  });

  /**
   * Target Card 1's Health clause (#758): the surface must never say
   * "everything is working" while its own checks fail — and it must NAME what
   * failed, in the plain words the person can act on, not the subsystem id.
   */
  it("names the failing check in plain words instead of claiming all-clear", async () => {
    mocks.getHealthDashboard.mockResolvedValue({
      provider: "supabase",
      checkedAt: NOW.toISOString(),
      checks: [
        check({ id: "health-areas" }),
        check({
          id: "health-capture-persistence",
          subsystem: "capture_persistence",
          status: "critical",
          score: 0,
          summary: "Captures could not be saved.",
        }),
      ],
      persistence: "persisted",
      persistenceMessage: null,
    });
    renderSheet();

    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-headline")).toHaveTextContent(
        "1 thing needs a look",
      ),
    );
    // The plain label from HEALTH_CHECK_PRESENTATION, not "capture_persistence".
    expect(screen.getByTestId("health-sheet-needs-you")).toHaveTextContent(
      "Needs a look: Thoughts you capture.",
    );
  });

  it("groups every check under its plain-language group, and shows each check's own plain name", async () => {
    renderSheet();
    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-group-work")).toBeInTheDocument(),
    );
    expect(
      screen.getByTestId("health-sheet-group-connections"),
    ).toHaveTextContent("Connected apps");
    expect(screen.getByTestId("health-sheet-group-privacy")).toHaveTextContent(
      "What leaves this app",
    );
    // Reachable, not truncated: the checks are in the DOM under their groups.
    expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
      "Your areas",
    );
    expect(
      screen.getByTestId("health-sheet-group-connections"),
    ).toHaveTextContent("Google Calendar");
  });

  /**
   * #688's sign-in door survives — and improves. The legacy screen sent the
   * person to `/login?next=/health`, which after this port would land them back
   * on the legacy shell. It now returns them to the sheet they were reading.
   */
  it("offers a sign-in door on a signed-out check, returning to this sheet and not to the legacy route", async () => {
    mocks.getHealthDashboard.mockResolvedValue({
      provider: "supabase",
      checkedAt: NOW.toISOString(),
      checks: [
        check({
          id: "health-auth-session",
          subsystem: "auth_session",
          status: "watch",
          score: 50,
          summary: "You are not signed in.",
          details: { mode: "signed_out" },
        }),
      ],
      persistence: "skipped",
      persistenceMessage: "Checked. No record of this check was saved.",
    });
    renderSheet();

    const link = await screen.findByTestId(
      "health-sheet-signin-link-health-auth-session",
    );
    expect(link).toHaveAttribute("href", "/login?next=%2F%3Fsheet%3Dhealth");
    expect(link.getAttribute("href")).not.toContain("health-route-legacy");
    expect(link.getAttribute("href")).not.toMatch(/next=%2Fhealth/);
  });

  it("keeps the People & commitments signal", async () => {
    renderSheet();
    await waitFor(() =>
      expect(
        screen.getByTestId("health-sheet-aging-signals"),
      ).toHaveTextContent("People & commitments"),
    );
  });

  it("re-runs the check on Check again, and says truthfully where the record went", async () => {
    renderSheet();
    await waitFor(() =>
      expect(mocks.getHealthDashboard).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-message")).toHaveTextContent(
        "Checked. A record of this check was saved to your account.",
      ),
    );

    screen.getByTestId("health-sheet-check-again").click();
    await waitFor(() =>
      expect(mocks.getHealthDashboard).toHaveBeenCalledTimes(2),
    );
  });

  /**
   * The message must describe what actually happened. A check that could not be
   * recorded may not claim it was.
   */
  it("never claims a record was saved when it was not", async () => {
    mocks.getHealthDashboard.mockResolvedValue({
      provider: "supabase",
      checkedAt: NOW.toISOString(),
      checks: ALL_HEALTHY,
      persistence: "unavailable",
      persistenceMessage: "Checked. No record of this check was saved.",
    });
    renderSheet();
    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-message")).toHaveTextContent(
        "Checked. No record of this check was saved.",
      ),
    );
  });

  it("keeps the five FR-047 Mirror gauges, imported rather than re-implemented", async () => {
    renderSheet();
    await waitFor(() =>
      expect(screen.getByTestId("health-sheet")).toBeInTheDocument(),
    );
    // MirrorPanel's own doctrine line — proof it is the real panel.
    expect(screen.getByTestId("health-sheet")).toHaveTextContent(
      /Observation only/i,
    );
  });

  /**
   * NFR-006, ported: implementation vocabulary is allowed ONLY inside the
   * developer disclosure. This strips that node and scans what is left, the
   * same shape `src/__tests__/healthPage.test.tsx` uses on the legacy screen.
   */
  it("keeps implementation vocabulary inside the developer disclosure and out of the user-facing layer", async () => {
    renderSheet();
    await waitFor(() =>
      expect(
        screen.getByTestId("health-sheet-developer-details"),
      ).toBeInTheDocument(),
    );
    // The raw subsystem name is present — in the developer layer.
    expect(
      screen.getByTestId("health-sheet-developer-details"),
    ).toHaveTextContent("google_calendar");

    const surface = screen
      .getByTestId("health-sheet")
      .cloneNode(true) as HTMLElement;
    surface
      .querySelectorAll('[data-testid="health-sheet-developer-details"]')
      .forEach((node) => node.remove());
    const visible = surface.textContent ?? "";

    for (const banned of BANNED_ON_USER_SURFACE) {
      expect(
        banned.test(visible),
        `user-facing copy must not match ${banned}`,
      ).toBe(false);
    }
  });
});

// #967 manual retry: the dedicated `retryPendingAccountWrites` provider
// action, surfaced as `Try saving again` inside the existing failed-save
// concern only. The provider action itself is a thin wrapper this file does
// not re-test (`authReplayOnSignIn.test.tsx` owns `runAccountSync`'s own
// ordering/identity/failure-retention guarantees) — these tests are about
// what the BUTTON does: one call per click, a truthful busy/failed/cleared
// state, and staying hidden everywhere a retry cannot help.
describe("HealthSheet — manual retry action (#967)", () => {
  const FAILED_SYNCED: WorkflowSyncStatus = {
    storage: "available",
    account: "synced",
    message: null,
    pendingLocalChanges: true,
    pendingSaveFailed: true,
  };

  it("calls the provider action exactly once per click", async () => {
    const retry = vi.fn().mockResolvedValue(undefined);
    spySyncStatus(FAILED_SYNCED, retry);
    renderSheet();

    const button = await screen.findByTestId("health-sheet-retry-save");
    button.click();

    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
  });

  // #967 typed failure category: a mixed or unknown aggregate must not be
  // blanket-hidden by the new known-only branch — the retry stays exactly as
  // available as it was before this field existed.
  it("stays visible and usable for a mixed/unknown typed failure category, not just for an absent one", async () => {
    const retry = vi.fn().mockResolvedValue(undefined);
    spySyncStatus(
      { ...FAILED_SYNCED, pendingSaveFailureKind: "unknown" },
      retry,
    );
    renderSheet();

    const button = await screen.findByTestId("health-sheet-retry-save");
    expect(
      screen.queryByRole("button", { name: "Download a copy" }),
    ).not.toBeInTheDocument();
    button.click();

    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
  });

  it("disables the button and shows a busy label while the retry is in flight, and a held-open second click starts no second call", async () => {
    let releaseRetry!: () => void;
    const retry = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseRetry = resolve;
        }),
    );
    spySyncStatus(FAILED_SYNCED, retry);
    renderSheet();

    const button = await screen.findByTestId("health-sheet-retry-save");
    button.click();

    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-retry-save")).toHaveTextContent(
        "Trying to save...",
      ),
    );
    expect(screen.getByTestId("health-sheet-retry-save")).toBeDisabled();

    // The native `disabled` attribute is what stops a second click from
    // starting a second call — dispatched anyway, to prove it holds.
    screen.getByTestId("health-sheet-retry-save").click();
    expect(retry).toHaveBeenCalledTimes(1);

    releaseRetry();
    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-retry-save")).toHaveTextContent(
        "Try saving again",
      ),
    );
    expect(screen.getByTestId("health-sheet-retry-save")).not.toBeDisabled();
  });

  it("keeps the truthful concern and a re-usable button after a rejected retry, with no unhandled rejection", async () => {
    const retry = vi.fn().mockRejectedValue(new Error("still failing"));
    spySyncStatus(FAILED_SYNCED, retry);
    renderSheet();

    const button = await screen.findByTestId("health-sheet-retry-save");
    button.click();

    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId("health-sheet-retry-save")).not.toBeDisabled(),
    );
    expect(screen.getByTestId("health-sheet-retry-save")).toHaveTextContent(
      "Try saving again",
    );
    // The concern's own wording is unchanged — no success was invented.
    expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
      "Saving your work",
    );
  });

  it("disappears once syncStatus itself reports the failure cleared — never from the click's own resolution alone", async () => {
    // `useWorkflow` is re-read on every render; the retry mock mutates this
    // shared status the way a REAL successful drain would (via `syncStatus`,
    // not a return value), and the button's own busy→idle re-render is what
    // picks up the change — the same mechanism the real component relies on.
    let currentStatus: WorkflowSyncStatus = FAILED_SYNCED;
    const retry = vi.fn(async () => {
      currentStatus = {
        ...currentStatus,
        pendingLocalChanges: false,
        pendingSaveFailed: false,
      };
    });
    vi.spyOn(WorkflowContext, "useWorkflow").mockImplementation(
      () =>
        ({
          state: seedState(),
          syncStatus: currentStatus,
          retryPendingAccountWrites: retry,
        }) as unknown as ReturnType<typeof WorkflowContext.useWorkflow>,
    );
    renderSheet();

    const button = await screen.findByTestId("health-sheet-retry-save");
    button.click();

    await waitFor(() =>
      expect(screen.queryByTestId("health-sheet-retry-save")).toBeNull(),
    );
    expect(screen.queryByText("Saving your work")).not.toBeInTheDocument();
  });
});

describe("HealthSheet — a local recovery copy for invalid writes (#967)", () => {
  const INVALID_WRITE_STATUS: WorkflowSyncStatus = {
    storage: "available",
    account: "local-only",
    message: null,
    pendingLocalChanges: true,
    pendingSaveFailed: true,
    pendingSaveFailureKind: "invalid-write",
  };
  const REPAIR_NOTICE =
    "Your account cannot save some changes as written. They stay on this device. Download a copy in Health.";
  const ORIGINAL_WRITES: PendingWrite[] = [
    {
      seq: 1,
      client_write_id: "test-recovery-invalid-write",
      entity: "rollup",
      payload: { text: "Synthetic saved change" },
      created_at: "2026-10-22T10:00:00.000Z",
      last_attempt_failed: true,
      last_attempt_failure_kind: "invalid-write",
    },
    {
      seq: 2,
      client_write_id: "test-recovery-unattempted-write",
      entity: "win",
      payload: { text: "Synthetic later change" },
      created_at: "2026-10-22T10:01:00.000Z",
    },
  ];
  const createObjectURL = vi.fn<(blob: Blob) => string>();
  const revokeObjectURL = vi.fn<(url: string) => void>();
  const downloads: Array<{ filename: string; href: string }> = [];

  beforeEach(() => {
    createObjectURL.mockReset().mockReturnValue("blob:test-local-copy");
    revokeObjectURL.mockReset();
    downloads.length = 0;
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = createObjectURL;
        static revokeObjectURL = revokeObjectURL;
      },
    );
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push({ filename: this.download, href: this.href });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderRecoverySheet(status = INVALID_WRITE_STATUS) {
    const retry = vi.fn().mockResolvedValue(undefined);
    spySyncStatus(status, retry);
    // The provider is already represented by the hook seam. Rendering the
    // sheet alone keeps journal reads attributable to the recovery action.
    render(
      <HealthSheet open onClose={vi.fn()} selectedAreaId={AREA} now={NOW} />,
    );
    return retry;
  }

  it("keeps a copy available beside retry for a separate temporary failure", async () => {
    renderRecoverySheet({
      ...INVALID_WRITE_STATUS,
      pendingSaveFailureKind: "unknown",
      pendingInvalidWork: true,
      pendingUnlinkedWork: true,
    });
    expect(
      await screen.findByTestId("health-sheet-download-copy"),
    ).toBeEnabled();
    expect(screen.getByTestId("health-sheet-retry-save")).toBeEnabled();
    expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
      REPAIR_NOTICE,
    );
  });

  async function readDownload(index: number) {
    const blob = createObjectURL.mock.calls[index][0];
    expect(blob.type).toBe("application/json");
    const text = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });
    return JSON.parse(text);
  }

  it("downloads fresh pending changes on each click and leaves the originals and failed-save concern intact", async () => {
    const list = vi
      .spyOn(pendingWriteJournal, "listPendingWrites")
      .mockResolvedValue(ORIGINAL_WRITES);
    const dequeue = vi.spyOn(pendingWriteJournal, "markPendingWriteSynced");
    const originalSnapshot = JSON.stringify(ORIGINAL_WRITES);
    const retry = renderRecoverySheet();

    const button = await screen.findByRole("button", {
      name: "Download a copy",
    });
    expect(list).not.toHaveBeenCalled();
    expect(screen.queryByTestId("health-sheet-retry-save")).toBeNull();
    expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
      REPAIR_NOTICE,
    );
    expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
      "Keep a copy of these saved changes. The originals stay on this device.",
    );

    await act(async () => {
      button.click();
    });
    await screen.findByText(
      "Download started. The originals are still on this device.",
    );
    expect(list).toHaveBeenCalledTimes(1);
    expect((await readDownload(0)).pending_writes).toEqual(ORIGINAL_WRITES);
    expect(downloads[0]).toEqual({
      filename: expect.stringMatching(/^lifeos-saved-changes-.*\.json$/),
      href: "blob:test-local-copy",
    });
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:test-local-copy");

    const freshWrites = [
      ...ORIGINAL_WRITES,
      {
        ...ORIGINAL_WRITES[1],
        seq: 3,
        client_write_id: "test-recovery-newer-write",
      },
    ];
    list.mockResolvedValue(freshWrites);
    await act(async () => {
      button.click();
    });
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(2));
    expect(list).toHaveBeenCalledTimes(2);
    expect((await readDownload(1)).pending_writes).toEqual(freshWrites);
    expect(JSON.stringify(ORIGINAL_WRITES)).toBe(originalSnapshot);
    expect(dequeue).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
      REPAIR_NOTICE,
    );
    expect(document.querySelector("a[download]")).toBeNull();
  });

  it.each([
    ["signed in", {}, null],
    ["signed in, beside a failed save", { kind: "unknown" }, "retry"],
    ["signed out", { signedOut: true }, null],
  ] as const)(
    "offers a copy of work without its task, %s",
    async (_name, options: { kind?: "unknown"; signedOut?: true }, retry) => {
      vi.spyOn(pendingWriteJournal, "listPendingWrites").mockResolvedValue(
        ORIGINAL_WRITES,
      );
      spySyncStatus({
        storage: "available",
        account: "local-only",
        message: null,
        signedOut: options.signedOut,
        pendingLocalChanges: true,
        pendingSaveFailed: true,
        pendingSaveFailureKind: options.kind ?? "unlinked",
        pendingUnlinkedWork: true,
      });
      render(
        <HealthSheet open onClose={vi.fn()} selectedAreaId={AREA} now={NOW} />,
      );
      const button = await screen.findByRole("button", {
        name: "Download a copy",
      });
      expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
        "LifeOS cannot tell which task some saved work belongs to",
      );
      expect(screen.queryAllByTestId("health-sheet-retry-save")).toHaveLength(
        retry ? 1 : 0,
      );
      await act(async () => {
        button.click();
      });
      await screen.findByText(
        "Download started. The originals are still on this device.",
      );
      expect((await readDownload(0)).pending_writes).toEqual(ORIGINAL_WRITES);
    },
  );

  it("offers a copy and a retry for work whose thought another account may have", async () => {
    vi.spyOn(pendingWriteJournal, "listPendingWrites").mockResolvedValue(
      ORIGINAL_WRITES,
    );
    spySyncStatus({
      storage: "available",
      account: "local-only",
      message: null,
      pendingLocalChanges: true,
      pendingSaveFailed: true,
      pendingSaveFailureKind: "unknown",
      pendingUnfoundWork: true,
    });
    render(
      <HealthSheet open onClose={vi.fn()} selectedAreaId={AREA} now={NOW} />,
    );
    const button = await screen.findByRole("button", {
      name: "Download a copy",
    });
    expect(screen.getByTestId("health-sheet-retry-save")).toBeEnabled();
    const work = screen.getByTestId("health-sheet-group-work");
    expect(work).toHaveTextContent(
      "goes with something LifeOS has not found yet",
    );
    // Another account may have it, so nothing here says it never can be sent.
    expect(work).not.toHaveTextContent("cannot tell which task");
    await act(async () => {
      button.click();
    });
    await screen.findByText(
      "Download started. The originals are still on this device.",
    );
    expect((await readDownload(0)).pending_writes).toEqual(ORIGINAL_WRITES);
  });

  it.each(["read", "prepare", "access unavailable storage"])(
    "keeps the concern and reusable recovery action when the copy cannot %s",
    async (failureStage) => {
      const list = vi
        .spyOn(pendingWriteJournal, "listPendingWrites")
        .mockResolvedValue(ORIGINAL_WRITES);
      if (failureStage === "read") {
        list.mockRejectedValue(new Error("Synthetic local read failure"));
      } else if (failureStage === "prepare") {
        createObjectURL.mockImplementation(() => {
          throw new Error("Synthetic download preparation failure");
        });
      } else {
        // Use the real journal API here: without IndexedDB it returns [],
        // which is not evidence that accessible storage contains no work.
        list.mockRestore();
        vi.stubGlobal("indexedDB", undefined);
      }
      const dequeue = vi.spyOn(pendingWriteJournal, "markPendingWriteSynced");
      const retry = renderRecoverySheet();
      const button = await screen.findByRole("button", {
        name: "Download a copy",
      });

      await act(async () => {
        button.click();
      });
      await screen.findByText(
        "The copy could not be prepared. Your saved changes are unchanged.",
      );
      expect(button).not.toBeDisabled();
      expect(button).toHaveTextContent("Download a copy");
      expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
        REPAIR_NOTICE,
      );
      expect(downloads).toEqual([]);
      expect(dequeue).not.toHaveBeenCalled();
      expect(retry).not.toHaveBeenCalled();
      expect(
        screen.queryByText(
          "Download started. The originals are still on this device.",
        ),
      ).toBeNull();
    },
  );

  it("reports an empty fresh journal without starting a download or claiming an account save", async () => {
    const list = vi
      .spyOn(pendingWriteJournal, "listPendingWrites")
      .mockResolvedValue([]);
    const retry = renderRecoverySheet();
    const button = await screen.findByRole("button", {
      name: "Download a copy",
    });

    await act(async () => {
      button.click();
    });
    await screen.findByText("There are no saved changes to copy here.");
    expect(list).toHaveBeenCalledTimes(1);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(downloads).toEqual([]);
    expect(retry).not.toHaveBeenCalled();
    expect(button).not.toBeDisabled();
    expect(screen.getByTestId("health-sheet-group-work")).toHaveTextContent(
      REPAIR_NOTICE,
    );
    expect(
      screen.queryByText(
        "Download started. The originals are still on this device.",
      ),
    ).toBeNull();
  });

  it("prepares one copy while a read is held open, even for two immediate clicks", async () => {
    let releaseRead!: (writes: PendingWrite[]) => void;
    const list = vi
      .spyOn(pendingWriteJournal, "listPendingWrites")
      .mockReturnValue(
        new Promise((resolve) => {
          releaseRead = resolve;
        }),
      );
    renderRecoverySheet();
    const button = await screen.findByRole("button", {
      name: "Download a copy",
    });

    act(() => {
      button.click();
      button.click();
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent("Preparing copy...");

    releaseRead(ORIGINAL_WRITES);
    await screen.findByText(
      "Download started. The originals are still on this device.",
    );
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(button).not.toBeDisabled();
    expect(button).toHaveTextContent("Download a copy");
  });
});

/**
 * The glance's pulse is switched off by a 1400ms timer once a check settles.
 * That timer must not outlive the sheet: a pending one fired after this file's
 * environment was torn down and failed a full `pnpm test` run under load with
 * "window is not defined", even though every test had passed.
 *
 * Only `setTimeout`/`clearTimeout` are faked, so promises stay real and the
 * mocked check still settles. `waitFor` polls on `setTimeout`, which is faked
 * here, so these tests drain microtasks by hand instead.
 */
describe("HealthSheet — the pulse timer never outlives the sheet", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function flushCheck() {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  /**
   * jsdom itself queues zero-delay timers (the `storage` event from seeding
   * sessionStorage, `selectionchange` from the sheet's focus). Run those first
   * — advancing by 0ms cannot reach the 1400ms pulse timer — so the count is
   * only the timers that would still fire later.
   */
  function laterTimerCount() {
    act(() => {
      vi.advanceTimersByTime(0);
    });
    return vi.getTimerCount();
  }

  it("still stops the pulse 1400ms after a check finishes while the sheet is open", async () => {
    renderSheet();
    await flushCheck();
    expect(screen.getByTestId("health-sheet-message")).toHaveTextContent(
      "Checked. A record of this check was saved to your account.",
    );
    expect(screen.getByTestId("health-sheet-glance")).toHaveClass(
      "animate-pulse",
    );

    act(() => {
      vi.advanceTimersByTime(1399);
    });
    expect(screen.getByTestId("health-sheet-glance")).toHaveClass(
      "animate-pulse",
    );

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByTestId("health-sheet-glance")).not.toHaveClass(
      "animate-pulse",
    );
  });

  it("leaves no timer behind when the sheet closes after a check finished", async () => {
    const { unmount } = renderSheet();
    await flushCheck();
    expect(screen.getByTestId("health-sheet-message")).toHaveTextContent(
      "Checked. A record of this check was saved to your account.",
    );
    // Exactly the pulse-off timer is pending while the sheet is open.
    expect(laterTimerCount()).toBe(1);

    unmount();

    expect(laterTimerCount()).toBe(0);
  });

  it("starts no timer when the sheet closes while a check is still running", async () => {
    let finishCheck: (value: unknown) => void = () => {};
    mocks.getHealthDashboard.mockReturnValue(
      new Promise((resolve) => {
        finishCheck = resolve;
      }),
    );
    const { unmount } = renderSheet();
    await flushCheck();
    expect(mocks.getHealthDashboard).toHaveBeenCalledTimes(1);
    expect(laterTimerCount()).toBe(0);

    unmount();
    finishCheck({
      provider: "supabase",
      checkedAt: NOW.toISOString(),
      checks: ALL_HEALTHY,
      persistence: "persisted",
      persistenceMessage: null,
    });
    await flushCheck();

    expect(laterTimerCount()).toBe(0);
  });

  it("keeps one pulse timer, not two, when Check again runs before the last one fired", async () => {
    const { unmount } = renderSheet();
    await flushCheck();
    expect(laterTimerCount()).toBe(1);

    act(() => {
      screen.getByTestId("health-sheet-check-again").click();
    });
    await flushCheck();
    expect(mocks.getHealthDashboard).toHaveBeenCalledTimes(2);
    expect(laterTimerCount()).toBe(1);

    unmount();
    expect(laterTimerCount()).toBe(0);
  });
});
