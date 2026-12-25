"use client";

import { useCallback, useState } from "react";

// A missing Google event can still need action in another account.
// Keep this separate from short-lived success messages and the cancelled row.
export function useCalendarCancellationWarning() {
  const [notice, setNotice] = useState<{
    message: string;
    label?: string;
  } | null>(null);
  function show(message: string, label?: string) {
    setNotice({ message, label });
  }
  // Review can be many rows deep. Reveal a new warning without taking
  // keyboard focus or scrolling again on every clock update.
  const reveal = useCallback(
    (node: HTMLDivElement | null) => {
      if (notice?.label)
        node?.scrollIntoView?.({ block: "nearest", behavior: "instant" });
    },
    [notice],
  );
  const warning = notice ? (
    <div
      ref={reveal}
      role="alert"
      className="grid min-w-0 gap-1 rounded-2xl bg-[var(--amb-sf)] px-4 py-3 text-sm font-semibold text-[var(--amb-fg)]"
    >
      {notice.label ? (
        <p className="font-bold [overflow-wrap:anywhere]">{notice.label}</p>
      ) : null}
      <p>{notice.message}</p>
      <button
        type="button"
        className="min-h-[44px] touch-manipulation justify-self-start rounded-full px-3 font-bold underline"
        aria-label="Dismiss calendar warning"
        onClick={() => setNotice(null)}
      >
        Dismiss
      </button>
    </div>
  ) : null;
  return { show, warning };
}
