import { expect, test, type Page } from "@playwright/test";
import { morningTimeZone } from "./helpers/planClock";
import { stubParseCaptureRoute } from "./helpers/mockParseCapture";
import { pinMomentPreference } from "./helpers/momentPreference";
import {
  SEEDED_USERS,
  SIGNED_IN_TAG,
  accountClient,
  expectOnlyKnownAccountFailures,
  gotoWithAccountSync,
  localDay,
  purgeOwnRows,
  reloadWithAccountSync,
  requireSupabaseEnv,
  signIn,
  watchAccountFailures,
  type AccountClient,
  type AccountFailureWatch,
  type SeededUser,
  type SupabaseEnv,
} from "./helpers/signedInAccount";

/**
 * Final UX Loop C2-S3 (#687) — the ported Review surface, at the signed-in
 * tier.
 *
 * The C2-S1 capability inventory verified all four `/review` writes against
 * real PostgREST calls. This file proves the SAME claims about the ported
 * surface on the moments home, read back out of Postgres with the browser's
 * own JWT — so "ported" means the capability survived, not that a button with
 * a similar name exists.
 *
 * Three things are pinned here that the legacy screen could not offer:
 *
 *  - **FINDING 6 by construction** — every decision is taken WITHOUT leaving
 *    the surface, and the assertion after each one says so.
 *  - **C2 Target Card 2** — `?sheet=review` is URL-visible, and refresh, Back
 *    and Forward agree with each other and with the screen.
 *  - **the sections the inventory could not drive** — aging waiting-on, open
 *    commitments and policy proposals, with the data that makes each render.
 *
 * ## Where the seeding line is drawn
 *
 * Every WRITE this surface performs is driven through the UI and read back
 * from the account. The only rows written out of band are ones with **no UI
 * writer at all** — the S3 `waiting_on_*` / `is_commitment` columns, which
 * exist to be read by this surface and are set elsewhere. Policy proposals are
 * NOT seeded: they are earned by rejecting three drafts through the Plan
 * sheet, which is the app's own `override_records` path.
 *
 * Deliberately NOT touched: `/health`. Its liveness probe calls four RPCs with
 * a dummy id and EXPECTS 400s (`lib/data/health.ts`), which
 * `expectOnlyKnownAccountFailures` does not tolerate. Widening that tolerance
 * to reach a screen this slice does not port would weaken the guard for
 * everyone (C2-S1 FINDING 7).
 */

let env: SupabaseEnv;

test.beforeAll(() => {
  env = requireSupabaseEnv();
});

const watches: AccountFailureWatch[] = [];

function watchPage(page: Page): void {
  watches.push(watchAccountFailures(page));
}

test.afterEach(() => {
  const seen = [...watches];
  watches.length = 0;
  expectOnlyKnownAccountFailures(seen);
});

/**
 * The failure watcher is armed AFTER sign-in, deliberately — see
 * `plan-port-truth.spec.ts` for the full reasoning (a client-side
 * `router.push("/")` lands on the home before the provider has a session, and
 * a 401 for a caller with no session is the grant working).
 */
async function openSignedInToday(
  page: Page,
  user: SeededUser,
): Promise<AccountClient> {
  await stubParseCaptureRoute(page);
  await pinMomentPreference(page, "start");
  await signIn(page, user);
  watchPage(page);

  const account = await accountClient(page, user, env);
  await purgeOwnRows(account);
  // Not in the shared PURGE_ORDER (no other spec writes them); purged here so
  // a second local run against the same stack starts from no policy history.
  await account.purge("suggestion_records");
  await account.purge("override_records");

  await gotoWithAccountSync(page, "/");
  await expect(page.getByTestId("today-moments")).toBeVisible({
    timeout: 30_000,
  });
  return account;
}

