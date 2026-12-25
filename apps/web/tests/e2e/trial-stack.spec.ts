import { expect, test, type Page } from "@playwright/test";
import { stubParseCaptureRoute } from "./helpers/mockParseCapture";
import { pinMomentPreference } from "./helpers/momentPreference";
import { seedNoSampleWorkflowState } from "./helpers/pinnedSurfaces";

test.use({ timezoneId: "UTC", serviceWorkers: "block" });

test.beforeEach(async ({ page, context, baseURL }) => {
  if (!baseURL || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(baseURL)) {
    throw new Error("The trial walk requires the local demo server.");
  }
  // The page's mock parser takes precedence over this context route. No
  // other API call (including a calendar write) should leave the browser.
  await stubParseCaptureRoute(page);
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === baseURL && !url.pathname.startsWith("/api/")) {
      return route.continue();
    }
    await route.abort();
    expect.soft(url.origin, "Unexpected external request").toBe(baseURL);
    expect
      .soft(url.pathname, "Unexpected demo API call")
      .not.toMatch(/^\/api\//);
  });
  await context.routeWebSocket(
    (url) => url.host !== new URL(baseURL).host,
    (socket) => socket.close(),
  );
  // Both helpers only fill an empty slot. The same tab owns every reload.
  await seedNoSampleWorkflowState(page);
  await pinMomentPreference(page, "start");
  await page.clock.setFixedTime(new Date("2026-09-15T08:00:00Z"));
  await page.goto("/");
  await expect(page.getByTestId("demo-mode-banner")).toBeVisible();
  await expect(page.getByTestId("today-moments-date")).toHaveText(
    "Tuesday 15 September",
  );
  await expect(page.getByTestId("start-moment")).toBeVisible();
});

async function closeSheet(page: Page) {
  await page.getByTestId("moment-sheet-close").click();
  await expect(page.getByTestId("moment-sheet")).toHaveCount(0);
}

async function doToday(page: Page, title: string) {
  await page.getByTestId("capture-affordance").click();
  await page.getByTestId("capture-overlay-textarea").fill(title);
  await page.getByTestId("capture-overlay-save").click();
  await expect(page.getByTestId("capture-overlay")).toHaveCount(0, {
    timeout: 20_000,
  });
  await page.getByTestId("pipeline-overview-stage-triage").click();
  await expect(page.getByTestId("triage-sheet-captures")).toContainText(title);
  await expect(page.getByTestId("triage-sheet-list")).toHaveCount(0);
  await page.getByTestId(/^triage-sheet-sort-/).click();
  const drafts = page.getByTestId("triage-sheet-list");
  await expect(drafts).toContainText(title);
  await drafts.getByRole("button", { name: "Do today", exact: true }).click();
  await expect(page.getByTestId("triage-sheet-empty")).toBeVisible();
  await closeSheet(page);
}

async function place(page: Page, title: string, hour: number) {
  await page
    .getByTestId(/^plan-sheet-task-/)
    .filter({ hasText: title })
    .click();
  await expect(page.getByTestId("plan-sheet-placing")).toContainText(title);
  const slot = page.getByTestId(`plan-sheet-hour-${hour}`);
  await expect(slot).toContainText("Tap to put it here");
  await slot.click();
  await expect(slot).toContainText(title);
}

function suggestion(page: Page) {
  return page.getByTestId("first-move-card").getByRole("heading");
}

async function runSession(
  page: Page,
  title: string,
  outcome: "completed" | "skipped",
) {
  await expect(suggestion(page)).toHaveText(title);
  await page.getByTestId("first-move-start").click();
  await expect(page.getByTestId("first-tiny-step-value")).toContainText(title);
  await page.getByTestId("current-block-hero-done").click();
  await expect(page.getByTestId("end-session-sheet")).toContainText(title);
  await page.getByTestId(`end-session-outcome-${outcome}`).click();
  await page
    .getByTestId("end-session-minutes")
    .fill(outcome === "completed" ? "15" : "0");
  await page.getByTestId("end-session-note").fill(title);
  await page.getByTestId("end-session-save").click();
  await expect(page.getByTestId("end-session-sheet")).toHaveCount(0);
  await expect(page.getByTestId("flow-moment-empty")).toBeVisible();
  await page.getByTestId("moment-switcher-start").click();
  await expect(page.getByTestId("start-moment")).toBeVisible();
}

test("a skipped morning task returns for its new afternoon hour", async ({
  page,
}) => {
  const title = "Check the sample timetable";
  await doToday(page, title);
  await page.getByTestId("pipeline-overview-stage-plan").click();
  await place(page, title, 10);
  await closeSheet(page);
  await page.clock.setFixedTime(new Date("2026-09-15T10:00:00Z"));
  await page.reload();
  await runSession(page, title, "skipped");
  await expect(suggestion(page).filter({ hasText: title })).toHaveCount(0);
  await page.getByTestId("pipeline-overview-stage-plan").click();
  await place(page, title, 15);
  await closeSheet(page);
  await page.clock.setFixedTime(new Date("2026-09-15T15:00:00Z"));
  await page.reload();
  await expect(suggestion(page)).toHaveText(title);
  await expect(page.getByTestId("first-move-start")).toBeEnabled();
  const rows = page.getByTestId("schedule-block").filter({ hasText: title });
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAttribute("data-state", "past");
  await expect(rows.last()).toHaveAttribute("data-state", "now");
});

