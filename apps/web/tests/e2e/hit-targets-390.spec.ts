import { expect, test } from "@playwright/test";
import { stubParseCaptureRoute } from "./helpers/mockParseCapture";
import { cockpitCaptureAndSort } from "./helpers/cockpitCaptureSort";

// HIGH-1 (#670): /api/parse-capture requires a verified bearer token and the
// E2E dev server has no Supabase env, so every capture flow in this file runs
// against the deterministic mock-parser stub (task-map lifecycle precedent).
test.beforeEach(async ({ page }) => {
  await stubParseCaptureRoute(page);
});

/**
 * #594 — audit-remediation follow-up to #604-#611: verifies the >=44x44 CSS
 * px hit-target contract (docs/UX_FLOWS.md / hitTarget.ts) actually holds at
 * a real 390px viewport, geometrically, for the controls the earlier
 * remediation left at 32-40px (CaptureCore.tsx, OnboardingRitual.tsx).
 *
 * This is the geometric proof the className-level unit tests (CaptureCore
 * .test.tsx, OnboardingRitual.test.tsx "44px hit targets (#594)" describes)
 * cannot give — jsdom never computes layout, so a real Chromium viewport is
 * required to assert `boundingBox().height/width >= 44`. Reachable-by-e2e
 * scope only: the degraded (retry-mock/keep-raw) and conclusion controls in
 * CaptureCore are covered by the unit tests instead, since the mock parser
 * this suite runs against never fails a parse.
 *
 * Also asserts no horizontal overflow is introduced at 390px by any control
 * growing to the 44px floor (the onboarding area row is the tightest fit:
 * color swatch + name input + Remove button, no wrap).
 */

const WORKFLOW_STORAGE_KEY = "lifeos.phase2.workflow";

const ZERO_WORKFLOW_STATE = {
  areas: [],
  captureItems: [],
  taskDrafts: [],
  projectDrafts: [],
  ambiguityAssessments: [],
  timeBlockProposalDrafts: [],
  projects: [],
  tasks: [],
  timeBlockProposals: [],
  calendarBlocks: [],
  executionSessions: [],
  healthChecks: [],
  reviewLog: [],
  wipRefusal: null,
};

async function assertNoHorizontalOverflow(
  page: import("@playwright/test").Page,
) {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    return { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth };
  });
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
}

async function assertAtLeast44(
  page: import("@playwright/test").Page,
  testId: string,
) {
  const box = await page.getByTestId(testId).boundingBox();
  expect(box, `${testId} should be visible with a bounding box`).not.toBeNull();
  expect(box!.height, `${testId} height`).toBeGreaterThanOrEqual(44);
  expect(box!.width, `${testId} width`).toBeGreaterThanOrEqual(44);
}

async function assertButtonAtLeast44(
  page: import("@playwright/test").Page,
  name: string | RegExp,
  options?: { exact?: boolean },
) {
  const box = await page
    .getByRole("button", { name, exact: options?.exact })
    .first()
    .boundingBox();
  expect(
    box,
    `"${name}" button should be visible with a bounding box`,
  ).not.toBeNull();
  expect(box!.height, `"${name}" button height`).toBeGreaterThanOrEqual(44);
  expect(box!.width, `"${name}" button width`).toBeGreaterThanOrEqual(44);
}

