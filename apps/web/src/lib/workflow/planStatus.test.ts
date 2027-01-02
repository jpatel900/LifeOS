import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildPipelineCounts } from "@/app/components/moments/pipelineCounts";
import { buildCockpitViewModel } from "@/lib/cockpit/viewModel";
import {
  acceptLatestDraft,
  captureWorkflow,
  GOLDEN_AREA_ID,
  planLatestActiveTask,
  workflowSeed,
} from "@/__tests__/helpers/workflowReachability";
import { openPlacementSince, selectTasksToPlace } from "./planStatus";

/**
 * C2-S2 — "what is left to place?" has ONE answer, wherever it is asked.
 *
 * The moments home shows the Pipeline rail's **Plan** badge and the ported
 * Plan sheet's **To place** list at the same time, side by side (the sheet is
 * a slide-over; the rail stays visible behind it at desktop width). A badge
 * reading 0 beside a list holding a row is the same class of defect C1's
 * `captureStatus.ts` guard exists to prevent for capture.
 *
 * Red-first: on `origin/main` @ c4f96315 — and on this branch before the
 * `selectTasksToPlace` extraction — the drift case below returned 1 from the
 * sheet's list and 0 from the badge, because the rule was written out three
 * separate times.
 */

const NOW = new Date("2026-08-04T12:00:00");

/**
 * The clock is pinned to `NOW`, not just read as `NOW` (lane contract clause 5,
 * "pin calendar/clock-dependent moments in specs").
 *
 * `planLatestActiveTask` -> `planTaskAtHour` builds its block from the REAL
 * `new Date()`, while every surface below is asked "what is left to place?"
 * as of `NOW`. Without this pin those two dates are the same day only on
 * 2026-08-04 itself: from 2026-08-05 onward the drift block lands on a rail
 * `NOW` calls tomorrow, so the "already holds a block on today's rail" cases
 * counted 1 instead of 0. That is how this file passed in CI on the day #804
 * merged and failed on the next day's local run.
 */
beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterAll(() => {
  vi.useRealTimers();
});

/**
 * The `KNOWN_ISSUES` row 11 shape (2026-07-03 production smoke, also pinned by
 * `__tests__/cockpitScheduledTaskStatusJoin.test.ts`): the block is on today's
 * rail, the task never left `active`. The only state where the three
 * derivations could disagree — and it is a state the product really produced.
 */
function statusDriftState(): ReturnType<typeof workflowSeed> {
  let state = workflowSeed();
  state = captureWorkflow(state, "One thing, counted once.");
  state = acceptLatestDraft(state);
  state = planLatestActiveTask(state, 9);

  const plannedBlock = state.calendarBlocks.find(
    (block) => block.status === "scheduled" && block.task_id,
  );
  if (!plannedBlock) throw new Error("Expected a scheduled block.");

  return {
    ...state,
    tasks: state.tasks.map((task) =>
      task.id === plannedBlock.task_id
        ? { ...task, status: "active" as const }
        : task,
    ),
  };
}

function unplacedState(): ReturnType<typeof workflowSeed> {
  let state = workflowSeed();
  state = captureWorkflow(state, "One thing, genuinely unplaced.");
  return acceptLatestDraft(state);
}

/**
 * Every surface that answers "what is left to place?". A new one must be added
 * here, or this guard silently stops covering it.
 */
const TO_PLACE_SURFACES: ReadonlyArray<{
  name: string;
  count: (state: ReturnType<typeof workflowSeed>) => number;
}> = [
  {
    name: "shared selector (the Plan sheet's To place list)",
    count: (state) => selectTasksToPlace(state, GOLDEN_AREA_ID, NOW).length,
  },
  {
    name: "moments Pipeline rail — Plan badge",
    count: (state) =>
      buildPipelineCounts(state, GOLDEN_AREA_ID, { now: NOW }).plan,
  },
  {
    name: "cockpit masthead — Plan chip",
    count: (state) =>
      buildCockpitViewModel(state, GOLDEN_AREA_ID, true, { now: NOW }).counts
        .plan,
  },
];