test("three tasks together: start late, finish, skip, put off and return next morning", async ({
  page,
}) => {
  const finish = "Outline the sample guide";
  const skip = "Check the example links";
  const defer = "Review the practice chart";

  await test.step("Capture and sort three tasks, choose Do today and place all three", async () => {
    for (const title of [finish, skip, defer]) await doToday(page, title);
    await page.getByTestId("pipeline-overview-stage-plan").click();
    await expect(page.getByTestId(/^plan-sheet-task-/)).toHaveCount(3);
    await place(page, finish, 9);
    await place(page, skip, 10);
    await place(page, defer, 11);
    await expect(page.getByTestId("plan-sheet-to-place-empty")).toBeVisible();
    await closeSheet(page);
    await expect(page.getByTestId("schedule-block")).toHaveCount(3);
  });

  await test.step("Return after all three hours ended, finish the first and skip the second", async () => {
    await page.clock.setFixedTime(new Date("2026-09-15T12:15:00Z"));
    await page.reload();
    const rows = page.getByTestId("schedule-block");
    for (const title of [finish, skip, defer]) {
      await expect(rows.filter({ hasText: title })).toHaveAttribute(
        "data-state",
        "past",
      );
    }
    await expect(page.getByTestId("first-move-card")).toContainText(
      "Scheduled earlier today",
    );
    await runSession(page, finish, "completed");
    await expect(rows.filter({ hasText: finish })).toHaveAttribute(
      "data-state",
      "done",
    );
    await runSession(page, skip, "skipped");
    await expect(suggestion(page)).toHaveText(defer);
  });

  await test.step("Check each outcome in Review and put off the unstarted task", async () => {
    await page.getByTestId("pipeline-overview-stage-review").click();
    const sessions = page
      .getByTestId("review-sheet-sessions")
      .getByRole("listitem");
    await expect(sessions).toHaveCount(2);
    await expect(sessions.filter({ hasText: finish })).toContainText(
      "completed",
    );
    await expect(sessions.filter({ hasText: skip })).toContainText("skipped");
    const decisions = page.getByTestId(/^review-sheet-decision-/);
    await expect(decisions).toHaveCount(2);
    await expect(decisions.filter({ hasText: skip })).toBeVisible();
    const remaining = decisions.filter({ hasText: defer });
    await remaining
      .getByRole("button", { name: "Put off", exact: true })
      .click();
    await expect(remaining).toContainText("put off for later");
    await closeSheet(page);
    await expect(page.getByTestId("schedule-block")).toHaveCount(2);
    await expect(page.getByTestId("schedule-list")).not.toContainText(defer);
  });

  await test.step("Only the skipped task needs placing tomorrow, and it can take a fresh hour", async () => {
    await page.clock.setFixedTime(new Date("2026-09-16T08:00:00Z"));
    await page.reload();
    await expect(page.getByTestId("today-moments-date")).toHaveText(
      "Wednesday 16 September",
    );
    await expect(suggestion(page)).toHaveText(skip);
    await expect(page.getByTestId("schedule-list-empty")).toBeVisible();
    await page.getByTestId("pipeline-overview-stage-plan").click();
    await expect(page.getByTestId(/^plan-sheet-task-/)).toHaveCount(1);
    await expect(page.getByTestId("plan-sheet-backlog")).toContainText(defer);
    await expect(page.getByTestId("plan-sheet-backlog")).not.toContainText(
      finish,
    );
    await place(page, skip, 9);
    await closeSheet(page);
    await expect(page.getByTestId("schedule-block")).toHaveCount(1);
    await expect(page.getByTestId("schedule-block")).toContainText(skip);
  });
});

test("Not this shows the other task and finishing it restores the first without a reload", async ({
  page,
}) => {
  const first = "Label the example diagram";
  const other = "Sort the sample cards";
  await doToday(page, first);
  // Give the oldest-task ordering a definite winner even on a frozen clock.
  await page.clock.setFixedTime(new Date("2026-09-15T08:01:00Z"));
  await doToday(page, other);
  await expect(suggestion(page)).toHaveText(first);
  await expect(page.getByTestId("focus-list")).toContainText(other);
  await page.getByRole("button", { name: /^Not this/ }).click();
  await expect(suggestion(page)).toHaveText(other);
  await page.getByRole("button", { name: /^Not this/ }).click();
  await expect(suggestion(page)).toHaveText(first);
  await page.getByRole("button", { name: /^Not this/ }).click();
  await runSession(page, other, "completed");
  await expect(suggestion(page)).toHaveText(first);
  await expect(page.getByTestId("first-move-start")).toBeEnabled();
  await expect(page.getByTestId("focus-list")).toHaveCount(0);
  await page.getByTestId("pipeline-overview-stage-review").click();
  await expect(page.getByTestId(/^review-sheet-decision-/)).toContainText(
    first,
  );
  const saved = page.getByTestId("review-sheet-sessions").getByRole("listitem");
  await expect(saved).toContainText(other);
  await expect(saved).toContainText("completed");
});
