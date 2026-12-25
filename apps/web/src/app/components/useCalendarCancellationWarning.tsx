"use client";

import { useState } from "react";

// A missing Google event can still need action in another account.
// Keep this separate from short-lived success messages and the cancelled row.
export function useCalendarCancellationWarning() {
  const [message, show] = useState<string | null>(null);
  const warning = message ? (
    <div
      role="alert"
      className="grid min-w-0 gap-1 rounded-2xl bg-[var(--amb-sf)] px-4 py-3 text-sm font-semibold text-[var(--amb-fg)]"
    >
      <p>{message}</p>
      <button
        type="button"
        className="min-h-[44px] touch-manipulation justify-self-start rounded-full px-3 font-bold underline"
        aria-label="Dismiss calendar warning"
        onClick={() => show(null)}
      >
        Dismiss
      </button>
    </div>
  ) : null;
  return { show, warning };
}
