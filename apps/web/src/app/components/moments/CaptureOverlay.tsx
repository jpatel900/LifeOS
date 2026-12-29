"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { useReturnFocus } from "./useReturnFocus";
import { useFocusTrap } from "./useFocusTrap";
import { CaptureCore } from "./CaptureCore";
import { HIT_TARGET_MIN, HIT_TARGET_ROW } from "./hitTarget";

/**
 * Moments pass P2 — packet: presentation primitives (dev-preview only).
 * #556: dialog chrome only now — the textarea/return-hook/save/containment
 * logic lives in the shared CaptureCore, reused across every capture
 * surface. This wrapper owns just the modal shell (scrim, dialog role,
 * focus trap, return-focus) and remounts CaptureCore fresh each time it
 * opens (it renders nothing while `open` is false), which is what gives
 * CaptureCore's own mount-time seeding/autofocus the correct "fresh per
 * capture session" behavior for free.
 *
 * SP-5: unsaved text must survive an accidental close/reopen within the
 * session. TodayMoments owns the sessionStorage read/write via
 * `initialText`/`onDraftChange`; this component never touches storage
 * directly.
 */

export interface CaptureOverlayProps {
  open: boolean;
  waitingForDraft?: boolean;
  // #703: one action. The overlay used to take onSave (parse now) and
  // onSaveRaw (parse later); both persisted the identical capture item, so
  // they collapsed into this single save.
  onSave(text: string, returnHook: string | null): void;
  onClose(): void;
  areas?: { id: string; name: string }[];
  selectedAreaId?: string | null;
  onAreaChange?(areaId: string | null): void;
  initialText?: string;
  initialContext?: string;
  onContextChange?(value: string): void;
  draftBlocked?: boolean;
  savingMessage?: string;
  onDraftChange?(text: string): void;
  onResolved?(): void;
  // Bug hunt #7: the overlay was closed from outside (browser Back) while
  // the post-save conclusion was still showing. The save already happened.
  onSavedThenDismissed?(): void;
}

export function CaptureOverlay({
  open,
  waitingForDraft = false,
  onSave,
  onClose,
  areas = [],
  selectedAreaId = null,
  onAreaChange,
  initialText,
  initialContext,
  onContextChange,
  draftBlocked,
  savingMessage,
  onDraftChange,
  onResolved,
  onSavedThenDismissed,
}: CaptureOverlayProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [locked, setLocked] = useState(false);

  // SP-1: capture the opener before any autofocus effect below moves focus
  // into the dialog, and trap Tab while open. Both hooks must be called
  // above the `if (!open) return null` so they see the same commit `open`
  // flips true on.
  useReturnFocus(open);
  useFocusTrap(open, dialogRef);
  // Until the editor mounts, Close is the dialog's only keyboard target.
  useEffect(() => {
    if (!open) return;
    if (waitingForDraft) {
      closeRef.current?.focus();
      return;
    }
    // useReturnFocus has already recorded the opener in this same flush.
    const field = dialogRef.current?.querySelector("textarea");
    field?.focus();
    field?.setSelectionRange(field.value.length, field.value.length);
  }, [open, waitingForDraft]);

  if (!open) return null;
  const destinationName = areas.find(
    (area) => area.id === selectedAreaId,
  )?.name;

  // Containment: the scrim/Close only abandon the dialog while idle. Once a
  // parse is in flight (or its degraded/conclusion tail is showing), the
  // user is held in context — no early exit (FR-026).
  function handleCancel() {
    if (locked) return;
    onClose();
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center"
      data-testid="capture-overlay"
    >
      <div
        className="absolute inset-0 bg-black/40 motion-reduce:transition-none motion-reduce:duration-0"
        style={{
          transitionDuration: "var(--motion-base)",
          transitionTimingFunction: "var(--motion-ease)",
        }}
        onClick={handleCancel}
        data-testid="capture-overlay-scrim"
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Capture a thought"
        className="workflow-primary-card relative z-10 m-4 grid w-full max-w-lg grid-cols-1 gap-3 rounded-xl border border-border bg-card p-5 motion-reduce:transition-none motion-reduce:duration-0"
        style={{
          transitionDuration: "var(--motion-base)",
          transitionTimingFunction: "var(--motion-ease)",
        }}
      >
        {!waitingForDraft && areas.length > 0 && onAreaChange ? (
          <div className="grid gap-1">
            <label className="grid gap-1 text-xs font-semibold text-muted-foreground">
              Save to area (optional)
              <select
                value={selectedAreaId ?? ""}
                onChange={(event) => onAreaChange(event.target.value || null)}
                // Native picker Escape is browser-owned while the menu is open.
                // :open keeps this box open where supported; CI proves Edge's
                // behavior, not every engine or older browser.
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.stopPropagation();
                    if (
                      typeof CSS !== "undefined" &&
                      CSS.supports?.("selector(select:open)") &&
                      event.currentTarget.matches(":open")
                    ) {
                      return;
                    }
                    handleCancel();
                  }
                }}
                disabled={locked}
                className={cn(
                  HIT_TARGET_ROW,
                  "w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 text-sm font-normal text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                )}
              >
                <option value="">No area selected</option>
                {areas.map((area) => (
                  <option key={area.id} value={area.id}>
                    {area.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : null}

        {waitingForDraft ? (
          <p role="status">Opening Capture…</p>
        ) : (
          <>
            <p
              className="text-xs text-muted-foreground"
              data-testid="capture-save-destination"
            >
              {destinationName
                ? `Will save to ${destinationName}.`
                : "Will save without an area."}
            </p>

            {savingMessage && (
              <p role="status" className="text-sm">
                {savingMessage}
              </p>
            )}
            {draftBlocked && (
              <p role="alert" className="text-sm">
                This browser couldn’t keep your latest draft. Copy it before
                reloading or closing this tab.
              </p>
            )}
            <CaptureCore
              mode="full"
              autoFocus={false}
              initialContext={initialContext}
              onContextChange={onContextChange}
              testIdPrefix="capture-overlay"
              initialText={initialText}
              onDraftChange={onDraftChange}
              onSubmit={onSave}
              onResolved={onResolved}
              onSavedThenDismissed={onSavedThenDismissed}
              onCancel={onClose}
              onLockChange={setLocked}
              hint="Enter to save · Shift+Enter for a new line · Esc to close"
            />
          </>
        )}

        <button
          ref={closeRef}
          type="button"
          onClick={handleCancel}
          onKeyDown={(event) => {
            if (!waitingForDraft || event.key !== "Escape") return;
            event.stopPropagation();
            handleCancel();
          }}
          disabled={locked}
          className={cn(
            HIT_TARGET_MIN,
            // Audit #2 P2 ("Capture's own buttons do not look like buttons... Close
            // is the lowest contrast text in the dialog"): this used to be
            // HIT_TARGET_INVISIBLE — a bare label with an invisible tappable box,
            // by design, for text-only affordances. That design choice is what the
            // audit flagged: next to the primary Capture control, a borderless
            // label doesn't read as a control at all. Same outline-button
            // vocabulary as apps/web/src/components/ui/button.tsx's "outline"
            // variant (border-border, hover:bg-accent), scoped to this one call
            // site rather than the shared HIT_TARGET_INVISIBLE constant, which
            // eight other call sites still rely on for its original purpose.
            "justify-self-end rounded-full border border-border px-4 text-xs font-semibold text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50",
          )}
          data-testid="capture-overlay-close"
        >
          Close
        </button>
      </div>
    </div>
  );
}
