"use client";

import { canAdmitWipTask } from "@/lib/workflow/wip";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkflowState } from "@/lib/workflow";
import type { useWorkflow } from "@/lib/WorkflowContext";
import { buildProgressionNodes } from "./progressionNodes";
import type { TaskMapDraftUiState } from "./TaskMapSection";
import { isNodeComplete, type TaskMapGraph } from "@/lib/taskmap/graph";
import { toggleNodeCompletion } from "@/lib/taskmap/collapse";
import { validateTaskMapForPersistence } from "@/lib/taskmap/persistence";
import {
  buildRevisionEvidence,
  evidenceFingerprint,
  revisionEligibility,
  shouldOfferRevision,
  type RevisionSignal,
} from "@/lib/taskmap/revision";
import {
  defaultRevisionOfferStorage,
  readRevisionOfferRecord,
  recordRevisionOfferDismissed,
  recordRevisionOfferShown,
} from "@/lib/taskmap/revisionOfferStore";
import type { FirstMoveVM, StartVM } from "./momentsViewModel";
import type { MomentValue } from "./MomentSwitcher";
import type { EndSessionOutcome } from "./EndSessionSheet";
import type { ToastAction } from "./toast";
import { runEndSessionPolicy, type EndSessionResult } from "./endSessionPolicy";
import {
  GOOGLE_BACKED_BLOCK_CHANGE_REFUSED,
  SAVED_ON_THIS_DEVICE_SHORT,
} from "@/lib/statusVocabulary";
import { taskHasGoogleBackedOpenBlock } from "@/lib/workflow/shared";
import {
  clearRunningSession,
  sameClockTask,
  hasRunningSession,
  readRunningSession,
  RUNNING_SESSION_KEY,
  writeRunningSession,
} from "@/lib/execute/runningSession";
import {
  getDeviceAccount,
  isHeldForAnotherAccount,
  ownerStampForNewEntry,
} from "@/lib/durability/deviceAccount";
import { historyReplaceState } from "@/lib/rawHistory";
import { urlWithOverlay, useOverlayUrlState } from "./useOverlayUrlState";
import { isAffirmativeFlag } from "./deepLink";

/**
 * Moments pass P3 — packet: assembled moments (Start/Flow/Close + TodayMoments).
 * #590 slice 3: Flow moment's screen logic, extracted out of `TodayMoments.tsx`
 * unchanged — same interim local focus-session state (replaced once packet P0's
 * `useFocusSession` is wired here instead; that hook currently only serves
 * `LifeOSCockpit`, out of scope for this slice), same task-map-draft wiring,
 * same drift reclaim/abandon semantics. `TodayMoments.tsx` stays the thin
 * composition root that owns `moment`/toast state and wires this hook's
 * outputs into `<FlowMoment>`.
 */

export interface FlowSessionState {
  activeTaskId: string | null;
  running: boolean;
  remaining: number;
  total: number;
}

interface TimedSession extends FlowSessionState {
  endsAt: number | null;
  sessionId?: string;
  ownerUserId?: string;
  startedAtMs?: number;
}

const EMPTY_SESSION: TimedSession = {
  endsAt: null,
  activeTaskId: null,
  running: false,
  remaining: 0,
  total: 0,
};

function secondsRemaining(session: TimedSession, time: number): number {
  return session.endsAt === null
    ? session.remaining
    : Math.max(0, Math.ceil((session.endsAt - time) / 1000));
}

interface UseFlowFocusSessionOptions {
  state: WorkflowState;
  /**
   * #687 C2 F2 round 2: a `?sheet=` sheet is the active sheet. There is ONE
   * active sheet (`useSheetUrlState`) and the End session form counts as
   * one, so a selected sheet closes the form — see the strip effect below.
   */
  sheetActive: boolean;
  now: Date;
  startVM: StartVM;
  fallbackFocusMinutes: number;
  showToast(message: string, action?: ToastAction): void;
  onSessionEnded?(): void;
  setMoment(moment: MomentValue): void;
  releaseOrphanedSession: ReturnType<
    typeof useWorkflow
  >["releaseOrphanedSession"];
  signedOut: boolean;
  sessionReadComplete: boolean;
  resolveSessionTaskId: ReturnType<typeof useWorkflow>["resolveSessionTaskId"];
  sessionReadCount: number;
  checkSessionTask: ReturnType<typeof useWorkflow>["checkSessionTask"];
  refreshPersistedWorkflow: ReturnType<
    typeof useWorkflow
  >["refreshPersistedWorkflow"];
  startTaskSession: ReturnType<typeof useWorkflow>["startTaskSession"];
  markSession: ReturnType<typeof useWorkflow>["markSession"];
  // #613: atomic cap-DEFER path (replaces the interim markSession+deferTask
  // split for this one outcome; see endSessionPolicy.ts).
  deferTaskWithSession: ReturnType<typeof useWorkflow>["deferTaskWithSession"];
  taskMapDraft: ReturnType<typeof useWorkflow>["taskMapDraft"];
  requestTaskMapDraft: ReturnType<typeof useWorkflow>["requestTaskMapDraft"];
  dismissTaskMapDraft: ReturnType<typeof useWorkflow>["dismissTaskMapDraft"];
  approveTaskMapDraft: ReturnType<typeof useWorkflow>["approveTaskMapDraft"];
  toggleTaskMapNodeCompletion: ReturnType<
    typeof useWorkflow
  >["toggleTaskMapNodeCompletion"];
  updateTaskFirstTinyStep: ReturnType<
    typeof useWorkflow
  >["updateTaskFirstTinyStep"];
}

