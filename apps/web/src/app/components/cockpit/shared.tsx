import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

// Shared primitives used across the cockpit stage views (extracted from
// LifeOSCockpit.tsx, issue #590 slice 2 — mechanical split, no behavior
// change).

export function Panel({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      // C2 (#660 surface audit): retokened off the one-off --cockpit-radius
      // (22px) onto the moments --surface-radius family (16px) plus its
      // shadow, matching the .moments-card grammar (globals.css) other
      // routed surfaces already follow.
      className={cn(
        "rounded-[var(--surface-radius)] border border-[var(--ln)] bg-[var(--sf)] p-5 shadow-[var(--surface-shadow-sm)]",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function formatHour(hour: number, minute = 0) {
  const minutes = minute ? `:${String(minute).padStart(2, "0")}` : "";
  return `${hour % 12 || 12}${minutes}${hour >= 12 ? "p" : "a"}`;
}

export function estimate(task: { estimated_minutes_high: number | null }) {
  return task.estimated_minutes_high ?? 45;
}

// A restored proposal can still be visible after midnight. Distinguish its
// day from today's slots before someone places or approves it.
export function proposalDayPrefix(iso: string, now = new Date()) {
  const date = new Date(iso);
  if (date.toDateString() === now.toDateString()) return "";
  const day = date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  return `${day} · `;
}

// Shift both instants by elapsed minutes. Local clock arithmetic can move
// one end by an extra hour when the clock goes back.
export function halfHourLater(proposal: {
  proposed_start: string;
  proposed_end: string;
}) {
  const shift = (iso: string) =>
    new Date(Date.parse(iso) + 30 * 60_000).toISOString();
  return {
    proposed_start: shift(proposal.proposed_start),
    proposed_end: shift(proposal.proposed_end),
  };
}

/** What a finished move may claim. Null when something else speaks for it. */
export function moveNotice(held: boolean | undefined): string | null {
  if (held === undefined) return null;
  return held
    ? "Moved 30 minutes later"
    : "Couldn’t save the new time. Try again.";
}

// The scheduled length of a proposal in whole minutes (E1: apply-on-accept
// retimes proposed_end, so this reflects the adjusted duration once applied).
export function proposalMinutes(proposal: {
  proposed_start: string;
  proposed_end: string;
}) {
  return Math.max(
    1,
    Math.round(
      (new Date(proposal.proposed_end).getTime() -
        new Date(proposal.proposed_start).getTime()) /
        60000,
    ),
  );
}

export function ringStyle(value: number, total: number, radius: number) {
  const dash = 2 * Math.PI * radius;
  const safeTotal = Math.max(total, 1);
  return {
    strokeDasharray: dash,
    strokeDashoffset: dash * (1 - Math.min(value / safeTotal, 1)),
  };
}