// The server asks for the person's day. Its own clock can be a day away.
it.each([
  ["America/Toronto", "2026-05-09T02:00:00.500Z", "2026-05-08T04:00:00.000Z"],
  ["Asia/Kolkata", "2026-05-09T20:00:00Z", "2026-05-09T18:30:00.000Z"],
  // The clock went forward, and back, between midnight and now.
  ["America/Toronto", "2026-03-08T16:00:00Z", "2026-03-08T05:00:00.000Z"],
  ["America/Toronto", "2026-11-01T17:00:00Z", "2026-11-01T04:00:00.000Z"],
  // Here the clock goes back from 1:00 to midnight, and forward at midnight.
  ["America/Havana", "2026-11-01T17:00:00Z", "2026-11-01T04:00:00.000Z"],
  ["America/Havana", "2026-03-08T16:00:00Z", "2026-03-08T05:00:00.000Z"],
  // Here it goes back from midnight to 23:00, still the day before.
  ["Africa/Cairo", "2026-10-30T10:00:00Z", "2026-10-29T22:00:00.000Z"],
  // Here it goes forward from 23:00 to midnight.
  ["America/Nuuk", "2026-03-29T12:00:00Z", "2026-03-29T01:00:00.000Z"],
])("starts the day of %s at %s", (timeZone, now, midnight) => {
  expect(openPlacementSince(new Date(now), timeZone).toISOString()).toBe(
    midnight,
  );
});

// A zone the server does not know. The browser still writes its own offset.
it.each([
  ["2026-05-09T10:00:00-04:00", "2026-05-08T04:00:00.000Z"],
  ["2026-05-09T10:00:00.5+05:30", "2026-05-08T18:30:00.000Z"],
  ["2026-05-09T10:00:00-0400", "2026-05-08T04:00:00.000Z"],
  ["2026-05-09T10:00:00Z", "2026-05-09T00:00:00.000Z"],
  // The day start that the placement branch sends.
  ["2026-05-08T00:00:00-04:00", "2026-05-08T04:00:00.000Z"],
])("starts an unknown zone's day by the offset of %s", (written, midnight) => {
  expect(
    openPlacementSince(
      new Date("2026-05-09T02:00:00Z"),
      "Etc/Unknown",
      written,
    ).toISOString(),
  ).toBe(midnight);
});

// The browser writes the offset of now. The start lies behind a clock change.
it.each([
  ["2026-10-31T12:00:00Z", "2026-11-02T11:00:00-04:00", "2026-10-31T04:00Z"],
  ["2026-11-02T12:00:00Z", "2026-11-03T10:00:00-05:00", "2026-11-02T05:00Z"],
])("finds the day of %s by the offset of %s", (now, written, midnight) => {
  expect(
    openPlacementSince(new Date(now), "Etc/Unknown", written).getTime(),
  ).toBe(Date.parse(midnight));
});

describe("what is left to place has one answer (C2-S2)", () => {
  it.each(TO_PLACE_SURFACES.map((s) => [s.name, s] as const))(
    "%s counts nothing when the task already holds a block on today's rail",
    (_name, surface) => {
      expect(surface.count(statusDriftState())).toBe(0);
    },
  );

  it.each(TO_PLACE_SURFACES.map((s) => [s.name, s] as const))(
    "%s counts a genuinely unplaced do-today task",
    (_name, surface) => {
      expect(surface.count(unplacedState())).toBe(1);
    },
  );

  it("the Plan sheet's list and the rail's badge can never disagree", () => {
    for (const state of [statusDriftState(), unplacedState()]) {
      const list = selectTasksToPlace(state, GOLDEN_AREA_ID, NOW).length;
      const badge = buildPipelineCounts(state, GOLDEN_AREA_ID, {
        now: NOW,
      }).plan;
      const chip = buildCockpitViewModel(state, GOLDEN_AREA_ID, true, {
        now: NOW,
      }).counts.plan;
      expect([badge, chip]).toEqual([list, list]);
    }
  });

  it("scopes to one area, and answers nothing for no area", () => {
    const state = unplacedState();
    expect(selectTasksToPlace(state, "area-personal", NOW)).toEqual([]);
    expect(selectTasksToPlace(state, null, NOW)).toEqual([]);
  });
});