/**
 * #737 C1 card 1 — the toast is the LOUDEST claim on this screen, so it is
 * the one that must be true.
 *
 * The audit watched `Session complete` appear over a session that wrote
 * nothing at all. The copy is now chosen from what actually happened to the
 * write, not from what the user picked:
 *
 *  - `persisted`      — it reached the account. Say so plainly.
 *  - `local-only`     — the device has it and will keep retrying. Say THAT,
 *                       in the vocabulary #734/#756 already established.
 *  - `device-blocked` — nothing has it. Never claim a save.
 *  - `not-an-outcome` — nothing was running. Never claim a save.
 */
export function endSessionToast(
  outcome: EndSessionOutcome,
  result: Extract<EndSessionResult, { status: "closed" | "split" }>,
): string {
  if (result.status === "split") {
    return result.resolution === "defer_failed"
      ? "Session saved — deferral failed; move it from Review"
      : "Session saved — deferral not yet confirmed";
  }

  if (result.save === "device-blocked") {
    return "This browser wouldn't keep your session result — write it down before you reload";
  }
  if (result.save === "not-an-outcome") {
    return "Nothing was running, so nothing was recorded";
  }

  const headline =
    result.resolution === "cut_scope"
      ? "Scope cut and session closed"
      : result.resolution === "deferred"
        ? "Deferred — moved to backlog"
        : outcome === "completed"
          ? "Session complete"
          : outcome === "partial"
            ? "Partial progress saved"
            : outcome === "skipped"
              ? "Skipped — carried to review"
              : "Stuck — logged for review";

  return result.save === "local-only"
    ? `${headline} — ${SAVED_ON_THIS_DEVICE_SHORT}`
    : headline;
}

