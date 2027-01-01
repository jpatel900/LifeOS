"use client";

import { releaseMissingClock } from "./workflow/execution";
import { checkClockTask, clockTaskIsQueued } from "./execute/clockTask";
import { readRunningSession, sameClockTask } from "./execute/runningSession";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { createSessionNotices, type NoticeBatch } from "./sessionNotices";
import {
  type Area,
  type RollupSummaryContent,
  type Task,
} from "@lifeos/schemas";
import type { ApprovedRollupSummary } from "./review/approvedRollups";
import {
  acceptDraft,
  addWorkflowArea,
  updateWorkflowAreaColor,
  acceptProposal,
  backlogDraft,
  carryForwardTask,
  createLocalProposalFromTask,
  deferTask,
  dropTask,
  markCurrentSession,
  planTaskAtHour,
  promoteBacklogTask,
  rejectProposal,
  saveReview,
  startExecutionSession,
  findLiveSession,
  swapWipSlot,
  unplanTask,
  updateTaskFirstTinyStep,
  updateProposal,
  clearWipRefusal,
  markDemoSeedCleared,
  type WipRefusal,
  type WorkflowState,
} from "./workflow";
import { MOCK_USER_ID } from "./mockData";
import { taskHasGoogleBackedOpenBlock } from "./workflow/shared";
import { draftedProposalId, draftedProposalKey } from "./workflow/localIds";
import type { SessionSaveResult } from "./workflowContext/persistenceSync";
import {
  ACCOUNT_UNREACHABLE_NOW,
  DEVICE_STORAGE_BLOCKED,
  FIRST_MOVE_IN_THIS_TAB,
  SIGNED_OUT_SAVING_ON_THIS_DEVICE,
  SOME_WORK_ON_THIS_DEVICE,
  savedOnThisDeviceAndSendingBanner,
  savedOnThisDeviceBanner,
} from "./statusVocabulary";
import {
  applyTaskReviewTransition,
  createTimeBlockProposal,
  editTimeBlockProposal,
  rejectTimeBlockProposal,
  syncJournaledRollup,
  syncJournaledWin,
  syncJournaledReviewEntry,
  syncJournaledExecutionSession,
  placeTimeBlock,
  syncJournaledTaskDraftAccept,
  listAreas,
  listOverrideRecords,
  listRollupSummaries,
  listWinRecords,
  listDurationProfiles,
  upsertDurationProfile,
  listPlanningItems,
  listCaptureItems,
  listExecutionReviewItems,
  listSuggestionRecords,
  recordDurationRecalibrationDecision,
  recordPolicyProposalDecision,
  recordRejectedTaskDraft,
  recordPersonLinkRejection,
  recordWipEnforcementEvent,
  syncQueuedCapture,
  unplanCalendarBlock,
  type MinimalSupabaseClient,
} from "./data/workflow";
import { closedTaskHasNoBlocks } from "./durability/closedPlacement";
import {
  findPlacedCalendarBlockIdByClientWriteId,
  rejectQueuedProposal,
} from "./data/workflow/calendar";
import { findJournaledCaptureIdByClientCaptureId } from "./data/workflow/capture";
import {
  findJournaledProposalIdByAccept,
  findJournaledTaskByClientWriteId,
} from "./data/workflow/draftAccept";
import {
  AREA_DURATION_TASK_TYPE,
  applyStoredDuration,
  buildPolicyProposals,
  buildProposalRecalibration,
  durationProfileForArea,
  type ProposalRecalibrationVM,
} from "./learning/learningSurface";
import type { PolicyChangeCandidate } from "./learning/overrideScan";
import type { DurationProfile, OverrideRecord } from "@lifeos/schemas";
import {
  reviewEntryLine,
  toWorkflowBlock,
  toWorkflowCapture,
  toWorkflowProposal,
  toWorkflowSession,
  toWorkflowTask,
  workflowAreaIdForPersistedAreaId,
} from "./data/workflowPersistedNormalization";
import { createSupabaseBrowserClient } from "./supabase/browser";
import {
  clearQueue,
  listPendingCaptures,
  markCaptureSynced,
  visiblePendingCaptureCount,
} from "./capture/offlineQueue";
import {
  clearStoredTaskDrafts,
  decideStoredTaskDraft,
  samePendingDraft,
  listStoredTaskDrafts,
  reconcileStoredTaskDrafts,
  withCaptureKeys,
} from "./durability/draftStore";
import type { Phase2MockExecutionSession } from "./types";
import {
  isMomentsHomePathname,
  parseAreaParam,
  urlWithArea,
} from "./areaUrlParam";
import { historyReplaceState } from "./rawHistory";
import { workflowAreaIdForPersistedArea } from "./workflowAreaMapping";
import {
  STORAGE_KEY,
  serializeTabSnapshot,
  createSyncedInitialState,
  decidedPolicyKeysFromSuggestionRecords,
  isUuid,
  loadStoredSelectedAreaId,
  loadStoredStateFromSession,
  mergePersistedCalendarBlocks,
  NIL_UUID,
  persistedAreaIdForWorkflowId as findPersistedAreaIdForWorkflowId,
  persistedIdForLocalId,
  workflowIdForPersistedId,
  isSignedOutError,
  persistedLoadFailureMessage,
  persistedSaveFailureMessage,
  persistedSyncFailureMessage,
  policyDecisionKey,
  storeSelectedAreaId,
  workflowReducer,
  type PersistedWorkflowPayload,
} from "./workflowContext/reducerCore";
// Direct submodule import, matching `reducerCore.ts`: the workflow barrel
// freezes the pre-split public surface, and this #844 type is consumed only by
// the state layer.
import {
  raiseWorkflowIdCounterFromState,
  tabSnapshot,
  type AccountIdAliasFamily,
} from "./workflow/shared";
import { createApplyWorkflowState } from "./workflowContext/applyWorkflowState";
import {
  hasSnapshotWork,
  acceptsSnapshotRead,
  orphanedPlacements,
  snapshotCursor,
  snapshotReceipt,
  snapshotAreaId,
  acknowledgeSnapshot,
  trackSnapshotChanges,
  restoreSnapshotChanges,
  snapshotStamp,
} from "./workflowContext/snapshotOwnership";
import {
  clearAccountTabBackups,
  hasSeparateCopy,
  parkAccountTab,
  resumeAccountTab,
} from "./workflowContext/accountTab";
import {
  LEGACY_NOTE,
  LOCAL_NOTE,
  accountNoteKey,
  separateCaptureNote,
} from "./workflowContext/captureNote";
import { createOrderedWrites } from "./workflowContext/orderedWrites";
import {
  browserIsOffline,
  createPersistenceSync,
  createProposalSaveState,
  type PersistenceSyncOps,
} from "./workflowContext/persistenceSync";
import {
  accountClockTask,
  accountProposalIdIn,
  accountTaskIdIn,
} from "./workflowContext/accountIds";
import { createCalendarApproval } from "./workflowContext/calendarApproval";
import { createCaptureParseOps } from "./workflowContext/captureParse";
import { replayCapture } from "./workflowContext/replayCapture";
import { useTaskMapDraftActions } from "./workflowContext/taskMapDraft";
import {
  classifyTaskReviewWriteFailure,
  revertTaskReviewTransition,
  taskReviewArrived,
} from "./workflowContext/taskReviewRefusal";
import {
  initialSyncStatus,
  type CaptureParseState,
  type DeferTaskWithSessionResult,
  type GoogleCalendarBridgeResult,
  type ReviewSaveResult,
  type TaskEditResult,
  type TaskMapDraftState,
  type TaskReviewSaveResult,
  type WinConfirmResult,
  type WorkflowContextValue,
  type WorkflowSyncStatus,
} from "./workflowContext/types";
// Issue #984: a direct submodule import, not an addition to the frozen
// `workflow.ts` barrel imported above.
import {
  editBacklogTaskInState,
  validateTaskEditInput,
  type TaskEditFormInput,
} from "./workflow/taskEditing";
// #737-A slice 2: wins and reviews are journalled to the device before any
// network call, then replayed to the account idempotently.
import {
  type DecidedProposalChange,
  hasPendingWrite,
  visibleProposalRows,
  journalRollupWrite,
  journalWinWrite,
  replayDurableWrites,
  resolveSupersededWrites,
} from "./durability/durableWrites";
import { ProposalAlreadyDecidedError } from "./workflow/droppedProposal";
import {
  clearPendingWrites,
  rememberLegacyUndoTasks,
  listPendingWrites,
  visiblePendingWriteCount,
  subscribePendingWriteChanges,
  type PendingWrite,
  type ReplaySummary,
} from "./durability/pendingWriteJournal";
import { listReceipts } from "./durability/deliveryReceipts";
import {
  needsLostParent,
  needsParentElsewhere,
} from "./durability/deliveredLinks";
import {
  getDeviceAccount,
  guardDeviceAccount,
  maySendAs,
  setDeviceAccount,
  visibleToAccount,
  type DeviceAccount,
} from "./durability/deviceAccount";
import type { PersistenceFailureKind } from "./persistenceFailureKind";
// Final UX Loop C1, Target Cards 1+7 (audit P0#4): one definition of which
// calendar day a close belongs to, and one answer to "is it closed already?".
import { localIsoDate, resolveDayClose } from "./review/dayClose";
import type { LoggedWinRecord } from "./review/loggedWins";

// Slice 4 (#590) re-exports — same public names, new homes. Every existing
// `import { X } from "@/lib/WorkflowContext"` site keeps compiling unchanged.
export type {
  CaptureParseState,
  GoogleCalendarBridgeResult,
  TaskMapDraftState,
  WorkflowContextValue,
  WorkflowSyncStatus,
};
export { decidedPolicyKeysFromSuggestionRecords, mergePersistedCalendarBlocks };

/**
 * #967 typed failure category: a SAFE AGGREGATE derived from only the
 * CURRENTLY FAILED rows of the pending-write journal — never the whole
 * queue, never a raw thrown value. A recognized kind only when
 * at least one row is failed AND every failed row's own
 * `last_attempt_failure_kind` is exactly that kind; any mix, any
 * `"unknown"` row, or any legacy/invalid stored value forces `"unknown"`.
 * Zero failed rows leaves the category `undefined` (absent), matching how
 * `pendingSaveFailed` itself reads as false with nothing failed. Shared by
 * `refreshJournalledDurableState` and `refreshPendingSaveFailed` so both
 * compute the aggregate identically and update it atomically alongside
 * `pendingSaveFailed`.
 */
function derivePendingSaveFailureAggregate(
  pending: PendingWrite[],
  account: DeviceAccount,
  queued: PendingWrite[],
): {
  pendingSaveFailed: boolean;
  pendingSaveFailureKind: PersistenceFailureKind | undefined;
  pendingUnlinkedWork: boolean;
  pendingInvalidWork: boolean;
  pendingUnfoundWork: boolean;
} {
  const failedRows = pending.filter(
    (write) => write.last_attempt_failed === true,
  );
  const pendingSaveFailed = failedRows.length > 0;
  const firstKind = failedRows[0]?.last_attempt_failure_kind;
  const pendingSaveFailureKind = pendingSaveFailed
    ? (firstKind === "server-capability-missing" ||
        firstKind === "invalid-write" ||
        firstKind === "unlinked") &&
      failedRows.every((write) => write.last_attempt_failure_kind === firstKind)
      ? firstKind
      : "unknown"
    : undefined;
  // Nothing is sent while signed out, so a row that an older build tried still
  // has that build's category. Then the row itself tells.
  const pendingUnlinkedWork = failedRows.some(
    (write) =>
      write.last_attempt_failure_kind === "unlinked" ||
      (account === null && needsLostParent(write, queued)),
  );
  const pendingUnfoundWork = failedRows.some((write) =>
    needsParentElsewhere(write, queued),
  );
  return {
    pendingSaveFailed,
    pendingSaveFailureKind,
    pendingUnlinkedWork,
    pendingInvalidWork: failedRows.some(
      (write) => write.last_attempt_failure_kind === "invalid-write",
    ),
    pendingUnfoundWork,
  };
}

const WorkflowContext = createContext<WorkflowContextValue | null>(null);