test.describe("44px hit-target inventory at 390px (#594) — onboarding", () => {
  // Zero-state seed (mirrors onboarding-ritual.spec.ts): the ritual only
  // ever shows with zero areas AND zero captures.
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(
      ([key, value]) => {
        if (!window.sessionStorage.getItem(key)) {
          window.sessionStorage.setItem(key, value);
        }
      },
      [WORKFLOW_STORAGE_KEY, JSON.stringify(ZERO_WORKFLOW_STATE)] as const,
    );
  });

  test("onboarding step 1 (areas) controls meet the 44px floor with no horizontal overflow", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByTestId("onboarding-step-areas")).toBeVisible();

    await assertAtLeast44(page, "onboarding-area-add");
    await assertAtLeast44(page, "onboarding-areas-skip");
    await assertAtLeast44(page, "onboarding-areas-continue");

    const colorSwatches = page.getByTestId("onboarding-area-color");
    const removeButtons = page.getByTestId("onboarding-area-remove");
    const count = await colorSwatches.count();
    for (let i = 0; i < count; i += 1) {
      const swatchBox = await colorSwatches.nth(i).boundingBox();
      expect(swatchBox!.height).toBeGreaterThanOrEqual(44);
      expect(swatchBox!.width).toBeGreaterThanOrEqual(44);
      const removeBox = await removeButtons.nth(i).boundingBox();
      expect(removeBox!.height).toBeGreaterThanOrEqual(44);
      expect(removeBox!.width).toBeGreaterThanOrEqual(44);
    }

    // The tightest row on the page: swatch + name input + Remove, no wrap.
    await assertNoHorizontalOverflow(page);
  });

  test("onboarding step 2 (day shape) controls meet the 44px floor with no horizontal overflow", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByTestId("onboarding-areas-skip").click();
    await expect(page.getByTestId("onboarding-step-day")).toBeVisible();

    await assertAtLeast44(page, "onboarding-day-start");
    await assertAtLeast44(page, "onboarding-day-end");
    await assertAtLeast44(page, "onboarding-session-25");
    await assertAtLeast44(page, "onboarding-session-45");
    await assertAtLeast44(page, "onboarding-session-60");
    await assertAtLeast44(page, "onboarding-day-skip");
    await assertAtLeast44(page, "onboarding-day-continue");

    await assertNoHorizontalOverflow(page);
  });

  test("onboarding step 3 (capture) idle controls meet the 44px floor with no horizontal overflow", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByTestId("onboarding-areas-skip").click();
    await page.getByTestId("onboarding-day-skip").click();
    await expect(page.getByTestId("onboarding-step-capture")).toBeVisible();

    // Type text so the save control is enabled (it is disabled, not hidden,
    // while empty — the bounding box is unaffected either way).
    await page.getByTestId("onboarding-capture-textarea").fill("Draft note");

    // #703: this step now offers ONE save control ("Capture"); the second
    // save button ("save later") is gone, and the parse it used to trigger
    // moved to the triage Sort action. The 44px floor is asserted on every
    // control the step still has, and the removed one is pinned at zero so
    // the one-button contract cannot silently regress.
    await expect(page.getByTestId("onboarding-capture-save-raw")).toHaveCount(
      0,
    );
    await assertAtLeast44(page, "onboarding-capture-save");
    await assertAtLeast44(page, "onboarding-capture-skip");

    await assertNoHorizontalOverflow(page);
  });
});

test.describe("44px hit-target inventory at 390px (#594) — /capture route", () => {
  // #687: this legacy cockpit surface is only reachable under the #590
  // rollback config (NEXT_PUBLIC_MOMENTS_HOME=false for server AND runner);
  // the route redirects to the moments home otherwise. AGENT-TODO(#687):
  // migrate to the moments surfaces, then retire with the legacy code.
  test.skip(
    process.env.NEXT_PUBLIC_MOMENTS_HOME !== "false",
    "#687: legacy cockpit route redirects under the shipping config",
  );

  // No zero-state seed here: the demo provider's default seeded areas keep
  // CaptureView's textarea enabled (disabledReason only fires with zero
  // areas — that path is exercised by the onboarding describe above, whose
  // own capture step already covers a disabled-then-enabled textarea).
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
  });

  test("the /capture route's CaptureCore idle controls meet the 44px floor with no horizontal overflow", async ({
    page,
  }) => {
    await page.goto("/capture");
    await expect(page.getByTestId("capture-page-core")).toBeVisible();

    await page.getByTestId("capture-page-textarea").fill("Draft note");
    await page.getByTestId("capture-page-return-hook").fill("the standup");

    // #703: one save control here too (see the onboarding step above).
    await expect(page.getByTestId("capture-page-save-raw")).toHaveCount(0);
    await assertAtLeast44(page, "capture-page-return-hook");
    await assertAtLeast44(page, "capture-page-save");

    await assertNoHorizontalOverflow(page);
  });
});

/**
 * One long unbroken word (a pasted link, an email) in the owner's own text
 * must wrap, never widen the page or a sheet. Before the `.moments-home` wrap
 * rule (globals.css) one saved link made Start 621px wide on a 390px phone and
 * pushed Triage's Close button off the screen.
 */
