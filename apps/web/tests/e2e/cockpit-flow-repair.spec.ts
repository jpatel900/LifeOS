import { expect, test, type Page } from "@playwright/test";

// #687: this suite drives the DEMOTED cockpit stage surfaces through routes
// (/capture, /triage, /execute, /today) that are now flag-gated redirect
// shims into the moments home under the shipping config. The cockpit flows it
// covers remain live ONLY under the #590 rollback
// (NEXT_PUBLIC_MOMENTS_HOME=false, set for BOTH the dev server and this
// runner). AGENT-TODO(#687): migrate the still-relevant flow coverage to the
// moments surfaces, then retire this suite with the legacy code.
test.skip(
  process.env.NEXT_PUBLIC_MOMENTS_HOME !== "false",
  "#687: cockpit stage routes redirect to the moments home under the shipping config; run with NEXT_PUBLIC_MOMENTS_HOME=false to exercise the legacy cockpit flows",
);

import { stubParseCaptureRoute } from "./helpers/mockParseCapture";
import { savedOnThisDeviceBanner } from "../../src/lib/statusVocabulary";
import { cockpitCaptureAndSort } from "./helpers/cockpitCaptureSort";

// HIGH-1 (#670): /api/parse-capture requires a verified bearer token and the
// E2E dev server has no Supabase env, so every capture flow in this file runs
// against the deterministic mock-parser stub (task-map lifecycle precedent).
test.beforeEach(async ({ page }) => {
  await stubParseCaptureRoute(page);
});

async function setPlanTime(page: Page, hour: number) {
  const time = await page.evaluate(
    (h) => new Date(2026, 11, 24, h, 15).getTime(),
    hour,
  );
  await page.clock.setFixedTime(time);
}

async function goToStage(page: Page, stage: RegExp) {
  await page
    .getByRole("navigation", { name: "Workflow stages" })
    .getByRole("button", { name: stage })
    .click();
}

// #703: capture is a raw save and no longer produces a draft on its own —
// every caller here wants a draft on the triage stage, which now takes the
// capture -> cross to triage -> Sort journey (shared helper).
async function captureTask(page: Page, title: string) {
  await cockpitCaptureAndSort(page, title);
}

async function carryForwardAndOpenPlan(page: Page, title: string) {
  await page.getByRole("button", { name: "Carry forward" }).click();
  // The decision belongs to the current review. Save and the other cards
  // stay reachable until the person chooses to leave.
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(sessionStorage.getItem("lifeos.phase2.workflow") ?? "{}")
            .reviewLog,
      ),
    )
    .toContain(`Carried forward: ${title}`);
  await expect(page).toHaveURL(/\/review$/);
  await expect(page.getByRole("button", { name: "Save review" })).toBeVisible();
  await goToStage(page, /Plan/);
  await expect(page).toHaveURL(/\/calendar$/);
}

async function planTaskAtEight(page: Page, title: string) {
  await captureTask(page, title);
  await page.getByRole("button", { name: "Do today" }).click();
  await goToStage(page, /Plan/);
  // Anchored: the Google approval bridge also labels buttons with the title.
  await page.getByRole("button", { name: new RegExp(`^${title}`) }).click();
  await page.getByRole("button", { name: /8a\s+Drop here/ }).click();
}

test("capture blocks empty saves", async ({ page }) => {
  await page.goto("/capture");

  // #703: one save control, and its label is "Capture". Looked up by testid
  // because the stage nav also has a "Capture" button.
  await expect(page.getByTestId("capture-page-save")).toBeDisabled();
  await expect(page.getByTestId("capture-page-save-raw")).toHaveCount(0);
});

