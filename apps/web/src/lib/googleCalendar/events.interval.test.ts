import { expect, it } from "vitest";
import { isApprovedGoogleTime, isSameCalendarInstant } from "./events";

it("checks the local date on both sides before applying the offset", () => {
  const bad = "2026-04-31T00:15:00+01:00";
  const actual = "2026-04-30T23:15:00Z";
  expect(isSameCalendarInstant(bad, actual)).toBe(false);
  expect(isSameCalendarInstant(actual, bad)).toBe(false);
});

it("accepts a real leap day and the same instant across local midnight", () => {
  expect(
    isSameCalendarInstant(
      "2028-02-29T23:45:00.1250-01:00",
      "2028-03-01T00:45:00.125Z",
    ),
  ).toBe(true);
});

it.each([
  ["cut to whole seconds", "2026-05-10T12:00:00-04:00", true],
  ["rounded up", "2026-05-10T16:00:01Z", true],
  ["a second early", "2026-05-10T15:59:59.600Z", false],
  ["a second late", "2026-05-10T16:00:01.600Z", false],
  ["a minute late", "2026-05-10T16:01:00Z", false],
  ["a day without a time", "2026-05-10", false],
  ["a time without an offset", "2026-05-10T16:00:00", false],
  ["missing", null, false],
])("compares a Google time that is %s", (_name, fromGoogle, same) => {
  const approved = "2026-05-10T16:00:00.600Z";
  expect(isApprovedGoogleTime(fromGoogle, approved)).toBe(same);
  // Times that LifeOS saved itself must still match exactly.
  expect(isSameCalendarInstant(fromGoogle, approved)).toBe(false);
});