test.describe("long unbroken text on a phone", () => {
  const LINK =
    "https://www.example.com/articles/2026/12/how-to-water-sample-plants-in-the-winter";
  const NOON = Date.parse("2026-09-15T12:00:00Z");
  const at = (minutes: number) =>
    new Date(NOON + minutes * 60_000).toISOString();

  test.use({ timezoneId: "UTC" });

  function buildLongTitleState(areaName = "Main Job") {
    const owner = { user_id: "e2e-user", area_id: "e2e-area" };
    const task = (id: string, status: string, extra = {}) => ({
      ...owner,
      id,
      title: LINK,
      description: null,
      status,
      project_id: null,
      source_capture_item_id: null,
      priority_score: null,
      priority_confidence: null,
      task_type: null,
      energy_type: null,
      estimated_minutes_low: 25,
      estimated_minutes_high: 60,
      due_at: null,
      definition_of_done: null,
      first_tiny_step: "Open the page",
      created_at: at(-7200),
      updated_at: at(-60),
      ...extra,
    });
    const block = (
      task_id: string,
      start: number,
      end: number,
      status: string,
    ) => ({
      ...owner,
      id: `block-${task_id}`,
      task_id,
      proposal_id: null,
      google_event_id: null,
      start_at: at(start),
      end_at: at(end),
      status,
      created_at: at(-300),
      updated_at: at(-300),
    });
    return {
      ...ZERO_WORKFLOW_STATE,
      areas: [
        {
          id: owner.area_id,
          user_id: owner.user_id,
          name: areaName,
          color: "#2563eb",
          created_at: at(-7200),
        },
      ],
      captureItems: [
        {
          ...owner,
          id: "raw-thought",
          raw_text: LINK,
          capture_mode: "text",
          inferred_area_confidence: null,
          status: "new",
          created_at: at(-60),
        },
      ],
      tasks: [
        task("now", "scheduled"),
        task("missed", "active"),
        task("later", "backlog"),
        task("finished", "done"),
        task("waiting", "active", {
          waiting_on_person_id: "11111111-1111-4111-8111-111111111111",
          waiting_on_since: at(-7200),
        }),
      ],
      calendarBlocks: [
        block("now", -5, 55, "scheduled"),
        block("missed", -180, -135, "missed"),
        block("finished", -240, -200, "completed"),
      ],
    };
  }

  /** Page and open sheet fit `width`, and every copy of the link is whole. */
  async function assertLinkFits(
    page: import("@playwright/test").Page,
    width: number,
    screen: string,
  ) {
    await page.setViewportSize({ width, height: 844 });
    const result = await page.evaluate((link) => {
      const sheet = document.querySelector(
        '[data-testid="moment-sheet-dialog"]',
      );
      const walker = document.createTreeWalker(
        document.querySelector("main")!,
        NodeFilter.SHOW_TEXT,
      );
      const cutOff: string[] = [];
      let copies = 0;
      while (walker.nextNode()) {
        const parent = walker.currentNode.parentElement!;
        if (!walker.currentNode.textContent!.includes(link)) continue;
        if (parent.getClientRects().length === 0) continue;
        copies += 1;
        const range = document.createRange();
        range.selectNodeContents(walker.currentNode);
        const textRight = range.getBoundingClientRect().right;
        // A clipped box keeps the page narrow while hiding the text, so the
        // page width alone would pass on a cut-off title.
        for (
          let box: HTMLElement | null = parent;
          box;
          box = box.parentElement
        ) {
          if (textRight > box.getBoundingClientRect().right + 1) {
            cutOff.push(box.dataset.testid ?? box.className);
            break;
          }
        }
      }
      return {
        copies,
        cutOff,
        sideways:
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
        sheetOverflow: sheet ? sheet.scrollWidth - sheet.clientWidth : 0,
      };
    }, LINK);
    const label = `${screen} at ${width}px`;
    expect(result.copies, `${label}: link shown`).toBeGreaterThan(0);
    expect(result.cutOff, `${label}: link cut off`).toEqual([]);
    expect(result.sideways, `${label}: page scrolls sideways`).toBe(0);
    expect(result.sheetOverflow, `${label}: sheet overflow`).toBe(0);
  }

  /** Fills the tab's saved state before every load, at a fixed noon. */
  async function seedState(
    page: import("@playwright/test").Page,
    state: object,
  ) {
    await page.clock.install({ time: NOON });
    await page.addInitScript(
      ([key, value]) => window.sessionStorage.setItem(key, value),
      [WORKFLOW_STORAGE_KEY, JSON.stringify(state)] as const,
    );
  }

  async function assertScreenHolds(
    page: import("@playwright/test").Page,
    screen: string,
    testId: string,
  ) {
    // The screen is painted before the saved state arrives: wait for the link.
    await expect(
      page
        .getByTestId(testId)
        .getByText(LINK)
        .filter({ visible: true })
        .first(),
    ).toBeVisible();
    for (const width of [320, 390]) {
      await assertLinkFits(page, width, screen);
    }
  }

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
  });

  test("a saved link wraps in the Start card that asks for a decision", async ({
    page,
  }) => {
    await seedState(page, {
      ...buildLongTitleState(),
      tasks: [],
      calendarBlocks: [],
    });
    await page.goto("/?moment=start");
    await assertScreenHolds(page, "start", "start-pending-triage-card");
  });

  test("a link as a task title wraps on every main screen", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await seedState(page, buildLongTitleState());
    for (const [url, testId] of [
      ["/?moment=start&sheet=triage", "triage-sheet-captures"],
      ["/?moment=start&sheet=plan", "plan-sheet"],
      ["/?moment=start&sheet=review", "review-sheet"],
      ["/?moment=start&sheet=everything", "everything-groups"],
      ["/?moment=close", "close-moment-carry-forward-list"],
      ["/?moment=start", "first-move-card"],
    ] as const) {
      await page.goto(url);
      await assertScreenHolds(page, url, testId);
    }

    await page.getByTestId("first-move-start").click();
    await assertScreenHolds(page, "flow", "current-block-hero");
  });

  test("a logged win keeps its title readable beside a long area name at 320px", async ({
    page,
  }) => {
    await seedState(
      page,
      buildLongTitleState("Extraordinarilylongunbrokenareanamewithnospaces"),
    );
    await page.goto("/?moment=close");
    await page.getByTestId("close-moment-win-confirm-finished").click();
    const win = page.getByTestId("close-moment-wins-confirmed").getByText(LINK);
    await expect(win).toBeVisible();

    await assertLinkFits(page, 320, "close with a long area name");
    // The area label may not squeeze the title into a one-letter column.
    expect((await win.boundingBox())!.width).toBeGreaterThan(80);
    // A phone on its side and a tablet: the wide layout wraps too.
    await assertLinkFits(page, 768, "close with a long area name");
  });

  for (const width of [390, 320]) {
    test(`capture keeps its picker, button and confirmation whole at ${width}px`, async ({
      page,
    }) => {
      const area = "Extraordinarilylongunbrokenareanamewithnospaces";
      await page.setViewportSize({ width, height: 844 });
      await seedState(page, buildLongTitleState(area));
      await page.goto("/?moment=start");
      await expect(page.getByTestId("side-rail").getByText(area)).toBeVisible();
      await page.getByTestId("bottom-navigator-capture").click();

      const picker = page.getByLabel("Save to area (optional)");
      await expect(picker.locator("option", { hasText: area })).toHaveCount(1);
      const save = page.getByTestId("capture-overlay-save");
      for (const control of [picker, save]) {
        const box = (await control.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
      }

      await page.getByTestId("capture-overlay-textarea").fill("Buy milk");
      await save.click();
      const action = page.getByTestId("today-moments-toast-undo");
      await expect(action).toHaveText("Open triage");
      // One line of text: a squeezed button used to split "triage".
      const lines = await action.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return new Set(
          Array.from(range.getClientRects(), (rect) => Math.round(rect.top)),
        ).size;
      });
      expect(lines).toBe(1);
      // The message beside it has room: the pill is not held to half a screen.
      const pill = (await page
        .getByTestId("today-moments-toast")
        .locator("> div")
        .boundingBox())!;
      expect(pill.width).toBeGreaterThan(width / 2);
      expect(pill.x).toBeGreaterThanOrEqual(0);
      expect(pill.x + pill.width).toBeLessThanOrEqual(width);
      // The pill takes taps, so it must not lie over the bottom tabs.
      const tabs = (await page.getByTestId("bottom-navigator").boundingBox())!;
      expect(pill.y + pill.height).toBeLessThanOrEqual(tabs.y);
    });
  }
});

