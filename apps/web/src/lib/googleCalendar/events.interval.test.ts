import { expect, it } from "vitest";
import { isSameCalendarInstant } from "./events";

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