/** Capture -> sort -> "Do today": the only route to a do-today task here. */
async function seedDoTodayTask(page: Page, text: string): Promise<void> {
  await page.getByTestId("capture-affordance").click();
  await page.getByTestId("capture-overlay-textarea").fill(text);
  await page.getByTestId("capture-overlay-save").click();
  await expect(page.getByTestId("capture-overlay")).toHaveCount(0, {
    timeout: 20_000,
  });

  await page.getByTestId("pipeline-overview-stage-triage").click();
  await expect(page.getByTestId("triage-sheet-captures")).toContainText(text, {
    timeout: 20_000,
  });
  await page
    .getByTestId(/^triage-sheet-sort-/)
    .first()
    .click();
  await expect(page.getByTestId("triage-sheet-list")).toBeVisible({
    timeout: 30_000,
  });
  await page
    .getByTestId(/^triage-sheet-today-/)
    .first()
    .click();
  await expect(page.getByTestId("triage-sheet-empty")).toBeVisible({
    timeout: 30_000,
  });
  await page.getByTestId("moment-sheet-close").click();
  await expect(page.getByTestId("moment-sheet")).toHaveCount(0);
}

async function openReviewSheet(page: Page): Promise<void> {
  await page.getByTestId("pipeline-overview-stage-review").click();
  await expect(page.getByTestId("review-sheet")).toBeVisible({
    timeout: 20_000,
  });
}

interface TaskRow {
  id: string;
  title: string;
  status: string;
}

async function taskStatuses(
  account: AccountClient,
): Promise<Record<string, string>> {
  const rows = await account.rows<TaskRow>("tasks?select=id,title,status");
  return Object.fromEntries(rows.map((row) => [row.title, row.status]));
}

/**
 * The seeded tasks' ids by title, once the ACCOUNT holds every one of them.
 *
 * `seedDoTodayTask` returns when the triage sheet reports itself empty — that
 * is React state, not the account. Reading `tasks` once at that instant is a
 * read-your-write race, and it lost: measured on this branch, both rows were
 * in Postgres (`select title from tasks` returned two) while the single
 * PostgREST read taken right after the second seed saw only the first. Every
 * control addressed from that map then resolved to `review-sheet-*-undefined`
 * and the test failed somewhere else entirely.
 *
 * Polling until all expected titles are present is the same account-sync gate
 * `gotoWithAccountSync` applies to navigation, and it strengthens the claim:
 * the seed is not merely on screen, it is in the account.
 */
async function taskIdsByTitle(
  account: AccountClient,
  titles: string[],
): Promise<Record<string, string>> {
  let ids: Record<string, string> = {};
  await expect
    .poll(
      async () => {
        ids = Object.fromEntries(
          (await account.rows<TaskRow>("tasks?select=id,title")).map((row) => [
            row.title,
            row.id,
          ]),
        );
        return titles.filter((title) => ids[title]).length;
      },
      { timeout: 30_000 },
    )
    .toBe(titles.length);
  return ids;
}

/**
 * The headline's number and the decision list's own length, read from the
 * SAME `review-sheet` root in one DOM snapshot (#967-adjacent CI repair,
 * PR993 signed-in job 103729134599, `review-port-truth.spec.ts:259`).
 *
 * `ReviewSheet.tsx` derives both from the identical `needsDecision`/
 * `needsDecisionCount` in one render — there is no code path where they
 * genuinely disagree. The CI failure (`headlineCount` read 2 right after a
 * separate, already-settled `toHaveCount(1)` on the list) was two Playwright
 * calls landing on two different commits during the surface's own
 * fire-and-forget transition readbacks, not a real inconsistent render. A
 * single `evaluate()` call reads both numbers from one commit, so wrapping
 * it in `expect.poll` retries the WHOLE pair together until they agree,
 * instead of trusting two separately-timed reads to land on the same one.
 */
async function reviewSheetCounts(
  page: Page,
): Promise<{ headline: number | null; cards: number }> {
  return page.getByTestId("review-sheet").evaluate((root) => {
    const headlineText =
      root.querySelector('[data-testid="review-sheet-headline"]')
        ?.textContent ?? "";
    const match = headlineText.match(/\d+/);
    return {
      headline: match ? Number(match[0]) : null,
      cards: root.querySelectorAll('[data-testid^="review-sheet-decision-"]')
        .length,
    };
  });
}