/**
 * #615 — bounded follow-on to #594: verifies the same >=44x44 CSS px
 * hit-target contract at 390px for the legacy cockpit stage screens
 * (PlanView.tsx, ReviewView.tsx). Reachable-by-e2e scope only: PlanView's
 * launch-step prompt (missing first_tiny_step), backlog "Move to today",
 * and sourced-recalibration Use/Keep buttons, StatusBanners' parse-retry
 * and WIP-refusal controls, ReviewView's Defer/Drop/policy-proposal
 * buttons, and TriageView's "Not this person" control are all unreachable
 * through the demo-mode mock parser/WIP-limit/override-threshold in a
 * single run — those get className-level unit-test coverage instead (see
 * PlanView.test.tsx, StatusBanners.test.tsx, TriageView.test.tsx, and the
 * "#615" describes in learningLoopSurfaces.test.tsx).
 */

async function goToStage(page: import("@playwright/test").Page, stage: RegExp) {
  await page
    .getByRole("navigation", { name: "Workflow stages" })
    .getByRole("button", { name: stage })
    .click();
}

// #703: one Capture button, no parse at the front door — the draft these
// #615 describes need comes from the triage Sort action instead.
async function captureTask(
  page: import("@playwright/test").Page,
  title: string,
) {
  await cockpitCaptureAndSort(page, title);
}