export function useFlowFocusSession({
  state,
  now,
  startVM,
  fallbackFocusMinutes,
  showToast,
  onSessionEnded,
  setMoment,
  startTaskSession,
  resolveSessionTaskId,
  sessionReadCount,
  checkSessionTask,
  refreshPersistedWorkflow,
  signedOut,
  sessionReadComplete,
  releaseOrphanedSession,
  markSession,
  deferTaskWithSession,
  taskMapDraft,
  requestTaskMapDraft,
  dismissTaskMapDraft,
  approveTaskMapDraft,
  toggleTaskMapNodeCompletion,
  updateTaskFirstTinyStep,
  sheetActive,
}: UseFlowFocusSessionOptions) {
  // Interim local session state — replaced by useFocusSession when packet
  // P0 extracts it from LifeOSCockpit.
  const [session, setSession] = useState<TimedSession>(EMPTY_SESSION);
  const restoring = useRef(false);
  const saveInFlightRef = useRef(false);
  const deviceClockAvailable = useRef(false);

  // #737 C1 card 6: a running session is device state, so leaving — a moment
  // switch, a reload, a closed tab — never ends it. Hydration happens in an
  // effect rather than a lazy initializer so the first client render still
  // matches the server's (same reason `accentThemeMounted` exists in
  // TodayMoments). `hydrated` gates the write-back: without it the very first
  // post-mount commit would persist the EMPTY default over the record it is
  // about to restore.
  const [hydrated, setHydrated] = useState(false);

  // #687 C2 F2: the End session form is URL-visible (`?end=1`) on the same
  // push/close/adopt contract as capture and the palette — Back closes it,
  // Forward reopens it, and closing a form this tab opened steps back off
  // its own entry instead of growing history. It is never seeded open for
  // the first render: the server cannot see the device-only running
  // session, so whether `?end=1` names a real form is only knowable here,
  // right after the session is restored (the same one-beat device-storage
  // limit `?area=` already accepts).
  const {
    open: endOverlayOpen,
    openOverlay: openEndOverlay,
    closeOverlay: closeEndOverlay,
    adoptOverlayFromUrl: adoptEndFromUrl,
  } = useOverlayUrlState("end", false, isAffirmativeFlag);

  useEffect(() => {
    const restored = readRunningSession();
    if (restored) {
      restoring.current = true;
      deviceClockAvailable.current = true;
      const sessionId = restored.sessionId ?? crypto.randomUUID();
      // Migrate old clocks once; another tab reading one sees the same id.
      if (!restored.sessionId) writeRunningSession({ ...restored, sessionId });
      const running = restored.running && restored.remaining > 0;
      setSession({
        ...restored,
        sessionId,
        running,
        endsAt: running ? Date.now() + restored.remaining * 1000 : null,
      });
    }
    setHydrated(true);
    // Read the LIVE address bar, not the `deepLink` prop: a remount after a
    // Back/Forward walk can carry a stale prop (see `deepLinkTargetFromSearch`).
    adoptEndFromUrl(
      isAffirmativeFlag(new URLSearchParams(window.location.search).get("end")),
    );
  }, [adoptEndFromUrl]);

  const discardUnrecorded = useCallback(
    (id: string | undefined) => {
      restoring.current = false;
      if (id && readRunningSession(Date.now, "active")?.sessionId === id)
        clearRunningSession();
      setSession(EMPTY_SESSION);
      closeEndOverlay();
      showToast("This session could not be restored. Nothing was recorded.");
    },
    [closeEndOverlay, showToast],
  );

  // This page's task list can be older than the clock: another tab may have
  // queued or delivered its task since. Ask the device and the account again
  // before ending it, once per finished read. No clear answer keeps the clock.
  const sessionRef = useRef(session);
  useEffect(() => {
    sessionRef.current = session;
  }, [session]);
  const taskCheckRef = useRef<string | null>(null);
  const taskRefreshRef = useRef<string | null>(null);
  useEffect(
    () => () => {
      taskCheckRef.current = null;
    },
    [],
  );
  const discardIfTaskIsGone = useCallback(
    (sessionId: string, taskId: string) => {
      const clock = `${sessionId}:${taskId}`;
      const check = `${clock}:${sessionReadCount}`;
      if (taskCheckRef.current === check) return;
      taskCheckRef.current = check;
      void checkSessionTask(sessionId, taskId).then((verdict) => {
        const current = sessionRef.current;
        if (
          taskCheckRef.current !== check ||
          !restoring.current ||
          current.sessionId !== sessionId ||
          current.activeTaskId !== taskId
        )
          return;
        if (verdict === "missing") discardUnrecorded(sessionId);
        // The account has the task and this page does not: read it, once.
        if (verdict === "present" && taskRefreshRef.current !== clock) {
          taskRefreshRef.current = clock;
          void refreshPersistedWorkflow().catch(() => undefined);
        }
      });
    },
    [
      checkSessionTask,
      discardUnrecorded,
      refreshPersistedWorkflow,
      sessionReadCount,
    ],
  );

  useEffect(() => {
    if (
      !hydrated ||
      restoring.current ||
      saveInFlightRef.current ||
      (session.total && !deviceClockAvailable.current)
    )
      return;
    const orphan = state.executionSessions.find(
      (row) =>
        row.outcome === "in_progress" &&
        (!session.activeTaskId ||
          (row.id.startsWith("focus-")
            ? row.id !== "focus-" + session.sessionId
            : row.task_id !== session.activeTaskId)),
    );
    if (orphan && releaseOrphanedSession(orphan.id))
      showToast("The previous clock ended. Nothing was recorded.");
  }, [
    hydrated,
    session,
    state.executionSessions,
    releaseOrphanedSession,
    showToast,
  ]);

  // A closed tab loses its workflow row even though the device retains the
  // clock. Wait for the provider to verify the task in this account.
  useEffect(() => {
    if (
      saveInFlightRef.current ||
      !session.sessionId ||
      session.startedAtMs === undefined ||
      !session.activeTaskId
    )
      return;
    const live = state.executionSessions.find(
      (row) => row.outcome === "in_progress",
    );
    if (!restoring.current && live?.id === "focus-" + session.sessionId) return;
    const stored = readRunningSession(Date.now, "active");
    if (
      deviceClockAvailable.current &&
      stored?.sessionId !== session.sessionId
    ) {
      restoring.current = false;
      setSession(EMPTY_SESSION);
      return;
    }
    restoring.current = true;
    // Another account's clock: neither its task nor its minutes are ours.
    if (isHeldForAnotherAccount(stored?.ownerUserId ?? session.ownerUserId))
      return;
    const resolved = resolveSessionTaskId(session.activeTaskId);
    if (!resolved) {
      if (stored?.activeTaskId && stored.activeTaskId !== session.activeTaskId)
        // Another tab delivered the task and gave the clock its account id.
        setSession((current) => ({
          ...current,
          activeTaskId: stored.activeTaskId,
        }));
      else if (sessionReadComplete && navigator.onLine !== false)
        discardIfTaskIsGone(session.sessionId, session.activeTaskId);
      return;
    }
    // A readback can briefly contain both IDs. Prefer the verified account
    // row before considering the local alias approved by the resolver.
    const task =
      state.tasks.find((t) => t.id === resolved) ??
      state.tasks.find((t) => t.id === session.activeTaskId);
    if (!task) {
      if (sessionReadComplete && navigator.onLine !== false)
        discardIfTaskIsGone(session.sessionId, session.activeTaskId);
      return;
    }
    restoring.current = false;
    const matching = state.executionSessions.find(
      (row) => row.id === `focus-${session.sessionId}`,
    );
    if (matching && matching.outcome !== "in_progress") {
      if (
        readRunningSession(Date.now, "active")?.sessionId === session.sessionId
      )
        clearRunningSession();
      setSession(EMPTY_SESSION);
      return;
    }
    if (
      !matching &&
      !(
        live &&
        !live.id.startsWith("focus-") &&
        sameClockTask(live.task_id, task.id, resolveSessionTaskId)
      )
    ) {
      if (
        (live && !releaseOrphanedSession(live.id)) ||
        startTaskSession(task.id, {
          sessionId: session.sessionId,
          startedAtMs: session.startedAtMs,
        }) !== true
      ) {
        discardUnrecorded(session.sessionId);
        return;
      }
    }
    if (session.activeTaskId !== task.id)
      setSession((current) => ({ ...current, activeTaskId: task.id }));
  }, [
    session,
    resolveSessionTaskId,
    sessionReadComplete,
    releaseOrphanedSession,
    startTaskSession,
    state.tasks,
    state.executionSessions,
    discardUnrecorded,
    discardIfTaskIsGone,
  ]);

  // A peer can finish or replace this clock. Its next tick must never
  // recreate that clock or erase a newer one on the device.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== RUNNING_SESSION_KEY || !session.sessionId) return;
      const stored = readRunningSession(Date.now, "active");
      if (!stored || stored.sessionId !== session.sessionId) {
        restoring.current = false;
        setSession(EMPTY_SESSION);
      } else {
        const running = stored.running && stored.remaining > 0;
        setSession((current) => ({
          ...current,
          ownerUserId: stored.ownerUserId,
          running,
          remaining: stored.remaining,
          total: stored.total,
          endsAt: running ? Date.now() + stored.remaining * 1000 : null,
        }));
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [session.sessionId]);

  useEffect(() => {
    if (!hydrated || !session.sessionId || !session.activeTaskId) return;
    const stored = readRunningSession(Date.now, "active");
    if (!stored || stored.sessionId !== session.sessionId) return;
    // The same number can be a different task in this account.
    if (isHeldForAnotherAccount(stored.ownerUserId)) return;
    const canonical = resolveSessionTaskId(session.activeTaskId);
    if (!canonical) return;
    // A clock from an older build learns its owner once its task is confirmed
    // in this account.
    const ownerUserId = stored.ownerUserId ?? ownerStampForNewEntry();
    if (
      canonical !== stored.activeTaskId ||
      ownerUserId !== stored.ownerUserId
    ) {
      writeRunningSession({ ...stored, activeTaskId: canonical, ownerUserId });
    }
    if (ownerUserId && ownerUserId !== session.ownerUserId) {
      setSession((current) =>
        current.sessionId === session.sessionId
          ? { ...current, ownerUserId }
          : current,
      );
    }
  }, [hydrated, session, resolveSessionTaskId]);

  const held = isHeldForAnotherAccount(session.ownerUserId);
  const hasActiveSession = hasRunningSession(session) && !held;
  // A taskless or held clock must never inherit today's suggested task.
  const railTaskId = held
    ? null
    : hasActiveSession
      ? session.activeTaskId
      : (startVM.firstMove?.taskId ?? null);
  const progressionNodes = useMemo(
    () => buildProgressionNodes(state, railTaskId),
    [state, railTaskId],
  );
  // FR-031 slice 5: the same focused-task id the v0 rail derives from, so
  // the map/rail switch and the rail never disagree about which task they
  // describe.
  const focusedTask = useMemo(
    () => state.tasks.find((task) => task.id === railTaskId) ?? null,
    [state.tasks, railTaskId],
  );
  const taskMapDraftForSection = useMemo<TaskMapDraftUiState>(() => {
    if (taskMapDraft.phase === "idle") {
      return { phase: "idle" };
    }
    if (taskMapDraft.taskId !== railTaskId) {
      return { phase: "idle" };
    }
    if (taskMapDraft.phase === "pending") {
      return { phase: "pending" };
    }
    if (taskMapDraft.phase === "ready") {
      return { phase: "ready", draft: taskMapDraft.draft };
    }
    return { phase: "failed", message: taskMapDraft.message };
  }, [taskMapDraft, railTaskId]);
  const handleRequestTaskMapDraft = useCallback(() => {
    if (!railTaskId) return;
    void requestTaskMapDraft(railTaskId);
  }, [railTaskId, requestTaskMapDraft]);
  const handleApproveTaskMapDraft = useCallback(
    (graph: TaskMapGraph & { schema_version: "1.0" | "1.1" }) => {
      if (!railTaskId) return;
      void approveTaskMapDraft(railTaskId, graph);
    },
    [railTaskId, approveTaskMapDraft],
  );
  // FR-031 slice F5 (#679) — the post-node-completion revision offer,
  // latched here so it stays stable while rendered (a live derivation
  // would suppress itself the moment the shown-today record is written).
  // Everything below runs inside USER-ACTION handlers — no useEffect ever
  // fires an offer, and no code path here calls the AI (the tap handler
  // delegates to the same on-demand requestTaskMapDraft the manual button
  // uses). The deterministic kernel + caps decide; localStorage remembers.
  const [revisionOffer, setRevisionOffer] = useState<{
    taskId: string;
    signals: RevisionSignal[];
    fingerprint: string;
  } | null>(null);

  const handleToggleTaskMapNodeCompletion = useCallback(
    (nodeId: string) => {
      if (!railTaskId) return;
      void toggleTaskMapNodeCompletion(railTaskId, nodeId);

      // Trigger point 1 of 2 (plan-contract §4.3a): after a COMPLETION
      // write only — an undo tap is not completion evidence. The post-tap
      // graph is recomputed with the same pure helper the reducer uses.
      const task = state.tasks.find((item) => item.id === railTaskId);
      if (!task || task.map_status !== "approved" || !task.progression_map) {
        return;
      }
      const validated = validateTaskMapForPersistence(task.progression_map);
      if (!validated.ok) {
        return;
      }
      const graph = validated.graph as TaskMapGraph;
      const node = graph.nodes.find((item) => item.id === nodeId);
      if (!node || node.role === "red" || isNodeComplete(node)) {
        return;
      }

      const nowIso = new Date().toISOString();
      const updatedGraph = toggleNodeCompletion(graph, nodeId, nowIso);
      const evidence = buildRevisionEvidence(
        // A session still running has no verdict yet (`in_progress`), so it
        // is not evidence about how the work went.
        state.executionSessions.flatMap((session) =>
          session.task_id === railTaskId && session.outcome !== "in_progress"
            ? [
                {
                  planned_minutes: session.planned_minutes,
                  actual_minutes: session.actual_minutes,
                  outcome: session.outcome,
                  cap_outcome: session.cap_outcome ?? null,
                },
              ]
            : [],
        ),
        // No duration profiles are plumbed into the moments shell today;
        // the kernel falls back to planned-vs-actual drift.
        [],
        null,
      );
      const eligibility = revisionEligibility(updatedGraph, evidence);
      if (!eligibility.eligible) {
        return;
      }

      const storage = defaultRevisionOfferStorage();
      const todayIsoDate = nowIso.slice(0, 10);
      const decision = shouldOfferRevision({
        eligibility,
        todayIsoDate,
        record: readRevisionOfferRecord(storage, railTaskId),
      });
      if (!decision) {
        return;
      }

      recordRevisionOfferShown(storage, railTaskId, todayIsoDate);
      setRevisionOffer({
        taskId: railTaskId,
        signals: eligibility.signals,
        fingerprint: evidenceFingerprint(eligibility.signals),
      });
    },
    [railTaskId, toggleTaskMapNodeCompletion, state],
  );

  const handleProposeRevision = useCallback(() => {
    if (!revisionOffer) return;
    const offer = revisionOffer;
    setRevisionOffer(null);
    // The ONLY AI spend in the revision loop — an explicit tap, routed
    // through the existing on-demand draft pipeline with evidence attached.
    void requestTaskMapDraft(offer.taskId, {
      revisionSignals: offer.signals,
    });
  }, [revisionOffer, requestTaskMapDraft]);

  const handleDismissRevisionOffer = useCallback(() => {
    if (!revisionOffer) return;
    recordRevisionOfferDismissed(
      defaultRevisionOfferStorage(),
      revisionOffer.taskId,
      revisionOffer.fingerprint,
    );
    setRevisionOffer(null);
  }, [revisionOffer]);

  // Never render an offer against a different focused task.
  const revisionOfferForSection = useMemo(
    () =>
      revisionOffer && revisionOffer.taskId === railTaskId
        ? { signals: revisionOffer.signals }
        : null,
    [revisionOffer, railTaskId],
  );

  useEffect(() => {
    if (!session.running) return undefined;
    function refresh() {
      const time = Date.now();
      setSession((current) => {
        if (!current.running) return current;
        const remaining = secondsRemaining(current, time);
        if (remaining === current.remaining && remaining > 0) return current;
        return {
          ...current,
          remaining,
          running: remaining > 0,
          endsAt: remaining ? current.endsAt : null,
        };
      });
    }
    const id = setInterval(refresh, 1000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [session.running]);

  // #687 C2 F2 round 2: which session a save belongs to. A save can still be
  // settling after the user leaves the form and starts another session; its
  // late settle must not clear the newer one.
  const sessionGenerationRef = useRef(0);

  const startFocus = useCallback(
    (taskId: string | null, minutes: number) => {
      const identity = {
        sessionId: crypto.randomUUID(),
        startedAtMs: Date.now(),
      };

      if (
        readRunningSession() ||
        session.total > 0 ||
        state.executionSessions.some((row) => row.outcome === "in_progress")
      ) {
        showToast("Finish your current session before starting another.");
        return false;
      }
      if (!taskId || !startTaskSession(taskId, identity)) {
        showToast(
          taskId && !canAdmitWipTask(state, taskId)
            ? "Today is full. Finish or put off a task first."
            : "This task cannot start. Check it in Review.",
        );
        return false;
      }
      sessionGenerationRef.current += 1;
      const next = {
        ...identity,
        ownerUserId: ownerStampForNewEntry(),
        // Another tab may already have sent this task away under a new id.
        acceptWriteId: state.tasks.find((task) => task.id === taskId)
          ?.accept_write_id,
        endsAt: identity.startedAtMs + minutes * 60_000,
        activeTaskId: taskId,
        running: true,
        remaining: minutes * 60,
        total: minutes * 60,
      };
      restoring.current = false;
      writeRunningSession({
        ...next,
        activeTaskId: taskId && (resolveSessionTaskId(taskId) ?? taskId),
      });
      deviceClockAvailable.current =
        readRunningSession(Date.now, "active")?.sessionId ===
        identity.sessionId;
      setSession(next);
      return true;
    },
    [startTaskSession, resolveSessionTaskId, session.total, state, showToast],
  );

  // #572 (execute/review contract): ending a session no longer closes it
  // instantly. "Done" opens the end sheet (outcome, actual duration,
  // optional note) — the verdict/toast copy below only fires once
  // `handleEndSessionSave` has awaited the save.
  // A legacy timer without a task has nowhere to save a note or minutes.
  const hasSession = hasActiveSession && session.activeTaskId !== null;

  // The form only ever exists over a real running session, and only while no
  // `?sheet=` sheet is selected. `?end=1` with no session behind it — a
  // stale link, a fresh browser, or Forward onto the entry after Save
  // already ended the session — or with a selected sheet (a composed link,
  // a traversal, capture's "Open triage") is stripped IN PLACE: no form, no
  // new history entry, no `back()` (which would steal the sheet's own
  // destination entry), and nothing recorded — the session keeps running.
  // `resyncNextRouter`: safe, since nothing here follows with `back()`, and
  // needed after a sheet push for the reason `useOverlayUrlState`'s
  // non-owning close documents (C2-S13).
  const endSuppressed = !hasSession || sheetActive;
  useEffect(() => {
    if (!hydrated || !endOverlayOpen || !endSuppressed) return;
    // #687 C2 F2 round 3 (REQUIRED 1, `f2-review-r2-corrections.txt`): the
    // two suppression reasons are NOT the same claim about ownership. `
    // !hasSession` means there is no real form at all — a stale link, a
    // fresh browser, or Forward after Save already cleared the session — so
    // this hook never legitimately pushed anything for it, and explicitly
    // disclaiming via `adoptOverlayFromUrl(false)` is correct: it clears
    // `pushedEntryIdRef` because there is genuinely nothing to remember.
    // `sheetActive`, by contrast, only means a DIFFERENT entry (the sheet's
    // own push) needs its `end` param stripped right now — the form's own
    // entry (this tab's own earlier `openOverlay` push, if there was one) is
    // untouched by that strip and is still, in truth, ours. Calling
    // `adoptEndFromUrl(false)` here anyway (the pre-round-3 bug) zeroed that
    // memory unconditionally, so a LATER Cancel or Save — once the sheet
    // closes and the user is back on the form's own entry — could no longer
    // tell it owns that entry, and stripped `end` from it in place instead of
    // `back()`ing off it: a real entry left content-identical to the one
    // beneath it, sitting there unconsumed, so the very next Back moved onto
    // it and looked like nothing happened (a dead press exactly matching
    // useOverlayUrlState.ts's own C2-S11 pattern), and a second Back was
    // needed to reach a genuinely different screen. Routing this case through
    // `closeEndOverlay()` (this hook's own `closeOverlay`) instead reuses its
    // existing, already-correct ownership check: it strips the CURRENT
    // entry's `end` in place exactly as before (ids won't match while the
    // sheet's entry is current, so it never mistakenly `back()`s off the
    // sheet's own push), but it does not touch `pushedEntryIdRef` — so if
    // this hook really did push the form's entry, that memory survives the
    // sheet detour, and the next Cancel/Save correctly consumes it with a
    // real `back()`.
    if (!hasSession) {
      adoptEndFromUrl(false);
      if (new URLSearchParams(window.location.search).has("end")) {
        historyReplaceState(urlWithOverlay(window.location, "end", false), {
          resyncNextRouter: true,
        });
      }
      return;
    }
    closeEndOverlay();
  }, [
    hydrated,
    endOverlayOpen,
    endSuppressed,
    hasSession,
    adoptEndFromUrl,
    closeEndOverlay,
  ]);

  // Render-time, not only via the effect above: a selected sheet and the
  // form are never both on screen, not even for one frame.
  const endSessionOpen = endOverlayOpen && !endSuppressed;

  // #687 C2 F2 round 2: ONE submission per session, across navigation. The
  // form can be closed and reopened (Back/Forward) while its save is still
  // settling, and every open re-primes the form — so the in-flight marker
  // lives here, not in the sheet. The ref is the synchronous guard (two
  // Saves in one tick); the state drives the sheet's "Saving…".

  const [savePending, setSavePending] = useState(false);

  const finishFocus = useCallback(
    (action?: "stop-taskless") => {
      if (!hasActiveSession || isHeldForAnotherAccount(session.ownerUserId))
        return;
      if (session.activeTaskId !== null) {
        openEndOverlay();
        return;
      }
      if (!session.total || !session.sessionId) return;
      // A keyboard or palette Done action did not agree to discard minutes.
      if (action !== "stop-taskless") {
        showToast("This timer has no task. Use Stop without logging in Flow.");
        return;
      }
      const stored = readRunningSession(Date.now, "active");
      if (
        stored?.sessionId !== session.sessionId ||
        stored.activeTaskId !== null ||
        isHeldForAnotherAccount(stored.ownerUserId)
      )
        return;
      clearRunningSession();
      restoring.current = false;
      setSession(EMPTY_SESSION);
      showToast("Timer stopped. Nothing was recorded.");
    },
    [hasActiveSession, session, openEndOverlay, showToast],
  );

  const endSessionElapsedMinutes =
    session.total > 0
      ? Math.round((session.total - session.remaining) / 60)
      : 0;

  const handleEndSessionSave = useCallback(
    async (
      outcome: EndSessionOutcome,
      actualMinutes: number,
      note: string | null,
    ) => {
      // State truth (#551/#563): await the save before resetting the
      // session/closing the sheet, so no verdict copy claims a save that
      // hasn't resolved yet.
      if (
        saveInFlightRef.current ||
        !hasSession ||
        isHeldForAnotherAccount(session.ownerUserId)
      )
        return;
      if (restoring.current) {
        showToast(
          navigator.onLine === false
            ? "You’re offline. Your clock is kept on this device. Reconnect to save."
            : signedOut
              ? "Sign in to the account that started this session. Your clock is kept on this device."
              : "Your session task is still loading. Try again when it is available.",
        );
        return;
      }
      const live = state.executionSessions.find(
        (row) => row.outcome === "in_progress",
      );
      if (
        session.activeTaskId &&
        (!live ||
          (live.id.startsWith("focus-")
            ? live.id !== `focus-${session.sessionId}`
            : !sameClockTask(
                live.task_id,
                session.activeTaskId,
                resolveSessionTaskId,
              )))
      ) {
        discardUnrecorded(session.sessionId);
        return;
      }
      saveInFlightRef.current = true;
      setSavePending(true);
      const generation = sessionGenerationRef.current;
      async function saveCurrentClock(): Promise<EndSessionResult | null> {
        const stored = readRunningSession(Date.now, "active");
        if (
          (deviceClockAvailable.current &&
            stored?.sessionId !== session.sessionId) ||
          isHeldForAnotherAccount(stored?.ownerUserId ?? session.ownerUserId)
        )
          return null;
        const saved = await runEndSessionPolicy(
          {
            outcome,
            actualMinutes,
            note,
            capReached: session.remaining <= 0,
            task: focusedTask
              ? {
                  id: focusedTask.id,
                  definitionOfDone: focusedTask.definition_of_done,
                  taskType: focusedTask.task_type,
                }
              : null,
          },
          {
            prompt: (message, defaultValue) =>
              defaultValue === undefined
                ? window.prompt(message)
                : window.prompt(message, defaultValue),
            markSession,
            deferTaskWithSession,
            hasGoogleBackedOpenBlock: (taskId) =>
              taskHasGoogleBackedOpenBlock(state, taskId),
          },
        );
        if (
          saved.status !== "aborted" &&
          readRunningSession(Date.now, "active")?.sessionId ===
            session.sessionId
        ) {
          clearRunningSession();
        }
        return saved;
      }
      let result: EndSessionResult | null;
      try {
        result =
          navigator.locks && session.sessionId
            ? await navigator.locks.request(
                `lifeos-focus-save-${session.sessionId}`,
                saveCurrentClock,
              )
            : await saveCurrentClock();
      } finally {
        // Released on EVERY settle path — closed, split, aborted, or thrown —
        // so an aborted save can be retried and nothing stays locked.
        saveInFlightRef.current = false;
        setSavePending(false);
      }
      if (!result) {
        if (sessionGenerationRef.current === generation)
          setSession(EMPTY_SESSION);
        showToast("This session is no longer available to save.");
        return;
      }
      if (result.status === "aborted") {
        showToast(
          result.reason === "missing_cut_scope"
            ? "Write the cut scope before closing"
            : result.reason === "missing_carry_note"
              ? "Write a carry note before deferring"
              : result.reason === "missing_decision"
                ? "Decision choice is required before closing"
                : result.reason === "google_backed_block"
                  ? GOOGLE_BACKED_BLOCK_CHANGE_REFUSED
                  : "Choose cut scope or defer at the cap",
        );
        return;
      }
      // Only if no newer session started while this save was settling: its
      // late settle reports its own result below, but never erases the
      // session the user is in now.
      if (sessionGenerationRef.current === generation) {
        setSession(EMPTY_SESSION);
        // Clears `?end=1` too: steps back off the entry this tab pushed, or
        // strips the param if the form was adopted from the URL (a reload)
        // or Back already left its entry while the save was in flight.
        closeEndOverlay();
        onSessionEnded?.();
      }
      showToast(endSessionToast(outcome, result));
    },
    [
      signedOut,
      hasSession,
      session.ownerUserId,
      resolveSessionTaskId,
      deferTaskWithSession,
      discardUnrecorded,
      session.activeTaskId,
      session.sessionId,
      focusedTask,
      markSession,
      session.remaining,
      state,
      showToast,
      onSessionEnded,
      closeEndOverlay,
    ],
  );

  const updateClock = useCallback((next: TimedSession) => {
    const stored = readRunningSession(Date.now, "active");
    if (deviceClockAvailable.current && stored?.sessionId !== next.sessionId) {
      setSession(EMPTY_SESSION);
      return;
    }
    // Its owner may pause it while signed out. Another account may not
    // change its minutes at all.
    if (getDeviceAccount() && isHeldForAnotherAccount(stored?.ownerUserId))
      return;
    if (stored && stored.sessionId === next.sessionId) {
      writeRunningSession({ ...next, activeTaskId: stored.activeTaskId });
    }
    setSession(next);
  }, []);

  const pauseFocus = useCallback(() => {
    const time = Date.now();
    const remaining = secondsRemaining(session, time);
    const running = !session.running && remaining > 0;
    updateClock({
      ...session,
      remaining,
      running,
      endsAt: running ? time + remaining * 1000 : null,
    });
  }, [session, updateClock]);

  const extendFocus = useCallback(
    (minutes: number) => {
      const time = Date.now();
      updateClock({
        ...session,
        remaining: secondsRemaining(session, time) + minutes * 60,
        endsAt:
          session.endsAt === null
            ? null
            : Math.max(time, session.endsAt) + minutes * 60_000,
        total: session.total + minutes * 60,
      });
    },
    [session, updateClock],
  );

  const handleStartMove = useCallback(
    (move: FirstMoveVM) => {
      if (!startFocus(move.taskId, move.estMinutes || fallbackFocusMinutes))
        return;
      setMoment("flow");
    },
    [startFocus, fallbackFocusMinutes, setMoment],
  );

  const handleReclaimDrift = useCallback(() => {
    if (held) return;
    if (hasActiveSession) {
      if (!session.running) {
        pauseFocus();
      }
    } else if (startVM.firstMove) {
      if (
        !startFocus(
          startVM.firstMove.taskId,
          startVM.firstMove.estMinutes || fallbackFocusMinutes,
        )
      )
        return;
    }
    showToast("Block reclaimed");
  }, [
    held,
    hasActiveSession,
    session.running,
    pauseFocus,
    startVM.firstMove,
    startFocus,
    fallbackFocusMinutes,
    showToast,
  ]);

  const handleAbandonDrift = useCallback(() => {
    setMoment("start");
    showToast("Fresh start — pick your next move");
  }, [setMoment, showToast]);

  return {
    session,
    sessionHydrated: hydrated,
    /** True while a focus session is live — drives the return affordance. */
    hasActiveSession,
    railTaskId,
    progressionNodes,
    focusedTask,
    taskMapDraftForSection,
    handleRequestTaskMapDraft,
    handleApproveTaskMapDraft,
    handleToggleTaskMapNodeCompletion,
    revisionOfferForSection,
    handleProposeRevision,
    handleDismissRevisionOffer,
    startFocus,
    finishFocus,
    endSessionOpen,
    /** A save for this session is still settling (survives Back/Forward). */
    endSessionPending: savePending,
    /** Cancel: closes the form and its `?end=1` entry; the session keeps running. */
    closeEndSession: closeEndOverlay,
    endSessionElapsedMinutes,
    handleEndSessionSave,
    pauseFocus,
    extendFocus,
    handleStartMove,
    handleReclaimDrift,
    handleAbandonDrift,
    updateTaskFirstTinyStep,
  };
}