export function WorkflowProvider({ children }: { children: ReactNode }) {
  const [state, dispatchReducer] = useReducer(
    workflowReducer,
    undefined,
    createSyncedInitialState,
  );
  // C2-S8 (#687 finding 1): deliberately NOT reading `?area=` here — this
  // initializer also runs during SSR, where `window` does not exist, and
  // this provider has no `searchParams`-derived prop to read instead (see
  // the mount effect below for the URL-priority tier and why it lives there
  // rather than here).
  const [selectedAreaId, setSelectedAreaId] = useState<string | null>(
    state.areas[0]?.id ?? null,
  );
  const [hasHydratedFromStorage, setHasHydratedFromStorage] = useState(false);
  // #737 C1 re-score GAP 3: gates the draft-store MIRROR on the draft-store
  // READ having finished. See the two effects below for why the order matters.
  const [hasRestoredDeviceDrafts, setHasRestoredDeviceDrafts] = useState(false);
  const [draftSession, setDraftSession] = useState<{
    owner: string | null;
  } | null>(null);
  const draftSessionRef = useRef<typeof draftSession>(null);
  const [draftDecisionNotice, setDraftDecisionNotice] = useState<string | null>(
    null,
  );
  const localNoteKey = useRef(LEGACY_NOTE);
  const unassignedDraftsRef = useRef<WorkflowState["taskDrafts"] | null>(null);
  const heldDraftsRef = useRef(
    new Map<string | null, WorkflowState["taskDrafts"]>(),
  );
  const [syncStatus, setSyncStatus] =
    useState<WorkflowSyncStatus>(initialSyncStatus);
  useEffect(() => {
    if (
      !syncStatus.placementRefused ||
      syncStatus.account !== "synced" ||
      syncStatus.pendingLocalChanges ||
      syncStatus.storage === "blocked"
    )
      return;
    const timer = setTimeout(
      () =>
        setSyncStatus((current) => ({ ...current, placementRefused: false })),
      15000,
    );
    return () => clearTimeout(timer);
  }, [
    syncStatus.placementRefused,
    syncStatus.account,
    syncStatus.pendingLocalChanges,
    syncStatus.storage,
  ]);
  const [currentNotices, setCurrentNotices] = useState<NoticeBatch>();
  const [droppedProposal, setDroppedProposal] = useState<{
    decided?: boolean;
    skipped?: WorkflowSyncStatus["proposalSkipped"];
  } | null>(null);
  const presentedDrop = useRef<typeof droppedProposal>(null);
  const [captureParse, setCaptureParse] = useState<CaptureParseState>({
    phase: "idle",
  });
  const [taskMapDraft, setTaskMapDraft] = useState<TaskMapDraftState>({
    phase: "idle",
  });
  // S9 (#261): loaded override_records (learning history) + the set of policy
  // proposals the user has already decided this session (so a decided proposal
  // leaves the review surface without needing a reload).
  const [unsyncedCaptureCount, setUnsyncedCaptureCount] = useState(0);
  const [overrideRecords, setOverrideRecords] = useState<OverrideRecord[]>([]);
  // E1 (#456): accepted per-area duration profiles. Once the user accepts a
  // recalibration, its multiplier is stored here and future proposals in that
  // area default to the adjusted duration. Supabase-only (mock/demo defaults to
  // an empty list); loaded failure-isolated below.
  const [durationProfiles, setDurationProfiles] = useState<DurationProfile[]>(
    [],
  );
  const [decidedPolicyKeys, setDecidedPolicyKeys] = useState<Set<string>>(
    () => new Set(),
  );
  // Final UX Loop C1, Target Cards 1+7 (audit P0#4) — the two tiers that can
  // hold "this day is closed", kept apart because they mean different things
  // to the user and the copy differs:
  //
  //  - ACCOUNT: `period_start` of every daily `review_entries` row loaded for
  //    this user. Outlives the device; this is what a second machine sees.
  //  - DEVICE: `period_start` of every daily review still sitting in the
  //    pending-write journal, plus delivered days awaiting confirmation in
  //    this provider. Queued rows survive reload through IndexedDB; the
  //    delivered-but-unconfirmed obligations below last for this mount.
  //
  // Provider state rather than reducer state on purpose: both are FETCHED
  // (one from Supabase, one from IndexedDB), the same tier as
  // `overrideRecords` and `durationProfiles` beside them, and neither belongs
  // in the session-storage mirror of the workflow.
  const [accountClosedDays, setAccountClosedDays] = useState<string[]>([]);
  const [journalledClosedDays, setJournalledClosedDays] = useState<string[]>(
    [],
  );
  // Delivery removes the journal row before account readback can confirm
  // it. Retain that obligation across reconnects for this provider's life,
  // partitioned by owner so an account change only changes visibility.
  const unconfirmedClosedDaysRef = useRef(new Map<string, Set<string>>());

  const [notices] = useState(() => createSessionNotices(setCurrentNotices));
  const reviewReadbackGenerationRef = useRef(0);
  // #737 C1 re-score GAP 1 — the same two tiers, for the same reason, one
  // question over: "has this win already been logged?". Before these, the
  // Close moment answered it from React state initialised empty on every
  // mount, so a new tab re-offered a win the account already held and taking
  // the offer wrote a SECOND row for one accomplishment. See
  // `lib/review/loggedWins.ts`.
  const [accountLoggedWins, setAccountLoggedWins] = useState<LoggedWinRecord[]>(
    [],
  );
  const winRead = useRef({ issued: 0, applied: 0 });
  const [journalledLoggedWins, setJournalledLoggedWins] = useState<
    LoggedWinRecord[]
  >([]);
  // #737 C1 re-score GAP 4 — the DEVICE tier of "which blockless sessions did
  // the user finish today?", one local-day string per queued write. The
  // ACCOUNT tier of the same question is the uuid-id rows the workflow sync
  // already brings in, which is why only this half needs carrying: see
  // `countCompletedBlocklessSessions` for why the reducer's own optimistic
  // row is counted by neither tier.
  const [journalledCompletedSessionDays, setJournalledCompletedSessionDays] =
    useState<string[]>([]);
  // #737 C1 re-score GAP 2 — approved rollups this device holds but has not
  // sent yet, keyed `areaId|periodType|periodStart`. The ACCOUNT tier of the
  // same question is already fetched by `listApprovedRollups`; this is the
  // offline half, so a rollup approved with no account reachable is not
  // re-offered on the next mount.
  const [journalledRollupKeys, setJournalledRollupKeys] = useState<string[]>(
    [],
  );
  // #737 C1 re-score ROUND 2 GAP 2 — `persistedAreasRef` as REACTIVE state,
  // narrowed to the one thing a consumer needs from it: persisted uuid ->
  // workflow area id. A ref cannot re-render anything, so a memo built on it
  // stays wrong for the life of the mount; that is precisely how an approved
  // rollup went on being offered forever. See `lib/review/approvedRollups.ts`.
  const [workflowAreaIdByPersistedId, setWorkflowAreaIdByPersistedId] =
    useState<Readonly<Record<string, string>>>({});
  // Whether the account-areas load ATTEMPT has finished, in EVERY terminal
  // state — no client (mock/demo), signed out, load failure, success. It gates
  // an offer whose key is built from the area map, so it must never mean
  // "areas are present": mock/demo has none and must still be able to approve.
  const [areasReadbackSettled, setAreasReadbackSettled] = useState(false);
  // Audit P0#4: the close for the day currently being written, if any. A ref
  // rather than state because it must be readable and writable WITHIN one
  // render — its whole job is to catch the second press that lands before the
  // first has re-rendered anything.
  const inFlightDayCloseRef = useRef<{
    day: string;
    promise: Promise<ReviewSaveResult>;
  } | null>(null);
  const activeParseCaptureIdRef = useRef<string | null>(null);
  const stateRef = useRef(state);
  const initialOwnerRef = useRef<string | null>(null);
  const [waitingIds, setWaitingIds] = useState<string[]>([]);
  const visibleDraftIds = new Set(state.taskDrafts.map((draft) => draft.id));
  const waitingDrafts = waitingIds.filter(
    (id) => !visibleDraftIds.has(id),
  ).length;
  const unconfirmedOwnerRef = useRef(false);
  const [copyConflict, setCopyConflict] = useState(false);
  const tabBlockedRef = useRef(false);
  const tabCopiesRef = useRef(new Map<string, WorkflowState>());
  const [tabGeneration, setTabGeneration] = useState(0);
  const areaWrites = useRef(createOrderedWrites()).current;
  const persistedAreaIdForWorkflowId = useCallback(
    (areaId: string, areas: Area[]) =>
      findPersistedAreaIdForWorkflowId(
        snapshotAreaId(stateRef.current, areaId),
        areas,
      ),
    [],
  );
  // One synchronous owner for domain mutations, aliases and delivery receipts.
  // A later local apply in the same batch must see earlier bookkeeping too.
  const dispatch = useCallback(
    (action: Parameters<typeof workflowReducer>[1]) => {
      const next = workflowReducer(stateRef.current, action);
      stateRef.current = next;
      dispatchReducer({ type: "hydrate", state: next });
    },
    [],
  );
  const persistedAreasRef = useRef<Area[]>([]);
  // A successful empty read is useful evidence only for the account and
  // generation that started it. Object identity also rejects A -> B -> A.
  const areaAccountRef = useRef<{ account: DeviceAccount }>({
    account: undefined,
  });
  const knownAreaAccountRef = useRef<typeof areaAccountRef.current | null>(
    null,
  );
  const accountSyncRequestedRef = useRef(false);
  const pausedRenewalRef = useRef(false);
  // Reconnect can discover an account before its auth event. Only an applied
  // area and workflow read for that owner releases its queued writes.
  const reconnectHydrationOwnerRef = useRef<string | null>(null);
  const observeAreaAccount = useCallback((account: DeviceAccount) => {
    if (areaAccountRef.current.account === account) return false;
    areaAccountRef.current = { account };
    knownAreaAccountRef.current = null;
    return true;
  }, []);
  const persistedCaptureIdByLocalIdRef = useRef(new Map<string, string>());
  const persistedTaskIdByLocalIdRef = useRef(new Map<string, string>());
  const persistedProposalIdByLocalIdRef = useRef(new Map<string, string>());
  const proposalSaves = useRef(createProposalSaveState());
  /** Delivered changes whose account read is still on its way. */
  const deliveredReads = useRef(new Set<string>());
  const persistedBlockIdByLocalIdRef = useRef(new Map<string, string>());
  const persistedSessionIdByLocalIdRef = useRef(new Map<string, string>());
  // FR-031 slice 5: mirrors `taskMapDraft` state so the approve action can
  // read the AI draft/suggestion id synchronously (for override diffing)
  // without a stale closure over the useState value.
  const taskMapDraftRef = useRef<TaskMapDraftState>({ phase: "idle" });
  // jsdom-teardown race fix — the "Sync on mount" effect below fires several
  // un-awaited refreshes (`refreshUnsyncedCount`, `refreshJournalledDurableState`,
  // `refreshPendingLocalChanges`, `syncPersistedWorkflowRows`'s own drains).
  // None of that async work was ever cancelled on unmount, so a provider torn
  // down before a slow read (IndexedDB, the account) settled left its
  // continuation to call a state setter afterward — in a real browser React
  // just drops that update, but in CI it reached into React's scheduler while
  // vitest had already deleted `window` between test files, throwing
  // `ReferenceError: window is not defined` (main red at 79996dba, PR #894's
  // CI). Checked before every one of those setters below.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    // A reload empties what `deliveredAs` knows.
    void listReceipts();
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // W3-16 #1: the account that owns device-held work is not known until this
  // provider reads the session, so a fresh mount starts at "not known", never
  // at whatever an earlier provider in this document last saw. See
  // `durability/deviceAccount.ts`.
  const deviceIdentityGenerationRef = useRef(0);
  const deviceVisibilityRefreshRef = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    deviceIdentityGenerationRef.current += 1;
    setDeviceAccount(undefined);
    return () => {
      deviceIdentityGenerationRef.current += 1;
      setDeviceAccount(undefined);
    };
  }, []);
  // #960 defect 1: guards `runAccountSync` against running twice at once —
  // the mount-effect call and a `SIGNED_IN` event fired by the auth listener
  // in quick succession (e.g. a session already present at first paint).
  // Without this a second concurrent run could read `persistedAreasRef`
  // mid-write from the first.
  const accountSyncInFlightRef = useRef(false);
  const snapshotIdentityRef = useRef<{
    userId: string | null | undefined;
    generation: number;
  }>({ userId: undefined, generation: 0 });
  const accountSyncCompletionRef = useRef<Promise<void>>(Promise.resolve());
  const manualAccountRetryRef = useRef<Promise<void> | null>(null);
  // #967 follow-up review, finding 1: every read that can set
  // `syncStatus.pendingSaveFailed` (`refreshJournalledDurableState`'s own
  // computation, and the narrower `refreshPendingSaveFailed` below) shares
  // this counter. Each read captures its own id, synchronously, BEFORE its
  // own `listPendingWrites()` call starts; only the read whose id is still
  // the latest when it is ready to apply may do so. Incrementing on every
  // START (not on completion) is load-bearing: an older read finishing
  // AFTER a newer one starts is stale the instant the newer one starts,
  // regardless of whether that newer read goes on to succeed, reject, or
  // get its own result thrown away by an identity mismatch — a completion
  // no longer being the latest-STARTED one is what disqualifies it, not
  // whether anything else actually applied a value.
  const pendingSaveFailedGenerationRef = useRef(0);
  const journalStateReadRef = useRef(0);
  const lastAppliedJournalReadRef = useRef(0);
  // #960 defect 1/2: the auth listener below fires from a Supabase callback,
  // not a React render, so it cannot close over the latest `syncStatus` —
  // this mirror is what lets it read the CURRENT posture (signed-out vs
  // already synced) before deciding whether a re-sync is owed.
  const syncStatusRef = useRef<WorkflowSyncStatus>(initialSyncStatus);
  useEffect(() => {
    syncStatusRef.current = syncStatus;
  }, [syncStatus]);

  // The account can finish a verified read while a newer queue count is
  // still in flight. Let only that same snapshot's next count settle it.
  const verifiedForCount = useRef<{
    owner: string;
    generation: number;
    cursor: ReturnType<typeof snapshotCursor>;
  } | null>(null);
  const markLocalOnly = useCallback((message: string) => {
    verifiedForCount.current = null;
    setSyncStatus((current) => ({
      ...current,
      account:
        current.account === "sync-error" ? current.account : "local-only",
      message,
      // #688: a plain local-only marker keeps an existing signed-out state
      // (the reason hasn't changed); it never invents one.
      signedOut: current.signedOut ?? false,
      pendingLocalChanges: true,
    }));
  }, []);

  // The browser refuses a local recovery write (private mode, a
  // storage quota, a blocking extension). Extracted by #737-A slice 2 because
  // the durable-write path needs the same state the storage-restore and
  // state-mirror effects already set, and three hand-copied literals would
  // drift.
  const markDeviceStorageBlocked = useCallback(
    (options?: { preservePendingLocalChanges?: boolean }) => {
      setSyncStatus((current) => ({
        ...current,
        storage: "blocked",
        message: DEVICE_STORAGE_BLOCKED,
        // A confirmed account fallback owes no new local write. Keep any
        // other pending work until the existing queue refresh reconciles it.
        pendingLocalChanges: options?.preservePendingLocalChanges
          ? current.pendingLocalChanges
          : true,
      }));
    },
    [],
  );

  // #967: `preserveLocalOnlyWhilePending` guards against a genuine race —
  // `runAccountSync`'s mount/reconnect finalization can land after a replay
  // failure has already marked a write local-only, and must not paper over
  // it. It is opt-in, not the default, because `pendingLocalChanges` is only
  // GUARANTEED fresh at the one call site that awaits
  // `refreshPendingLocalChanges` immediately beforehand (`runAccountSync`
  // below). Every other caller (a capture/win/rollup's own success path)
  // confirms only ITS OWN write cleared and never refreshes the global flag
  // first, so trusting a possibly-stale `true` there would strand an
  // already-successful write at `local-only` forever instead of reporting
  // it. Those callers keep the unconditional, pre-existing behavior.
  const markAccountSynced = useCallback(
    (options?: { preserveLocalOnlyWhilePending?: boolean }) => {
      setSyncStatus((current) => {
        if (
          options?.preserveLocalOnlyWhilePending &&
          current.account === "local-only" &&
          current.pendingLocalChanges
        ) {
          // The account just answered, so only the queued work keeps this
          // local-only. "Signed out" is no longer the reason.
          return current.signedOut
            ? {
                ...current,
                signedOut: false,
                message: SOME_WORK_ON_THIS_DEVICE,
              }
            : current;
        }
        return {
          ...current,
          account: "synced",
          signedOut: false,
          message: current.pendingLocalChanges
            ? SOME_WORK_ON_THIS_DEVICE
            : null,
        };
      });
    },
    [],
  );

  const markAccountSyncError = useCallback((message: string) => {
    setSyncStatus((current) => ({
      ...current,
      account: "sync-error",
      message,
      signedOut: false,
      pendingLocalChanges: true,
    }));
  }, []);

  // #688: signed out is not a failure. When the only reason saved data
  // didn't load is that nobody is signed in, report one calm local-only
  // state (with `signedOut` set so banners can offer the sign-in door)
  // instead of the failure-toned load-error message. True failures with a
  // live session keep the failure language below.
  // getUser can still name the preceding account when the area read
  // reports sign-out. An area-free capture must respect that result too.
  const captureDeliveryPaused = useRef(false);
  const markSignedOutLocal = useCallback(() => {
    verifiedForCount.current = null;
    captureDeliveryPaused.current = true;
    setSyncStatus((current) => ({
      ...current,
      account: "local-only",
      message: unconfirmedOwnerRef.current
        ? "LifeOS cannot confirm your account right now. Your work is kept in this tab."
        : SIGNED_OUT_SAVING_ON_THIS_DEVICE,
      signedOut: true,
      pendingLocalChanges: true,
    }));
  }, []);

  const markPersistedLoadFailure = useCallback(
    (error: unknown) => {
      if (isSignedOutError(error)) {
        markSignedOutLocal();
        return;
      }
      markAccountSyncError(
        persistedSyncFailureMessage(error, persistedLoadFailureMessage),
      );
    },
    [markAccountSyncError, markSignedOutLocal],
  );

  const markPersistedSaveFailure = useCallback(
    (error: unknown) => {
      markAccountSyncError(
        persistedSyncFailureMessage(error, persistedSaveFailureMessage),
      );
    },
    [markAccountSyncError],
  );

  // Layout, not passive: a tap between the screen update and a passive effect read stale state (#853).
  useLayoutEffect(() => {
    stateRef.current = state;
  }, [state]);

  const switchOnReadRef = useRef<(owner: string) => void>(() => {});
  const beginAccountSnapshotRead = useCallback(
    async (
      client: MinimalSupabaseClient,
      onIdentity?: (account: string | null) => void,
    ) => {
      const generation = snapshotIdentityRef.current.generation;
      const authGeneration = deviceIdentityGenerationRef.current;
      const identity = await client.auth?.getUser();
      if (authGeneration !== deviceIdentityGenerationRef.current) {
        // A newer auth event supersedes even a same-account getUser result.
        if (onIdentity && mountedRef.current)
          accountSyncRequestedRef.current = true;
        return null;
      }
      if (
        !mountedRef.current ||
        generation !== snapshotIdentityRef.current.generation
      )
        return null;
      if (identity?.error) throw new Error(identity.error.message);
      const userId = identity?.data.user?.id;
      if (client.auth) onIdentity?.(userId ?? null);
      if (client.auth && !userId) {
        markSignedOutLocal();
        return null;
      }
      if (userId) {
        // A post-write refresh can discover a switch before the auth event.
        // Park the outgoing work before the reducer drops foreign rows.
        if (!onIdentity && getDeviceAccount() !== userId)
          switchOnReadRef.current(userId);
        if (snapshotIdentityRef.current.userId !== userId) {
          snapshotIdentityRef.current = { userId, generation: generation + 1 };
        }
        const epoch = snapshotCursor(stateRef.current).epoch;
        dispatch({ type: "bindSnapshotAccount", userId });
        if (snapshotCursor(stateRef.current).epoch !== epoch) {
          persistedAreasRef.current = [];
          setWorkflowAreaIdByPersistedId({});
          setAccountClosedDays([]);
          setAccountLoggedWins([]);
          setOverrideRecords([]);
          setDurationProfiles([]);
          setDecidedPolicyKeys(new Set());
          const refs = {
            captures: persistedCaptureIdByLocalIdRef,
            tasks: persistedTaskIdByLocalIdRef,
            proposals: persistedProposalIdByLocalIdRef,
            blocks: persistedBlockIdByLocalIdRef,
            sessions: persistedSessionIdByLocalIdRef,
          };
          for (const [family, ref] of Object.entries(refs))
            ref.current = new Map(
              Object.entries(
                stateRef.current.accountIdByLocalId[
                  family as AccountIdAliasFamily
                ] ?? {},
              ),
            );
        }
      }
      return {
        cursor: snapshotCursor(stateRef.current),
        userId,
        generation: snapshotIdentityRef.current.generation,
      };
    },
    [dispatch, markSignedOutLocal],
  );

  const accountSnapshotReadIsCurrent = useCallback(
    (read: { cursor: ReturnType<typeof snapshotCursor>; generation: number }) =>
      mountedRef.current &&
      read.generation === snapshotIdentityRef.current.generation &&
      read.cursor.epoch === snapshotCursor(stateRef.current).epoch,
    [],
  );

  const applyPersistedAreas = useCallback(
    (
      areas: Area[],
      cursor = snapshotCursor(stateRef.current),
      readUserId = stateRef.current.snapshotOwnership?.userId,
    ) => {
      if (
        !acceptsSnapshotRead(stateRef.current, "areas", cursor) ||
        (readUserId && areas.some((area) => area.user_id !== readUserId))
      )
        return false;
      persistedAreasRef.current = areas;
      // The reactive twin of the ref above, set in the same beat so the two can
      // never disagree. Consumers that must RECOMPUTE when areas land (the
      // rollup suppression key) read this; everything that only needs the value
      // synchronously inside a callback keeps reading the ref.
      setWorkflowAreaIdByPersistedId(
        Object.fromEntries(
          areas.map((area) => [area.id, workflowAreaIdForPersistedArea(area)]),
        ),
      );
      const syncedAreas = areas.map((area) => ({
        id: workflowAreaIdForPersistedArea(area),
        user_id: area.user_id,
        name: area.name,
        color: area.color ?? "#64748b",
        created_at: area.created_at,
      }));

      const merged = workflowReducer(stateRef.current, {
        type: "syncAreas",
        areas: syncedAreas,
        cursor,
        readUserId,
      });
      dispatch({ type: "syncAreas", areas: syncedAreas, cursor, readUserId });
      setSelectedAreaId((current) => {
        // #691: `null` is the user's explicit All-areas choice, not a missing
        // value — an area sync must never stomp it back to the first area.
        if (current === null) {
          return null;
        }
        if (merged.areas.some((area) => area.id === current)) {
          return current;
        }
        const deliveredId = snapshotAreaId(merged, current);
        if (merged.areas.some((area) => area.id === deliveredId))
          return deliveredId;
        // C2-S8 (#687 finding 1): this reconcile can run long after mount (it
        // fires whenever the account's real areas arrive from Supabase, an
        // async fetch) — if the account's area list no longer includes the id
        // the URL was naming (a stale/shared link, or the area itself was
        // renamed/removed since), the selection is about to move away from
        // `current`. Left alone, the address bar would keep claiming `current`
        // even though the screen no longer shows it. No special-casing needed
        // HERE for that: the URL-sync effect below (gated on
        // `hasHydratedFromStorage`, reactive to every `selectedAreaId` change)
        // is the one place that keeps `?area=` truthful regardless of WHY the
        // selection moved — this reconcile just needs to change the state.
        return syncedAreas[0]?.id ?? null;
      });
    },
    [dispatch],
  );

  // #844 AGENT-TODO 2: the MAP, not its key-set. The reducer retires a local
  // row only when the mapped twin is present in the payload, so these
  // snapshots can no longer vanish a row (see `mergePersistedRows`).
  const buildIdAliasSnapshot =
    useCallback((): PersistedWorkflowPayload["idAliases"] => {
      return {
        captures: new Map(persistedCaptureIdByLocalIdRef.current),
        tasks: new Map(persistedTaskIdByLocalIdRef.current),
        proposals: new Map(persistedProposalIdByLocalIdRef.current),
        blocks: new Map(persistedBlockIdByLocalIdRef.current),
        sessions: new Map(persistedSessionIdByLocalIdRef.current),
      };
    }, []);

  // #844 — ONE record point for "this local row became this account row".
  // Writes the per-mount ref (synchronous reads inside the persist callbacks)
  // AND dispatches into the reducer, whose state rides the `sessionStorage`
  // mirror — the durable half that makes the twinship survive a reload. Every
  // path that learns an account id goes through here; a ref.set with no
  // dispatch is the bug this fixes.
  const recordAccountAlias = useCallback(
    (
      family: AccountIdAliasFamily,
      localId: string,
      accountId: string,
      missingProposal?: { id: string; start: string; end: string },
    ) => {
      const refByFamily = {
        captures: persistedCaptureIdByLocalIdRef,
        tasks: persistedTaskIdByLocalIdRef,
        proposals: persistedProposalIdByLocalIdRef,
        blocks: persistedBlockIdByLocalIdRef,
        sessions: persistedSessionIdByLocalIdRef,
      } as const;
      refByFamily[family].current.set(localId, accountId);
      dispatch({
        type: "recordAccountId",
        family,
        localId,
        accountId,
        missingProposal,
      });
    },
    [dispatch],
  );

  // FR-027 (F-G1a): refresh the unsynced-count signal from the device queue.
  const refreshUnsyncedCount = useCallback(async () => {
    try {
      const count = await visiblePendingCaptureCount();
      // See `mountedRef`'s note above the ref/refs block — a provider
      // unmounted while this read was in flight must not touch state.
      if (!mountedRef.current) return;
      setUnsyncedCaptureCount(count);
    } catch {
      // best-effort signal; a queue read failure must not break capture
    }
  }, []);

  // Queues own journalled writes; the reducer owns memory-only work. Neither
  // an empty queue nor an account refresh is a receipt for unrelated edits.
  const pendingReadGenerationRef = useRef(0);
  const refreshPendingLocalChanges = useCallback(async () => {
    const generation = ++pendingReadGenerationRef.current;
    const confirmed = verifiedForCount.current;
    const cursor = snapshotCursor(stateRef.current);
    let queued: number;
    try {
      // W3-16 #1: only this account's own (or unowned) device-held work.
      queued =
        (await visiblePendingWriteCount()) +
        (await visiblePendingCaptureCount());
    } catch {
      return;
    }

    // The provider that started this read may already be unmounted by the
    // time it resolves (see the jsdom-teardown race note by `mountedRef`
    // above) — do no work rather than call a state setter into nothing.
    const latest = snapshotCursor(stateRef.current);
    if (
      !mountedRef.current ||
      generation !== pendingReadGenerationRef.current ||
      cursor.epoch !== latest.epoch ||
      cursor.revision !== latest.revision
    )
      return;

    const pendingLocalChanges = queued > 0 || hasSnapshotWork(stateRef.current);
    const settle =
      confirmed &&
      confirmed === verifiedForCount.current &&
      confirmed.owner === getDeviceAccount() &&
      confirmed.generation === snapshotIdentityRef.current.generation &&
      confirmed.cursor.epoch === latest.epoch &&
      confirmed.cursor.revision === latest.revision;
    if (confirmed === verifiedForCount.current) verifiedForCount.current = null;
    setSyncStatus((current) => {
      if (
        settle &&
        !pendingLocalChanges &&
        current.account === "local-only" &&
        !current.signedOut
      ) {
        return {
          ...current,
          account: "synced",
          pendingLocalChanges: false,
          message: null,
        };
      }
      if (current.pendingLocalChanges === pendingLocalChanges) return current;
      return {
        ...current,
        pendingLocalChanges,
        // Silence is the resting state (`resolveDeviceSaveNotice`): with
        // nothing owed and the account reached, there is nothing a person
        // needs to know, and a permanent "all synced" marker is furniture.
        // The message is only dropped when the account is genuinely reached —
        // a `local-only` or `sync-error` state keeps its own sentence.
        message:
          !pendingLocalChanges && current.account === "synced"
            ? null
            : current.message,
      };
    });
  }, []);

  useEffect(() => {
    if (hasSnapshotWork(state)) {
      setSyncStatus((current) =>
        current.pendingLocalChanges
          ? current
          : { ...current, pendingLocalChanges: true },
      );
    }
    void refreshPendingLocalChanges();
  }, [state, refreshPendingLocalChanges]);

  // Area settlement alone also happens after a failed read. Only an
  // authoritative task list for this identity can confirm absence.
  const [sessionReadGeneration, setSessionReadGeneration] = useState<
    number | null
  >(null);
  // Each finished read is one new reason to look for a clock's task again.
  const [sessionReadCount, setSessionReadCount] = useState(0);
  const syncPersistedWorkflowRows = useCallback(
    async (
      client: MinimalSupabaseClient | null,
      areas = persistedAreasRef.current,
      // #967: forwarded to `markAccountSynced` below — see its own comment.
      // Only the mount/reconnect caller (`runAccountSync`) passes this; an
      // individual write's own success path (`persistCapture` and friends)
      // does not, so it keeps promoting to `synced` unconditionally.
      // `onApplied` runs only once the account's rows have reached the screen.
      options?: {
        preserveLocalOnlyWhilePending?: boolean;
        onApplied?: () => void;
      },
    ) => {
      if (!client) {
        markLocalOnly(ACCOUNT_UNREACHABLE_NOW);
        return;
      }
      // Only retire notices a visible surface showed before this read began.
      const alreadyPresented = presentedDrop.current;
      const finishNoticeRead = notices.beginRead(getDeviceAccount());
      const read = await beginAccountSnapshotRead(client);
      if (!read) return;
      areas = areas.filter(
        (area) => !read.userId || area.user_id === read.userId,
      );

      /**
       * #840 follow-up — THE DROP-SET IS SNAPSHOT BEFORE THE READS, NOT AFTER.
       *
       * The alias snapshot names the local rows whose account counterpart is
       * already known, so the merge can retire the optimistic copy. Built
       * AFTER the awaits below, it described a moment the payload knew nothing
       * about: anything persisted DURING the read window landed in the id maps
       * and was dropped from state by a payload whose read predates it. The
       * row then existed on the account and on no screen.
       *
       * Main run 31039290572 caught exactly that — a block drafted mid-read
       * vanished from the Plan sheet while the account held it, leaving the
       * user (and the truth spec) looking at a sheet that disagreed with the
       * account. Taken here, the set can only name rows the reads below had a
       * chance to see, which is the invariant the merge always assumed:
       *
       *   a local row is retired only by a payload whose read could have
       *   contained its account counterpart.
       *
       * Anything created after this line simply survives to the NEXT sync,
       * which reads after it exists and retires it cleanly.
       *
       * #844 follow-through: the snapshot is now the local->account MAP and
       * the reducer retires a row only when its mapped twin is IN the
       * payload, so the ordering above is belt-and-braces rather than the
       * only thing standing between a mid-read draft and the vanish. Kept —
       * it documents the invariant and costs nothing.
       */
      const idAliases = buildIdAliasSnapshot();
      const cursor = read.cursor;

      // Snapshot dependencies before the account reads. An accept draining
      // during a read cannot make that earlier task list authoritative.
      // Every account's rows count: the clock is shared by this device, and
      // B's list says nothing about a task A has still to deliver.
      const clockTask = readRunningSession(Date.now, "active")?.activeTaskId;
      const pendingTasks =
        clockTask &&
        (await listPendingWrites().then(
          (rows) => clockTaskIsQueued(rows, clockTask),
          () => true,
        ));
      if (!accountSnapshotReadIsCurrent(read)) return;
      const [capturesResult, planningResult, executionResult] =
        await Promise.all([
          listCaptureItems(client),
          listPlanningItems(client),
          listExecutionReviewItems(client),
        ]);

      // See `mountedRef`'s note above the ref/refs block — a provider
      // unmounted during this read must not dispatch, touch state below, or
      // start the four further un-awaited reads (`listWinRecords` and
      // siblings) that follow later in this function.
      if (!accountSnapshotReadIsCurrent(read)) return;

      if (
        capturesResult.provider !== "supabase" ||
        planningResult.provider !== "supabase" ||
        executionResult.provider !== "supabase"
      ) {
        markLocalOnly(ACCOUNT_UNREACHABLE_NOW);
        return;
      }

      const closed = new Set(
        executionResult.tasks
          .filter((task) =>
            ["done", "dropped", "archived"].includes(task.status),
          )
          .map((task) => task.id),
      );
      if (
        closed.size &&
        typeof indexedDB !== "undefined" &&
        stateRef.current.calendarBlocks.some(
          (block) =>
            stateRef.current.snapshotOwnership?.rows.calendarBlocks?.[block.id]
              ?.creation?.pending,
        )
      ) {
        const placements = await listPendingWrites("plan_placement").catch(
          () => null,
        );
        if (!accountSnapshotReadIsCurrent(read)) return;
        if (placements) {
          const stale = orphanedPlacements(
            stateRef.current,
            cursor,
            closed,
            executionResult.blocks.map((block) =>
              toWorkflowBlock(block, areas),
            ),
            placements,
          );
          if (stale.length) {
            // A pre-key undo relies on the task named by the device block.
            // Preserve that identity before the refresh removes its only copy.
            await rememberLegacyUndoTasks(stale, () =>
              accountSnapshotReadIsCurrent(read),
            );
            if (!accountSnapshotReadIsCurrent(read)) return;
          }
          for (const refusal of stale)
            dispatch({ type: "refusePlacement", ...refusal });
          if (stale.length)
            setSyncStatus((current) => ({
              ...current,
              placementRefused: true,
            }));
        }
      }
      const visibleProposals = await visibleProposalRows(
        planningResult.proposals,
      );
      if (!accountSnapshotReadIsCurrent(read)) return;
      dispatch({
        type: "syncPersistedWorkflow",
        cursor,
        readUserId: read.userId,
        payload: {
          captures: capturesResult.captures.map((capture) =>
            toWorkflowCapture(capture, areas),
          ),
          tasks: executionResult.tasks.map((task) =>
            toWorkflowTask(task, areas),
          ),
          proposals: visibleProposals
            .map((proposal) => toWorkflowProposal(proposal, areas))
            .filter(
              (proposal): proposal is NonNullable<typeof proposal> =>
                proposal !== null,
            ),
          blocks: executionResult.blocks.map((block) =>
            toWorkflowBlock(block, areas),
          ),
          sessions: executionResult.sessions.map((session) =>
            toWorkflowSession(session, areas),
          ),
          reviewLog: executionResult.reviewEntries.map(reviewEntryLine),
          idAliases,
        },
      });
      options?.onApplied?.();
      setSessionReadGeneration(pendingTasks ? null : read.generation);
      setSessionReadCount((count) => count + 1);
      if (
        options?.preserveLocalOnlyWhilePending &&
        read.userId &&
        reconnectHydrationOwnerRef.current === read.userId &&
        knownAreaAccountRef.current === areaAccountRef.current &&
        areaAccountRef.current.account === read.userId
      ) {
        reconnectHydrationOwnerRef.current = null;
      }
      // Audit P0#4: `reviewEntryLine` flattens each row to a display string,
      // so the reviewLog above cannot answer "is today closed?". The dates are
      // kept structured here instead — the account tier of that answer.
      setAccountClosedDays(
        executionResult.reviewEntries
          .filter((entry) => entry.review_type === "daily")
          .map((entry) => entry.period_start),
      );
      // A write can finish a verified read before the next auth notification.
      // Only this generation's account can reopen delivery.
      if (read.userId && read.userId === getDeviceAccount())
        captureDeliveryPaused.current = false;
      verifiedForCount.current =
        options?.preserveLocalOnlyWhilePending &&
        read.userId &&
        read.userId === getDeviceAccount()
          ? {
              owner: read.userId,
              generation: read.generation,
              cursor: snapshotCursor(stateRef.current),
            }
          : null;
      markAccountSynced(options);
      if (alreadyPresented)
        setDroppedProposal((current) =>
          current === alreadyPresented ? null : current,
        );
      if (read.userId === getDeviceAccount()) finishNoticeRead(read.userId);
      // Reconcile queue evidence as well as reducer-owned work. See
      // `refreshPendingLocalChanges` for why it is called here and nowhere
      // else.
      void refreshPendingLocalChanges();

      // #737 C1 re-score GAP 1: the ACCOUNT tier of "which wins are already
      // logged". Failure-isolated and kept OUT of the strict provider gate
      // above for the same reason the override read is: a missing wins read
      // must never knock the workflow sync into local-only. The cost of it
      // failing is the pre-fix behaviour (the win is offered again), and the
      // derived `client_write_id` still stops that offer from writing a second
      // row — the two halves of the fix are independent on purpose.
      // The read from before replay may finish after the one that saw the
      // new win. A failed read must not invalidate a successful one.
      const ticket = ++winRead.current.issued;
      void listWinRecords(client)
        .then((result) => {
          if (!accountSnapshotReadIsCurrent(read)) return;
          if (
            result.provider !== "supabase" ||
            ticket < winRead.current.applied
          )
            return;
          winRead.current.applied = ticket;
          setAccountLoggedWins(
            result.winRecords
              .filter(
                (row): row is typeof row & { source_task_id: string } =>
                  typeof row.source_task_id === "string",
              )
              .map((row) => ({
                // Resolved into WORKFLOW id space here, at the only layer that
                // holds the mapping, so no consumer below has to know that two
                // id spaces exist. A task that came from the account already
                // carries its uuid as its workflow id, which is why the
                // fallback is the id itself rather than a drop.
                taskId:
                  workflowIdForPersistedId(
                    row.source_task_id,
                    persistedTaskIdByLocalIdRef.current,
                  ) ?? row.source_task_id,
                title: row.title,
                occurredAt: row.occurred_at,
              })),
          );
        })
        .catch(() => {
          // Non-fatal: the Close moment falls back to offering the win again.
        });

      // S9 (#261): load learning history for the override-pattern scan. Kept
      // OUT of the strict provider gate above and failure-isolated — a missing
      // override read must never knock the workflow sync into local-only.
      void listOverrideRecords(client)
        .then((result) => {
          if (!accountSnapshotReadIsCurrent(read)) return;
          if (result.provider === "supabase") {
            setOverrideRecords(result.overrideRecords);
          }
        })
        .catch(() => {
          // Non-fatal: the review surface simply shows no policy proposals.
        });

      // E1 (#456): load accepted duration profiles so planning defaults to the
      // adjusted duration in areas the user has recalibrated. Failure-isolated
      // like the override load — a missing read just means planning falls back
      // to raw estimates.
      void listDurationProfiles(client)
        .then((result) => {
          if (!accountSnapshotReadIsCurrent(read)) return;
          if (result.provider === "supabase") {
            setDurationProfiles(result.durationProfiles);
          }
        })
        .catch(() => {
          // Non-fatal: proposals default to the raw estimate.
        });

      // E2 (#261 follow-up): seed decidedPolicyKeys from prior-session decisions
      // so an accepted/declined policy proposal stays hidden across reloads, not
      // just within the session that decided it. Merge (never replace) so any
      // decision made this session before the load resolves is preserved.
      void listSuggestionRecords(client)
        .then((result) => {
          if (!accountSnapshotReadIsCurrent(read)) return;
          if (result.provider !== "supabase") return;
          const decided = decidedPolicyKeysFromSuggestionRecords(
            result.suggestionRecords,
          );
          if (decided.length === 0) return;
          setDecidedPolicyKeys((current) => new Set([...current, ...decided]));
        })
        .catch(() => {
          // Non-fatal: a decided proposal may reappear until it is re-decided.
        });
    },
    [
      buildIdAliasSnapshot,
      notices,
      beginAccountSnapshotRead,
      accountSnapshotReadIsCurrent,
      dispatch,
      markAccountSynced,
      markLocalOnly,
      refreshPendingLocalChanges,
    ],
  );

  // The caller that began replay can stop waiting long before the write
  // settles. Keep the eventual read bound to the original verified session.
  const readDeliveredWork = useCallback(
    async (
      session: ReturnType<typeof guardDeviceAccount>,
      onApplied?: () => void,
    ) => {
      const current = () =>
        mountedRef.current &&
        session.account &&
        session.isCurrent() &&
        !captureDeliveryPaused.current &&
        !browserIsOffline();
      if (!current()) return;
      const client = createSupabaseBrowserClient();
      if (!client) return;
      try {
        await refreshPendingLocalChanges();
        if (current())
          await syncPersistedWorkflowRows(client, undefined, {
            preserveLocalOnlyWhilePending: true,
            onApplied,
          });
      } catch (error) {
        if (current()) markPersistedLoadFailure(error);
      }
    },
    [
      markPersistedLoadFailure,
      refreshPendingLocalChanges,
      syncPersistedWorkflowRows,
    ],
  );

  // The account has a final decision. Release just the fields of the
  // refused attempt. The receipt compares revisions, even if the time has
  // since changed and changed back. A local number alone proves nothing.
  const reportProposalDecision = useCallback(
    (
      submitted: WorkflowState,
      { id, sourceKey, edit }: DecidedProposalChange,
    ) => {
      const row = submitted.timeBlockProposals.find(
        (item) =>
          item.id === id ||
          (sourceKey
            ? item.id === draftedProposalId(sourceKey) ||
              submitted.tasks.some(
                (task) =>
                  task.accept_write_id === sourceKey &&
                  task.accept_proposal_id === item.id,
              )
            : accountProposalIdIn(
                submitted,
                item.id,
                persistedProposalIdByLocalIdRef.current,
              ) === id),
      );
      if (
        row &&
        (edit
          ? row.status === "edited" &&
            row.proposed_start === edit.proposed_start &&
            row.proposed_end === edit.proposed_end
          : row.status === "rejected")
      ) {
        // The rejection also superseded any queued move of this row.
        const fields = ["status", "proposed_start", "proposed_end"];
        const receipt = snapshotReceipt(
          submitted,
          "timeBlockProposals",
          row.id,
          fields,
        );
        const latest = snapshotReceipt(
          stateRef.current,
          "timeBlockProposals",
          row.id,
          fields,
        );
        // A later edit can change just the end. Its start and status belong
        // to that same edit and must not be retired independently.
        if (
          Object.values(latest.fields).every(
            (field) => field.revision <= receipt.revision,
          )
        )
          dispatch({ type: "acknowledgeSnapshot", receipt });
      }
      // A direct move still names the row by its local id.
      const accountId = accountProposalIdIn(
        submitted,
        id,
        persistedProposalIdByLocalIdRef.current,
      );
      if (edit && accountId && proposalSaves.current.droppedHere.has(accountId))
        return;
      setDroppedProposal({ decided: true });
    },
    [dispatch],
  );

  // #737-A slice 2: drain the win/review journal to the account, oldest write
  // first. Safe to call on every mount, every reconnect, and right after a
  // user action — an entry already delivered is gone from the journal, and one
  // still queued is retried under its own idempotency key.
  //
  // Returns early with no client exactly like `syncOfflineQueue` does. This is
  // load-bearing, not defensive: `syncJournaledWin(null, ...)` resolves with
  // provider "mock", and the dispatcher's own `requireAccountWrite` guard
  // rejects that so the entry survives. Two guards because losing a write here
  // is the failure this program exists to end.
  const replayJournaledWrites = useCallback(
    async (
      readAfterDelivery = false,
    ): Promise<ReplaySummary & { readFailed?: true }> => {
      if (captureDeliveryPaused.current)
        return { synced: 0, failed: 0, skipped: 0 };
      // #737 C1 S5: preserve the existing unconfigured/demo cancellation
      // path. An account-capable replay keeps the pair durable and replays it
      // in FIFO order because response loss makes its delivery ambiguous.
      const client = createSupabaseBrowserClient();
      if (!client) {
        // Annul the queued action and its later undo immediately so
        // unconfigured/demo use keeps its established cancellation behavior.
        try {
          await resolveSupersededWrites();
        } catch {
          // Nothing cancelled, nothing lost; both halves stay queued.
        }
        return { synced: 0, failed: 0, skipped: 0 };
      }

      const submitted = stateRef.current;
      const replayEpoch = snapshotCursor(submitted).epoch;
      const recordReplayAlias: typeof recordAccountAlias = (...args) => {
        if (
          mountedRef.current &&
          snapshotCursor(stateRef.current).epoch === replayEpoch
        )
          recordAccountAlias(...args);
      };

      let refused = false;
      // Daily closes have their own confirmation read below. An extra full
      // snapshot there can race that evidence and retire unrelated rows.
      // Everything else a list on screen shows is read again once per pass.
      let deliveredShownWork = false;
      const shown = <T extends { provider: "mock" | "supabase" }>(
        result: T,
      ): T => {
        if (result.provider === "supabase") deliveredShownWork = true;
        return result;
      };
      const session = guardDeviceAccount();
      const result = await replayDurableWrites({
        onLateDelivery: () => {
          if (
            (refused || deliveredShownWork) &&
            snapshotCursor(stateRef.current).epoch === replayEpoch
          )
            void readDeliveredWork(session);
        },
        // Rows whose parent left the queue unseen, asked by its exact key.
        findCaptureId: (key) =>
          findJournaledCaptureIdByClientCaptureId(client, key),
        findAcceptedTask: async (key) => {
          const task = await findJournaledTaskByClientWriteId(client, key);
          return task && { taskId: task.id, areaId: task.area_id };
        },
        findAcceptedProposalId: (key) =>
          findJournaledProposalIdByAccept(client, key),
        canSend: () =>
          mountedRef.current &&
          !captureDeliveryPaused.current &&
          snapshotCursor(stateRef.current).epoch === replayEpoch,
        onReplayRefusal: (reason) => {
          if (!mountedRef.current || !session.account) return;
          try {
            session.assertCurrent();
          } catch {
            return;
          }
          notices.add(session.account, { replayRefusals: [reason] });
        },
        syncWin: async (args) => shown(await syncJournaledWin(client, args)),
        syncReview: async (args) => {
          const generation = deviceIdentityGenerationRef.current;
          const receipt = await syncJournaledReviewEntry(client, args);
          if (receipt.provider === "supabase" && receipt.summaryComparison) {
            const owner = receipt.userId;
            if (
              !mountedRef.current ||
              owner !== getDeviceAccount() ||
              generation !== deviceIdentityGenerationRef.current
            ) {
              throw new Error(
                "The original account must finish comparing this day close.",
              );
            }
            if (receipt.summaryComparison === "different") {
              notices.add(owner, {
                dailyCloseDifferenceDays: [args.period_start],
              });
            }
          }
          // An unowned row is visible to any account until delivery. Only
          // the server write's authenticated owner can inherit its retained
          // confirmation obligation, including a success after switching away.
          if (
            mountedRef.current &&
            receipt.provider === "supabase" &&
            args.review_type === "daily"
          ) {
            const unconfirmed =
              unconfirmedClosedDaysRef.current.get(receipt.userId) ??
              new Set<string>();
            unconfirmed.add(args.period_start);
            unconfirmedClosedDaysRef.current.set(receipt.userId, unconfirmed);
          }
          return receipt;
        },
        syncExecutionSession: async (args) => {
          const generation = deviceIdentityGenerationRef.current;
          const receipt = await syncJournaledExecutionSession(client, args);
          const localId = "focus-" + args.client_write_id;
          if (
            receipt.sessionId &&
            generation === deviceIdentityGenerationRef.current &&
            stateRef.current.executionSessions.some(
              (row) =>
                row.id === localId &&
                row.outcome === args.outcome &&
                row.actual_minutes === args.actual_minutes,
            )
          )
            recordReplayAlias("sessions", localId, receipt.sessionId);
          return shown(receipt);
        },
        // Late id resolution: a win journalled while signed out carries only its
        // workflow-local task id. By replay time the account rows have loaded,
        // so the mapping may now exist. If it still does not, the dispatcher
        // keeps the write queued rather than filing it against a guessed area.
        resolveWinIds: (payload) => {
          const workflowTaskId = String(payload.workflow_task_id);
          const task = stateRef.current.tasks.find(
            (candidate) => candidate.id === workflowTaskId,
          );
          return {
            persistedTaskId: persistedIdForLocalId(
              workflowTaskId,
              persistedTaskIdByLocalIdRef.current,
            ),
            persistedAreaId: task
              ? persistedAreaIdForWorkflowId(
                  task.area_id,
                  persistedAreasRef.current,
                )
              : null,
          };
        },
        // Late resolution for a session outcome journalled before its task
        // and block had account ids. A null BLOCK id is left null on purpose:
        // that is the blockless session (audit P0#2), not a missing mapping —
        // the dispatcher tells the two apart by `workflow_block_id`.
        resolveExecutionSessionIds: (payload) => ({
          persistedTaskId: persistedIdForLocalId(
            String(payload.workflow_task_id),
            persistedTaskIdByLocalIdRef.current,
          ),
          persistedBlockId:
            payload.workflow_block_id === null
              ? null
              : persistedIdForLocalId(
                  String(payload.workflow_block_id),
                  persistedBlockIdByLocalIdRef.current,
                ),
        }),
        // Same late resolution for the review's area. Returning null when the
        // area has still not synced is what keeps the review queued rather
        // than filed under no area (see `reviewHandler`).
        resolveReviewAreaId: (payload) =>
          payload.workflow_area_id === null
            ? null
            : persistedAreaIdForWorkflowId(
                String(payload.workflow_area_id),
                persistedAreasRef.current,
              ),

        // --- #737 C1 S3: plans ------------------------------------------
        syncPlanPlacement: async (args) => {
          const result = await placeTimeBlock(client, args);
          return shown({
            userId: result.block?.user_id,
            provider: result.provider,
            refused: result.refused,
            persistedProposalId: result.proposal?.id ?? null,
            persistedBlockId: result.block?.id ?? null,
          });
        },
        onPlanPlacementRefused: (payload, taskId) => {
          session.assertCurrent();
          if (
            !mountedRef.current ||
            snapshotCursor(stateRef.current).epoch !== replayEpoch
          )
            throw new Error(
              "Placement response no longer belongs to this view.",
            );
          const local = stateRef.current.calendarBlocks.find(
            (row) => row.id === payload.workflow_block_id,
          );
          if (
            local?.placement_write_id &&
            local.placement_write_id !== payload.placement_write_id
          )
            return;
          dispatch({
            type: "refusePlacement",
            taskId,
            blockId: payload.workflow_block_id,
            proposalId: payload.workflow_proposal_id,
          });
          setSyncStatus((current) => ({ ...current, placementRefused: true }));
          refused = true;
        },
        resolvePlanPlacementIds: (payload) => ({
          persistedTaskId: persistedIdForLocalId(
            String(payload.workflow_task_id),
            persistedTaskIdByLocalIdRef.current,
          ),
          // Null is a legitimate answer, not a missing mapping: it means the
          // account holds no proposal for this placement and `place_time_block`
          // must mint one.
          persistedProposalId:
            payload.workflow_proposal_id === null
              ? null
              : persistedIdForLocalId(
                  String(payload.workflow_proposal_id),
                  persistedProposalIdByLocalIdRef.current,
                ),
        }),
        // Without this the block would be delivered and still look unsynced to
        // this device, so every later edit, unplan, or focus session on it
        // would fall back to its local-only path.
        recordPlanPlacementIds: (payload, result) => {
          if (payload.workflow_proposal_id && result.persistedProposalId) {
            recordReplayAlias(
              "proposals",
              String(payload.workflow_proposal_id),
              result.persistedProposalId,
            );
          }
          if (payload.workflow_block_id && result.persistedBlockId) {
            recordReplayAlias(
              "blocks",
              String(payload.workflow_block_id),
              result.persistedBlockId,
            );
          }
        },

        // --- #737 C1 S3: triage drafts ----------------------------------
        syncTaskDraftAccept: async (args) => {
          const result = await syncJournaledTaskDraftAccept(client, args);
          return {
            userId: result.task?.user_id,
            provider: result.provider,
            deduplicated: result.deduplicated,
            persistedTaskId: result.task?.id ?? null,
            persistedProposalId: result.proposal?.id ?? null,
            proposedStart: result.proposal?.proposed_start,
            proposedEnd: result.proposal?.proposed_end,
            proposalStatus: result.proposal?.status,
          };
        },
        resolveTaskDraftAcceptIds: (payload) => ({
          persistedAreaId: persistedAreaIdForWorkflowId(
            String(payload.workflow_area_id),
            persistedAreasRef.current,
          ),
          // A null capture id is legitimate — the capture may never have
          // reached the account — so it is left null rather than blocking.
          persistedCaptureId:
            payload.workflow_capture_id === null
              ? null
              : persistedIdForLocalId(
                  String(payload.workflow_capture_id),
                  persistedCaptureIdByLocalIdRef.current,
                ),
        }),
        recordTaskDraftAcceptIds: (payload, result) => {
          deliveredShownWork = true;
          if (result.persistedTaskId) {
            recordReplayAlias(
              "tasks",
              String(payload.workflow_task_id),
              result.persistedTaskId,
              getDeviceAccount() === session.account &&
                result.deduplicated &&
                !result.persistedProposalId &&
                payload.workflow_proposal_id &&
                payload.proposed_start &&
                payload.proposed_end
                ? {
                    id: payload.workflow_proposal_id,
                    start: payload.proposed_start,
                    end: payload.proposed_end,
                  }
                : undefined,
            );
          }
          if (payload.workflow_proposal_id && result.persistedProposalId) {
            recordReplayAlias(
              "proposals",
              String(payload.workflow_proposal_id),
              result.persistedProposalId,
            );
          }
        },

        // --- #737 C1 S5: rollups ----------------------------------------
        syncRollup: async (args) =>
          shown(await syncJournaledRollup(client, args)),
        // Same late resolution as the review's area, and the same rule: a
        // rollup whose area still has no account id waits rather than being
        // filed against a guess. `rollup_summaries.area_id` is NOT NULL, so
        // "no area" is not even an available answer here.
        resolveRollupAreaId: (payload) =>
          persistedAreaIdForWorkflowId(
            String(payload.workflow_area_id),
            persistedAreasRef.current,
          ),

        // --- #737 C1 S5: the compensating actions -----------------------
        // These only ever run for an undo whose original ALREADY reached the
        // account — a queued original is annulled before dispatch, without a
        // network call. So they are real server undos, not cancellations.
        syncPlanUnplacement: async (args) => {
          const result = await unplanCalendarBlock(client, args.block_id);
          return shown({ provider: result.provider });
        },
        findPlacementBlockId: (key, proposalId) =>
          findPlacedCalendarBlockIdByClientWriteId(client, key, proposalId),
        closedTaskHasNoBlocks: (taskId) =>
          closedTaskHasNoBlocks(client, taskId),
        resolvePlacementTaskId: (blockId) => {
          const taskId = stateRef.current.calendarBlocks.find(
            (row) => row.id === blockId,
          )?.task_id;
          return taskId
            ? persistedIdForLocalId(taskId, persistedTaskIdByLocalIdRef.current)
            : null;
        },
        resolvePlanUnplacementBlockId: async (payload) =>
          persistedIdForLocalId(
            String(payload.workflow_block_id),
            persistedBlockIdByLocalIdRef.current,
          ),
        syncTaskDrop: async (args) => {
          const result = await applyTaskReviewTransition(
            client,
            args.task_id,
            "dropped",
          );
          return shown({ provider: result.provider });
        },
        resolveTaskDropTaskId: async (payload) =>
          persistedIdForLocalId(
            String(payload.workflow_task_id),
            persistedTaskIdByLocalIdRef.current,
          ),

        // --- calendar hunt #4: proposal time edits -----------------------
        isProposalTaskDropped: (localId, accountId) =>
          stateRef.current.tasks.some(
            (task) =>
              task.id === (accountId ?? localId) && task.status === "dropped",
          ),
        onProposalDecided: (change) => {
          session.assertCurrent();
          if (
            mountedRef.current &&
            snapshotCursor(stateRef.current).epoch === replayEpoch
          ) {
            reportProposalDecision(submitted, change);
            refused = true;
          }
        },
        onProposalSkipped: ({ reason, taskId, accountTaskId, proposalId }) => {
          session.assertCurrent();
          if (
            !mountedRef.current ||
            snapshotCursor(stateRef.current).epoch !== replayEpoch
          )
            return;
          dispatch({
            type: "retireUnsentProposal",
            taskId: accountTaskId ?? taskId,
            proposalId,
          });
          // The block that made this draft unneeded may not be on screen yet.
          refused = true;
          if (!reason) return;
          const task = stateRef.current.tasks.find(
            (row) => row.id === taskId || row.id === accountTaskId,
          );
          setDroppedProposal({ skipped: { reason, taskTitle: task?.title } });
        },
        resolveProposalTaskId: (id) =>
          persistedIdForLocalId(id, persistedTaskIdByLocalIdRef.current),
        syncProposalCreate: async (args) => {
          const result = shown(await createTimeBlockProposal(client, args));
          return {
            provider: result.provider,
            persistedProposalId: result.proposal.id,
            proposedStart: result.proposal.proposed_start,
            proposedEnd: result.proposal.proposed_end,
            proposalStatus: result.proposal.status,
          };
        },
        recordProposalCreateId: (localId, accountId) =>
          recordReplayAlias("proposals", localId, accountId),
        syncProposalReject: (id) => rejectTimeBlockProposal(client, id),
        syncQueuedProposalReject: async (id, owner) =>
          shown(
            await rejectQueuedProposal(
              client,
              id,
              owner,
              () =>
                mountedRef.current &&
                session.isCurrent() &&
                !captureDeliveryPaused.current,
            ),
          ),
        syncProposalEdit: async (args) => {
          const result = await editTimeBlockProposal(client, args.proposal_id, {
            proposed_start: args.proposed_start,
            proposed_end: args.proposed_end,
          });
          return shown({ provider: result.provider });
        },

        // --- calendar hunt #3: review transitions ------------------------
        syncTaskReview: async (args) => {
          const result = await applyTaskReviewTransition(
            client,
            args.task_id,
            args.target_status,
          );
          return shown({ provider: result.provider });
        },
        resolveTaskReviewTaskId: async (payload) =>
          persistedIdForLocalId(
            String(payload.workflow_task_id),
            persistedTaskIdByLocalIdRef.current,
          ),

        // --- #960 defect 3: raw captures ---------------------------------
        syncCaptureWrite: async (payload, clientCaptureId) => {
          if (captureDeliveryPaused.current)
            throw new Error("Sign in before syncing captures.");
          return replayCapture(client, payload, clientCaptureId);
        },
        // Without this the local optimistic capture would never learn its
        // account id and would sit alongside its own account twin forever
        // once `syncPersistedWorkflowRows` next loads it (`mergePersistedRows`
        // only retires a local row whose alias is recorded).
        recordCaptureId: (payload, result) => {
          deliveredShownWork = true;
          if (result.captureId) {
            recordReplayAlias(
              "captures",
              payload.workflow_capture_id,
              result.captureId,
            );
          }
        },
      });
      // Reconnect and mount replay can run without a placement caller.
      // Their journal readback only loads daily evidence, not task status.
      if (
        (refused ||
          (readAfterDelivery && deliveredShownWork && result.synced > 0)) &&
        mountedRef.current &&
        snapshotCursor(stateRef.current).epoch === replayEpoch
      ) {
        session.assertCurrent();
        if (!readAfterDelivery) {
          await syncPersistedWorkflowRows(client);
          return result;
        }
        // The journal is safe either way, but a screen that could not be
        // refreshed must not be reported as synced.
        try {
          // `preserveLocalOnlyWhilePending` needs a fresh count, see
          // `markAccountSynced`. This pass may not have sent everything.
          await refreshPendingLocalChanges();
          await syncPersistedWorkflowRows(client, undefined, {
            preserveLocalOnlyWhilePending: true,
          });
        } catch (error) {
          // A read that belongs to an account no longer here reports nothing.
          session.assertCurrent();
          if (mountedRef.current) markPersistedLoadFailure(error);
          return { ...result, readFailed: true };
        }
      }
      return result;
    },
    [
      recordAccountAlias,
      reportProposalDecision,
      readDeliveredWork,
      persistedAreaIdForWorkflowId,
      dispatch,
      notices,
      syncPersistedWorkflowRows,
      refreshPendingLocalChanges,
      markPersistedLoadFailure,
    ],
  );

  const applyWorkflowState = createApplyWorkflowState(stateRef, dispatch);

  const persistenceEpoch = snapshotCursor(stateRef.current).epoch;
  const persistenceStillCurrent = () =>
    mountedRef.current &&
    snapshotCursor(stateRef.current).epoch === persistenceEpoch;
  const persistenceOps: PersistenceSyncOps = createPersistenceSync({
    proposalSaves: proposalSaves.current,
    resolvePlacementProposal: (blockId) => {
      const block = stateRef.current.calendarBlocks.find(
        (row) => row.id === blockId,
      );
      return block?.proposal_id
        ? accountProposalIdIn(
            stateRef.current,
            block.proposal_id,
            persistedProposalIdByLocalIdRef.current,
          )
        : null;
    },
    resolveCaptureKey: (captureId) =>
      stateRef.current.captureItems.find((row) => row.id === captureId)
        ?.client_capture_id ?? undefined,
    resolveAccept: (taskId) => {
      const task = stateRef.current.tasks.find((row) => row.id === taskId);
      return (
        task && {
          key: task.accept_write_id,
          proposalId: task.accept_proposal_id,
        }
      );
    },
    resolvePlacementKey: (blockId) =>
      stateRef.current.calendarBlocks.find((row) => row.id === blockId)
        ?.placement_write_id,
    captureDeliveryPaused: () =>
      captureDeliveryPaused.current || !persistenceStillCurrent(),
    persistedAreasRef,
    persistedCaptureIdByLocalIdRef,
    persistedTaskIdByLocalIdRef,
    persistedProposalIdByLocalIdRef,
    persistedBlockIdByLocalIdRef,
    persistedSessionIdByLocalIdRef,
    selectedAreaId,
    pageAccount: () => stateRef.current.snapshotOwnership?.userId,
    resolveWorkflowAreaId: (areaId) => snapshotAreaId(stateRef.current, areaId),
    recordAccountAlias: (...args) => {
      if (persistenceStillCurrent()) recordAccountAlias(...args);
    },
    registerDraftTransfer: (draftId, taskId, proposalId) => {
      if (persistenceStillCurrent())
        dispatch({
          type: "registerDraftTransfer",
          draftId,
          taskId,
          proposalId,
        });
    },
    onProposalDecided: (change) => {
      if (persistenceStillCurrent())
        reportProposalDecision(stateRef.current, change);
    },
    markLocalOnly: (...args) => {
      if (persistenceStillCurrent()) markLocalOnly(...args);
    },
    markDeviceStorageBlocked: (...args) => {
      if (persistenceStillCurrent()) markDeviceStorageBlocked(...args);
    },
    replayJournaledWrites,
    markPersistedLoadFailure: (...args) => {
      if (persistenceStillCurrent()) markPersistedLoadFailure(...args);
    },
    syncPersistedWorkflowRows: async (...args) => {
      if (persistenceStillCurrent()) await syncPersistedWorkflowRows(...args);
    },
  });

  // S7 (#259), made durable by #737-A slice 2. Only ever called on explicit
  // confirm (never on skip).
  //
  // THE ORDER IS THE POINT. This used to open with `if (!client) return;`, so
  // a win confirmed while signed out or in mock mode was written NOWHERE while
  // the UI said "Win logged" and the fallback banner said it was "saved on
  // this device". Now the device journal is written FIRST and the account
  // write is a replay of it, so:
  //
  //  - "saved on this device" is true before the user is told it, and a new
  //    tab can read the win back out of the journal;
  //  - a win confirmed offline reaches the account on the next replay;
  //  - if the device itself refuses to hold it, the caller learns the write
  //    failed instead of being told a comforting lie.
  const confirmWin = useCallback(
    async (input: {
      taskId: string;
      title: string;
      detail?: string | null;
    }): Promise<WinConfirmResult> => {
      const title = input.title.trim();
      if (title.length === 0) return "failure";

      const task = stateRef.current.tasks.find((t) => t.id === input.taskId);
      const persistedTaskId = accountTaskIdIn(
        stateRef.current,
        input.taskId,
        persistedTaskIdByLocalIdRef.current,
      );
      const persistedAreaId = task
        ? persistedAreaIdForWorkflowId(task.area_id, persistedAreasRef.current)
        : null;
      // Pinned here, at the moment the user confirmed. Replay may not run
      // until tomorrow; a win confirmed at 23:50 must not be filed under the
      // following day.
      //
      // #737 C1 S5: and pinned to the user's LOCAL calendar day. This was
      // `new Date().toISOString().slice(0, 10)` — the UTC day — which is the
      // same defect #775 fixed for `period_start` and #778 flagged here as the
      // next instance of the pattern. It matters precisely where wins are
      // harvested: the Close moment counts its day with `localIsoDate`, so
      // west of Greenwich every evening win was filed under TOMORROW and
      // vanished from the very surface that logged it.
      const occurredAt = localIsoDate(new Date());

      let journalled;
      try {
        journalled = await journalWinWrite({
          workflowTaskId: input.taskId,
          persistedTaskId,
          persistedAreaId,
          acceptWriteId: task?.accept_write_id,
          title,
          detail: input.detail ?? null,
          occurredAt,
        });
      } catch {
        // No IndexedDB. The win is genuinely nowhere; say so and let the
        // caller withhold its success copy.
        markDeviceStorageBlocked();
        return "failure";
      }

      try {
        await replayJournaledWrites();
      } catch {
        // Best-effort: the win stays journalled and the next replay retries.
      }

      if (await hasPendingWrite(journalled.client_write_id)) {
        markLocalOnly(savedOnThisDeviceAndSendingBanner("Your win"));
        return "device-only";
      }

      markAccountSynced();
      return "persisted";
    },
    [
      markAccountSynced,
      markDeviceStorageBlocked,
      markLocalOnly,
      replayJournaledWrites,
      persistedAreaIdForWorkflowId,
    ],
  );

  // FR-031 slice 5 — task-map draft generation/approve/completion actions.
  // Extracted to workflowContext/taskMapDraft.ts (issue #590 slice 4); this
  // custom hook is a contiguous run of the same four useCallback hooks that
  // used to live inline here, called unconditionally at this same position
  // so the flattened hook order is unchanged.
  const {
    requestTaskMapDraftAction,
    dismissTaskMapDraftAction,
    approveTaskMapDraftAction,
    toggleTaskMapNodeCompletionAction,
  } = useTaskMapDraftActions({
    dispatch,
    taskMapDraftRef,
    setTaskMapDraft,
    stateRef,
    isActive: () => mountedRef.current,
    persistedAreasRef,
    persistedTaskIdByLocalIdRef,
    askAccountTaskId: persistenceOps.askAccountTaskId,
    markLocalOnly,
    syncPersistedWorkflowRows,
  });

  // S8 (#260, extended #486): persist a user-APPROVED rollup (NS-INV-4 —
  // dismissed drafts never reach here). `periodType` is caller-supplied
  // (weekly and monthly rollups share this exact persistence path — no new
  // write path per #486).
  //
  // #737 C1 S5 — MADE TRUE. This was the last member of the wins/reviews
  // family still opening with `if (!client) return;` and still ending in a
  // `markLocalOnly(savedOnThisDeviceBanner("Your rollup"))` over a write that
  // had happened NOWHERE: not on the device, not in the account. S2's report
  // flagged it as a standing falsehood and this closes it on S2's own
  // pattern — the device journal first, the account write as a replay of it —
  // so "saved on this device" is true before the user is told it, another tab
  // can read the rollup back, and a rollup approved offline reaches the
  // account on the next replay.
  const confirmRollup = useCallback(
    async (input: {
      areaId: string;
      periodType: "week" | "month";
      periodStart: string;
      periodEnd: string;
      summary: RollupSummaryContent;
    }) => {
      // Resolved if known, left to replay if not — the win/review rule. It is
      // no longer a reason to give up on the write: `rollupHandler` re-resolves
      // it and keeps the entry queued until the area has an account id.
      const persistedAreaId = persistedAreaIdForWorkflowId(
        input.areaId,
        persistedAreasRef.current,
      );

      let journalled;
      try {
        journalled = await journalRollupWrite({
          workflowAreaId: input.areaId,
          persistedAreaId,
          periodType: input.periodType,
          // Period bounds come from the caller's rollup draft and are already
          // pinned to the period they summarise; nothing here re-derives a day
          // from the replay clock.
          periodStart: input.periodStart,
          periodEnd: input.periodEnd,
          summary: input.summary,
        });
      } catch {
        // No IndexedDB. The rollup is genuinely nowhere — say so rather than
        // claiming the device has it.
        markDeviceStorageBlocked();
        return;
      }

      try {
        await replayJournaledWrites();
      } catch {
        // Best-effort: the rollup stays journalled and the next replay retries.
      }

      if (await hasPendingWrite(journalled.client_write_id)) {
        markLocalOnly(savedOnThisDeviceAndSendingBanner("Your rollup"));
        return;
      }

      markAccountSynced();
    },
    [
      markAccountSynced,
      markDeviceStorageBlocked,
      markLocalOnly,
      replayJournaledWrites,
      persistedAreaIdForWorkflowId,
    ],
  );

  // #486: read-only fetch of this user's already-APPROVED rollups, resolved
  // to workflow-scoped area ids (same mapping `confirmRollup` writes through)
  // so callers can group/compare without knowing about persisted area ids.
  // Reuses `listRollupSummaries` (S8, previously unused outside tests) — no
  // new persistence path. Mock/preview (no client) returns an empty list, the
  // same "nothing to show" the rest of the rollup surface already treats as
  // honest, not degraded.
  //
  // #737 C1 re-score ROUND 2 GAP 2: the mapping here is a BEST EFFORT, not the
  // answer. It runs when the fetch resolves, and the fetch usually beats
  // hydration, so `persistedAreasRef.current` is routinely still empty and the
  // resolution falls through to the raw uuid. That is why every row now also
  // carries `areaIdAliases` with the persisted uuid it was read with: the
  // consumer finishes the resolution at USE, against a live area map, in a
  // memo that recomputes when hydration lands. The mapped `area_id` stays
  // because the monthly composer looks the area LABEL up by it.
  const listApprovedRollups = useCallback(async (): Promise<
    ApprovedRollupSummary[]
  > => {
    const client = createSupabaseBrowserClient();
    if (!client) return [];

    try {
      const result = await listRollupSummaries(client);
      return result.rollupSummaries.map((row) => ({
        ...row,
        area_id:
          workflowAreaIdForPersistedAreaId(
            row.area_id,
            persistedAreasRef.current,
          ) ?? row.area_id,
        areaIdAliases: [row.area_id],
      }));
    } catch {
      return [];
    }
  }, []);

  // S9 (#261): a stable key for a (policy, area) proposal so a decided proposal
  // is hidden without a reload. Mirrors the scan's grouping.
  const policyProposalKey = (candidate: PolicyChangeCandidate) =>
    policyDecisionKey(candidate.policyIdentifier, candidate.areaId);

  // Override-pattern proposals still awaiting the user's decision this session.
  const overridePolicyProposals = buildPolicyProposals(overrideRecords).filter(
    (candidate) => !decidedPolicyKeys.has(policyProposalKey(candidate)),
  );

  // Record the user's decision on a policy proposal (propose->approve). Nothing
  // mutates a default — the suggestion_record IS the recorded decision — and the
  // proposal leaves the surface. Fire-and-forget write (NS-INV-3).
  const decideOverridePolicyProposal = useCallback(
    (candidate: PolicyChangeCandidate, decision: "accepted" | "declined") => {
      recordPolicyProposalDecision(createSupabaseBrowserClient(), {
        area_id: candidate.areaId,
        policy_identifier: candidate.policyIdentifier,
        decision,
        evidence: candidate.evidence,
        examined: candidate.examined,
        override_count: candidate.overrideCount,
        latest_override_type: candidate.latestOverrideType,
        resolved_at: new Date().toISOString(),
      });
      setDecidedPolicyKeys((current) => {
        const next = new Set(current);
        next.add(policyProposalKey(candidate));
        return next;
      });
    },
    [],
  );

  // The adjusted default duration for a task in `areaId`, once the user has
  // accepted a recalibration for that area — else null (planning uses the raw
  // estimate). Maps the workflow area id to its persisted id (profiles are keyed
  // by the persisted area) before the lookup. This is the read side of
  // apply-on-accept: proposals default to this value.
  const appliedDurationForArea = useCallback(
    (areaId: string | null, estimateMinutes: number) =>
      applyStoredDuration(
        durationProfiles,
        areaId
          ? persistedAreaIdForWorkflowId(areaId, persistedAreasRef.current)
          : null,
        estimateMinutes,
      ),
    [durationProfiles, persistedAreaIdForWorkflowId],
  );

  // The sourced duration recalibration for a proposal in `areaId`, or null when
  // the area's actuals don't justify one — OR when the user has already accepted
  // a recalibration for this area (the multiplier is applied now, so the card
  // stops nagging; E2-style suppression). Reads the live reducer state (not
  // stateRef, which lags a render behind) because this is called during render.
  const recalibrationForProposal = useCallback(
    (areaId: string | null, estimateMinutes: number) => {
      const persistedAreaId = areaId
        ? persistedAreaIdForWorkflowId(areaId, persistedAreasRef.current)
        : null;
      if (durationProfileForArea(durationProfiles, persistedAreaId))
        return null;
      return buildProposalRecalibration(
        state.executionSessions,
        areaId,
        estimateMinutes,
      );
    },
    [state.executionSessions, durationProfiles, persistedAreaIdForWorkflowId],
  );

  // Decide a shown recalibration. On accept it ACTS: (1) records the decision
  // (NS-INV-3), (2) persists a per-area duration profile so future proposals in
  // the area default to the adjusted duration, and (3) retimes THIS pending
  // proposal to the adjusted duration immediately (it has no block yet — the
  // card only renders on proposed/edited proposals — so this is a purely local
  // timing edit, no scheduled/Google-backed block to touch). Dismiss records the
  // decision and changes nothing. A plain handler (not useCallback) — it fires on
  // click, never during render, and reuses the render-recreated persist helpers.
  const decideDurationRecalibration = (
    input: {
      proposalId: string;
      proposedStart: string;
      areaId: string | null;
      recalibration: ProposalRecalibrationVM;
    },
    decision: "accepted" | "dismissed",
  ) => {
    if (!persistenceStillCurrent()) return;
    if (captureDeliveryPaused.current) {
      markLocalOnly(
        "Timing choice not saved. Confirm your account and try again.",
      );
      return;
    }
    const client = createSupabaseBrowserClient();
    recordDurationRecalibrationDecision(client, {
      area_id: input.areaId,
      decision,
      multiplier: input.recalibration.recalibration.multiplier,
      sample_count: input.recalibration.recalibration.sampleCount,
      estimate_minutes: input.recalibration.estimateMinutes,
      adjusted_minutes: input.recalibration.adjustedMinutes,
      resolved_at: new Date().toISOString(),
    });

    if (decision !== "accepted") return;

    const multiplier = input.recalibration.recalibration.multiplier;
    const sampleCount = input.recalibration.recalibration.sampleCount;
    const persistedAreaId = input.areaId
      ? persistedAreaIdForWorkflowId(input.areaId, persistedAreasRef.current)
      : null;

    // Persist + optimistically apply the area profile so the suppression and
    // future-proposal default take effect immediately. Only a real persisted
    // area id can back the FK; demo/unmapped areas still retime locally below.
    if (persistedAreaId && isUuid(persistedAreaId)) {
      setDurationProfiles((current) => {
        const rest = current.filter(
          (profile) =>
            !(
              profile.area_id === persistedAreaId &&
              profile.task_type === AREA_DURATION_TASK_TYPE
            ),
        );
        return [
          ...rest,
          {
            id: crypto.randomUUID(),
            user_id: NIL_UUID,
            area_id: persistedAreaId,
            task_type: AREA_DURATION_TASK_TYPE,
            estimate_stats_json: { multiplier, sample_count: sampleCount },
            sample_count: sampleCount,
            last_updated_at: new Date().toISOString(),
          },
        ];
      });
      if (client) {
        void upsertDurationProfile(client, {
          area_id: persistedAreaId,
          task_type: AREA_DURATION_TASK_TYPE,
          estimate_stats: { multiplier, sample_count: sampleCount },
          sample_count: sampleCount,
        }).catch(() => {
          // Non-fatal: the profile stays applied locally this session and is
          // re-derived from actuals next time; a write failure never blocks.
        });
      }
    }

    // Retime this pending proposal to the adjusted duration now (immediate
    // "act for me"), reusing the proven edit-timing path.
    const previous = stateRef.current;
    const proposedEnd = new Date(
      new Date(input.proposedStart).getTime() +
        input.recalibration.adjustedMinutes * 60 * 1000,
    ).toISOString();
    const next = updateProposal(previous, input.proposalId, {
      proposed_start: input.proposedStart,
      proposed_end: proposedEnd,
      rationale: `Sized to your area actuals (${multiplier}x).`,
    });
    if (next === previous) return;
    applyWorkflowState(next);
    const editedProposal =
      next.timeBlockProposals.find(
        (proposal) => proposal.id === input.proposalId,
      ) ?? null;
    if (editedProposal) {
      void persistenceOps.persistEditedLocalProposal(editedProposal).catch(
        proposalFailureHandler({
          id: editedProposal.id,
          edit: editedProposal,
        }),
      );
    }
  };

  // Extracted to workflowContext/calendarApproval.ts (issue #590 slice 4) —
  // these are plain functions (no hooks), so this factory call can sit here
  // without affecting hook order. Binding invariant preserved unchanged: no
  // external calendar write without explicit UI approval.
  const calendarApprovalOps = createCalendarApproval({
    stateRef,
    persistedProposalIdByLocalIdRef,
    persistedBlockIdByLocalIdRef,
    recordAccountAlias,
    applyWorkflowState,
    syncPersistedWorkflowRows,
    markPersistedLoadFailure,
  });

  useEffect(() => {
    const restored = loadStoredStateFromSession();
    let restoredState = restored.state;
    // An account snapshot must not paint during the initial identity check.
    const draftOwner = (
      restoredState as (WorkflowState & { draftOwner?: unknown }) | null
    )?.draftOwner;
    const priorOwner =
      restoredState?.snapshotOwnership?.userId ??
      (typeof draftOwner === "string" && draftOwner.trim() ? draftOwner : null);
    const configured = !!createSupabaseBrowserClient()?.auth;
    try {
      localNoteKey.current = separateCaptureNote(
        priorOwner,
        configured,
        !!restoredState && !restored.storageBlocked,
      );
    } catch {
      // Never let a guest read or overwrite the original after a failed move.
      localNoteKey.current = LOCAL_NOTE;
      tabBlockedRef.current = true;
      markDeviceStorageBlocked();
    }
    if (!configured) {
      // A local-only reload cannot confirm the prior account. Separate its
      // work before the guest view or guest draft mirror can read it.
      if (restoredState && priorOwner) {
        restoredState = parkAccountTab(
          restoredState,
          priorOwner,
          tabCopiesRef.current,
          () => {
            tabBlockedRef.current = true;
            markDeviceStorageBlocked();
          },
          false,
          undefined,
          tabBlockedRef.current,
        );
      }
      const local = { owner: null };
      draftSessionRef.current = local;
      setDraftSession(local);
    } else if (restoredState && priorOwner) {
      initialOwnerRef.current = priorOwner;
      unconfirmedOwnerRef.current = true;
      restoredState = parkAccountTab(
        restoredState,
        priorOwner,
        tabCopiesRef.current,
        markDeviceStorageBlocked,
        true,
      );
    } else if (restoredState?.taskDrafts.length) {
      const marker = (restoredState as WorkflowState & { draftOwner?: unknown })
        .draftOwner;
      const drafts = restoredState.taskDrafts;
      if (typeof marker === "string" || marker === null) {
        heldDraftsRef.current.set(marker, drafts);
        // Keep a reloadable copy until IndexedDB confirms the transaction.
        try {
          const backup = STORAGE_KEY + ".drafts." + JSON.stringify(marker);
          window.sessionStorage.setItem(backup, JSON.stringify(drafts));
          void reconcileStoredTaskDrafts(drafts, marker)
            .then(() => {
              if (
                window.sessionStorage.getItem(backup) === JSON.stringify(drafts)
              )
                window.sessionStorage.removeItem(backup);
            })
            .catch(() => markDeviceStorageBlocked());
        } catch {
          tabBlockedRef.current = true;
          markDeviceStorageBlocked();
        }
      } else unassignedDraftsRef.current = drafts;
      restoredState = { ...restoredState, taskDrafts: [] };
    }
    if (restored.storageBlocked) {
      setSyncStatus((current) => ({
        ...current,
        storage: "blocked",
        message: DEVICE_STORAGE_BLOCKED,
        pendingLocalChanges: true,
      }));
    }
    if (restoredState) {
      // #853: the persist paths read these per-mount refs, which a reload
      // empties. Refill them from the alias record that rode sessionStorage,
      // or an action taken before the first sync cannot name its account row.
      // `sessions` is left out on purpose: no persist path reads its ref (a
      // focus-session outcome is filed by its task and block).
      const restoredAliasRefs = {
        captures: persistedCaptureIdByLocalIdRef,
        tasks: persistedTaskIdByLocalIdRef,
        proposals: persistedProposalIdByLocalIdRef,
        blocks: persistedBlockIdByLocalIdRef,
      } as const;
      for (const [family, ref] of Object.entries(restoredAliasRefs)) {
        const aliases =
          restoredState.accountIdByLocalId?.[
            family as keyof typeof restoredAliasRefs
          ] ?? {};
        for (const [localId, accountId] of Object.entries(aliases)) {
          if (!ref.current.has(localId)) ref.current.set(localId, accountId);
        }
      }
      dispatch({ type: "hydrate", state: restoredState });
      setSelectedAreaId((current) => {
        // #691: `null` = explicit All-areas choice; keep it (see
        // applyPersistedAreas).
        if (
          current === null ||
          restoredState.areas.some((area) => area.id === current)
        ) {
          return current;
        }
        return restoredState.areas[0]?.id ?? null;
      });
    }
    // #691: restore the persisted area selection (single persistence point —
    // LifeOSCockpit's own localStorage copy is retired). Runs after the
    // state reconcile above so the stored selection wins; an id no longer in
    // the area list is ignored (the default/reconciled value stands).
    const storedSelection = loadStoredSelectedAreaId();
    if (storedSelection === null) {
      setSelectedAreaId(null);
    } else if (typeof storedSelection === "string") {
      const areas = restoredState?.areas ?? stateRef.current.areas;
      if (areas.some((area) => area.id === storedSelection)) {
        setSelectedAreaId(storedSelection);
      }
    }
    // C2-S8 (#687 finding 1): `?area=` OUTRANKS the stored device preference
    // above — a shared link or a bookmark carrying a specific area must win
    // over whatever THIS device remembered last time, matching how every
    // other URL-visible piece of moments state (moment, sheet, capture,
    // palette) already treats its own URL param as the top tier. Lives in
    // THIS effect, not `selectedAreaId`'s own `useState` initializer above
    // (where `resolvedInitialMoment` puts the equivalent moment-tier check,
    // avoiding a one-frame flash) — deliberately: that initializer runs
    // during SSR too, where `window` does not exist, and `WorkflowProvider`
    // is mounted once in the root layout with no `searchParams` prop to read
    // instead (unlike `page.tsx`'s `deepLink`, which IS available identically
    // on the server and the first client render — see TodayMoments.tsx's own
    // C2-S8 comment for the hydration bug that exact gap caused for `moment`).
    // Reading `window.location` in the state initializer here would
    // reintroduce that same class of bug for `selectedAreaId` (the accent
    // color and AreaSelector's own label text would differ between the
    // server's default-first-area render and the client's URL-resolved one).
    // Client-only, post-hydration correction — a brief default-area flash,
    // the same tradeoff `useSheetUrlState`/`useOverlayUrlState` already
    // accept for their own deferred adoption — is the safe choice here. An
    // area id the URL names that is not in the live list is left alone
    // (not applied); TodayMoments' own scrub effect (mirroring its
    // `?sheet=`/`?capture=`/`?palette=` scrub) strips the stale param from
    // the address bar once the moments UI mounts.
    //
    // PATHNAME-GATED (caught red-first against real e2e, not guessed):
    // `WorkflowProvider` mounts once in the root layout, so this effect runs
    // on EVERY route (`/login`, `/settings/areas`, the demoted stage-route
    // shims), not only the moments home — unlike `moment`/`sheet`/`overlay`,
    // whose read/write mechanisms live entirely inside `TodayMoments.tsx`
    // and so simply never run anywhere else. `?area=` is a moments-home URL
    // param; reading (and, in the effect below, writing) it on any other
    // route would plant it on a URL that has nothing to do with it — e.g. a
    // direct `/login` visit picking up `?area=area-main-job` from nothing
    // the user did. `isMomentsHomePathname()` is the one guard both this
    // read and the write effect below share.
    if (typeof window !== "undefined" && isMomentsHomePathname()) {
      const urlAreaId = parseAreaParam(
        new URLSearchParams(window.location.search).get("area"),
      );
      if (urlAreaId === null) {
        setSelectedAreaId(null);
      } else if (typeof urlAreaId === "string") {
        const areas = restoredState?.areas ?? stateRef.current.areas;
        if (areas.some((area) => area.id === urlAreaId)) {
          setSelectedAreaId(urlAreaId);
        }
      }
    }
    setHasHydratedFromStorage(true);
  }, [dispatch, markDeviceStorageBlocked]);

  /**
   * Audit P0#4 — read the DEVICE tier of "which days are closed" back out of
   * the pending-write journal.
   *
   * This is the tier that makes the verdict honest offline and signed out. A
   * close made with no account reachable is journalled, never sent, and stays
   * in IndexedDB; without this read the Close moment would show its verdict
   * once and then forget it on the next reload — the audit's finding again,
   * one reload later. Reading the journal (rather than remembering in React)
   * also means the verdict and the write agree by construction: if the entry
   * is gone the account took it, and the account tier answers instead.
   *
   * Best-effort, like `refreshUnsyncedCount`: a device that cannot hold the
   * journal at all has already told the user so via `markDeviceStorageBlocked`.
   *
   * #960 review finding 1: relocated ABOVE `runAccountSync` (it used to sit
   * with the offline-queue drain, much further down this file) so
   * `runAccountSync` can call it after its own ordered replay without a
   * forward reference — its own dependency array is `[]`, so nothing about
   * moving it changes what it closes over.
   *
   * #967 visibility: also derives `syncStatus.pendingSaveFailed` from the
   * SAME `listPendingWrites()` read — `markPendingWriteAttemptFailed`
   * (`pendingWriteJournal.ts`) already stamps a write `last_attempt_failed`
   * the moment a replay attempt for it throws, but nothing before this read
   * it back out. Reusing this read (rather than a new one) means the flag
   * moves on exactly this function's existing lifecycle: mount, every
   * replay drain, `online`, and every individual write-failure path that
   * already calls this in its own `finally`. Best-effort like everything
   * else in this function: a failed read leaves the flag exactly as it was,
   * never inventing a clear or a new failure. Its application is also
   * generation-gated (see `pendingSaveFailedGenerationRef`'s own comment) —
   * this function's own reads race the narrower `refreshPendingSaveFailed`
   * below and each other exactly the same way.
   *
   * #967 follow-up review, finding 2: the other three arrays this function
   * derives (logged wins, completed session days, rollup keys) are NOT
   * account-tier-free the way the original #967 visibility comment here
   * claimed — `momentsViewModel/close.ts` unions `journalledLoggedWins` with
   * `accountLoggedWins`, and `journalledCompletedSessionDays` with the
   * account-loaded execution state; `useCloseMomentRollups.ts` unions
   * `journalledRollupKeys` with `allRollupSummaries`. Each has exactly the
   * same "both tiers momentarily empty" shape `journalledClosedDays` has —
   * this function has always updated all four unconditionally here (its
   * pre-#967-visibility shape), and `runAccountSync`'s OWN post-replay call
   * site is what stays responsible for not calling this whole function
   * until the matching account-tier read has actually happened; see that
   * call site's own comment. This function does not, and must not, try to
   * partially skip its own four arrays — `refreshPendingSaveFailed` exists
   * as a SEPARATE, narrower function precisely so the new flag can update
   * without that risk, rather than growing an option here that could be
   * mis-used to skip fewer of the four than a caller intended.
   */
  const refreshJournalledDurableState = useCallback(async () => {
    // A peer notification may begin another full read before this one settles.
    const journalRead = ++journalStateReadRef.current;
    // #967 follow-up review, finding 1: captured before this read starts —
    // see `pendingSaveFailedGenerationRef`'s own comment.
    const myPendingSaveFailedGeneration =
      ++pendingSaveFailedGenerationRef.current;
    const session = guardDeviceAccount();
    const account = session.account;
    try {
      // W3-16 #1: another account's held work is never shown to this one.
      const queued = await listPendingWrites();
      const pending = visibleToAccount(queued, account);
      // See `mountedRef`'s note above the ref/refs block — a provider
      // unmounted while this read was in flight must not touch state. One
      // check covers every setter below: none of them awaits between here
      // and the end of this try block.
      if (!mountedRef.current) return;
      session.assertCurrent();
      // Keep evidence from this owner-bound read too: the narrower period
      // snapshot before replay can fail even when this read succeeded.
      const newlyObservedDays: string[] = [];
      if (typeof account === "string") {
        const unconfirmed =
          unconfirmedClosedDaysRef.current.get(account) ?? new Set<string>();
        for (const write of pending) {
          if (write.entity !== "review" || write.owner_user_id !== account)
            continue;
          const payload = write.payload as {
            review_type?: unknown;
            period_start?: unknown;
          };
          if (
            payload.review_type === "daily" &&
            typeof payload.period_start === "string" &&
            !unconfirmed.has(payload.period_start)
          ) {
            unconfirmed.add(payload.period_start);
            newlyObservedDays.push(payload.period_start);
          }
        }
        if (unconfirmed.size > 0)
          unconfirmedClosedDaysRef.current.set(account, unconfirmed);
      }
      // A newer successful snapshot owns the replaceable arrays. An older
      // read may still be the only witness to a close already sent by a peer.
      if (journalRead < lastAppliedJournalReadRef.current) {
        if (newlyObservedDays.length) {
          setJournalledClosedDays((days) => [
            ...new Set([...days, ...newlyObservedDays]),
          ]);
        }
        return;
      }
      lastAppliedJournalReadRef.current = journalRead;
      // Restore tracking on reload, without borrowing another owner's keys.
      for (const write of pending) {
        if (
          account &&
          write.owner_user_id === account &&
          (write.entity === "proposal_edit" ||
            write.entity === "proposal_reject")
        )
          proposalSaves.current.queuedChanges.add(write.client_write_id);
      }
      setJournalledClosedDays([
        ...new Set([
          ...pending
            .filter((write) => write.entity === "review")
            .map(
              (write) =>
                (write.payload as { period_start?: unknown }).period_start,
            )
            .filter((day): day is string => typeof day === "string"),
          ...(typeof account === "string"
            ? (unconfirmedClosedDaysRef.current.get(account) ?? [])
            : []),
        ]),
      ]);
      // #737 C1 re-score GAP 1. Read out of the SAME `listPendingWrites()`
      // pass, and therefore on exactly the same lifecycle as the closed days
      // above (mount, after every replay drain, and on `online`). That is not
      // tidiness: a win logged offline and then drained must stop being
      // reported as device-only in the same beat the drain finishes, or the
      // Close moment shows a stale tier — which is the audit's finding again,
      // one refresh later.
      setJournalledLoggedWins(
        pending
          .filter((write) => write.entity === "win")
          .map((write) => write.payload as Record<string, unknown>)
          .filter(
            (
              payload,
            ): payload is {
              workflow_task_id: string;
              persisted_task_id?: unknown;
              title: string;
              occurred_at: string;
            } =>
              typeof payload.workflow_task_id === "string" &&
              typeof payload.title === "string" &&
              typeof payload.occurred_at === "string",
          )
          // BOTH id spaces, because the journal deliberately stores both and
          // the task can cross the sync boundary while its win is queued.
          // Pre-sync the candidate carries the local id; once the task syncs,
          // the id-alias merge replaces the row and the candidate carries the
          // account uuid — while the queued payload still says the local id.
          // Reporting only one of the two would re-offer the win at exactly
          // that moment, and confirming would derive a SECOND key
          // (`deriveWinClientWriteId` prefers the account id) and a second row.
          .map((payload) => ({
            taskId: payload.workflow_task_id,
            taskIdAliases:
              typeof payload.persisted_task_id === "string"
                ? [payload.persisted_task_id]
                : undefined,
            title: payload.title,
            occurredAt: payload.occurred_at,
          })),
      );
      // #737 C1 re-score GAP 4: the device tier of "how many blockless
      // sessions were finished today?". Read out of the SAME
      // `listPendingWrites()` pass as everything above, so the moment a drain
      // moves a session to the account it stops being reported here and starts
      // being reported by the account tier — never both, never neither.
      //
      // The day comes from the JOURNAL ENTRY's own `created_at` (the instant
      // the user saved the end sheet), resolved to their LOCAL day. Deriving
      // it at read time from `new Date()` would re-date a session finished at
      // 23:50 to the following morning.
      setJournalledCompletedSessionDays(
        pending
          .filter((write) => write.entity === "execution_session")
          .filter((write) => {
            const payload = write.payload as {
              outcome?: unknown;
              workflow_block_id?: unknown;
            };
            return (
              payload.outcome === "completed" &&
              payload.workflow_block_id === null
            );
          })
          .map((write) => localIsoDate(new Date(write.created_at)))
          .filter((day) => !Number.isNaN(Date.parse(day))),
      );
      // #737 C1 re-score GAP 2: the device tier of "is this period already
      // rolled up?", keyed the same way the hook keys its account tier.
      setJournalledRollupKeys(
        pending
          .filter((write) => write.entity === "rollup")
          .map((write) => write.payload as Record<string, unknown>)
          .filter(
            (
              payload,
            ): payload is {
              workflow_area_id: string;
              period_type: string;
              period_start: string;
            } =>
              typeof payload.workflow_area_id === "string" &&
              typeof payload.period_type === "string" &&
              typeof payload.period_start === "string",
          )
          .map(
            (payload) =>
              `${payload.workflow_area_id}|${payload.period_type}|${payload.period_start}`,
          ),
      );
      // #967 visibility: true when at least one currently-queued write's
      // last account-save attempt is known to have failed. Deliberately
      // NOT scoped to one entity — any queued write's failure is equally
      // factual evidence that "saving didn't work" for this device right
      // now.
      //
      // #967 follow-up review, finding 1: only applied if no NEWER read
      // (this function's own, or `refreshPendingSaveFailed`'s) has
      // started since this one did.
      if (
        pendingSaveFailedGenerationRef.current === myPendingSaveFailedGeneration
      ) {
        const failure = derivePendingSaveFailureAggregate(
          pending,
          account,
          queued,
        );
        setSyncStatus((current) =>
          current.pendingSaveFailed === failure.pendingSaveFailed &&
          current.pendingSaveFailureKind === failure.pendingSaveFailureKind &&
          (current.pendingInvalidWork ?? false) ===
            failure.pendingInvalidWork &&
          (current.pendingUnlinkedWork ?? false) ===
            failure.pendingUnlinkedWork &&
          (current.pendingUnfoundWork ?? false) === failure.pendingUnfoundWork
            ? current
            : { ...current, ...failure },
        );
      }
    } catch {
      // best-effort signal; a journal read failure must not break the shell
    }
  }, []);

  /**
   * #967 follow-up review, finding 1 and 2: a NARROWER sibling of
   * `refreshJournalledDurableState` that updates ONLY
   * `syncStatus.pendingSaveFailed` — never `journalledClosedDays`,
   * `journalledLoggedWins`, `journalledCompletedSessionDays`, or
   * `journalledRollupKeys`. `runAccountSync`'s post-replay pass needs this
   * flag to update unconditionally (a write that just failed to reach the
   * account, by definition, cannot have its day confirmed by the very next
   * review readback, so gating it behind that confirmation would mean it
   * never updates on the pass that most needs it) — but, per finding 2, the
   * other four arrays each have their own real account tier and must keep
   * waiting for their own confirmed transfer; this function exists so the
   * one flag that is safe to update unconditionally can do so without
   * dragging the other four along with it.
   *
   * Two guards, both scoped LOCALLY to this one flag (no general auth or
   * journal redesign):
   *  - The SAME generation counter `refreshJournalledDurableState` uses —
   *    see `pendingSaveFailedGenerationRef`'s own comment. A newer read
   *    starting anywhere invalidates an older one's completion, even if the
   *    newer one itself goes on to fail or get its own result discarded.
   *  - `expectedUserId`, the identity `runAccountSync` already captured
   *    before this pass's replay — rechecked against a fresh
   *    `client.auth.getUser()` after this read resolves. A session that
   *    changed underneath this pass must never let the wrong identity's
   *    journal reading (or a stale one's) land.
   */
  const refreshPendingSaveFailed = useCallback(
    async (
      client: MinimalSupabaseClient | null,
      expectedUserId: string | null,
    ) => {
      const myGeneration = ++pendingSaveFailedGenerationRef.current;
      try {
        const queued = await listPendingWrites();
        const pending = visibleToAccount(queued);
        if (!mountedRef.current) return;
        if (pendingSaveFailedGenerationRef.current !== myGeneration) return;

        if (expectedUserId) {
          if (!client?.auth) return;
          let afterUserId: string | null;
          try {
            const after = await client.auth.getUser();
            afterUserId = after.data.user?.id ?? null;
          } catch {
            return;
          }
          if (!mountedRef.current) return;
          if (pendingSaveFailedGenerationRef.current !== myGeneration) return;
          if (afterUserId !== expectedUserId) return;
        }

        const failure = derivePendingSaveFailureAggregate(
          pending,
          getDeviceAccount(),
          queued,
        );
        setSyncStatus((current) =>
          current.pendingSaveFailed === failure.pendingSaveFailed &&
          current.pendingSaveFailureKind === failure.pendingSaveFailureKind &&
          (current.pendingInvalidWork ?? false) ===
            failure.pendingInvalidWork &&
          (current.pendingUnlinkedWork ?? false) ===
            failure.pendingUnlinkedWork &&
          (current.pendingUnfoundWork ?? false) === failure.pendingUnfoundWork
            ? current
            : { ...current, ...failure },
        );
      } catch {
        // best-effort signal; a journal read failure must not break the shell
      }
    },
    [],
  );

  /**
   * #967: the account tier of "is today closed", read in isolation.
   *
   * `runAccountSync`'s own `syncPersistedWorkflowRows` call reads the
   * account's reviews and sets `accountClosedDays` — but it runs BEFORE this
   * same pass's `replayJournaledWrites`, so a daily close that is still
   * journalled at that moment is invisible to it. If a later step in the same
   * pass (`refreshJournalledDurableState`) then re-derives `journalledClosedDays`
   * from the now-drained journal, the day briefly has NO evidence anywhere:
   * gone from the device tier (delivered), not yet on the account tier (never
   * re-read since delivery). `resolveDayClose`'s union of both arrays then
   * reports the day open, and the Close moment offers to close it again.
   *
   * This re-reads ONLY the account's review entries — never the tasks/blocks/
   * sessions the same account response carries, and never calls
   * `syncPersistedWorkflowRows` again (a #984 review already found that a
   * whole-workflow resync mid-pass can overwrite concurrent local work).
   *
   * #967 review: a successful `provider: "supabase"` response is NOT itself
   * proof that the day(s) this pass just replayed are actually closed on the
   * account — a delayed, stale, or wrong-session read can answer
   * "supabase" and still omit the very day replay just delivered, at which
   * point the caller clearing journal-derived evidence on this boolean alone
   * would leave NEITHER tier reporting the day closed. Two guards close
   * that gap:
   *  - `expectedDailyPeriods` — the daily-review periods pending before
   *    replay, including earlier unconfirmed deliveries — must ALL
   *    appear in this read's own daily reviews. A read that succeeds but
   *    omits one is treated the same as a failed read.
   *  - `expectedUserId` — the authenticated user id the CALLER captured
   *    immediately before the pending-period snapshot and replay, not one
   *    this helper fetches itself. Capturing it that early, rather than
   *    only just before this helper's own read, is load-bearing (#967
   *    follow-up review, finding 1): replay can take long enough for the
   *    session to change before this helper ever runs, and a "before"
   *    fetched only at the helper's own start would already observe the
   *    new identity, making the before/after comparison compare a changed
   *    session against itself and see no change at all. This helper
   *    fetches the identity exactly ONCE, immediately after its own read,
   *    and requires it to still match the caller's pre-replay snapshot.
   *
   * Returns whether the account was CONFIRMED to already hold every
   * expected day, so a caller can decide whether it is safe to let
   * device-tier evidence for a review disappear. `accountClosedDays` is
   * only ever set from a same-identity, provider-`"supabase"` response whose
   * daily reviews ALL belong to `expectedUserId` — never from a mismatched
   * identity, and never from a response containing even one other user's row
   * (#967 final-candidate review: a per-row filter that silently DROPPED
   * wrong-user rows before calling `setAccountClosedDays` was itself a gap —
   * in an A-to-B-to-A read, the before/after identity check sees A both
   * times, the wrong-user row gets filtered out of the array passed to the
   * setter, and that now-`accountClosedDays`-shaped-but-incomplete array
   * still overwrites whatever A's account previously, correctly, held,
   * erasing real evidence for no reason the caller can see. The check must
   * refuse the WHOLE read, before the setter runs, rather than launder a
   * partial one). `accountClosedDays` is set even when an expected period is
   * missing, because the read itself is still truthful about what the
   * account currently holds; only the CLEARANCE for the missing day is
   * refused.
   */
  const readbackAccountReviewClosedDays = useCallback(
    async (
      client: MinimalSupabaseClient | null,
      expectedDailyPeriods: string[],
      expectedUserId: string | null,
      releaseDeviceEvidence: boolean,
    ): Promise<boolean> => {
      if (!client?.auth) return false;
      if (!expectedUserId) return false;
      const readbackGeneration = ++reviewReadbackGenerationRef.current;
      const identityGeneration = deviceIdentityGenerationRef.current;
      try {
        const result = await listExecutionReviewItems(client);
        if (!mountedRef.current) return false;
        if (result.provider !== "supabase") return false;

        const after = await client.auth.getUser();
        const afterUserId = after.data.user?.id ?? null;
        if (
          !mountedRef.current ||
          after.error ||
          afterUserId !== expectedUserId ||
          getDeviceAccount() !== expectedUserId ||
          identityGeneration !== deviceIdentityGenerationRef.current ||
          readbackGeneration !== reviewReadbackGenerationRef.current
        )
          return false;

        const dailyReviews = result.reviewEntries.filter(
          (entry) => entry.review_type === "daily",
        );
        if (dailyReviews.some((entry) => entry.user_id !== expectedUserId)) {
          return false;
        }

        const dailyClosedDays = dailyReviews.map((entry) => entry.period_start);
        setAccountClosedDays(dailyClosedDays);
        const allExpectedDaysConfirmed = expectedDailyPeriods.every((period) =>
          dailyClosedDays.includes(period),
        );

        // A partial read releases only the periods it actually confirms.
        // Never clear the shared set from this pass's older snapshot: another
        // reconnect may have added an obligation while this read was pending.
        const unconfirmed =
          unconfirmedClosedDaysRef.current.get(expectedUserId);
        const confirmed = new Set(
          dailyClosedDays.filter((day) => unconfirmed?.has(day)),
        );
        if (releaseDeviceEvidence && unconfirmed && confirmed.size > 0) {
          for (const day of confirmed) unconfirmed.delete(day);
          if (unconfirmed.size === 0)
            unconfirmedClosedDaysRef.current.delete(expectedUserId);
          // Full confirmation keeps the existing overlap until the normal
          // journal refresh settles. Partial confirmation cannot wait for
          // that all-period gate, so transfer just its confirmed periods.
          if (!allExpectedDaysConfirmed) {
            setJournalledClosedDays((days) =>
              days.filter((day) => !confirmed.has(day)),
            );
          }
        }

        return allExpectedDaysConfirmed;
      } catch {
        return false;
      }
    },
    [],
  );

  // Owner changes must reveal retained device evidence even while offline.
  // Same-owner events do not need another device visibility refresh.
  const adoptDeviceAccount = useCallback(
    (account: DeviceAccount) => {
      const previous = getDeviceAccount();
      if (previous === account && draftSessionRef.current) return;
      // A first sign-in keeps this tab's drafts, and so what is known of them.
      if (previous && previous !== account)
        proposalSaves.current = createProposalSaveState();
      setDroppedProposal(null);
      presentedDrop.current = null;
      const current = stateRef.current;
      const owner = current.snapshotOwnership?.userId ?? previous;
      const initialOwner = initialOwnerRef.current;
      const sameReload = !!account && initialOwner === account;
      const blocked = () => {
        tabBlockedRef.current = true;
        markDeviceStorageBlocked();
      };
      // A conflict while parking belongs to the outgoing owner. Recompute below.
      const conflict = () => undefined;
      if (initialOwner && initialOwner !== account) {
        const original = tabCopiesRef.current.get(initialOwner);
        if (original) {
          tabCopiesRef.current.delete(initialOwner);
          parkAccountTab(
            original,
            initialOwner,
            tabCopiesRef.current,
            blocked,
            false,
            conflict,
            tabBlockedRef.current,
          );
        }
      }
      initialOwnerRef.current = null;
      let next = current;
      const prior = draftSessionRef.current;
      if (current.taskDrafts.length) {
        const draftOwner = prior?.owner ?? null;
        heldDraftsRef.current.set(draftOwner, current.taskDrafts);
        const backupKey = STORAGE_KEY + ".drafts." + JSON.stringify(draftOwner);
        void reconcileStoredTaskDrafts(current.taskDrafts, draftOwner)
          .then(() => {
            if (
              window.sessionStorage.getItem(backupKey) ===
              JSON.stringify(current.taskDrafts)
            )
              window.sessionStorage.removeItem(backupKey);
          })
          .catch(() => markDeviceStorageBlocked());
        if (!owner) {
          try {
            window.sessionStorage.setItem(
              STORAGE_KEY + ".drafts." + JSON.stringify(draftOwner),
              JSON.stringify(current.taskDrafts),
            );
          } catch {
            blocked();
          }
          next = { ...current, taskDrafts: [] };
        }
      }
      if (owner && owner !== account) {
        next = parkAccountTab(
          current,
          owner,
          tabCopiesRef.current,
          blocked,
          false,
          conflict,
          tabBlockedRef.current || !!unassignedDraftsRef.current,
        );
      }
      if (account && owner !== account) {
        next = resumeAccountTab(
          next,
          account,
          tabCopiesRef.current,
          blocked,
          conflict,
          !tabBlockedRef.current && !unassignedDraftsRef.current,
        );
      }
      if (account) unconfirmedOwnerRef.current = false;
      try {
        setCopyConflict(
          !!account &&
            !tabBlockedRef.current &&
            hasSeparateCopy(account, tabCopiesRef.current),
        );
      } catch {
        setCopyConflict(false);
        blocked();
      }
      setDeviceAccount(account);
      setSyncStatus((current) =>
        current.placementRefused
          ? { ...current, placementRefused: false }
          : current,
      );
      notices.select(account);
      const session = { owner: account ?? null };
      draftSessionRef.current = session;
      setHasRestoredDeviceDrafts(false);
      setDraftSession(session);
      setWaitingIds([]);
      let held = heldDraftsRef.current.get(session.owner);
      try {
        const raw = window.sessionStorage.getItem(
          STORAGE_KEY + ".drafts." + JSON.stringify(session.owner),
        );
        if (!held && raw) {
          const rows = JSON.parse(raw);
          if (Array.isArray(rows)) held = rows;
        }
      } catch {
        markDeviceStorageBlocked();
      }
      if (held?.length && !next.taskDrafts.length) {
        next = { ...next, taskDrafts: held };
        raiseWorkflowIdCounterFromState(next);
      }
      heldDraftsRef.current.delete(session.owner);
      if (next !== current || (initialOwner && !sameReload)) {
        dispatch({ type: "hydrate", state: next });
        setTabGeneration((value) => value + 1);
        if (sameReload) {
          const url = isMomentsHomePathname()
            ? parseAreaParam(
                new URLSearchParams(window.location.search).get("area"),
              )
            : undefined;
          const selected = url === undefined ? loadStoredSelectedAreaId() : url;
          if (
            selected === null ||
            (typeof selected === "string" &&
              next.areas.some((area) => area.id === selected))
          )
            setSelectedAreaId(selected);
        } else if (owner || previous !== undefined || initialOwner)
          setSelectedAreaId(null);
        persistedAreasRef.current = [];
        setWorkflowAreaIdByPersistedId({});
        setAreasReadbackSettled(false);
        setAccountClosedDays([]);
        setJournalledClosedDays([]);
        setJournalledLoggedWins([]);
        setJournalledCompletedSessionDays([]);
        setJournalledRollupKeys([]);
        setAccountLoggedWins([]);
        setOverrideRecords([]);
        setDurationProfiles([]);
        setDecidedPolicyKeys(new Set());
        setCaptureParse({ phase: "idle" });
        activeParseCaptureIdRef.current = null;
        taskMapDraftRef.current = { phase: "idle" };
        setTaskMapDraft({ phase: "idle" });
        setUnsyncedCaptureCount(0);
        const refs = {
          captures: persistedCaptureIdByLocalIdRef,
          tasks: persistedTaskIdByLocalIdRef,
          proposals: persistedProposalIdByLocalIdRef,
          blocks: persistedBlockIdByLocalIdRef,
          sessions: persistedSessionIdByLocalIdRef,
        };
        for (const [family, ref] of Object.entries(refs))
          ref.current = new Map(
            Object.entries(
              next.accountIdByLocalId[family as AccountIdAliasFamily] ?? {},
            ),
          );
      }
      deviceVisibilityRefreshRef.current = Promise.all([
        refreshUnsyncedCount(),
        refreshJournalledDurableState(),
      ]).then(() => undefined);
    },
    [
      notices,
      refreshUnsyncedCount,
      refreshJournalledDurableState,
      dispatch,
      markDeviceStorageBlocked,
    ],
  );

  useLayoutEffect(() => {
    switchOnReadRef.current = (owner) => {
      observeAreaAccount(owner);
      adoptDeviceAccount(owner);
    };
  }, [adoptDeviceAccount, observeAreaAccount]);

  // W3-16 #4: the replay -> account readback -> device-evidence release
  // sequence, moved out of `runAccountSync` unchanged so the reconnect
  // (`online`) path can run the SAME sequence instead of releasing device
  // evidence the account never confirmed. Every comment below is from its
  // original home; "this pass" means one call of this function.
  const replayAndReleaseJournal = useCallback(
    async (
      client: MinimalSupabaseClient,
      hydrationRead?: {
        cursor: ReturnType<typeof snapshotCursor>;
        generation: number;
        userId?: string | null;
      },
    ): Promise<"resync" | "read-failed" | void> => {
      // A reconnect has only the review readback. A full sync already
      // handled notices before replay. Never count the same pass twice.
      const finishNoticeRead = hydrationRead
        ? undefined
        : notices.beginRead(getDeviceAccount());
      const read = hydrationRead ?? {
        cursor: snapshotCursor(stateRef.current),
        generation: snapshotIdentityRef.current.generation,
        userId: snapshotIdentityRef.current.userId,
      };
      // #967 follow-up review, finding 1: the identity this pass is
      // accountable to, captured BEFORE the pending-period snapshot and
      // replay even start — see `readbackAccountReviewClosedDays`'s own
      // comment for why capturing it any later cannot detect a session
      // change that happens during replay itself.
      let expectedUserId: string | null = null;
      try {
        const identityGeneration = deviceIdentityGenerationRef.current;
        const currentUser = await client.auth?.getUser();
        if (!accountSnapshotReadIsCurrent(read)) return;
        expectedUserId = currentUser?.data.user?.id ?? null;
        // W3-16 #1: the replay below sends only this account's own
        // device-held work (see `durability/deviceAccount.ts`). Only a
        // clean answer moves it: supabase-js reports a network or
        // auth-server failure as `{ user: null, error }`, which means
        // "not known", never "signed out".
        // An auth event or provider cleanup supersedes this read,
        // even if it eventually returns a clean but older identity.
        if (
          currentUser &&
          !currentUser.error &&
          identityGeneration === deviceIdentityGenerationRef.current
        ) {
          if (read.userId && read.userId !== expectedUserId) {
            // The session changed without an auth event. Invalidate A before
            // scheduling the new account area/workflow read; never replay on the stale pass.
            reconnectHydrationOwnerRef.current = expectedUserId;
            observeAreaAccount(expectedUserId);
            adoptDeviceAccount(expectedUserId);
            snapshotIdentityRef.current = {
              userId: expectedUserId,
              generation: read.generation + 1,
            };
            return "resync";
          }
          adoptDeviceAccount(expectedUserId);
        } else if (hydrationRead?.userId) return;
      } catch {
        if (hydrationRead?.userId) return;
        expectedUserId = null;
      }

      // An auth event can also establish the owner while getUser is
      // pending. Snapshot its visible device evidence before replay
      // removes rows. If another event starts a newer refresh, wait
      // for that one too.
      let visibilityRefresh: Promise<void>;
      do {
        visibilityRefresh = deviceVisibilityRefreshRef.current;
        await visibilityRefresh;
        if (!accountSnapshotReadIsCurrent(read)) return;
      } while (visibilityRefresh !== deviceVisibilityRefreshRef.current);

      // A newer auth event outranks the getUser answer above. A failed read
      // also leaves that trusted owner intact. Without a known signed-in
      // owner, keep the journal for a later sign-in/reconnect.
      const account = getDeviceAccount();
      if (
        typeof account !== "string" ||
        (read.userId && read.userId !== account)
      )
        return;
      if (reconnectHydrationOwnerRef.current === account) {
        // Join the account-bound pass rather than draining through stale refs.
        // A failed pass leaves this gate in place for a later reconnect.
        if (!hydrationRead && !accountSyncInFlightRef.current) return "resync";
        return;
      }
      expectedUserId = account;
      const identityGeneration = deviceIdentityGenerationRef.current;

      // #967 review: the specific daily-review periods this pass is
      // responsible for confirming, snapshotted IMMEDIATELY BEFORE
      // replay removes them from the journal — a successful account
      // read afterward is only trusted to release journal-derived
      // evidence for periods THIS list names (see
      // `readbackAccountReviewClosedDays`'s own comment).
      //
      // #967 follow-up review, finding 2: a failed snapshot must NOT be
      // treated as "nothing pending" — `expectedDailyPeriods` staying
      // `[]` makes the readback's own `every(...)` vacuously true, which
      // would authorize clearing journal-derived evidence for a day this
      // pass never actually confirmed. `expectedDailyPeriodsSnapshotFailed`
      // tracks that distinction separately from an honestly-empty list.
      let expectedDailyPeriods: string[] = [];
      const ownedDailyPeriods: string[] = [];
      let expectedDailyPeriodsSnapshotFailed = false;
      try {
        // Every visible close guards this pass's evidence release. Only
        // owned rows create a lasting account obligation before delivery.
        const pendingReviews = visibleToAccount(
          await listPendingWrites("review"),
          account,
        );
        for (const write of pendingReviews) {
          const payload = write.payload as {
            review_type?: unknown;
            period_start?: unknown;
          };
          if (
            payload.review_type === "daily" &&
            typeof payload.period_start === "string"
          ) {
            expectedDailyPeriods.push(payload.period_start);
            if (write.owner_user_id === account)
              ownedDailyPeriods.push(payload.period_start);
          }
        }
      } catch {
        expectedDailyPeriodsSnapshotFailed = true;
      }

      if (
        !accountSnapshotReadIsCurrent(read) ||
        getDeviceAccount() !== account ||
        identityGeneration !== deviceIdentityGenerationRef.current
      )
        return;

      // Register synchronously BEFORE replay can drain the rows. An empty
      // journal on a later pass does not erase an earlier confirmation debt.
      const unconfirmed =
        unconfirmedClosedDaysRef.current.get(account) ?? new Set<string>();
      for (const period of ownedDailyPeriods) unconfirmed.add(period);
      if (unconfirmed.size > 0)
        unconfirmedClosedDaysRef.current.set(account, unconfirmed);
      expectedDailyPeriods = [
        ...new Set([...expectedDailyPeriods, ...unconfirmed]),
      ];

      // ORDERING IS LOAD-BEARING (#960 defect 1) — this must run AFTER
      // the two calls above have populated `persistedAreasRef`.
      let readFailed = false;
      try {
        readFailed = !!(await replayJournaledWrites(true)).readFailed;
      } catch {
        // Best-effort: the journal stays populated and the next
        // mount, reconnect, or sign-in retries it.
      }
      // Receipts for previously unowned rows arrive during replay, after
      // the snapshot above. Include them before testing account confirmation.
      expectedDailyPeriods = [
        ...new Set([
          ...expectedDailyPeriods,
          ...(unconfirmedClosedDaysRef.current.get(account) ?? []),
        ]),
      ];
      // #960 review finding 1: this was the only `replayJournaledWrites`
      // call site with no matching refresh (compare the "sync on mount"
      // effect and `persistCapture`/`persistMarkedSession` and friends,
      // every one of which re-reads the journal right after draining
      // it). Without this, a fully successful drain left
      // `pendingLocalChanges` stale — `markAccountSynced` below reads it
      // SYNCHRONOUSLY, so a stale `true` kept the masthead claiming
      // "some work is saved on this device" even though nothing was.
      // Awaited (not fire-and-forget) so `markAccountSynced` sees the
      // POST-drain count on this very call, not one refresh cycle late.
      if (!accountSnapshotReadIsCurrent(read)) return;
      await refreshPendingLocalChanges();
      // #967 follow-up review, finding 2: refresh ONLY
      // `pendingSaveFailed` unconditionally right after replay — a
      // write that just failed to reach the account, by definition,
      // cannot have its day confirmed by the review readback below,
      // so gating this specific flag behind that confirmation would
      // mean it never updates on the pass that most needs it. The
      // other four journalled arrays (closed days, logged wins,
      // completed session days, rollup keys) each have their own real
      // account tier — see `refreshJournalledDurableState`'s own
      // comment — and stay gated behind the confirmation below exactly
      // as before; `refreshPendingSaveFailed` is a narrower sibling
      // that touches none of them.
      if (!accountSnapshotReadIsCurrent(read)) return;
      await refreshPendingSaveFailed(client, expectedUserId);
      // #967: transfer a successfully replayed daily close to the
      // account tier BEFORE the journal refresh below can clear its
      // device-tier evidence — see `readbackAccountReviewClosedDays`'s
      // own comment. A failed readback must not invent account
      // confirmation, so `refreshJournalledDurableState` is skipped this
      // pass rather than let a review with no account-tier evidence
      // yet lose its device-tier evidence too; the next mount,
      // reconnect, or sign-in reconciles it.
      //
      // #967 follow-up review, finding 2: the readback still runs even
      // when the snapshot failed — it is truthful about what the
      // account currently holds and worth recording — but its boolean
      // is not enough by itself to authorize the journal refresh when
      // the snapshot itself is the reason `expectedDailyPeriods` is
      // empty, rather than there honestly being nothing to confirm.
      if (!accountSnapshotReadIsCurrent(read)) return;
      const accountConfirmedExpectedDays =
        await readbackAccountReviewClosedDays(
          client,
          expectedDailyPeriods,
          expectedUserId,
          !expectedDailyPeriodsSnapshotFailed,
        );
      if (!accountSnapshotReadIsCurrent(read)) return;
      if (accountConfirmedExpectedDays && !expectedDailyPeriodsSnapshotFailed) {
        finishNoticeRead?.(expectedUserId);
        await refreshJournalledDurableState();
      }
      if (readFailed) return "read-failed";
    },
    [
      accountSnapshotReadIsCurrent,
      observeAreaAccount,
      adoptDeviceAccount,
      replayJournaledWrites,
      refreshPendingLocalChanges,
      refreshJournalledDurableState,
      refreshPendingSaveFailed,
      readbackAccountReviewClosedDays,
      notices,
    ],
  );

  // #960 defects 1/2: extracted so both the mount effect below and the
  // auth-state listener effect after it can run the SAME account-sync body.
  // This used to be inline in one effect with an all-`[]` mount trigger;
  // because `WorkflowProvider` mounts once from the root layout (wrapping
  // every route, including `/login`), a signed-out mount latched
  // `persistedAreasRef` empty for the rest of the document's life, with no
  // second chance after sign-in. See the listener effect below for that
  // second chance.
  //
  // #960 review finding 2: `replayAfter` is now passed by BOTH callers (the
  // mount effect and the auth listener), not opt-in for the listener alone.
  // The old shape left an ordinary signed-in fresh load (`INITIAL_SESSION`,
  // no prior signed-out posture) to the separate un-awaited "sync on mount"
  // replay further down this file — the EXACT race this whole fix exists to
  // end, just reached from a different starting posture. That un-awaited
  // mount replay has been removed (see its effect's own comment): this is
  // now the ONE mechanism that owns "replay the journal on mount", ordered
  // strictly after the refs populate, on every mount, signed in or not.
  const runAccountSync = useCallback(
    async function syncAccount(options?: {
      replayAfter?: boolean;
      renewalRetry?: boolean;
    }): Promise<void> {
      // #960 defect 1: the mount effect and a `SIGNED_IN` event can land in
      // the same tick (a session already present at first paint) — without
      // this guard the second call could read `persistedAreasRef` mid-write
      // from the first.
      if (accountSyncInFlightRef.current) return;
      accountSyncInFlightRef.current = true;
      let finishPass!: () => void;
      accountSyncCompletionRef.current = new Promise<void>((resolve) => {
        finishPass = resolve;
      });

      try {
        const client = createSupabaseBrowserClient();
        if (!client) {
          markLocalOnly(ACCOUNT_UNREACHABLE_NOW);
          return;
        }

        let readGeneration = snapshotIdentityRef.current.generation;
        try {
          const read = await beginAccountSnapshotRead(client, (account) => {
            observeAreaAccount(account);
            adoptDeviceAccount(account);
          });
          if (!read) return;
          readGeneration = read.generation;
          const areaAccount = areaAccountRef.current;
          const result = await listAreas(client);
          if (
            !accountSnapshotReadIsCurrent(read) ||
            areaAccount !== areaAccountRef.current
          )
            return;
          if (result.provider !== "supabase") {
            markLocalOnly(ACCOUNT_UNREACHABLE_NOW);
            return;
          }
          if (
            typeof areaAccount.account === "string" &&
            result.areas.some((area) => area.user_id !== areaAccount.account)
          ) {
            throw new Error(
              "The account changed while loading areas. Retry the account read.",
            );
          }
          if (
            applyPersistedAreas(result.areas, read.cursor, read.userId) ===
            false
          ) {
            // A newer area-only read did not hydrate workflow or replay queued writes.
            accountSyncRequestedRef.current = true;
            return;
          }
          knownAreaAccountRef.current = areaAccount;
          if (read.userId && read.userId === getDeviceAccount())
            captureDeliveryPaused.current = false;
          await syncPersistedWorkflowRows(client, result.areas, {
            preserveLocalOnlyWhilePending: true,
          });
          if (
            !accountSnapshotReadIsCurrent(read) ||
            (read.userId && reconnectHydrationOwnerRef.current === read.userId)
          )
            return;
          if (options?.replayAfter) {
            const outcome = await replayAndReleaseJournal(client, read);
            if (outcome === "resync") {
              accountSyncRequestedRef.current = true;
              return;
            }
            // Already reported. Everything was sent, the screen is not fresh.
            if (outcome === "read-failed") return;
          }
          if (!accountSnapshotReadIsCurrent(read)) return;
          markAccountSynced({ preserveLocalOnlyWhilePending: true });
        } catch (error) {
          if (
            mountedRef.current &&
            readGeneration === snapshotIdentityRef.current.generation
          )
            markPersistedLoadFailure(error);
        }
      } finally {
        // #737 C1 re-score ROUND 2 GAP 2: settled in a `finally`, for the
        // same reason `rollupReadbackSettled` is. Every branch above already
        // returns rather than throwing; the `finally` is what keeps this
        // true if one ever stops.
        if (mountedRef.current) setAreasReadbackSettled(true);
        accountSyncInFlightRef.current = false;
        finishPass();
        // An account switch must not lose its read behind the in-flight
        // guard. Serialize one fresh pass after the stale pass releases it.
        const retryRenewal =
          pausedRenewalRef.current &&
          captureDeliveryPaused.current &&
          !options?.renewalRetry;
        pausedRenewalRef.current = false;
        if (
          (accountSyncRequestedRef.current || retryRenewal) &&
          mountedRef.current
        ) {
          const renewalRetry = !accountSyncRequestedRef.current;
          accountSyncRequestedRef.current = false;
          void syncAccount({ replayAfter: true, renewalRetry });
        }
      }
    },
    [
      adoptDeviceAccount,
      applyPersistedAreas,
      beginAccountSnapshotRead,
      accountSnapshotReadIsCurrent,
      markAccountSynced,
      markPersistedLoadFailure,
      markLocalOnly,
      markSignedOutLocal,
      observeAreaAccount,
      syncPersistedWorkflowRows,
      replayAndReleaseJournal,
    ],
  );

  // #960 review finding 2: `replayAfter: true` on the mount call too — see
  // `runAccountSync`'s own comment for why an ordinary signed-in fresh load
  // must not be left to the old un-awaited mount replay (removed below).
  useEffect(() => {
    void runAccountSync({ replayAfter: true });
  }, [runAccountSync]);

  // #960 defect 1: the SECOND chance. `runAccountSync`'s mount effect above
  // runs EXACTLY ONCE per document. If that one run lands signed-out — the
  // ordinary case for `/login` — `markSignedOutLocal` latches the posture
  // and `persistedAreasRef` stays `[]` forever: sign-in afterwards is a
  // client-side `router.push` (`login/page.tsx`), which never remounts this
  // provider. A session becoming available while the provider is STILL in
  // that posture is the one signal telling us to re-run the sync body — and,
  // this time, strictly after it succeeds, drain whatever
  // wins/reviews/plans/captures got journalled instead of sent while the
  // account looked unreachable.
  //
  // Deliberately does NOT key off `markAccountSynced` firing — in the
  // failing path it never does (there is nothing to become synced FROM), so
  // wiring the replay to it would never trigger for the bug this exists to
  // fix.
  useEffect(() => {
    const client = createSupabaseBrowserClient();
    // The `typeof` guard (beyond the plain `!client` check every other call
    // site here uses) is deliberate: several existing test suites stand in a
    // minimal fake client shaped only for the surfaces they exercise (e.g.
    // `auth.getUser` alone), predating this listener. A real Supabase client
    // always has `onAuthStateChange`; this only protects against a
    // test-only client that does not model it, never against production.
    if (!client || typeof client.auth?.onAuthStateChange !== "function") {
      return;
    }

    let active = true;
    const { data: subscription } = client.auth.onAuthStateChange(
      (event, session) => {
        if (!active) return;
        deviceIdentityGenerationRef.current += 1;
        let accountChanged = false;
        // W3-16 #1: keep the owner of device-held work current on EVERY auth
        // event, before the early returns below. A sign-out means no account
        // may receive the last account's queued work.
        if (event === "SIGNED_OUT") {
          unconfirmedOwnerRef.current = false;
          accountChanged = observeAreaAccount(null);
          adoptDeviceAccount(null);
        } else if (session?.user?.id) {
          accountChanged = observeAreaAccount(session.user.id);
          adoptDeviceAccount(session.user.id);
        } else if (event === "INITIAL_SESSION") {
          accountChanged = observeAreaAccount(null);
          adoptDeviceAccount(null);
        }
        const userId = session?.user.id ?? null;
        const snapshotChanged = snapshotIdentityRef.current.userId !== userId;
        if (snapshotChanged) {
          snapshotIdentityRef.current = {
            userId,
            generation: snapshotIdentityRef.current.generation + 1,
          };
        }
        if (!session) {
          if (event === "SIGNED_OUT" || event === "INITIAL_SESSION")
            markSignedOutLocal();
          return;
        }
        if (
          event !== "SIGNED_IN" &&
          event !== "INITIAL_SESSION" &&
          event !== "TOKEN_REFRESHED"
        ) {
          return;
        }
        const posture = syncStatusRef.current;
        if (
          !captureDeliveryPaused.current &&
          !accountChanged &&
          !snapshotChanged &&
          posture.account !== "local-only" &&
          !posture.signedOut
        )
          return;
        if (accountSyncInFlightRef.current) {
          if (accountChanged || snapshotChanged)
            accountSyncRequestedRef.current = true;
          else if (event === "TOKEN_REFRESHED" && captureDeliveryPaused.current)
            pausedRenewalRef.current = true;
          return;
        }
        // Leave the auth callback before another getUser call enters its lock.
        queueMicrotask(() => {
          if (active && mountedRef.current)
            void runAccountSync({ replayAfter: true });
        });
      },
    );

    return () => {
      active = false;
      subscription?.subscription?.unsubscribe();
    };
  }, [
    adoptDeviceAccount,
    markSignedOutLocal,
    observeAreaAccount,
    runAccountSync,
  ]);

  // Show the demo receipt only after this exact snapshot reaches the tab.
  const demoRejection = useRef<WorkflowState | null>(null);
  useEffect(() => {
    if (
      !hasHydratedFromStorage ||
      tabBlockedRef.current ||
      initialOwnerRef.current ||
      state !== stateRef.current
    ) {
      return;
    }

    const rejected = state === demoRejection.current;
    demoRejection.current = null;
    raiseWorkflowIdCounterFromState(state);
    try {
      // The original snapshot may be the only copy. If quota prevents
      // separation, leave it intact and retry on the next snapshot write.
      if (unassignedDraftsRef.current) {
        window.sessionStorage.setItem(
          STORAGE_KEY + ".unassigned." + crypto.randomUUID(),
          JSON.stringify(unassignedDraftsRef.current),
        );
        unassignedDraftsRef.current = null;
      }
      window.sessionStorage.setItem(
        STORAGE_KEY,
        serializeTabSnapshot({
          ...tabSnapshot(state),
          draftOwner: draftSessionRef.current?.owner,
        }),
      );
      if (rejected)
        markLocalOnly(savedOnThisDeviceBanner("Your rejected proposal"));
    } catch {
      setSyncStatus((current) => ({
        ...current,
        storage: "blocked",
        message: DEVICE_STORAGE_BLOCKED,
        pendingLocalChanges:
          current.pendingLocalChanges || hasSnapshotWork(state),
      }));
    }
  }, [hasHydratedFromStorage, state, draftSession, markLocalOnly]);

  /**
   * #737 C1 re-score GAP 3, read half — put back the pending triage drafts
   * this DEVICE is holding.
   *
   * Runs per identity, after the `sessionStorage` hydration, because the reducer's own
   * pending edits survive unless the device has a newer edit or a decision
   * from another tab (see the `restoreDeviceDrafts` case).
   *
   * `setHasRestoredDeviceDrafts(true)` runs in every path — including a read
   * failure — because the flag gates the WRITE half below, and a device that
   * cannot be read from is not a reason to stop saving new drafts to it.
   */
  useEffect(() => {
    if (
      !hasHydratedFromStorage ||
      !draftSession ||
      draftSessionRef.current !== draftSession
    ) {
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const drafts = await listStoredTaskDrafts((_count, ids, excluded) => {
          if (cancelled || draftSessionRef.current !== draftSession) return;
          const waiting = new Set(ids);
          const ignore = new Set(excluded);
          const collect = (rows: WorkflowState["taskDrafts"]) => {
            for (const row of rows) {
              if (row.status === "pending") waiting.add(row.id);
              else ignore.add(row.id);
            }
          };
          collect(unassignedDraftsRef.current ?? []);
          try {
            const store = window.sessionStorage;
            for (let i = 0; i < store.length; i++) {
              const key = store.key(i);
              if (key?.startsWith(STORAGE_KEY + ".unassigned."))
                collect(JSON.parse(store.getItem(key) ?? "[]"));
            }
          } catch {
            markDeviceStorageBlocked();
          }
          for (const id of ignore) waiting.delete(id);
          setWaitingIds([...waiting]);
        }, state.captureItems);
        if (
          !cancelled &&
          draftSessionRef.current === draftSession &&
          drafts.length > 0
        ) {
          // Drafts minted in other tabs share this device's id space; keep
          // the next local id clear of them (bug hunt #12).
          raiseWorkflowIdCounterFromState({
            ...stateRef.current,
            taskDrafts: [...stateRef.current.taskDrafts, ...drafts],
          });
          dispatch({ type: "restoreDeviceDrafts", drafts });
        }
      } catch {
        // A read failure loses nothing that was not already lost. The write
        // half reports a device that cannot hold work, which is the state the
        // user actually needs to know about.
      } finally {
        if (!cancelled && draftSessionRef.current === draftSession) {
          setHasRestoredDeviceDrafts(true);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    hasHydratedFromStorage,
    dispatch,
    draftSession,
    state.captureItems,
    markDeviceStorageBlocked,
  ]);

  /**
   * #737 C1 re-score GAP 3, write half — mirror the triage drafts to the
   * device store.
   *
   * ## Why the whole set, rather than per-action calls
   *
   * Seven reducer paths change a draft (parse, edit, mention-reject, split,
   * merge, accept, backlog, reject). Reconciling the set after the fact means
   * none of them can be forgotten. An accept or a reject flips the draft's
   * status off `pending`, and the stored copy follows, so the device keeps a
   * record of the decision rather than an undecided draft (bug hunt #8).
   *
   * ## Why it is gated on the RESTORE, not just on hydration
   *
   * A fresh tab's reducer holds no drafts until the read above lands. Running
   * this effect on that empty state would delete the very drafts it is about
   * to restore — the store would be wiped by the first tab that opened after
   * the one that made them.
   *
   * A failure here is reported with the SAME banner the `sessionStorage`
   * mirror raises, because it is the same fact: this browser will not hold the
   * user's work, and a draft they are editing is only in this tab.
   */
  useEffect(() => {
    if (
      !hasRestoredDeviceDrafts ||
      !draftSession ||
      draftSessionRef.current !== draftSession
    ) {
      return;
    }

    // Bug hunt #8: DECIDED drafts are kept too (as a record of the
    // decision). A reject has no account write, so dropping it from the
    // device made a new tab offer the thought again as "not sorted yet",
    // while the banner said the drop was saved on this device.
    const backupKey =
      STORAGE_KEY + ".drafts." + JSON.stringify(draftSession.owner);
    void reconcileStoredTaskDrafts(
      withCaptureKeys(state.taskDrafts, stateRef.current.captureItems),
      draftSession.owner,
    )
      .then(() => {
        if (
          window.sessionStorage.getItem(backupKey) ===
          JSON.stringify(state.taskDrafts)
        )
          window.sessionStorage.removeItem(backupKey);
      })
      .catch(() => {
        markDeviceStorageBlocked();
      });
  }, [
    hasRestoredDeviceDrafts,
    state.taskDrafts,
    markDeviceStorageBlocked,
    draftSession,
  ]);

  // #691: persist the area selection whenever it changes, gated on hydration
  // (like the state save above) so the pre-restore default never overwrites
  // the stored choice.
  //
  // C2-S8 (#687 finding 1): the SAME gate now also keeps `?area=` in the
  // address bar agreeing with `selectedAreaId`, for every reason it can
  // change — the mount effect's URL-priority resolution, the async
  // `applyPersistedAreas` reconcile, a user-initiated switch
  // (`useAreaUrlState.setArea` already pushed the entry before this fires,
  // so the check below is a no-op), and Back/Forward landing on an entry
  // `useAreaUrlState`'s popstate handler just applied. ONE owner for "does
  // the URL agree with the resolved area", gated on hydration for the same
  // reason the `storeSelectedAreaId` call above is — the pre-restore
  // default must never overwrite a real URL — living HERE rather than in
  // the moments UI layer specifically to dodge a real ordering hazard: this
  // component (`WorkflowProvider`) is an ANCESTOR of the moments UI, and
  // React fires child effects before parent effects on mount, so a
  // same-purpose effect living in the child would run — and could write to
  // the URL — BEFORE this component's own mount effect has resolved
  // `selectedAreaId` at all, racing it. `replaceState` only, never a push —
  // a background sync writing a history entry with no user action behind it
  // is exactly the phantom Back-button step this slice exists to remove.
  useEffect(() => {
    if (!hasHydratedFromStorage || initialOwnerRef.current) {
      return;
    }
    storeSelectedAreaId(selectedAreaId);
    // PATHNAME-GATED — see `isMomentsHomePathname`'s own doc comment: this
    // effect runs on every route `WorkflowProvider` mounts on, not only the
    // moments home, so writing `?area=` unconditionally would plant it on
    // `/login`, `/settings/areas`, and every other route too (caught
    // red-first against nav-truth.spec.ts's own `/login` and
    // `/settings/areas` pins).
    if (typeof window !== "undefined" && isMomentsHomePathname()) {
      const params = new URLSearchParams(window.location.search);
      if (parseAreaParam(params.get("area")) !== selectedAreaId) {
        historyReplaceState(urlWithArea(window.location, selectedAreaId));
      }
    }
  }, [hasHydratedFromStorage, selectedAreaId, draftSession]);

  // Drain the offline queue to the spine when online. Idempotent (upsert on the
  // client_capture_id unique index), fault-isolated per item, and a failed item
  // stays queued for the next reconnect. Refreshes local rows after any sync so
  // the newly-synced captures reach triage.
  const syncOfflineQueue = useCallback(async () => {
    if (captureDeliveryPaused.current) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const client = createSupabaseBrowserClient();
    if (!client) return;

    let pending;
    try {
      pending = await listPendingCaptures();
    } catch {
      return;
    }
    if (!pending.length) return;

    let syncedAny = false;
    for (const queued of pending) {
      if (captureDeliveryPaused.current) return refreshUnsyncedCount();
      // W3-16 #1: a capture queued while another account was signed in waits
      // on this device for that account. It is never sent through this one.
      // Checked per item, so an account switch mid-drain holds the rest back.
      if (!maySendAs(queued.owner_user_id)) {
        continue;
      }
      // Gate every scoped item, including a matching slug left by another
      // account. Untagged UI area updates cannot certify this read boundary.
      if (
        queued.area_id &&
        (knownAreaAccountRef.current !== areaAccountRef.current ||
          areaAccountRef.current.account !== getDeviceAccount())
      ) {
        continue;
      }
      // Bug hunt #5: an item whose chosen area cannot be resolved while the
      // account's areas are not known yet stays queued — sending it now would
      // file it with no area and delete the person's choice for good. Once
      // the areas ARE known and the chosen one is still missing (it was
      // removed), it goes up with no area rather than staying stuck forever.
      const persistedAreaId = queued.area_id
        ? persistedAreaIdForWorkflowId(
            queued.area_id,
            persistedAreasRef.current,
          )
        : null;
      try {
        await syncQueuedCapture(client, {
          raw_text: queued.raw_text,
          area_id: persistedAreaId,
          return_hook: queued.return_hook,
          client_capture_id: queued.client_capture_id,
        });
        await markCaptureSynced(queued.client_capture_id);
        syncedAny = true;
      } catch (error) {
        // Leave it queued; the next reconnect retries. The idempotent upsert
        // means a partially-applied drain never creates a duplicate.
        //
        // #759: this used to swallow the error with no trace at all, which is
        // how a schema bug (the capture_items unique index rejecting every
        // upsert with Postgres 42P10) went undetected in production for
        // every offline capture, forever. Logging the real message is the
        // NFR-004 ("external write failures must be visible") floor. The
        // count badge (`CaptureAffordance`'s `unsyncedCount`, sourced from
        // `unsyncedCaptureCount` below) already tells the user this item is
        // still waiting — it stays truthful once #759's migration fix makes
        // the retry actually succeed. Distinguishing "waiting, about to
        // sync" from "stuck, failing every attempt" in that same badge would
        // need a per-item status the device queue does not currently keep;
        // that is real UI/schema surgery, out of scope for this fix.
        // AGENT-TODO: give the offline queue a per-item last-error/attempt
        // count (`lib/capture/offlineQueue.ts`) and surface a "couldn't
        // sync" state through the existing capture status vocabulary
        // (`lib/statusVocabulary.ts`) once a real failure mode exists that
        // isn't this one.
        console.error(
          "[WorkflowContext] offline capture sync failed, leaving item queued",
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }

    await refreshUnsyncedCount();
    if (syncedAny) {
      // Delivery has already been acknowledged. A failed refresh must not
      // requeue it or report a load error to a different session.
      const generation = deviceIdentityGenerationRef.current;
      const snapshotGeneration = snapshotIdentityRef.current.generation;
      try {
        await syncPersistedWorkflowRows(client);
      } catch (error) {
        if (
          mountedRef.current &&
          generation === deviceIdentityGenerationRef.current &&
          snapshotGeneration === snapshotIdentityRef.current.generation
        ) {
          markPersistedLoadFailure(error);
        }
      }
    }
  }, [
    markPersistedLoadFailure,
    refreshUnsyncedCount,
    syncPersistedWorkflowRows,
    persistedAreaIdForWorkflowId,
  ]);

  useEffect(() => {
    const checkPeerDrafts = async () => {
      const session = guardDeviceAccount();
      if (
        !session.account ||
        captureDeliveryPaused.current ||
        browserIsOffline()
      )
        return;
      const drafts = new Set(
        stateRef.current.timeBlockProposals
          .filter((row) => !persistedProposalIdByLocalIdRef.current.has(row.id))
          .map((row) => draftedProposalKey(row.id))
          .filter((key) => key !== undefined),
      );
      const tracked = proposalSaves.current.queuedChanges;
      const checking = [...tracked];
      if (!drafts.size && !checking.length) return;
      const [receipts, queued] = await Promise.all([
        drafts.size ? listReceipts() : [],
        checking.length ? listPendingWrites().catch(() => null) : null,
      ]);
      if (
        !session.isCurrent() ||
        captureDeliveryPaused.current ||
        browserIsOffline()
      )
        return;
      const remaining = new Set(queued?.map((write) => write.client_write_id));
      const reading = deliveredReads.current;
      // Focus and a peer signal can overlap. One read answers for a key, and
      // the key stays until that read is on screen, so a failed one is retried.
      const settled = queued
        ? checking.filter(
            (key) =>
              tracked.has(key) && !remaining.has(key) && !reading.has(key),
          )
        : [];
      if (
        settled.length ||
        receipts.some(
          (row) =>
            row.parent === "proposal_create" &&
            row.owner === session.account &&
            drafts.has(row.key),
        )
      ) {
        for (const key of settled) reading.add(key);
        try {
          await readDeliveredWork(session, () => {
            for (const key of settled) tracked.delete(key);
          });
        } finally {
          for (const key of settled) reading.delete(key);
        }
      }
    };
    const refresh = () => {
      void refreshJournalledDurableState();
      void refreshPendingLocalChanges();
      void checkPeerDrafts();
    };
    const unsubscribe = subscribePendingWriteChanges(refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("online", checkPeerDrafts);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", checkPeerDrafts);
    };
  }, [
    refreshJournalledDurableState,
    refreshPendingLocalChanges,
    readDeliveredWork,
  ]);

  // Sync on mount and whenever connectivity returns.
  //
  // #737-A slice 2 arms the win/review journal on the SAME two moments as the
  // offline capture queue, deliberately: one lifecycle to reason about, and
  // the capture queue's is the one already proven in use. The two drains are
  // independent — a failing capture sync must not hold back a queued win — so
  // each is fired on its own and neither awaits the other.
  //
  // #960 review finding 2 (harmony rule): the MOUNT half of the journal
  // REPLAY used to fire HERE too — un-awaited, with no ordering guarantee
  // against `runAccountSync`'s own area/workflow-rows reads above. That is
  // the exact race #960 exists to end: a replay racing ahead of
  // `persistedAreasRef` being populated makes every journalled write throw
  // "not known on this device" and re-queue itself, on every ordinary mount,
  // signed in or not. `runAccountSync({ replayAfter: true })` is now the ONE
  // mechanism that owns "replay the journal on mount" (see its own comment),
  // ordered strictly after the refs populate — so this effect no longer
  // REPLAYS on mount at all. It still owns the OTHER moment named in this
  // comment's title: reconnect. A paused account needs the same ordered
  // read as mount before either queue may send.
  //
  // `refreshPendingLocalChanges` stays HERE, unconditionally, alongside
  // `refreshJournalledDurableState` — it is not replay-specific cleanup.
  // Every early-return branch of `runAccountSync` (no client at all, mock
  // mode, an account read that returns a non-Supabase provider) calls
  // `markLocalOnly`, which sets `pendingLocalChanges: true` regardless of
  // whether anything is actually queued. Removing this call along with the
  // racy replay above regressed exactly that: a mock-mode mount would latch
  // "pending" forever with nothing ever queued to clear it, since
  // `runAccountSync`'s OWN post-replay refresh (added for finding 1) never
  // runs on the branches that return before reaching the replay at all.
  useEffect(() => {
    void refreshUnsyncedCount();
    void refreshJournalledDurableState();
    void refreshPendingLocalChanges();
    if (typeof window === "undefined") return;
    const onOnline = () => {
      if (captureDeliveryPaused.current) {
        // A successful area read also triggers the offline drain below.
        if (accountSyncInFlightRef.current)
          accountSyncRequestedRef.current = true;
        else void runAccountSync({ replayAfter: true });
        return;
      }
      void syncOfflineQueue();
      const client = createSupabaseBrowserClient();
      if (!client) {
        // No account tier at all (demo, Supabase unconfigured): nothing is
        // sent, so there is nothing for an account to confirm.
        void replayJournaledWrites().finally(() => {
          void refreshJournalledDurableState();
          void refreshPendingLocalChanges();
        });
        return;
      }
      // W3-16 #4: the SAME replay -> readback -> release sequence the mount
      // and sign-in paths run. Refreshing device evidence straight after the
      // replay dropped a delivered daily close before the account confirmed
      // it, so a closed day read open. Device evidence now goes only once the
      // account holds the day; a failed or incomplete read keeps it.
      void replayAndReleaseJournal(client).then((outcome) => {
        if (outcome !== "resync" || !mountedRef.current) return;
        if (accountSyncInFlightRef.current)
          accountSyncRequestedRef.current = true;
        else void runAccountSync({ replayAfter: true });
      });
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [
    refreshUnsyncedCount,
    refreshJournalledDurableState,
    refreshPendingLocalChanges,
    replayJournaledWrites,
    replayAndReleaseJournal,
    runAccountSync,
    syncOfflineQueue,
  ]);

  // Bug hunt #5: the mount drain of the offline capture queue waits until
  // the account's areas have been read (`areasReadbackSettled`), so a queued
  // capture's chosen area can be resolved. The reconnect drain above needs no
  // such wait — the areas are long loaded by then. It runs again whenever a
  // later account read (e.g. signing in) brings the areas in.
  useEffect(() => {
    if (!areasReadbackSettled) return;
    void syncOfflineQueue();
  }, [areasReadbackSettled, workflowAreaIdByPersistedId, syncOfflineQueue]);

  // Extracted to workflowContext/captureParse.ts (issue #590 slice 4) — plain
  // functions (no hooks), so this factory call is positioned after
  // refreshUnsyncedCount (one of its dependencies) without affecting hook
  // order (only actual hook calls above are order-sensitive).
  const captureParseOps = createCaptureParseOps({
    activeParseCaptureIdRef,
    setCaptureParse,
    captureParse,
    stateRef,
    persistedAreasRef,
    applyWorkflowState,
    persistCapture: persistenceOps.persistCapture,
    canStageFallback: persistenceStillCurrent,
    markDeviceStorageBlocked: () => markDeviceStorageBlocked(),
    markPersistedSaveFailure,
    refreshUnsyncedCount,
  });

  function persistedAreaIdForWipRefusal(refusal: WipRefusal) {
    const task = stateRef.current.tasks.find(
      (item) => item.id === refusal.refused_task_id,
    );
    const draft = stateRef.current.taskDrafts.find(
      (item) => item.id === refusal.refused_task_id,
    );
    const workflowAreaId = task?.area_id ?? draft?.area_id ?? null;
    return workflowAreaId
      ? persistedAreaIdForWorkflowId(workflowAreaId, persistedAreasRef.current)
      : null;
  }

  /**
   * Bug hunt #2: true only when THIS transition was refused. A refusal from
   * an earlier action rides along on every later state (`{ ...state }`), so
   * gating writes on `!next.wipRefusal` silently kept every later
   * "Move to today", carry-forward and Plan change on this device only.
   * `withWipRefusal` always mints a fresh object, so a new refusal is a new
   * reference.
   */
  function refusedByThisAction(previous: WorkflowState, next: WorkflowState) {
    return next.wipRefusal != null && next.wipRefusal !== previous.wipRefusal;
  }

  function recordWipRefusalIfNew(previous: WorkflowState, next: WorkflowState) {
    if (!next.wipRefusal || next.wipRefusal === previous.wipRefusal) {
      return;
    }

    const refusal = next.wipRefusal;
    recordWipEnforcementEvent(createSupabaseBrowserClient(), {
      area_id: persistedAreaIdForWipRefusal(refusal),
      subject_id: refusal.refused_task_id,
      subject_type:
        refusal.activation_path === "triage_accept_to_today"
          ? "task_draft"
          : "task",
      action: "wip_refused",
      refused_task_id: refusal.refused_task_id,
      refused_task_title: refusal.refused_task_title,
      slot_holders: refusal.slot_holders,
      activation_path: refusal.activation_path,
    });
  }

  // Check and record what the person actually saw together. Re-read local
  // state after the transaction so unrelated work done meanwhile survives.
  async function decideDraft(
    draft: WorkflowState["taskDrafts"][number],
    status: "accepted" | "rejected",
    apply: () => void,
  ) {
    const session = draftSessionRef.current;
    setDraftDecisionNotice(null);
    const current = () => {
      const local = stateRef.current.taskDrafts.find(
        (row) => row.id === draft.id,
      );
      return (
        persistenceStillCurrent() &&
        draftSessionRef.current === session &&
        !!local &&
        samePendingDraft(local, draft)
      );
    };
    if (typeof indexedDB !== "undefined") {
      if (!session) {
        setDraftDecisionNotice("Still checking drafts. Try again in a moment.");
        return;
      }
      try {
        const [expected] = withCaptureKeys(
          [draft],
          stateRef.current.captureItems,
        );
        const changed = await decideStoredTaskDraft(
          expected!,
          status,
          session.owner,
          current,
        );
        if (!current()) return;
        if (changed) {
          const latest = stateRef.current;
          applyWorkflowState({
            ...latest,
            taskDrafts: latest.taskDrafts.map((row) =>
              row.id === draft.id ? changed : row,
            ),
          });
          setDraftDecisionNotice(
            changed.status === "pending"
              ? "This draft changed in another tab. Review it and choose again."
              : "Another tab already decided this draft.",
          );
          return;
        }
      } catch {
        if (current()) {
          markDeviceStorageBlocked();
          setDraftDecisionNotice(
            "Couldn’t check this draft. Keep this tab open and try again.",
          );
        }
        return;
      }
    }
    if (current()) apply();
  }

  // Reserve the task ID synchronously for the map offer. The sheet waits
  // for the corresponding task before displaying it.
  function acceptTaskDraftWithPersistence(
    draftId: string,
    status: "active" | "backlog",
  ): string | null {
    const previous = stateRef.current;
    const draft = previous.taskDrafts.find((item) => item.id === draftId);
    if (!draft || draft.status !== "pending") return null;
    const preview =
      status === "backlog"
        ? backlogDraft(previous, draftId)
        : acceptDraft(previous, draftId);
    const reserved = preview.tasks.find(
      (task) => !previous.tasks.some((row) => row.id === task.id),
    );
    if (!reserved) {
      applyWorkflowState(preview);
      recordWipRefusalIfNew(previous, preview);
      return null;
    }
    void decideDraft(draft, "accepted", () => {
      const latest = stateRef.current;
      const next =
        latest === previous
          ? preview
          : status === "backlog"
            ? backlogDraft(latest, draftId)
            : acceptDraft(latest, draftId, reserved.id);
      const localTask = next.tasks.find(
        (task) => !latest.tasks.some((row) => row.id === task.id),
      );
      const localProposal =
        localTask && status === "active"
          ? (next.timeBlockProposals.find(
              (proposal) =>
                proposal.task_id === localTask.id &&
                !latest.timeBlockProposals.some(
                  (item) => item.id === proposal.id,
                ),
            ) ?? null)
          : null;
      applyWorkflowState(next);
      recordWipRefusalIfNew(latest, next);
      if (localTask) {
        void persistenceOps
          .persistAcceptedTaskDraft(draft, localTask, localProposal, status)
          .catch(markPersistedSaveFailure);
      }
    });
    return reserved.id;
  }

  function planTaskAtHourWithPersistence(taskId: string, hour: number) {
    const previous = stateRef.current;
    const next = planTaskAtHour(previous, taskId, hour);
    const localProposal = next.timeBlockProposals.find(
      (proposal) =>
        !previous.timeBlockProposals.some((item) => item.id === proposal.id),
    );
    const localBlock = next.calendarBlocks.find(
      (block) => !previous.calendarBlocks.some((item) => item.id === block.id),
    );

    applyWorkflowState(next);
    recordWipRefusalIfNew(previous, next);

    if (localProposal && localBlock) {
      void persistenceOps
        .persistPlannedTask(taskId, localProposal, localBlock)
        .catch((error) => {
          markPersistedSaveFailure(error);
        });
    }
    return Boolean(localBlock);
  }

  function resolveSessionTaskId(taskId: string): string | null {
    const tasks = stateRef.current.tasks;
    const { id: canonical, delivered } = accountClockTask(
      stateRef.current,
      taskId,
      persistedTaskIdByLocalIdRef.current,
    );
    const account = getDeviceAccount();
    if (typeof account === "string") {
      if (!areasReadbackSettled || !canonical) return null;
      const matched = tasks.find((task) => task.id === canonical);
      if (matched) return matched.user_id === account ? canonical : null;
      return tasks.some(
        (task) => task.id === taskId && task.user_id === account,
      )
        ? canonical
        : null;
    }
    if (createSupabaseBrowserClient()) {
      // Unknown identity must wait. A signed-out browser can resume only
      // its own local task, never a parked snapshot or an account alias.
      if (
        account !== null ||
        stateRef.current.snapshotOwnership?.userId ||
        delivered
      )
        return null;
      return tasks.some(
        (task) => task.id === taskId && task.user_id === MOCK_USER_ID,
      )
        ? taskId
        : null;
    }
    return tasks.some((task) => task.id === taskId) ? taskId : null;
  }

  function startTaskSessionWithPersistence(
    taskId: string,
    identity?: { sessionId: string; startedAtMs: number },
  ) {
    const previous = stateRef.current;
    const next = startExecutionSession(previous, taskId, identity);
    const localSession = next.executionSessions.find(
      (session) =>
        !previous.executionSessions.some((item) => item.id === session.id),
    );

    applyWorkflowState(next);
    recordWipRefusalIfNew(previous, next);

    if (localSession) {
      void persistenceOps.persistStartedSession(localSession).catch((error) => {
        markPersistedSaveFailure(error);
      });
    }
    return (
      !!localSession ||
      (!!identity &&
        next.executionSessions.some(
          (row) =>
            row.id === "focus-" + identity.sessionId &&
            row.task_id === taskId &&
            row.outcome === "in_progress",
        ))
    );
  }

  async function markSessionWithPersistence(
    status: Phase2MockExecutionSession["status"],
    actualMinutes?: number,
    notes?: string | null,
    capOutcome?: Phase2MockExecutionSession["cap_outcome"],
  ): Promise<SessionSaveResult> {
    const previous = stateRef.current;
    const localSession = findLiveSession(previous);
    const next = markCurrentSession(previous, status, {
      actualMinutes,
      notes,
      capOutcome,
    });

    applyWorkflowState(next);
    recordWipRefusalIfNew(previous, next);

    if (!localSession) {
      // Nothing was running, so nothing was recorded. Saying otherwise is the
      // exact class of claim card 1 exists to end.
      return "not-an-outcome";
    }

    // #572: the caller awaits this so it never shows "closed"/verdict copy
    // before the save attempt has resolved. A persistence failure still
    // resolves (not rejects) — it is a truthful terminal state (recorded via
    // markPersistedSaveFailure), same as the local-only fallback inside
    // persistMarkedSession. #737 C1 adds the RESULT to that contract: the
    // caller now picks its copy from what actually happened.
    try {
      return await persistenceOps.persistMarkedSession(
        localSession,
        status,
        actualMinutes,
        notes,
        capOutcome,
      );
    } catch (error) {
      markPersistedSaveFailure(error);
      return "local-only";
    } finally {
      // #737 C1 re-score GAP 4: the save has just journalled a session (and
      // possibly drained it to the account), so the DEVICE tier of "what was
      // finished today" has changed. Re-read it here for the same reason the
      // day close does at its own call site: the mount effect's refresh
      // already ran, and without this the Close moment would not see the
      // session until the next mount — which is the under-report this fixes,
      // one navigation later. `finally`, because a failed account write still
      // leaves a queued entry that must be counted.
      void refreshJournalledDurableState();
    }
  }

  // #613: atomic cap-DEFER — one transactional boundary for the session
  // outcome AND the task deferral, replacing the prior two-call split
  // (markSessionWithPersistence("stuck", ..., "deferred") awaited, then a
  // separate fire-and-forget deferTask persistence) that could commit the
  // session while the task deferral failed. Local state still updates
  // synchronously/optimistically (session mark + task defer reducers), then
  // ONE persistence call carries both writes atomically via
  // apply_execution_session_defer.
  async function deferTaskWithSessionWithPersistence(
    taskId: string,
    actualMinutes: number,
    notes: string | null,
  ): Promise<DeferTaskWithSessionResult> {
    const previous = stateRef.current;
    // Follow-up to calendar hunt #2: the account refuses to put off a task
    // whose block is on Google Calendar (the Google event would be left
    // behind). The end-session policy already stops before this call; this
    // is the backstop for any other caller, and it changes nothing — no
    // session mark, no deferral, nothing journalled.
    if (taskHasGoogleBackedOpenBlock(previous, taskId)) {
      return "failure";
    }
    const localSession = findLiveSession(previous);
    const sessionApplied = markCurrentSession(previous, "stuck", {
      actualMinutes,
      notes,
      capOutcome: "deferred",
    });
    const next = deferTask(sessionApplied, taskId);

    applyWorkflowState(next);
    recordWipRefusalIfNew(previous, next);

    try {
      return await persistenceOps.persistDeferredTaskWithSession(
        localSession ?? undefined,
        taskId,
        actualMinutes,
        notes,
      );
    } catch (error) {
      markPersistedSaveFailure(error);
      return "failure";
    }
  }

  /**
   * Issue #984 — the accepted-backlog task editor.
   *
   * Unlike every fire-and-forget action above, this one validates AND (for a
   * configured account) confirms the server write BEFORE touching
   * `state.tasks` at all: the contract requires canonical values to stay
   * unchanged on any validation/auth/network failure, never a local
   * optimistic write papered over by a later rollback. The pure patch
   * (`editBacklogTaskInState`) is computed once up front so the SAME
   * project-area-blocked, id/status/scheduling-preserving values are what
   * both the demo snapshot and the account row end up holding.
   *
   * Demo (`!client`): the pure patch is the commit — confirmed by actually
   * writing the per-tab sessionStorage snapshot synchronously here (not left
   * to the debounced state-mirror effect) before `applyWorkflowState` runs,
   * so "success" is never returned ahead of a write that could still fail.
   *
   * Account (`client`): `persistenceOps.persistBacklogTaskEdit` both performs
   * the guarded update and folds the confirmed row back into `state.tasks`
   * via its own `syncPersistedWorkflowRows` call — this function does not
   * dispatch a second time, so there is exactly one source of truth for what
   * the account actually holds afterward.
   */
  async function editBacklogTaskWithPersistence(
    taskId: string,
    changes: TaskEditFormInput & { expected_updated_at: string },
  ): Promise<TaskEditResult> {
    const previous = stateRef.current;
    const task = previous.tasks.find((item) => item.id === taskId);
    if (!task) {
      return { status: "not-found" };
    }
    if (
      task.status !== "backlog" ||
      task.updated_at !== changes.expected_updated_at
    ) {
      return { status: "conflict" };
    }

    const validation = validateTaskEditInput(changes, {
      availableAreaIds: previous.areas.map((area) => area.id),
      // FR-049 (#1025): a decision task's return day can be changed but
      // never cleared.
      isDecision: task.task_type === "decision",
    });
    if (!validation.ok) {
      return { status: "invalid", errors: validation.errors };
    }

    const {
      state: next,
      task: editedTask,
      areaChangeBlocked,
    } = editBacklogTaskInState(previous, taskId, validation.patch);
    if (!editedTask) {
      return { status: "not-found" };
    }

    const client = createSupabaseBrowserClient();

    if (!client) {
      try {
        if (unassignedDraftsRef.current || tabBlockedRef.current) {
          markDeviceStorageBlocked();
          return { status: "failure" };
        }
        window.sessionStorage.setItem(
          STORAGE_KEY,
          serializeTabSnapshot({
            ...tabSnapshot(next),
            draftOwner: draftSessionRef.current?.owner,
          }),
        );
      } catch {
        markDeviceStorageBlocked();
        return { status: "failure" };
      }

      applyWorkflowState(next);
      return {
        status: "success",
        task: editedTask,
        areaChangeBlocked,
        savedAreaId: editedTask.area_id,
        deliveryTier: "demo",
      };
    }

    try {
      const persisted = await persistenceOps.persistBacklogTaskEdit(
        taskId,
        {
          title: editedTask.title,
          description: editedTask.description,
          area_id: editedTask.area_id,
          // FR-049 (#1025): `editedTask.due_at` already reflects
          // `applyTaskEditPatch`'s "omitted means untouched" rule — passing
          // it unconditionally here is exactly that same value, whether the
          // caller touched it or not.
          due_at: editedTask.due_at,
        },
        changes.expected_updated_at,
      );

      if (persisted.status === "conflict") {
        return { status: "conflict" };
      }
      if (persisted.status === "unreachable") {
        return { status: "failure" };
      }

      // `savedAreaId` is grounded in the SERVER'S OWN returned row
      // (`persisted.task.area_id`), mapped back through the same
      // persisted-area alias table `syncPersistedWorkflowRows` itself uses
      // (`workflowAreaIdForPersistedAreaId`) — not in `editedTask.area_id`,
      // which is only what THIS tab asked for. The two agree for the plain
      // column update this issue authorizes (no server-side rule redirects
      // area_id), but a caller naming the destination should read the
      // account's own confirmation, not this tab's request, on principle.
      const confirmedWorkflowAreaId =
        workflowAreaIdForPersistedAreaId(
          persisted.task.area_id,
          persistedAreasRef.current,
        ) ?? editedTask.area_id;

      // The write is confirmed on the account the instant `persisted`
      // resolves — this is ALWAYS "success" from here, regardless of what
      // follows. What follows only decides whether it is SAFE to reflect the
      // confirmed fields into THIS tab's local state:
      //
      //  1. Identity: a FRESH check, not the identity captured at write
      //     time — an account switch during the write's own await must
      //     never graft this edit onto whoever is signed in now.
      //  2. Version: the local task must still be EXACTLY as it was when
      //     the edit started (re-runs the same guard the initial conflict
      //     check used) — an unrelated local action on this SAME task
      //     during the await must not be clobbered by this reflection.
      //
      // Both checks run BEFORE any dispatch, and only this ONE task is ever
      // touched — no wholesale account resync runs from this operation (see
      // `persistBacklogTaskEdit`'s own comment), so an unrelated task's
      // local-only state is never at risk from this edit. When either guard
      // fails, nothing is dispatched and `refreshPending` says so — the
      // account still holds the edit (still "success"), the screen just
      // has not caught up to it yet.
      const sameSession = await persistenceOps.isSameSignedInUser(
        persisted.userId,
      );
      const currentLocalTask = sameSession
        ? stateRef.current.tasks.find(
            (item) => item.id === taskId && item.updated_at === task.updated_at,
          )
        : undefined;

      if (currentLocalTask) {
        // The EXACT fields the server returned — including its own
        // `updated_at`, never a freshly minted local timestamp — are
        // written into this one matching local task. Reflecting a local
        // `nowIso()` instead would hand the NEXT edit a version token the
        // account row never had, so a second, honest edit would fail the
        // server's own guard as a false conflict.
        const reflectedTask: Task = {
          ...currentLocalTask,
          title: persisted.task.title,
          description: persisted.task.description,
          area_id: confirmedWorkflowAreaId,
          // FR-049 (#1025): the server's own confirmed value, same reasoning
          // as every other reflected field here — never a value only this
          // tab asked for.
          due_at: persisted.task.due_at,
          updated_at: persisted.task.updated_at,
        };
        const reflected = trackSnapshotChanges(stateRef.current, {
          ...stateRef.current,
          tasks: stateRef.current.tasks.map((item) =>
            item.id === taskId ? reflectedTask : item,
          ),
        });
        dispatch({
          type: "hydrate",
          state: acknowledgeSnapshot(
            reflected,
            snapshotReceipt(reflected, "tasks", taskId, [
              "title",
              "description",
              "area_id",
              "due_at",
            ]),
          ),
        });
      }

      return {
        status: "success",
        task: persisted.task,
        areaChangeBlocked,
        savedAreaId: confirmedWorkflowAreaId,
        deliveryTier: "account",
        refreshPending: !currentLocalTask,
      };
    } catch (error) {
      markPersistedSaveFailure(error);
      return { status: "failure" };
    }
  }

  async function settleTaskReviewTransition(
    taskId: string,
    targetStatus: "active" | "backlog" | "dropped",
    previous: WorkflowState,
    next: WorkflowState,
  ): Promise<TaskReviewSaveResult> {
    let error: unknown;
    try {
      // #1089 follow-up: Drop keeps its own persistence path (it may annul a
      // still-queued triage accept), but its result is settled — and a
      // refused drop rolled back — exactly like put off and carry forward.
      const result =
        targetStatus === "dropped"
          ? await persistenceOps.persistDroppedTask(taskId)
          : await persistenceOps.persistTaskReviewTransition(
              taskId,
              targetStatus,
              { settle: true },
            );
      if (result.status === "persisted-refresh-failed") {
        markPersistedLoadFailure(result.error);
      }
      if (result.status !== "failed") return result.status;
      error = result.error;
    } catch (caught) {
      error = caught;
    }

    const kind = classifyTaskReviewWriteFailure(error);
    if (kind === "signed-out") {
      // The ordinary device-only state, same as having no account client:
      // the choice stays on this device and the banner says so plainly.
      markPersistedLoadFailure(error);
      return "local-only";
    }

    if (taskReviewArrived(stateRef.current, previous, next, taskId))
      return "persisted";

    // The write did not land and nothing will re-send it, so the screen goes
    // back to what the account holds. Leaving the refused choice up would
    // show a state a reload silently undoes.
    const reverted = revertTaskReviewTransition(
      stateRef.current,
      previous,
      next,
      taskId,
    );
    if (reverted) {
      dispatch({
        type: "hydrate",
        state: restoreSnapshotChanges(stateRef.current, reverted, previous),
      });
      // Only the app-update case has a banner-sized next step; the others
      // leave nothing on this device, so the banner has nothing to report.
      if (kind === "refused-needs-app-update") markPersistedSaveFailure(error);
    } else {
      // The task changed again while the write was out: keep the newer
      // state and report, truthfully, that it is not in the account.
      markPersistedSaveFailure(error);
    }
    return kind === "transient" ? "failed" : kind;
  }

  const syncPersistedAreas = useCallback(
    (areas: Area[], cursor?: ReturnType<typeof snapshotCursor>) => {
      if (applyPersistedAreas(areas, cursor) === false) return false;
      // UI loaders do not carry the account generation that started their
      // read. Show their update, but revalidate before using it for a write.
      // Invalidate an in-flight read too: it predates this area replacement.
      areaAccountRef.current = { account: areaAccountRef.current.account };
      knownAreaAccountRef.current = null;
      if (accountSyncInFlightRef.current) {
        accountSyncRequestedRef.current = true;
      } else {
        void runAccountSync({ replayAfter: true });
      }
      return true;
    },
    [applyPersistedAreas, runAccountSync],
  );

  // Direct rejection and the storage-blocked edit fallback bypass replay.
  function proposalFailureHandler(change: DecidedProposalChange) {
    const submitted = stateRef.current;
    const session = guardDeviceAccount();
    return async (error: unknown) => {
      if (!session.isCurrent() || !persistenceStillCurrent()) return false;
      if (error instanceof ProposalAlreadyDecidedError) {
        reportProposalDecision(submitted, change);
        try {
          await syncPersistedWorkflowRows(createSupabaseBrowserClient());
        } catch (readError) {
          if (session.isCurrent() && persistenceStillCurrent())
            markPersistedLoadFailure(readError);
        }
      } else {
        markPersistedSaveFailure(error);
      }
      return false;
    };
  }

  const value: WorkflowContextValue = {
    draftDecisionNotice,
    captureDraftKey:
      !hasHydratedFromStorage || (!draftSession && !areasReadbackSettled)
        ? null
        : draftSession?.owner &&
            !syncStatus.signedOut &&
            !captureDeliveryPaused.current
          ? accountNoteKey(draftSession.owner)
          : localNoteKey.current,
    state,
    selectedAreaId,
    setSelectedAreaId,
    syncStatus: currentNotices
      ? { ...syncStatus, ...currentNotices }
      : droppedProposal
        ? {
            ...syncStatus,
            onNoticeShown: () => {
              presentedDrop.current = droppedProposal;
            },
            proposalAlreadyDecided: droppedProposal.decided,
            proposalSkipped: droppedProposal.skipped,
          }
        : syncStatus,
    syncPersistedAreas,
    refreshPersistedWorkflow: async () => {
      await syncPersistedWorkflowRows(createSupabaseBrowserClient());
    },
    // #967 manual retry: reuses `runAccountSync` end to end — the same
    // ordered hydration, serialized drain, identity recheck, and closed-day
    // handoff the mount effect and the sign-in listener already run
    // through (an unpaused reconnect calls `replayJournaledWrites`
    // directly, bypassing this hydration/identity/closed-day handling; see
    // the `online` handler's own comment). No new drain, no direct
    // `replayJournaledWrites` call, no change to `refreshPersistedWorkflow`
    // above (still read-only). A manual retry may arrive after a failed
    // capture while the mount pass still awaits readback. Join that pass,
    // then run one fresh attempt. Repeated clicks share the same retry.
    retryPendingAccountWrites: async () => {
      if (manualAccountRetryRef.current) return manualAccountRetryRef.current;
      const retry = (async () => {
        while (accountSyncInFlightRef.current) {
          await accountSyncCompletionRef.current;
        }
        if (!mountedRef.current) return;
        await runAccountSync({ replayAfter: true });
      })();
      manualAccountRetryRef.current = retry;
      try {
        await retry;
      } finally {
        if (manualAccountRetryRef.current === retry) {
          manualAccountRetryRef.current = null;
        }
      }
    },
    addArea: (name, color) => {
      const previous = stateRef.current;
      applyWorkflowState(addWorkflowArea(previous, { name, color }));
      const added = stateRef.current.areas.find(
        (area) => !previous.areas.some((old) => old.id === area.id),
      );
      return added
        ? snapshotReceipt(stateRef.current, "areas", added.id)
        : undefined;
    },
    updateAreaColor: (areaId, color) => {
      applyWorkflowState(
        updateWorkflowAreaColor(stateRef.current, areaId, color),
      );
      return snapshotReceipt(stateRef.current, "areas", areaId, ["color"]);
    },
    acknowledgeAreaSave: (receipt, area) => {
      if (
        !mountedRef.current ||
        snapshotCursor(stateRef.current).epoch !== receipt.epoch
      )
        return false;
      dispatch({
        type: "acknowledgeSnapshot",
        receipt,
        persistedId: workflowAreaIdForPersistedArea(area),
      });
      persistedAreasRef.current = [
        ...persistedAreasRef.current.filter(
          (existing) => existing.id !== area.id,
        ),
        area,
      ];
      return true;
    },
    runAreaWrite: (receipt, write) =>
      areaWrites(snapshotAreaId(stateRef.current, receipt.id), async () => {
        if (
          mountedRef.current &&
          snapshotCursor(stateRef.current).epoch === receipt.epoch
        )
          await write();
      }),
    submitCaptureText: captureParseOps.submitCaptureText,
    sortCaptureIntoDrafts: captureParseOps.sortCaptureIntoDrafts,
    captureParse,
    retryCaptureParseWithMock: captureParseOps.retryCaptureParseWithMock,
    taskMapDraft,
    requestTaskMapDraft: requestTaskMapDraftAction,
    dismissTaskMapDraft: dismissTaskMapDraftAction,
    approveTaskMapDraft: approveTaskMapDraftAction,
    toggleTaskMapNodeCompletion: toggleTaskMapNodeCompletionAction,
    unsyncedCaptureCount,
    accountClosedDays,
    journalledClosedDays,
    accountLoggedWins,
    journalledLoggedWins,
    journalledCompletedSessionDays,
    journalledRollupKeys,
    workflowAreaIdByPersistedId,
    areasReadbackSettled,
    addParsedWorkflowResult: (parsed) =>
      dispatch({ type: "appendParsedWorkflowResult", parsed }),
    acceptTaskDraft: (draftId) =>
      acceptTaskDraftWithPersistence(draftId, "active"),
    backlogTaskDraft: (draftId) =>
      acceptTaskDraftWithPersistence(draftId, "backlog"),
    promoteBacklogTask: (taskId) => {
      const previous = stateRef.current;
      const next = promoteBacklogTask(previous, taskId);
      applyWorkflowState(next);
      recordWipRefusalIfNew(previous, next);

      if (next !== previous && !refusedByThisAction(previous, next)) {
        void persistenceOps
          .persistTaskReviewTransition(taskId, "active")
          .catch((error) => {
            markPersistedSaveFailure(error);
          });
      }
      return next;
    },
    editBacklogTask: editBacklogTaskWithPersistence,
    acceptProjectDraft: (draftId) =>
      dispatch({ type: "acceptProjectDraft", draftId }),
    rejectTaskDraft: (draftId) => {
      const draft = stateRef.current.taskDrafts.find(
        (item) => item.id === draftId,
      );
      if (!draft || draft.status !== "pending") return;
      void decideDraft(draft, "rejected", () => {
        dispatch({ type: "rejectDraft", draftId });
        if (typeof indexedDB !== "undefined")
          markLocalOnly(savedOnThisDeviceBanner("Your dropped draft"));
        else markDeviceStorageBlocked();
        recordRejectedTaskDraft(createSupabaseBrowserClient(), {
          area_id: persistedAreaIdForWorkflowId(
            draft.area_id,
            persistedAreasRef.current,
          ),
          draft_id: draft.id,
          title: draft.title,
          confidence: draft.confidence,
        });
      });
    },
    rejectProjectDraft: (draftId) =>
      dispatch({ type: "rejectProjectDraft", draftId }),
    editTaskDraft: (draftId, changes) => {
      dispatch({ type: "editDraft", draftId, changes });
      markLocalOnly(savedOnThisDeviceBanner("Your draft edit"));
    },
    rejectPersonLink: (draftId, mentionIndex) => {
      const draft = stateRef.current.taskDrafts.find(
        (item) => item.id === draftId,
      );
      const mention = draft?.person_mentions[mentionIndex] ?? null;
      dispatch({ type: "rejectPersonMention", draftId, mentionIndex });
      markLocalOnly(
        "Removed proposed person link locally; the task stays a plain task.",
      );

      // Fire-and-forget override: the user rejected the proposed link. A failed
      // learning write must never affect the triage flow (NS-INV-3).
      if (draft && mention) {
        recordPersonLinkRejection(createSupabaseBrowserClient(), {
          area_id: persistedAreaIdForWorkflowId(
            draft.area_id,
            persistedAreasRef.current,
          ),
          draft_id: draft.id,
          name: mention.name,
          role: mention.role,
        });
      }
    },
    splitTaskDraft: (draftId, titles) => {
      dispatch({ type: "splitDraft", draftId, titles });
      markLocalOnly(savedOnThisDeviceBanner("Your draft split"));
    },
    mergeTaskDrafts: (primaryDraftId, secondaryDraftId) => {
      dispatch({ type: "mergeDrafts", primaryDraftId, secondaryDraftId });
      markLocalOnly(savedOnThisDeviceBanner("Your draft merge"));
    },
    acceptLocalProposal: (proposalId) => {
      const previous = stateRef.current;
      const proposal =
        previous.timeBlockProposals.find((item) => item.id === proposalId) ??
        null;
      const next = acceptProposal(previous, proposalId);
      const localBlock =
        next.calendarBlocks.find(
          (block) =>
            !previous.calendarBlocks.some((item) => item.id === block.id),
        ) ?? null;
      applyWorkflowState(next);
      recordWipRefusalIfNew(previous, next);

      if (
        proposal &&
        next !== previous &&
        !refusedByThisAction(previous, next)
      ) {
        void persistenceOps
          .persistAcceptedLocalProposal(proposal, localBlock)
          .catch((error) => {
            markPersistedSaveFailure(error);
          });
      }
      return Boolean(localBlock);
    },
    rejectLocalProposal: async (proposalId, onQueued) => {
      const proposal = stateRef.current.timeBlockProposals.find(
        (item) => item.id === proposalId,
      );
      if (!proposal || !["proposed", "edited"].includes(proposal.status))
        return false;
      const session = guardDeviceAccount();
      const client = createSupabaseBrowserClient();
      if ((captureDeliveryPaused.current || browserIsOffline()) && client) {
        const mapped = persistedIdForLocalId(
          proposalId,
          persistedProposalIdByLocalIdRef.current,
        );
        if (
          mapped &&
          (!session.account ||
            (proposal.id === mapped && proposal.user_id !== session.account))
        ) {
          markLocalOnly(
            "Proposal unchanged. Confirm your account and try again.",
          );
          return false;
        }
      }
      // Even without a client, this proposal may be waiting to be sent.
      // Only a tab with no account and no device queue can skip the check.
      const tabOnly =
        !client && !session.account && typeof indexedDB === "undefined";
      let confirmSnapshot = false;
      let nothingToSend = false;
      if (!tabOnly) {
        const saved = await persistenceOps
          .persistRejectedLocalProposal(proposal, onQueued)
          .catch(proposalFailureHandler({ id: proposalId, edit: null }));
        if (!saved || !session.isCurrent() || !persistenceStillCurrent())
          return false;
        confirmSnapshot = saved === "tab-only";
        nothingToSend = saved === "dropped";
      }

      // The account read may already have applied the rejection. Do not
      // replace a placement or a newer draft that arrived during the write.
      const current = stateRef.current;
      const latest = current.timeBlockProposals.find(
        (item) => item.id === proposalId,
      );
      if (!latest || latest.status === "rejected") return true;
      if (
        latest.status !== proposal.status ||
        latest.proposed_start !== proposal.proposed_start ||
        latest.proposed_end !== proposal.proposed_end
      )
        return false;
      const next = rejectProposal(current, proposalId);
      if (next === current) return false;
      applyWorkflowState(next);
      if (confirmSnapshot) demoRejection.current = stateRef.current;
      recordWipRefusalIfNew(current, next);
      if (refusedByThisAction(current, next)) return false;
      if (nothingToSend) {
        dispatch({
          type: "retireUnsentProposal",
          taskId: latest.task_id,
          proposalId,
        });
        const client = createSupabaseBrowserClient();
        if (client && !captureDeliveryPaused.current && !browserIsOffline())
          void syncPersistedWorkflowRows(client).catch(() => {});
      }
      if (tabOnly)
        markLocalOnly("Draft dropped in this tab. Device queue unavailable.");
      return true;
    },
    editLocalProposal: async (proposalId, changes) => {
      const session = guardDeviceAccount();
      const previous = stateRef.current;
      const next = updateProposal(previous, proposalId, changes);
      const proposal =
        next.timeBlockProposals.find((item) => item.id === proposalId) ?? null;
      applyWorkflowState(next);
      const move = snapshotCursor(stateRef.current).revision;
      recordWipRefusalIfNew(previous, next);

      if (!proposal || next === previous || refusedByThisAction(previous, next))
        return false;
      // As for a drop: no account and no device queue leaves only this tab.
      if (
        !createSupabaseBrowserClient() &&
        !session.account &&
        typeof indexedDB === "undefined"
      ) {
        markLocalOnly("Draft moved in this tab. Device queue unavailable.");
        return true;
      }
      const held = await persistenceOps
        .persistEditedLocalProposal(
          proposal,
          previous.timeBlockProposals.find((item) => item.id === proposalId)
            ?.proposed_start,
        )
        .catch(proposalFailureHandler({ id: proposalId, edit: proposal }));
      // Never announce an old move over a newer one or in another account.
      if (!session.isCurrent() || !persistenceStillCurrent()) return;
      const latest = stateRef.current;
      const alias = latest.accountIdByLocalId.proposals[proposalId];
      const row = latest.timeBlockProposals.find(
        (item) => item.id === proposalId || item.id === alias,
      );
      // Nothing is left to try again. A refused move has its own notice.
      if (!row || !["proposed", "edited"].includes(row.status)) return;
      if (
        Date.parse(row.proposed_start) !==
          Date.parse(proposal.proposed_start) ||
        Date.parse(row.proposed_end) !== Date.parse(proposal.proposed_end)
      )
        return;
      if (held) return held;
      // A refresh replaces the row object while the move is being saved, so
      // only the edit revision says whose time is on screen.
      const stamps = ["status", "proposed_start", "proposed_end"].flatMap(
        (field) => {
          const stamp = snapshotStamp(
            latest,
            "timeBlockProposals",
            row.id,
            field,
          );
          return stamp && stamp.revision >= move ? [stamp] : [];
        },
      );
      // A later edit speaks for itself. And when a read settled this one, the
      // reply was lost, but the account has this exact time.
      if (
        stamps.some((stamp) => stamp.revision > move) ||
        (row !== proposal && !stamps.some((stamp) => stamp.pending))
      )
        return;
      // A retry is relative to the displayed time. Undo this failed move.
      const original = previous.timeBlockProposals.find(
        (item) => item.id === proposalId,
      );
      if (original) {
        const { status, proposed_start, proposed_end, rationale } = original;
        const restored = restoreSnapshotChanges(
          latest,
          {
            ...latest,
            timeBlockProposals: latest.timeBlockProposals.map((item) =>
              item === row
                ? { ...row, status, proposed_start, proposed_end, rationale }
                : item,
            ),
          },
          previous,
        );
        stateRef.current = restored;
        dispatch({ type: "hydrate", state: restored });
      }
      return held;
    },
    createLocalProposalForTask: async ({
      taskId,
      proposedStart,
      proposedEnd,
      rationale,
    }) => {
      const paused =
        captureDeliveryPaused.current && !!createSupabaseBrowserClient();
      const session = guardDeviceAccount();
      const mapped = persistedIdForLocalId(
        taskId,
        persistedTaskIdByLocalIdRef.current,
      );
      if (
        paused &&
        mapped &&
        (!session.account ||
          (taskId === mapped &&
            stateRef.current.tasks.find((t) => t.id === taskId)?.user_id !==
              session.account))
      ) {
        markLocalOnly(
          "Proposal not created. Confirm your account and try again.",
        );
        return false;
      }
      const previous = stateRef.current;
      const next = createLocalProposalFromTask(previous, taskId, {
        proposed_start: proposedStart,
        proposed_end: proposedEnd,
        rationale,
      });
      const localProposal =
        next.timeBlockProposals.find(
          (proposal) =>
            !previous.timeBlockProposals.some(
              (item) => item.id === proposal.id,
            ),
        ) ?? null;
      if (!localProposal) return false;
      if (paused) {
        // Confirm the journal write before presenting a paused action as saved.
        const result =
          await persistenceOps.persistCreatedLocalProposal(localProposal);
        if (
          result === "blocked" ||
          !session.isCurrent() ||
          !persistenceStillCurrent()
        )
          return false;
        const latest = stateRef.current;
        if (latest === previous) applyWorkflowState(next);
        else if (
          latest.tasks.some((t) => t.id === taskId) &&
          !latest.timeBlockProposals.some((p) => p.id === localProposal.id)
        )
          applyWorkflowState({
            ...latest,
            timeBlockProposals: [localProposal, ...latest.timeBlockProposals],
          });
        return true;
      }
      applyWorkflowState(next);
      void persistenceOps
        .persistCreatedLocalProposal(localProposal)
        .catch((error) => {
          if (session.isCurrent() && persistenceStillCurrent())
            markPersistedSaveFailure(error);
        });
      return true;
    },
    planTaskAtHour: planTaskAtHourWithPersistence,
    updateTaskFirstTinyStep: (taskId, firstTinyStep) => {
      const previous = stateRef.current;
      const next = updateTaskFirstTinyStep(previous, taskId, firstTinyStep);
      // Device-only by design: protected from account reads, never owed.
      applyWorkflowState(next, { deviceOnly: true });

      if (next !== previous) {
        markLocalOnly(FIRST_MOVE_IN_THIS_TAB);
      }
    },
    unplanTask: (blockId) => {
      const previous = stateRef.current;
      const next = unplanTask(previous, blockId);
      applyWorkflowState(next);

      if (next !== previous) {
        void persistenceOps
          .persistUnplannedBlock(
            blockId,
            previous.calendarBlocks.find((row) => row.id === blockId),
          )
          .catch((error) => {
            markPersistedSaveFailure(error);
          });
      }
    },
    startTaskSession: startTaskSessionWithPersistence,
    resolveSessionTaskId,
    sessionReadCount,
    checkSessionTask: (sessionId, taskId) =>
      checkClockTask(
        createSupabaseBrowserClient(),
        { sessionId, taskId },
        accountClockTask(
          stateRef.current,
          taskId,
          persistedTaskIdByLocalIdRef.current,
        ).id ?? taskId,
      ),
    sessionReadComplete:
      hasHydratedFromStorage &&
      (!createSupabaseBrowserClient() ||
        (areasReadbackSettled &&
          syncStatus.account === "synced" &&
          sessionReadGeneration === snapshotIdentityRef.current.generation)),
    releaseOrphanedSession: (expectedId) => {
      const current = stateRef.current;
      if (
        !current.executionSessions.some(
          (row) => row.id === expectedId && row.outcome === "in_progress",
        )
      )
        return false;
      const clock = readRunningSession();
      const next = releaseMissingClock(
        current,
        clock?.sessionId,
        clock?.activeTaskId,
      );
      if (next === current) return false;
      applyWorkflowState(next);
      return true;
    },
    markSession: markSessionWithPersistence,
    carryForwardTask: async (taskId) => {
      const previous = stateRef.current;
      const next = carryForwardTask(previous, taskId);
      applyWorkflowState(next);
      recordWipRefusalIfNew(previous, next);

      if (next === previous) return "unchanged";
      if (next.wipRefusal && next.wipRefusal !== previous.wipRefusal) {
        return "refused";
      }
      return settleTaskReviewTransition(taskId, "active", previous, next);
    },
    deferTask: async (taskId) => {
      const previous = stateRef.current;
      const next = deferTask(previous, taskId);
      applyWorkflowState(next);

      if (next === previous) return "unchanged";
      return settleTaskReviewTransition(taskId, "backlog", previous, next);
    },
    deferTaskWithSession: deferTaskWithSessionWithPersistence,
    dropTask: async (taskId) => {
      const previous = stateRef.current;
      const next = dropTask(previous, taskId);
      applyWorkflowState(next);

      if (next === previous) return "unchanged";
      // #737 C1 S5: routed through `persistDroppedTask`, not the generic
      // transition, because a drop can be a COMPENSATING action — it may
      // annul a triage accept that is still queued (#778's accept-then-drop
      // resurrection). Defer and carry-forward deliberately keep the generic
      // path: they move a task the user still wants. #1089 follow-up: the
      // result is settled the same way, so a refused drop is rolled back.
      return settleTaskReviewTransition(taskId, "dropped", previous, next);
    },
    saveReview: () => {
      // Audit P0#4 — THE choke point for "one close per day".
      //
      // Pinned once, here, from the LOCAL calendar day, and then used for
      // both the guard below and the write: two reads of the clock either
      // side of a network round trip could straddle midnight and file the
      // close under a day the verdict is not looking at.
      const day = localIsoDate(new Date());

      // GUARD 1 — a close for this day already IN FLIGHT.
      //
      // The state guard below reads `accountClosedDays`/`journalledClosedDays`
      // out of the render closure, so two presses landing inside the same
      // render both see an open day and both journal an entry. The database
      // converges that (the second replay raises 23505 and the terminal-success
      // branch drops it) but OFFLINE nothing converges it, and the journal
      // would hold two entries for one day while the card says "once".
      //
      // Returning the in-flight promise is better than refusing: both callers
      // get the same, true answer about the same close. Deliberately not
      // cleared on settle — a later press of the SAME day is answered by the
      // state guard, and a genuinely new day has a different key.
      const inFlight = inFlightDayCloseRef.current;
      if (inFlight && inFlight.day === day) {
        return inFlight.promise;
      }

      // GUARD 2 — already closed. Report where it lives and write NOTHING.
      // The Close moment no longer offers the action at all, so this is the
      // backstop for the callers it cannot see (the cockpit review shell, the
      // keyboard primary, a second tab). The database has its own backstop
      // under this one; neither is a substitute for the other.
      const alreadyClosed = resolveDayClose(
        accountClosedDays,
        journalledClosedDays,
        day,
      );
      if (alreadyClosed) {
        return Promise.resolve(
          alreadyClosed.savedToAccount ? "persisted" : "local-only",
        );
      }

      const promise = (async () => {
        const previous = stateRef.current;
        const next = saveReview(previous);
        applyWorkflowState(next);

        // #588: local state updates optimistically above, but the RESULT is
        // the truth callers gate "day closed" copy on — resolved only after
        // the persisted write settles (or truthfully reports
        // local-only/failure).
        try {
          const outcome = await persistenceOps.persistReviewEntry(next, day);
          // Audit P0#4: refresh the device tier before resolving, so the
          // caller that awaits this promise renders the verdict in the SAME
          // turn the toast appears. A close that is only on the device is
          // still a close, and the user sees it land.
          await refreshJournalledDurableState();
          if (outcome === "persisted") {
            setAccountClosedDays((days) =>
              days.includes(day) ? days : [...days, day],
            );
          }
          // #737-A slice 2: "device-blocked" is a failure to the caller, but
          // its banner was already set by `markDeviceStorageBlocked` and must
          // NOT be overwritten with the account-failure sentence below — the
          // account was never the problem.
          return outcome === "device-blocked" ? "failure" : outcome;
        } catch (error) {
          markPersistedSaveFailure(error);
          // A failed close is not a close: release the latch so the user can
          // genuinely try again.
          inFlightDayCloseRef.current = null;
          return "failure";
        }
      })();

      inFlightDayCloseRef.current = { day, promise };
      return promise;
    },
    confirmWin,
    confirmRollup,
    listApprovedRollups,
    overridePolicyProposals,
    decideOverridePolicyProposal,
    recalibrationForProposal,
    appliedDurationForArea,
    decideDurationRecalibration,
    clearWipRefusal: () =>
      applyWorkflowState(clearWipRefusal(stateRef.current)),
    swapWipSlot: (slotTaskId) => {
      const previous = stateRef.current;
      const refusal = previous.wipRefusal;
      // A different tab can start the selected task after this tab opened.
      // Keep the waiting draft and the slot until the person finishes it.
      const clock = readRunningSession();
      if (
        (clock &&
          maySendAs(clock.ownerUserId) &&
          sameClockTask(
            clock.activeTaskId,
            slotTaskId,
            (id) =>
              accountClockTask(
                previous,
                id,
                persistedTaskIdByLocalIdRef.current,
              ).id,
          )) ||
        previous.executionSessions.some(
          (row) => row.task_id === slotTaskId && row.outcome === "in_progress",
        )
      ) {
        return "clock-busy";
      }
      const next = swapWipSlot(previous, slotTaskId);
      applyWorkflowState(next);
      if (refusal && next !== previous) {
        recordWipEnforcementEvent(createSupabaseBrowserClient(), {
          area_id: persistedAreaIdForWipRefusal(refusal),
          subject_id: refusal.refused_task_id,
          subject_type:
            refusal.activation_path === "triage_accept_to_today"
              ? "task_draft"
              : "task",
          action: "wip_swapped",
          refused_task_id: refusal.refused_task_id,
          refused_task_title: refusal.refused_task_title,
          slot_holders: refusal.slot_holders,
          released_task_id: slotTaskId,
          activation_path: refusal.activation_path,
        });
        markLocalOnly(savedOnThisDeviceBanner("Your swap"));
      }
    },
    // #885: a "local reset" that only rebuilds the in-memory (reducer) state
    // leaves three device-local IndexedDB stores untouched — queued offline
    // captures, undecided task drafts, and the pending-writes journal — each
    // read back on the next mount (see the restore effects above), so the
    // "wiped" data visibly comes back after a reload. These three stores are
    // independent of the reducer's own sessionStorage snapshot and of each
    // other, so clearing them in parallel is safe; they are awaited and
    // sequenced to finish BEFORE the reducer's `reset` is dispatched, so a
    // reload that races the reset can never find the stores still holding
    // the old data. `refreshUnsyncedCount` afterward brings the visible
    // unsynced-capture badge to zero in the same tab, matching the stores it
    // now actually reflects.
    resetWorkflow: async () => {
      // #687 demo-seed, independent verifier round 1 finding 2: a reset
      // must stay reset in a NEW tab too, not just this one — this browser's
      // `localStorage` marker (unlike the reducer's own per-tab
      // `sessionStorage` snapshot) is what "Reset this browser" actually
      // promises (LocalResetPanel.tsx's copy). Written before the dispatch
      // so `createInitialWorkflowState` never has a chance to seed again
      // even if something re-mounts the provider before this promise chain
      // finishes.
      markDemoSeedCleared();
      await Promise.all([
        clearQueue(),
        clearStoredTaskDrafts(),
        clearPendingWrites(),
      ]);
      let resetBlocked = false;
      try {
        clearAccountTabBackups();
      } catch {
        resetBlocked = true;
      }
      tabCopiesRef.current.clear();
      heldDraftsRef.current.clear();
      unassignedDraftsRef.current = null;
      initialOwnerRef.current = null;
      unconfirmedOwnerRef.current = false;
      tabBlockedRef.current = resetBlocked;
      setWaitingIds([]);
      setCopyConflict(false);
      dispatch({ type: "reset" });
      if (resetBlocked) markDeviceStorageBlocked();
      await refreshUnsyncedCount();
    },
    approveProposalGoogleWrite: calendarApprovalOps.approveProposalGoogleWrite,
    cancelGoogleCalendarBlock: calendarApprovalOps.cancelGoogleCalendarBlock,
  };

  return (
    <WorkflowContext.Provider key={tabGeneration} value={value}>
      {copyConflict && (
        <p role="status">
          A separate copy of unsent work is kept only while this tab is open.
        </p>
      )}
      {waitingDrafts > 0 && (
        <p role="status">
          Drafts waiting on this device without an account: {waitingDrafts}.
        </p>
      )}
      {children}
    </WorkflowContext.Provider>
  );
}

export function useWorkflow() {
  const value = useContext(WorkflowContext);
  if (!value) {
    throw new Error("useWorkflow must be used inside WorkflowProvider.");
  }
  return value;
}