test.describe("44px hit-target inventory at 390px (#615) — Plan stage", () => {
  // #687: this legacy cockpit surface is only reachable under the #590
  // rollback config (NEXT_PUBLIC_MOMENTS_HOME=false for server AND runner);
  // the route redirects to the moments home otherwise. AGENT-TODO(#687):
  // migrate to the moments surfaces, then retire with the legacy code.
  test.skip(
    process.env.NEXT_PUBLIC_MOMENTS_HOME !== "false",
    "#687: legacy cockpit route redirects under the shipping config",
  );

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
  });

  test("Plan stage's proposal controls meet the 44px floor with no horizontal overflow", async ({
    page,
  }) => {
    const title = "Plan 44px repair item";
    await captureTask(page, title);
    await page.getByRole("button", { name: "Do today" }).click();
    await goToStage(page, /Plan/);

    // The parse-created proposal is pending — Accept local/Move
    // later/Reject are all live on it without any further action.
    await assertButtonAtLeast44(page, "Accept local", { exact: true });
    await assertButtonAtLeast44(page, "Move later");
    await assertButtonAtLeast44(page, "Reject");

    // Selecting the task enables Draft block.
    await page.getByRole("button", { name: new RegExp(`^${title}`) }).click();
    await assertButtonAtLeast44(page, "Draft block");

    await assertNoHorizontalOverflow(page);
  });
});

test.describe("44px hit-target inventory at 390px (#615) — Review stage", () => {
  // #687: this legacy cockpit surface is only reachable under the #590
  // rollback config (NEXT_PUBLIC_MOMENTS_HOME=false for server AND runner);
  // the route redirects to the moments home otherwise. AGENT-TODO(#687):
  // migrate to the moments surfaces, then retire with the legacy code.
  test.skip(
    process.env.NEXT_PUBLIC_MOMENTS_HOME !== "false",
    "#687: legacy cockpit route redirects under the shipping config",
  );

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
  });

  test("Review stage's recovery-queue Carry forward control meets the 44px floor with no horizontal overflow", async ({
    page,
  }) => {
    const title = "Review 44px repair item";
    await captureTask(page, title);
    await page.getByRole("button", { name: "Do today" }).click();
    await goToStage(page, /Plan/);
    await page.getByRole("button", { name: new RegExp(`^${title}`) }).click();
    // #580: below `sm:` empty hour rows collapse behind a disclosure — reveal
    // them before placing at 8am.
    await page.getByTestId("show-empty-hours-toggle").click();
    await page.getByRole("button", { name: /8a\s+Drop here/ }).click();
    await page.getByRole("button", { name: "Start focusing" }).click();
    await expect(page).toHaveURL(/\/execute$/, { timeout: 15_000 });
    await page.getByRole("button", { name: new RegExp(title) }).click();
    await page.getByTestId("cockpit-end-session").click();
    await page.getByTestId("end-session-outcome-stuck").click();
    await page.getByTestId("end-session-save").click();
    await expect(page).toHaveURL(/\/review$/, { timeout: 15_000 });

    await assertButtonAtLeast44(page, "Carry forward");

    await assertNoHorizontalOverflow(page);
  });
});
