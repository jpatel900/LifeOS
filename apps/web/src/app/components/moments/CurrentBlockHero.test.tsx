import { render, screen, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CurrentBlockHero,
  formatMmSs,
  type CurrentBlockHeroBlock,
} from "./CurrentBlockHero";
import { formatClock } from "./formatTime";

function makeBlock(
  overrides: Partial<CurrentBlockHeroBlock> = {},
): CurrentBlockHeroBlock {
  return {
    title: "Deep work: LifeOS moments pass",
    areaLabel: "Work",
    ...overrides,
  };
}

describe("formatMmSs", () => {
  it("formats seconds as mm:ss, zero-padded", () => {
    expect(formatMmSs(65)).toBe("1:05");
    expect(formatMmSs(5)).toBe("0:05");
    expect(formatMmSs(600)).toBe("10:00");
  });

  it("floors negative/fractional input at 0", () => {
    expect(formatMmSs(-5)).toBe("0:00");
    expect(formatMmSs(1.9)).toBe("0:01");
  });
});

describe("CurrentBlockHero", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders exactly one primary (Done) action", () => {
    render(
      <CurrentBlockHero
        block={makeBlock()}
        remaining={1500}
        total={1500}
        running
        timeDisplay="countdown"
        onDone={vi.fn()}
        onPause={vi.fn()}
        onExtend={vi.fn()}
        onToggleTime={vi.fn()}
      />,
    );

    const done = screen.getByTestId("current-block-hero-done");
    const pause = screen.getByTestId("current-block-hero-pause");
    const extend = screen.getByTestId("current-block-hero-extend");
    expect(done).toBeInTheDocument();
    expect(done.className).not.toEqual(pause.className);
    expect(done.className).not.toEqual(extend.className);
  });

  it("shows countdown formatted as mm:ss in countdown mode", () => {
    render(
      <CurrentBlockHero
        block={makeBlock()}
        remaining={125}
        total={1500}
        running
        timeDisplay="countdown"
        onDone={vi.fn()}
        onPause={vi.fn()}
        onExtend={vi.fn()}
        onToggleTime={vi.fn()}
      />,
    );

    expect(screen.getByTestId("current-block-hero-time")).toHaveTextContent(
      "2:05",
    );
  });

  it("enters warn state at or under the 10-minute threshold", () => {
    const { rerender } = render(
      <CurrentBlockHero
        block={makeBlock()}
        remaining={601}
        total={1500}
        running
        timeDisplay="countdown"
        onDone={vi.fn()}
        onPause={vi.fn()}
        onExtend={vi.fn()}
        onToggleTime={vi.fn()}
      />,
    );
    expect(
      screen.getByTestId("current-block-hero-time").className,
    ).not.toContain("state-warn");

    rerender(
      <CurrentBlockHero
        block={makeBlock()}
        remaining={600}
        total={1500}
        running
        timeDisplay="countdown"
        onDone={vi.fn()}
        onPause={vi.fn()}
        onExtend={vi.fn()}
        onToggleTime={vi.fn()}
      />,
    );
    expect(screen.getByTestId("current-block-hero-time").className).toContain(
      "state-warn",
    );
  });

  it("shows a wall-clock end time in clock mode", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-05T15:00:00.000Z"));

    render(
      <CurrentBlockHero
        block={makeBlock()}
        remaining={600}
        total={1500}
        running
        timeDisplay="clock"
        onDone={vi.fn()}
        onPause={vi.fn()}
        onExtend={vi.fn()}
        onToggleTime={vi.fn()}
      />,
    );

    expect(screen.getByTestId("current-block-hero-time")).toHaveTextContent(
      "until",
    );
  });

  // SP-7: locks the CurrentBlockHero -> formatTime.formatClock refactor.
  // The rendered end-of-block label must stay byte-identical to
  // formatClock's own output for the same instant.
  it("renders the exact formatClock output for the clock-mode end label", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-05T15:00:00.000Z"));

    render(
      <CurrentBlockHero
        block={makeBlock()}
        remaining={600}
        total={1500}
        running
        timeDisplay="clock"
        onDone={vi.fn()}
        onPause={vi.fn()}
        onExtend={vi.fn()}
        onToggleTime={vi.fn()}
      />,
    );

    const expected = formatClock(
      new Date(Date.now() + 600 * 1000).toISOString(),
    );
    expect(screen.getByTestId("current-block-hero-time")).toHaveTextContent(
      `until ${expected}`,
    );
  });

  it("fires onDone, onPause, onExtend(25), and onToggleTime", () => {
    const onDone = vi.fn();
    const onPause = vi.fn();
    const onExtend = vi.fn();
    const onToggleTime = vi.fn();

    render(
      <CurrentBlockHero
        block={makeBlock()}
        remaining={1500}
        total={1500}
        running
        timeDisplay="countdown"
        onDone={onDone}
        onPause={onPause}
        onExtend={onExtend}
        onToggleTime={onToggleTime}
      />,
    );

    fireEvent.click(screen.getByTestId("current-block-hero-done"));
    fireEvent.click(screen.getByTestId("current-block-hero-pause"));
    fireEvent.click(screen.getByTestId("current-block-hero-extend"));
    fireEvent.click(screen.getByTestId("current-block-hero-time"));

    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(onExtend).toHaveBeenCalledWith(25);
    expect(onToggleTime).toHaveBeenCalledTimes(1);
  });

  it("shows Resume when not running", () => {
    render(
      <CurrentBlockHero
        block={makeBlock()}
        remaining={1500}
        total={1500}
        running={false}
        timeDisplay="countdown"
        onDone={vi.fn()}
        onPause={vi.fn()}
        onExtend={vi.fn()}
        onToggleTime={vi.fn()}
      />,
    );

    expect(screen.getByTestId("current-block-hero-pause")).toHaveTextContent(
      "Resume",
    );
  });

  // SP-3 numeric steadiness: the countdown digit must never wobble
  // horizontally as it ticks, so it renders with tabular figures.
  it("renders the countdown time with tabular-nums so digits don't jiggle", () => {
    render(
      <CurrentBlockHero
        block={makeBlock()}
        remaining={125}
        total={1500}
        running
        timeDisplay="countdown"
        onDone={vi.fn()}
        onPause={vi.fn()}
        onExtend={vi.fn()}
        onToggleTime={vi.fn()}
      />,
    );

    expect(screen.getByTestId("current-block-hero-time")).toHaveClass(
      "tabular-nums",
    );
  });

  // SP-9: the time toggle and the Done/Pause/Extend actions reach a
  // >=44px effective hit area and drop the 300ms double-tap delay on
  // coarse pointers.
  it("time toggle and action buttons carry hit-area and touch-manipulation utilities", () => {
    render(
      <CurrentBlockHero
        block={makeBlock()}
        remaining={125}
        total={1500}
        running
        timeDisplay="countdown"
        onDone={vi.fn()}
        onPause={vi.fn()}
        onExtend={vi.fn()}
        onToggleTime={vi.fn()}
      />,
    );

    expect(screen.getByTestId("current-block-hero-time")).toHaveClass(
      "min-h-[44px]",
    );
    expect(screen.getByTestId("current-block-hero-time")).toHaveClass(
      "touch-manipulation",
    );
    expect(screen.getByTestId("current-block-hero-done")).toHaveClass(
      "min-h-[44px]",
    );
    expect(screen.getByTestId("current-block-hero-pause")).toHaveClass(
      "min-h-[44px]",
    );
    expect(screen.getByTestId("current-block-hero-extend")).toHaveClass(
      "min-h-[44px]",
    );
  });
});

it("omits the area separator for a restored clock without an area", () => {
  render(
    <CurrentBlockHero
      block={makeBlock({ title: "Focus session", areaLabel: "" })}
      remaining={900}
      total={1500}
      running
      timeDisplay="countdown"
      onDone={vi.fn()}
      onPause={vi.fn()}
      onExtend={vi.fn()}
      onToggleTime={vi.fn()}
    />,
  );
  expect(screen.queryByText(/deep work ·$/)).not.toBeInTheDocument();
});