test.describe("C2-S3 — the ported Review surface, signed in", () => {
  test(`${SIGNED_IN_TAG} put off -> carry forward -> drop -> close the day, each one landing in the account and none of them ending the review`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const account = await openSignedInToday(page, SEEDED_USERS.a);
    const A = "Ported review: the one to put off";
    const B = "Ported review: the one to drop";
    await seedDoTodayTask(page, A);
    await seedDoTodayTask(page, B);

    // Every control below is addressed by its OWN task id, never by list
    // position: the list re-orders as decisions land (do-today items come
    // before put-off ones), so `.first()` would silently drift onto the wrong
    // card and the assertion after it would be about a task nobody clicked.
    const ids = await taskIdsByTitle(account, [A, B]);

    await openReviewSheet(page);

    // FINDING 5: the number the headline prints IS the length of the list it
    // heads. Read together, from one commit — see `reviewSheetCounts`.
    await expect
      .poll(async () => reviewSheetCounts(page), { timeout: 20_000 })
      .toEqual({ headline: 2, cards: 2 });
    await expect(page.getByTestId("review-sheet-headline")).not.toContainText(
      "carry over",
    );

    // PUT OFF (the legacy "Defer").
    await page.getByTestId(`review-sheet-defer-${ids[A]}`).click();
    await expect
      .poll(async () => (await taskStatuses(account))[A], { timeout: 30_000 })
      .toBe("backlog");

    // FINDING 6, asserted after every single decision: the review is still
    // here, the other item is still decidable, and the day can still be closed.
    await expect(page.getByTestId("review-sheet")).toBeVisible();
    await expect(page.getByTestId("review-sheet-close-day")).toBeVisible();
    await expect(page.getByTestId(/^review-sheet-decision-/)).toHaveCount(2);

    // CARRY FORWARD — the same task, now listed as put off, comes back.
    await page.getByTestId(`review-sheet-carry-forward-${ids[A]}`).click();
    await expect
      .poll(async () => (await taskStatuses(account))[A], { timeout: 30_000 })
      .toBe("active");
    await expect(page.getByTestId("review-sheet")).toBeVisible();
    await expect(page.getByTestId("review-sheet-close-day")).toBeVisible();

    // DROP.
    await page.getByTestId(`review-sheet-drop-${ids[B]}`).click();
    await expect
      .poll(async () => (await taskStatuses(account))[B], { timeout: 30_000 })
      .toBe("dropped");
    await expect(page.getByTestId("review-sheet")).toBeVisible();

    // The count follows its list down — read together, from one commit.
    await expect
      .poll(async () => reviewSheetCounts(page), { timeout: 20_000 })
      .toEqual({ headline: 1, cards: 1 });

    // CLOSE THE DAY — C1's single path, reached from this surface.
    const day = await localDay(page);
    expect(
      await account.rows("review_entries?select=id&review_type=eq.daily"),
    ).toEqual([]);

    await page.getByTestId("review-sheet-close-day").click();

    await expect
      .poll(
        async () =>
          (
            await account.rows<{ review_type: string; period_start: string }>(
              "review_entries?select=review_type,period_start",
            )
          ).map((row) => `${row.review_type}:${row.period_start}`),
        { timeout: 30_000 },
      )
      .toEqual([`daily:${day}`]);

    // C1 audit P0#4: the action is spent and replaced by the verdict, on this
    // surface too — not merely disabled.
    await expect(page.getByTestId("review-sheet-verdict")).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByTestId("review-sheet-close-day")).toHaveCount(0);
  });

  test(`${SIGNED_IN_TAG} C2 Target Card 2: the Review surface is in the URL, and refresh, Back and Forward all agree`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await openSignedInToday(page, SEEDED_USERS.a);

    await openReviewSheet(page);
    expect(new URL(page.url()).searchParams.get("sheet")).toBe("review");

    await reloadWithAccountSync(page);
    await expect(page.getByTestId("review-sheet")).toBeVisible({
      timeout: 30_000,
    });

    await page.goBack();
    await expect(page.getByTestId("review-sheet")).toHaveCount(0, {
      timeout: 20_000,
    });
    expect(new URL(page.url()).searchParams.get("sheet")).toBeNull();

    await page.goForward();
    await expect(page.getByTestId("review-sheet")).toBeVisible({
      timeout: 20_000,
    });
    expect(new URL(page.url()).searchParams.get("sheet")).toBe("review");

    await page.getByTestId("moment-sheet-close").click();
    await expect(page.getByTestId("review-sheet")).toHaveCount(0, {
      timeout: 20_000,
    });
    await expect
      .poll(() => new URL(page.url()).searchParams.get("sheet"), {
        timeout: 10_000,
      })
      .toBeNull();
  });

  test(`${SIGNED_IN_TAG} the sections the inventory could not drive: waiting on, commitments, and a finished session`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const account = await openSignedInToday(page, SEEDED_USERS.a);
    const WAITING = "Ported review: waiting on the landlord";
    const OWED = "Ported review: the thing I promised";
    await seedDoTodayTask(page, WAITING);
    await seedDoTodayTask(page, OWED);

    const ids = await taskIdsByTitle(account, [WAITING, OWED]);
    const waiting = { id: ids[WAITING] };
    const owed = { id: ids[OWED] };

    // No UI writes these columns — they exist to be READ here. Seeded with the
    // browser's own JWT, so RLS is exercised exactly as the app exercises it.
    const [person] = await account.insert<{ id: string }>("people", [
      {
        user_id: SEEDED_USERS.a.id,
        display_name: "The landlord",
        normalized_name: "the landlord",
      },
    ]);
    const eightDaysAgo = new Date(
      Date.now() - 8 * 24 * 60 * 60 * 1000,
    ).toISOString();
    await account.patch(`tasks?id=eq.${waiting.id}`, {
      waiting_on_person_id: person.id,
      waiting_on_since: eightDaysAgo,
    });
    await account.patch(`tasks?id=eq.${owed.id}`, { is_commitment: true });

    // A finished focus session, so planned-vs-actual has something real to
    // compare — and a BLOCKLESS one, the audit P0#2 shape whose missing
    // `planned_minutes` the legacy bar drew as a perfect 100%.
    await account.insert("execution_sessions", [
      {
        user_id: SEEDED_USERS.a.id,
        area_id: (
          await account.rows<{ id: string }>("areas?select=id&limit=1")
        )[0].id,
        task_id: owed.id,
        calendar_block_id: null,
        planned_minutes: null,
        actual_minutes: 25,
        // `outcome` is the table's only verdict column and it is NOT NULL;
        // there is no `status` column on `execution_sessions` (checked against
        // the live schema — an invented one 400s with PGRST204).
        outcome: "completed",
        notes: "Finished without a planned length.",
      },
    ]);

    await reloadWithAccountSync(page);
    await openReviewSheet(page);

    await expect(
      page.getByTestId(`review-sheet-aging-${waiting.id}`),
    ).toContainText("Waiting 8 days", { timeout: 30_000 });
    await expect(
      page.getByTestId(`review-sheet-commitment-${owed.id}`),
    ).toContainText(OWED, { timeout: 20_000 });

    // The blockless session shows its own time and NO bar — the comparison
    // does not exist, so none is drawn.
    const sessions = page.getByTestId("review-sheet-sessions");
    await expect(sessions).toContainText("25 min", { timeout: 20_000 });
    await expect(sessions).not.toContainText("/0");
    await expect(page.getByTestId(/^review-sheet-session-noplan-/)).toHaveCount(
      1,
    );
  });

  // This journey drafts blocks, and Plan offers no hour that has ended.
  // Keep real token time and move only the local clock to the morning.
  test.describe("with open hours left today", () => {
    test.use({
      timezoneId: async ({}, use) => {
        await use(morningTimeZone(new Date()));
      },
    });

    test(`${SIGNED_IN_TAG} policy proposals: earned by three rejections, decided on the review surface`, async ({
      page,
    }) => {
      test.setTimeout(240_000);
      const account = await openSignedInToday(page, SEEDED_USERS.a);
      await seedDoTodayTask(page, "Ported review: the policy pattern");

      // `scanOverridePatterns` proposes when 3 of the last 5 decisions on one
      // (policy, area) were overrides. Rejecting a proposal writes
      // `override_type: "rejected"` on `planning.default_time_block` — the app's
      // own path, so nothing here is hand-written.
      //
      // Two semantics govern the loop below, and the first cut of this spec
      // respected neither:
      //
      //  1. Sorting a capture to "Do today" ALREADY mints a pending proposal
      //     (triage draft-accept). So the plan surface opens with one proposal
      //     on it, and a bare `toHaveCount(1)` after a draft tap is asserting an
      //     environment, not a claim — the trap `plan-port-truth.spec.ts` on
      //     main documents at length.
      //  2. `rejectTimeBlockProposal` UPDATEs `time_block_proposals` BY ID and
      //     only records the override once that update succeeds
      //     (`lib/data/workflow/calendar.ts`). Rejecting a card that is still
      //     carrying an optimistic client id updates zero rows and records
      //     nothing, while the card still leaves the screen. Measured on this
      //     branch: three reject taps, three proposals in Postgres, two of them
      //     still `proposed`, and exactly ONE override_records row.
      //
      // So each pass rejects a proposal THE ACCOUNT HOLDS, addressed by its own
      // id, and does not move on until that rejection is in the account.
      const rejectedOverrides = async (): Promise<number> =>
        (
          await account.rows<{ override_type: string }>(
            "override_records?select=override_type&policy_identifier=eq.planning.default_time_block",
          )
        ).filter((row) => row.override_type === "rejected").length;

      const pendingProposalIds = async (): Promise<string[]> =>
        (
          await account.rows<{ id: string; status: string }>(
            "time_block_proposals?select=id,status",
          )
        )
          .filter((row) => row.status === "proposed")
          .map((row) => row.id);

      await page.getByTestId("pipeline-overview-stage-plan").click();
      await expect(page.getByTestId("plan-sheet")).toBeVisible({
        timeout: 20_000,
      });

      for (let pass = 1; pass <= 3; pass += 1) {
        if ((await pendingProposalIds()).length === 0) {
          await expect(page.getByTestId("plan-sheet-draft-block")).toBeEnabled({
            timeout: 20_000,
          });
          await page.getByTestId("plan-sheet-draft-block").click();
          await expect
            .poll(async () => (await pendingProposalIds()).length, {
              timeout: 30_000,
            })
            .toBeGreaterThan(0);
        }

        const [target] = await pendingProposalIds();
        const reject = page.getByTestId(`plan-sheet-proposal-reject-${target}`);
        await expect(reject).toBeVisible({ timeout: 30_000 });
        await reject.click();

        // The account, not the screen, decides that this pass happened.
        await expect
          .poll(rejectedOverrides, { timeout: 30_000 })
          .toBeGreaterThanOrEqual(pass);
      }

      await expect
        .poll(rejectedOverrides, { timeout: 30_000 })
        .toBeGreaterThanOrEqual(3);

      // `override_records` load once at mount, so the proposal appears after a
      // fresh document load — the same way the legacy screen surfaced it.
      //
      // The Plan sheet is closed FIRST, and the reload is a fresh `/`. Target
      // Card 2 is working here: the sheet is in the URL, so reloading the
      // current URL brings the Plan sheet straight back up, and its dialog then
      // sits over the pipeline strip and swallows the tap on Review.
      await page.getByTestId("moment-sheet-close").click();
      await expect(page.getByTestId("moment-sheet")).toHaveCount(0, {
        timeout: 20_000,
      });
      await gotoWithAccountSync(page, "/");
      await expect(page.getByTestId("today-moments")).toBeVisible({
        timeout: 30_000,
      });
      await openReviewSheet(page);

      const proposal = page.getByTestId(
        "review-sheet-policy-planning.default_time_block",
      );
      await expect(proposal).toBeVisible({ timeout: 30_000 });

      await page
        .getByTestId("review-sheet-policy-approve-planning.default_time_block")
        .click();

      // Approving RECORDS the decision. Nothing changes automatically, and the
      // proposal leaves the surface.
      await expect(proposal).toHaveCount(0, { timeout: 20_000 });
      await expect
        .poll(
          async () =>
            (
              await account.rows(
                "suggestion_records?select=id&policy_identifier=eq.planning.default_time_block",
              )
            ).length,
          { timeout: 30_000 },
        )
        .toBeGreaterThan(0);
    });
  });

  for (const choice of [
    {
      action: "defer",
      initial: "active",
      target: "backlog",
      success: "Put off for later",
      reason: "put off for later",
    },
    {
      action: "carry-forward",
      initial: "backlog",
      target: "active",
      success: "Carried forward",
      reason: "on today's list",
    },
  ]) {
    test(`${SIGNED_IN_TAG} ${choice.action} waits for its account receipt and survives reload`, async ({
      page,
    }) => {
      test.setTimeout(180_000);
      const account = await openSignedInToday(page, SEEDED_USERS.a);
      const title = "Synthetic review save confirmation";
      await seedDoTodayTask(page, title);
      const ids = await taskIdsByTitle(account, [title]);
      const taskId = ids[title]!;
      await openReviewSheet(page);
      if (choice.initial === "backlog") {
        await page.getByTestId(`review-sheet-defer-${taskId}`).click();
        await expect
          .poll(async () => (await taskStatuses(account))[title])
          .toBe("backlog");
      }
      // A fresh document clears setup toasts and loads the actual account row.
      await reloadWithAccountSync(page);
      await expect(page.getByTestId("review-sheet")).toBeVisible();

      let releaseWrite!: () => void;
      let sawWrite!: () => void;
      const heldWrite = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      const writeStarted = new Promise<void>((resolve) => {
        sawWrite = resolve;
      });
      const rpcPattern = "**/rest/v1/rpc/apply_task_review_transition";
      await page.route(rpcPattern, async (route) => {
        expect(route.request().postDataJSON()).toEqual({
          p_task_id: taskId,
          p_target_status: choice.target,
        });
        sawWrite();
        await heldWrite;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ message: "Synthetic review refusal" }),
        });
      });

      const failedResponse = page.waitForResponse(
        (response) =>
          response.url().endsWith("/rpc/apply_task_review_transition") &&
          response.status() === 503,
      );
      await page.getByTestId(`review-sheet-${choice.action}-${taskId}`).click();
      await writeStarted;
      try {
        await expect(
          page.getByText(choice.success, { exact: true }),
        ).toHaveCount(0);
        expect((await taskStatuses(account))[title]).toBe(choice.initial);
      } finally {
        releaseWrite();
      }
      const refusal = await failedResponse;
      await expect(
        page.getByText(
          "Could not save your choice to your account. Try again.",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(page.getByText(choice.success, { exact: true })).toHaveCount(
        0,
      );
      // The refused choice is taken back off the row before any reload.
      await expect(
        page.getByTestId(`review-sheet-decision-${taskId}`),
      ).toContainText(
        choice.initial === "backlog" ? "put off for later" : "on today's list",
      );

      // Classify exactly the response this test injected. Other failures stay fatal.
      expect(await refusal.json()).toEqual({
        message: "Synthetic review refusal",
      });
      const expectedFailure = `503 POST ${refusal.url().split("?")[0]}`;
      const watch = watches.at(-1)!;
      expect(
        watch.unexpected.filter((entry) => entry === expectedFailure),
      ).toHaveLength(1);
      watch.unexpected.splice(watch.unexpected.indexOf(expectedFailure), 1);
      await page.unroute(rpcPattern);

      await reloadWithAccountSync(page);
      expect((await taskStatuses(account))[title]).toBe(choice.initial);
      await expect(
        page.getByTestId(`review-sheet-decision-${taskId}`),
      ).toContainText(title);
      await expect(
        page.getByTestId(`review-sheet-decision-${taskId}`),
      ).toContainText(
        choice.initial === "backlog" ? "put off for later" : "on today's list",
      );
      expect(
        (
          await account.rows<{ raw_text: string }>(
            "capture_items?select=raw_text",
          )
        ).map((row) => row.raw_text),
      ).toContain(title);

      // Successful control: the same UI action now reaches the real account.
      await page.getByTestId(`review-sheet-${choice.action}-${taskId}`).click();
      await expect(
        page.getByText(choice.success, { exact: true }),
      ).toBeVisible();
      expect((await taskStatuses(account))[title]).toBe(choice.target);
      await reloadWithAccountSync(page);
      expect((await taskStatuses(account))[title]).toBe(choice.target);
      await expect(
        page.getByTestId(`review-sheet-decision-${taskId}`),
      ).toContainText(choice.reason);
      await expect(
        page.getByTestId(`review-sheet-decision-${taskId}`),
      ).toContainText(title);
    });
  }
});