test("empty plan routes to capture instead of execute", async ({ page }) => {
  await page.goto("/calendar");

  await expect(
    page.getByRole("button", { name: "Start focusing" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Capture a thought" }).click();

  await expect(page).toHaveURL(/\/capture$/);
});

test("all areas pipeline board includes work from every area", async ({
  page,
}) => {
  await captureTask(page, "Main area board repair item");
  // #703: the helper already settled the sort (draft heading visible on the
  // triage stage). Only one sort runs at a time, so settling the first one
  // before starting the second capture is still the contract — it is just
  // enforced inside the helper now rather than here.
  await expect(page).toHaveURL(/\/triage$/, { timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Do today" })).toBeVisible();

  await page.getByRole("button", { name: "Personal" }).click();
  await goToStage(page, /Capture/);
  await captureTask(page, "Personal board repair item");

  await page.getByRole("button", { name: "All areas" }).click();
  // #555: in-app stage navigation is a real router.push now — settle on the
  // /areas URL before asserting the overview content.
  await expect(page).toHaveURL(/\/areas$/);

  await expect(page.getByText("Global scope")).toBeVisible();
  await expect(page.getByText("Main area board repair item")).toBeVisible();
  await expect(page.getByText("Personal board repair item")).toBeVisible();
});

test("started execution remains finishable and can complete into review", async ({
  page,
}) => {
  await planTaskAtEight(page, "Complete execution repair item");

  await page.getByRole("button", { name: "Start focusing" }).click();
  // #555: stage navigation is a real router.push now (async), so wait for the
  // URL to settle before touching execute-stage controls — the plan screen
  // (still rendered mid-transition) matches the task-title locator twice.
  await expect(page).toHaveURL(/\/execute$/, { timeout: 15_000 });
  await page
    .getByRole("button", { name: /Complete execution repair item/ })
    .click();

  await expect(
    page.getByRole("heading", { name: "Complete execution repair item" }),
  ).toBeVisible();
  // #572: ending a session opens the end sheet (outcome/duration/note)
  // before any closed verdict — "Done" is preselected, so Save alone
  // completes this flow.
  await page.getByTestId("cockpit-end-session").click();
  await page.getByTestId("end-session-save").click();

  await expect(page).toHaveURL(/\/review$/);
  await expect(page.getByText("completed")).toBeVisible();
});

test("stuck execution is recoverable from review", async ({ page }) => {
  await planTaskAtEight(page, "Stuck execution repair item");

  await page.getByRole("button", { name: "Start focusing" }).click();
  await expect(page).toHaveURL(/\/execute$/, { timeout: 15_000 });
  await page
    .getByRole("button", { name: /Stuck execution repair item/ })
    .click();
  await page.getByTestId("cockpit-end-session").click();
  await page.getByTestId("end-session-outcome-stuck").click();
  await page.getByTestId("end-session-save").click();

  await expect(page).toHaveURL(/\/review$/);
  await expect(page.getByText("Stuck execution repair item")).toBeVisible();

  await carryForwardAndOpenPlan(page, "Stuck execution repair item");
  await expect(
    page.getByRole("button", { name: /^Stuck execution repair item/ }),
  ).toBeVisible();
});

test("skipped execution is recoverable from review", async ({ page }) => {
  await planTaskAtEight(page, "Skipped execution repair item");

  await page.getByRole("button", { name: "Start focusing" }).click();
  await expect(page).toHaveURL(/\/execute$/, { timeout: 15_000 });
  await page
    .getByRole("button", { name: /Skipped execution repair item/ })
    .click();
  // #572: "skipped" is a first-class outcome (audit P1) — no more instant
  // "Missed" button; it's a choice in the end sheet.
  await page.getByTestId("cockpit-end-session").click();
  await page.getByTestId("end-session-outcome-skipped").click();
  await page.getByTestId("end-session-save").click();

  await expect(page).toHaveURL(/\/review$/);
  await expect(page.getByText("Skipped execution repair item")).toBeVisible();

  await carryForwardAndOpenPlan(page, "Skipped execution repair item");
  await expect(
    page.getByRole("button", { name: /^Skipped execution repair item/ }),
  ).toBeVisible();
});

test("pause, resume, and side capture do not interrupt execution", async ({
  page,
}) => {
  await planTaskAtEight(page, "Pause and side capture repair item");

  await page.getByRole("button", { name: "Start focusing" }).click();
  await expect(page).toHaveURL(/\/execute$/, { timeout: 15_000 });
  await page
    .getByRole("button", { name: /Pause and side capture repair item/ })
    .click();

  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByRole("button", { name: "Resume" })).toBeVisible();
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Pause", exact: true }),
  ).toBeVisible();

  await page
    .getByPlaceholder("Capture without leaving focus.")
    .fill("Side thought during focus");
  await page.getByRole("button", { name: "Save side thought" }).click();

  await expect(page).toHaveURL(/\/execute$/);
  await expect(page.getByText("Side thought saved")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Pause and side capture repair item" }),
  ).toBeVisible();
});

test("all areas has a stable route alias", async ({ page }) => {
  await page.goto("/areas");

  await expect(
    page.getByRole("heading", { name: "All areas overview" }),
  ).toBeVisible();
  await expect(page.getByText("Global scope")).toBeVisible();
});

test("triage supports local edit and reassignment", async ({ page }) => {
  await captureTask(page, "Original triage edit item");

  await page.getByText("Adjust draft").click();
  const adjustPanel = page
    .locator("details")
    .filter({ hasText: "Adjust draft" });
  await adjustPanel.getByLabel("Title").fill("Edited triage item");
  await adjustPanel.getByLabel("First move").fill("Open the edited draft");
  await adjustPanel.getByLabel("Area").selectOption({ label: "Personal" });
  await page.getByRole("button", { name: "Save edits" }).click();

  await expect(
    page.getByText(savedOnThisDeviceBanner("Your draft edit")),
  ).toBeVisible();
  await page.getByRole("button", { name: "Personal" }).click();
  await goToStage(page, /Triage/);

  await expect(
    page.getByRole("heading", { name: "Edited triage item" }),
  ).toBeVisible();
});

test("triage supports local split and merge", async ({ page }) => {
  await captureTask(page, "Split this bundled triage item");

  await page.getByText("Split or merge").click();
  await page.getByPlaceholder("First split task").fill("First split item");
  await page.getByPlaceholder("Second split task").fill("Second split item");
  await page.getByRole("button", { name: "Split draft" }).click();

  await expect(
    page.getByRole("heading", { name: "First split item" }),
  ).toBeVisible();
  await expect(
    page.getByText(savedOnThisDeviceBanner("Your draft split")),
  ).toBeVisible();

  await page.getByRole("button", { name: /Merge next:/ }).click();

  await expect(
    page.getByRole("heading", { name: "First split item; Second split item" }),
  ).toBeVisible();
});

// #580 (one planning model — placement wins): the audit's exact journey.
// Capture → parse auto-creates a proposal → the user places the task
// directly on the hour rail. The placement supersedes the pending proposal
// atomically: ONE scheduled block, ZERO active proposals, and the old
// dual-model "accepting adds another block" warning copy never appears.
test("placing a task supersedes its parse-created proposal — one block, zero active proposals, no warning", async ({
  page,
}) => {
  const title = "Placement wins audit item";
  await captureTask(page, title);
  await page.getByRole("button", { name: "Do today" }).click();
  await goToStage(page, /Plan/);

  // The parse-created proposal is pending in the Proposals panel.
  await expect(
    page.getByRole("button", { name: "Accept local", exact: true }),
  ).toBeVisible();

  // Direct placement at 8am — THE scheduling action.
  await page.getByRole("button", { name: new RegExp(`^${title}`) }).click();
  await page.getByRole("button", { name: /8a\s+Drop here/ }).click();

  // ONE scheduled block on the rail (exactly one slot carries the title).
  await expect(
    page.getByRole("button", { name: new RegExp(`8a\\s+${title}`) }),
  ).toBeVisible();
  await expect(page.getByText("Tap to unplan")).toHaveCount(1);

  // ZERO active proposals: the pending proposal was superseded, so its
  // accept control is gone and the empty-proposals copy shows instead.
  await expect(
    page.getByRole("button", { name: "Accept local", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByText("Select a task, then draft a local proposal."),
  ).toBeVisible();

  // The dual-model warning copy is dead.
  await expect(page.getByText(/already has a scheduled block/i)).toHaveCount(0);
  await expect(page.getByText(/Accepting adds/i)).toHaveCount(0);
});

test("plan exposes local proposal edit, reject, and accept controls", async ({
  page,
}) => {
  // An afternoon retry must skip closed hours and preserve the minutes.
  await page.clock.setFixedTime(
    await page.evaluate(() => new Date(2026, 8, 16, 16, 55).getTime()),
  );
  await captureTask(page, "Proposal parity repair item");
  await page.getByRole("button", { name: "Do today" }).click();
  await goToStage(page, /Plan/);

  await expect(page.getByText("Proposals")).toBeVisible();
  await page.getByRole("button", { name: "Move later" }).first().click();
  await expect(page.getByText("Moved 30 minutes later")).toBeVisible();
  await expect(page.getByText("edited")).toBeVisible();

  await page.getByRole("button", { name: "Reject" }).first().click();
  await expect(
    page.getByText(savedOnThisDeviceBanner("Your rejected proposal")),
  ).toBeVisible();

  await page
    .getByRole("button", { name: "Proposal parity repair item" })
    .click();
  await page.getByRole("button", { name: "Draft block" }).click();
  await expect(page.getByText("Proposal drafted locally")).toBeVisible();
  await expect(page.getByTestId("proposal-duration")).toContainText("4:55p");
  await page.getByRole("button", { name: "Accept local", exact: true }).click();

  await expect(
    page.getByRole("button", { name: "Start focusing" }),
  ).toBeVisible();
});

test("a later title in a second tab survives both tabs reloading", async ({
  page,
  context,
}) => {
  const original = "Draft a practice schedule";
  await captureTask(page, original);
  // Begin with the same tab snapshot, as when duplicating a tab. The two
  // pages have independent session storage and the same device draft store.
  const key = "lifeos.phase2.workflow";
  const initial = await page.evaluate(
    (key) => sessionStorage.getItem(key),
    key,
  );
  expect(initial).toBeTruthy();
  const other = await context.newPage();
  await stubParseCaptureRoute(other);
  await other.addInitScript(
    ([key, snapshot]) => {
      if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, snapshot);
    },
    [key, initial!] as const,
  );
  await other.goto("/triage");
  const title = (p: Page, name: string) =>
    p.getByRole("heading", { name, exact: true });
  await expect(title(other, original)).toBeVisible();

  async function edit(p: Page, value: string) {
    const adjust = p.locator("details").filter({ hasText: "Adjust draft" });
    if (!(await adjust.getByLabel("Title").isVisible())) {
      await adjust.getByText("Adjust draft").click();
    }
    await adjust.getByLabel("Title").fill(value);
    await p.getByRole("button", { name: "Save edits" }).click();
    await expect(title(p, value)).toBeVisible();
  }

  await edit(page, "Outline the schedule");
  await edit(page, "Prepare a draft schedule");
  const last = "Check the updated schedule";
  await edit(other, last);
  await other.reload();
  await expect(title(other, last)).toBeVisible();
  await page.reload();
  await expect(title(page, last)).toBeVisible();
});

test("an evening draft explains when no open hours remain", async ({
  page,
}) => {
  await setPlanTime(page, 14);
  await captureTask(page, "Evening paper folding");
  await page.getByRole("button", { name: "Do today" }).click();
  await goToStage(page, /Plan/);
  await page.getByRole("button", { name: "Reject" }).first().click();
  await setPlanTime(page, 19);
  await page.getByRole("button", { name: "Evening paper folding" }).click();
  await expect(
    page.getByRole("button", { name: "Draft block" }),
  ).toBeDisabled();
  await expect(page.getByText("No open hours left today.")).toBeVisible();
  await expect(page.getByTestId("proposal-duration")).toHaveCount(0);
});

test("expired proposals stay unplaced and explain the refusal", async ({
  page,
}) => {
  await setPlanTime(page, 14);
  await captureTask(page, "Evening paper folding");
  await page.getByRole("button", { name: "Do today" }).click();
  await goToStage(page, /Plan/);
  await expect(page.getByTestId("proposal-duration")).toBeVisible();

  await setPlanTime(page, 19);
  await page.getByRole("button", { name: "Accept local" }).click();
  await expect(
    page.getByText("That time has passed. Pick an open hour instead."),
  ).toBeVisible();
  await expect(page.getByText("Placed on the hour rail")).toHaveCount(0);
  await expect(page.getByTestId("proposal-duration")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Start focusing" }),
  ).toHaveCount(0);
});
