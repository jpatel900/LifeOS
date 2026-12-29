// WorkflowContext domain module — persistence sync.
//
// Extracted from lib/WorkflowContext.tsx (issue #590 slice 4, mechanical
// split only — no logic/behavior changes). This is the local↔persisted id
// bridge: every `persistX` action here takes the just-applied local write,
// pushes it to Supabase, records the persisted id against the local id in
// the matching ref map, and re-syncs the persisted rows. None of these are
// hooks (they were plain `function`/`async function` declarations in the
// provider body), so they are wrapped in a single factory that WorkflowContext
// calls once per render, exactly reproducing the original per-render closure
// semantics without touching hook order.
import type { MutableRefObject } from "react";
import type {
  Area,
  Phase2TaskDraft,
  Phase2TimeBlockProposal,
} from "@lifeos/schemas";
import {
  applyTaskReviewTransition,
  createCaptureItem,
  createTimeBlockProposal,
  editTimeBlockProposal,
  rejectTimeBlockProposal,
  type MinimalSupabaseClient,
  type ReviewTaskTargetStatus,
} from "../data/workflow";
// Reads the leaf module directly (the barrel above also re-exports these
// symbols for other callers, but this call site predates that and has no
// reason to switch).
import {
  findJournaledProposalIdByAccept,
  findJournaledTaskIdByClientWriteId,
} from "../data/workflow/draftAccept";
import { editBacklogTaskAccountRow } from "../data/workflow/taskEditing";
// `requireSupabaseUser` is deliberately NOT re-exported by the barrel
// (`INTENTIONALLY_INTERNAL_EXPORTS` in workflowBarrel.test.ts), so this reads
// the leaf module directly rather than widening that barrel's surface.
import { requireSupabaseUser } from "../data/workflow/shared";
import type { Task } from "@lifeos/schemas";
import {
  findQueuedWriteToSupersede,
  hasPendingWrite,
  journalCaptureWrite,
  journalExecutionSessionWrite,
  journalPlanPlacementWrite,
  journalPlanUnplacementWrite,
  journalReviewWrite,
  journalTaskDraftAcceptWrite,
  journalTaskDropWrite,
  journalTaskReviewWrite,
  journalProposalEditWrite,
} from "../durability/durableWrites";
import type { DeviceTaskDraft } from "../durability/draftStore";
import {
  generateClientWriteId,
  PendingWriteOwnershipError,
} from "../durability/pendingWriteJournal";
import {
  savedOnThisDeviceAndSendingBanner,
  savedOnThisDeviceBanner,
} from "../statusVocabulary";
import { createSupabaseBrowserClient } from "../supabase/browser";
import type {
  Phase2MockCalendarBlock,
  Phase2MockExecutionSession,
  Phase2MockTask,
} from "../types";
import type { WorkflowState } from "../workflow";
// Direct submodule import: the workflow barrel freezes the pre-split public
// surface, and this #844 type is consumed only by the state layer.
import type { AccountIdAliasFamily } from "../workflow/shared";
import { guardDeviceAccount } from "../durability/deviceAccount";
import { accountIdOfRow } from "./accountIds";
import {
  persistedAreaIdForWorkflowId as findPersistedAreaIdForWorkflowId,
  isUuid,
} from "./reducerCore";

/** The write and its following refresh settle separately. */
export type TaskReviewPersistenceResult =
  | { status: "persisted" | "local-only" }
  | { status: "failed" | "persisted-refresh-failed"; error: unknown };

export interface PersistenceSyncDeps {
  resolvePlacementKey?(blockId: string): string | undefined;
  resolvePlacementProposal?(blockId: string): string | null;
  /** The key of the write that sends this thought, if this tab knows it. */
  resolveCaptureKey?(captureId: string): string | undefined;
  /** The decision that creates this task, if this tab knows it. */
  resolveAccept?(
    taskId: string,
  ): { key?: string; proposalId?: string } | undefined;
  persistedAreasRef: MutableRefObject<Area[]>;
  persistedCaptureIdByLocalIdRef: MutableRefObject<Map<string, string>>;
  persistedTaskIdByLocalIdRef: MutableRefObject<Map<string, string>>;
  persistedProposalIdByLocalIdRef: MutableRefObject<Map<string, string>>;
  persistedBlockIdByLocalIdRef: MutableRefObject<Map<string, string>>;
  persistedSessionIdByLocalIdRef: MutableRefObject<Map<string, string>>;
  selectedAreaId: string | null;
  /** The account whose data this page shows, also after it signed out. */
  pageAccount?: () => string | undefined;
  resolveWorkflowAreaId?: (areaId: string | null) => string | null;
  /**
   * #844 — the ONE record point for "this local row became this account row".
   * Writes the per-mount ref AND the reducer's durable alias map, so the
   * twinship survives a reload. Every path here that learns an account id must
   * call this rather than setting a ref directly.
   */
  recordAccountAlias: (
    family: AccountIdAliasFamily,
    localId: string,
    accountId: string,
  ) => void;
  registerDraftTransfer?: (
    draftId: string,
    taskId: string,
    proposalId: string | null,
  ) => void;
  markLocalOnly: (message: string) => void;
  /** The device journal refused the write; account delivery is separate. */
  markDeviceStorageBlocked: (options?: {
    preservePendingLocalChanges?: boolean;
  }) => void;
  markPersistedLoadFailure: (error: unknown) => void;
  /** #737-A slice 2: drain the win/review journal to the account. */
  replayJournaledWrites: () => Promise<unknown>;
  captureDeliveryPaused?: () => boolean;
  syncPersistedWorkflowRows: (
    client: MinimalSupabaseClient | null,
  ) => Promise<void>;
}

/**
 * What actually happened to a session outcome, in the user's terms.
 *
 * `not-an-outcome` is not a failure: pausing (or any non-terminal mark) makes
 * no record on purpose, and the caller must not show save copy for it.
 */
export type SessionSaveResult =
  | "persisted"
  | "local-only"
  | "device-blocked"
  | "not-an-outcome";

/**
 * The device's session status -> the outcome that may be RECORDED.
 *
 * Deliberately total and explicit: every value that reaches the table is one
 * of the six `execution_sessions_outcome_check` allows, and anything without
 * a user-chosen meaning maps to null and is never written. `in_progress`
 * cannot appear here at all — it is not a status.
 */
function recordableOutcomeForStatus(
  status: Phase2MockExecutionSession["status"],
): string | null {
  switch (status) {
    case "completed":
      return "completed";
    case "missed":
      return "skipped";
    case "skipped":
      return "skipped";
    case "partial":
      return "partial";
    case "distracted":
      return "distracted";
    case "stuck":
      return "blocked";
    case "stopped":
      return "stopped";
    default:
      return null;
  }
}

function clockWriteId(localId?: string): string | undefined {
  if (!localId?.startsWith("focus-")) return undefined;
  const id = localId.slice("focus-".length);
  return isUuid(id) ? id : undefined;
}

export function createPersistenceSync(deps: PersistenceSyncDeps) {
  const persistedAreaIdForWorkflowId = (areaId: string, areas: Area[]) => {
    const resolved = deps.resolveWorkflowAreaId
      ? deps.resolveWorkflowAreaId(areaId)
      : areaId;
    return resolved === null
      ? null
      : findPersistedAreaIdForWorkflowId(resolved, areas);
  };
  const {
    persistedAreasRef,
    persistedCaptureIdByLocalIdRef,
    persistedTaskIdByLocalIdRef,
    persistedProposalIdByLocalIdRef,
    persistedBlockIdByLocalIdRef,
    persistedSessionIdByLocalIdRef,
    selectedAreaId,
    recordAccountAlias,
    markLocalOnly,
    markDeviceStorageBlocked,
    markPersistedLoadFailure,
    replayJournaledWrites,
    syncPersistedWorkflowRows,
  } = deps;

  const acceptKeyOf = (localId: string) => deps.resolveAccept?.(localId)?.key;
  const accountTaskId = (localId: string, key = acceptKeyOf(localId)) =>
    accountIdOfRow(
      localId,
      [key],
      "taskId",
      persistedTaskIdByLocalIdRef.current,
    );
  const accountBlockId = (localId: string, key?: string) =>
    accountIdOfRow(
      localId,
      [key ?? deps.resolvePlacementKey?.(localId)],
      "blockId",
      persistedBlockIdByLocalIdRef.current,
    );
  /** The decision's key names only the proposal that came with it. */
  const proposalAcceptKey = (id: string, taskId: string | null) => {
    const accept = taskId ? deps.resolveAccept?.(taskId) : undefined;
    return accept?.proposalId === id ? accept.key : undefined;
  };
  const accountProposalId = (
    id: string,
    taskId: string | null,
    placementKey?: string,
  ) =>
    accountIdOfRow(
      id,
      [placementKey, proposalAcceptKey(id, taskId)],
      "proposalId",
      persistedProposalIdByLocalIdRef.current,
    );

  // A change that is not queued cannot wait for its id, so it asks the account
  // by the key. An unreachable account leaves it on this device, as before.
  const askAccount = async (
    known: string | null,
    key: string | undefined,
    ask: (key: string) => Promise<string | null>,
  ) => {
    if (known || !key) return known;
    const session = guardDeviceAccount();
    const found = await ask(key).catch(() => null);
    session.assertCurrent();
    return found;
  };
  // Pass the `key` read before any wait: a refresh can take the row off the
  // page, and without a key its number would answer.
  const askAccountTaskId = (
    client: MinimalSupabaseClient,
    localId: string,
    key: string | undefined,
  ) =>
    askAccount(accountTaskId(localId, key), key, (exact) =>
      findJournaledTaskIdByClientWriteId(client, exact),
    );
  const askAccountProposalId = (
    client: MinimalSupabaseClient,
    { id, task_id }: Phase2TimeBlockProposal,
    session: ReturnType<typeof guardDeviceAccount>,
  ) =>
    askAccount(
      accountProposalId(id, task_id),
      proposalAcceptKey(id, task_id),
      (key) => findJournaledProposalIdByAccept(client, key),
    ).catch((error) => {
      // The caller checks the initiating session before using even a known id.
      if (session.isCurrent()) throw error;
      return null;
    });

  /**
   * #960 defect 3: the raw capture reaches the DEVICE journal before the
   * network, exactly like every other write since #737-A.
   *
   * What this replaces: `if (!client || (localCapture.area_id && !persistedAreaId)) { markLocalOnly(...); return; }`
   * — a client that existed but had not yet resolved the capture's area
   * dropped the raw thought with NOTHING durable recording it anywhere. That
   * window is exactly #960 defect 1's failing path: `WorkflowProvider`'s
   * one-time account-sync effect ran on `/login` before sign-in, so
   * `persistedAreasRef` stayed empty for the rest of the document's life
   * unless something re-ran it. The capture is now journalled with late
   * area-id resolution at replay time (see `CaptureWritePayload`), so a
   * later sign-in — or reconnect, or the next mount — can still deliver it.
   *
   * A missing CLIENT is the one case kept exactly as before: there is
   * nothing to journal FOR (demo mode, Supabase unconfigured), so the
   * banner still says the capture is on this device and nothing more.
   */
  async function persistCapture(
    localCapture: WorkflowState["captureItems"][number],
  ) {
    const client = createSupabaseBrowserClient();
    if (!client) {
      markLocalOnly(savedOnThisDeviceBanner("Your capture"));
      return;
    }

    const persistedAreaId = localCapture.area_id
      ? persistedAreaIdForWorkflowId(
          localCapture.area_id,
          persistedAreasRef.current,
        )
      : null;

    // Both device replay and direct fallback identify the same capture.
    const clientCaptureId =
      localCapture.client_capture_id ?? generateClientWriteId();
    let journalled;
    try {
      journalled = await journalCaptureWrite({
        workflowCaptureId: localCapture.id,
        workflowAreaId: localCapture.area_id,
        persistedAreaId,
        rawText: localCapture.raw_text,
        returnHook: localCapture.return_hook ?? null,
        // A fresh, globally unique idempotency key for THIS capture. It is
        // what the account write stores as `client_capture_id`, and the
        // account upserts on it. The local id (`capture-1`, ...) is NOT
        // unique: a fresh tab, another device or a browser reset restarts
        // that counter, and reusing it here overwrote an earlier capture's
        // raw text in the account (bug hunt #1). `persistCapture` runs once
        // per capture; journal replays reuse the key stored in the journal.
        clientCaptureId,
      });
    } catch (error) {
      // An ownership refusal is not a storage failure. A direct POST would
      // bypass the account boundary that just rejected this replacement.
      if (error instanceof PendingWriteOwnershipError) throw error;
      // #960 review finding 3: the device itself refused to hold the journal
      // entry (private mode, a full IndexedDB quota, a blocking extension) —
      // but if the capture is otherwise fully RESOLVABLE (no area was chosen,
      // or the chosen one already has an account id), there is no reason to
      // lose the account write along with the journal write. Before the
      // durability layer existed, this exact case (`client` present, area
      // resolved or none) POSTed directly with no device tier at all; that
      // path is kept alive here as a fallback so a storage-blocked device
      // still reaches the account instead of regressing behind the new
      // durable one. A failed account call still reaches the caller's
      // `markPersistedSaveFailure`, without losing the separate fact that
      // the device refused to keep a recovery copy.
      if (
        (!localCapture.area_id || persistedAreaId) &&
        !deps.captureDeliveryPaused?.()
      ) {
        let result;
        try {
          result = await createCaptureItem(client, {
            raw_text: localCapture.raw_text,
            return_hook: localCapture.return_hook ?? null,
            area_id: persistedAreaId,
            client_capture_id: clientCaptureId,
          });
        } catch (error) {
          markDeviceStorageBlocked({ preservePendingLocalChanges: true });
          throw error;
        }
        if (result.provider === "supabase") {
          recordAccountAlias("captures", localCapture.id, result.capture.id);
          // #967: account acknowledgement cannot repair the failed device
          // journal. Report both facts without inventing a queued capture.
          markDeviceStorageBlocked({ preservePendingLocalChanges: true });
          try {
            await syncPersistedWorkflowRows(client);
          } catch (error) {
            markPersistedLoadFailure(error);
          }
        }
        return;
      }

      // Genuinely unresolvable (a chosen area has not synced yet) AND the
      // device cannot hold a retry either: nothing durable to fall back to,
      // so the banner must name the true cause.
      markDeviceStorageBlocked();
      return;
    }

    // Keep the journal row intact until a verified account read.
    if (deps.captureDeliveryPaused?.()) {
      markLocalOnly(savedOnThisDeviceBanner("Your capture"));
      return;
    }
    try {
      await replayJournaledWrites();
    } catch {
      // Best-effort: the capture stays journalled and the next replay retries.
    }

    if (await hasPendingWrite(journalled.client_write_id)) {
      markLocalOnly(savedOnThisDeviceAndSendingBanner("Your capture"));
      return;
    }

    // The account already holds the capture here. A failed follow-up READ
    // must not surface as "Saving to your account didn't work" (which invites
    // a duplicate re-entry) — it is a load problem, classified exactly like
    // the journal-failed fallback branch above (bug hunt #14).
    try {
      await syncPersistedWorkflowRows(client);
    } catch (error) {
      markPersistedLoadFailure(error);
    }
  }

  /**
   * #737 C1 S3: the triage decision reaches the DEVICE before the network.
   *
   * What this replaces: the whole account sequence used to run inline here,
   * behind `if (!client || !persistedAreaId) { markLocalOnly(...); return; }`.
   * Signed out, offline, or in an area that had not synced yet, the accepted
   * task existed only in the reducer's per-tab `sessionStorage` mirror while
   * the banner said it was "saved on this device" — true only until the tab
   * closed. The sequence itself now lives in
   * `data/workflow/draftAccept.ts` and runs as a REPLAY of the journal entry,
   * step-by-step idempotent, so it can be retried until the account takes it.
   *
   * The payload is a snapshot of the draft AS THE USER LEFT IT, which is what
   * makes an edit-then-accept durable: the reducer drops the draft the instant
   * it is accepted, so there is nothing to re-read at replay time.
   */
  async function persistAcceptedTaskDraft(
    draft: Phase2TaskDraft,
    localTask: Phase2MockTask,
    localProposal: Phase2TimeBlockProposal | null,
    status: "active" | "backlog",
  ) {
    deps.registerDraftTransfer?.(
      draft.id,
      localTask.id,
      localProposal?.id ?? null,
    );
    const persistedAreaId = persistedAreaIdForWorkflowId(
      draft.area_id,
      persistedAreasRef.current,
    );
    // The draft carries its own thought's key. Another thought in this tab may
    // have taken the number since the draft was made.
    const captureWriteId =
      (draft as DeviceTaskDraft).capture_write_id ??
      deps.resolveCaptureKey?.(draft.capture_item_id);
    const persistedCaptureId = accountIdOfRow(
      draft.capture_item_id,
      [captureWriteId],
      "captureId",
      persistedCaptureIdByLocalIdRef.current,
    );

    // Pinned at the moment the user accepted. It feeds `waiting_on_since`, and
    // a replay running tomorrow must not claim the user has been waiting on
    // someone only since the retry.
    const acceptedAt = new Date().toISOString();

    let journalled;
    try {
      journalled = await journalTaskDraftAcceptWrite({
        clientWriteId: localTask.accept_write_id,
        captureWriteId,
        workflowDraftId: draft.id,
        workflowTaskId: localTask.id,
        workflowAreaId: draft.area_id,
        persistedAreaId,
        workflowCaptureId: draft.capture_item_id,
        persistedCaptureId,
        captureOwnerUserId: persistedCaptureId
          ? deps.pageAccount?.()
          : undefined,
        title: draft.title,
        description: draft.description,
        confidence: draft.confidence,
        taskType: draft.task_type ?? null,
        isReversible: draft.is_reversible ?? null,
        dueAt: draft.due_at ?? null,
        estimatedMinutesLow: draft.estimated_minutes_low,
        estimatedMinutesHigh: draft.estimated_minutes_high,
        firstTinyStep: draft.first_tiny_step,
        isCommitment: draft.is_commitment,
        personMentions: draft.person_mentions.map((mention) => ({
          name: mention.name,
          role: mention.role,
        })),
        taskStatus: status,
        acceptedAt,
        workflowProposalId:
          localProposal && status === "active" ? localProposal.id : null,
        proposedStart:
          localProposal && status === "active"
            ? localProposal.proposed_start
            : null,
        proposedEnd:
          localProposal && status === "active"
            ? localProposal.proposed_end
            : null,
        rationale:
          localProposal && status === "active" ? localProposal.rationale : null,
      });
    } catch {
      // The device itself refused to hold it. Nothing has the decision, and the
      // banner must name that cause rather than blaming the account.
      markDeviceStorageBlocked();
      return;
    }

    try {
      await replayJournaledWrites();
    } catch {
      // Best-effort: the decision stays journalled and the next replay retries.
    }

    if (await hasPendingWrite(journalled.client_write_id)) {
      markLocalOnly(savedOnThisDeviceAndSendingBanner("Your triage decision"));
      return;
    }

    const client = createSupabaseBrowserClient();
    if (client) await syncPersistedWorkflowRows(client);
  }

  /**
   * #737 C1 S3: a placed block reaches the DEVICE before the network.
   *
   * What this replaces: `createTimeBlockProposal` -> `accept_time_block_proposal`
   * -> `supersedePendingTimeBlockProposalsForTask`, three round trips behind
   * `if (!client || !persistedTaskId) { markLocalOnly("Your plan"); return; }`.
   * Beyond the device-durability gap, that sequence could half-land: a proposal
   * row with no block. Replay now calls `place_time_block`, which does all
   * three inside ONE transaction under the journal entry's `client_write_id`.
   */
  async function persistPlannedTask(
    localTaskId: string,
    localProposal: Phase2TimeBlockProposal,
    localBlock: Phase2MockCalendarBlock,
  ) {
    await journalAndReplayPlacement({
      workflowTaskId: localTaskId,
      persistedTaskId: accountTaskId(localTaskId),
      workflowProposalId: localProposal.id,
      // Freshly minted by the reducer, so the account cannot already hold it —
      // `place_time_block` mints the row.
      persistedProposalId: null,
      workflowBlockId: localBlock.id,
      clientWriteId: localBlock.placement_write_id,
      proposedStart: localProposal.proposed_start,
      proposedEnd: localProposal.proposed_end,
      rationale: localProposal.rationale,
    });
  }

  /**
   * Journal one placement and try to deliver it, shared by both placement
   * paths. Kept as one function because the two differ ONLY in whether the
   * account already holds a proposal row — everything the user sees, and every
   * truth claim made about it, is identical.
   */
  async function journalAndReplayPlacement(input: {
    clientWriteId?: string;
    workflowTaskId: string;
    persistedTaskId: string | null;
    workflowProposalId: string | null;
    persistedProposalId: string | null;
    workflowBlockId: string | null;
    proposedStart: string;
    proposedEnd: string;
    rationale: string | null;
  }) {
    const accept = deps.resolveAccept?.(input.workflowTaskId);
    let journalled;
    try {
      journalled = await journalPlanPlacementWrite({
        ...input,
        acceptWriteId: accept?.key,
        // Any later proposal for this task is a different one.
        proposalAcceptWriteId:
          input.workflowProposalId &&
          accept?.proposalId === input.workflowProposalId
            ? accept.key
            : undefined,
      });
    } catch {
      markDeviceStorageBlocked();
      return;
    }

    try {
      await replayJournaledWrites();
    } catch {
      // Best-effort: the placement stays journalled and the next replay retries.
    }

    if (await hasPendingWrite(journalled.client_write_id)) {
      markLocalOnly(savedOnThisDeviceAndSendingBanner("Your plan"));
      return;
    }

    const client = createSupabaseBrowserClient();
    if (client) await syncPersistedWorkflowRows(client);
  }

  async function persistCreatedLocalProposal(
    localProposal: Phase2TimeBlockProposal,
  ) {
    const client = createSupabaseBrowserClient();
    const acceptKey = acceptKeyOf(localProposal.task_id);
    let persistedTaskId = accountTaskId(localProposal.task_id);

    /**
     * #840 follow-up: the drafted block that never reached the account.
     *
     * The task a draft hangs off carries a DEVICE-LOCAL id until its own
     * journalled accept is replayed — only that replay records the account id
     * (`recordTaskDraftAcceptIds`). Draft a block inside that window and the
     * lookup below answered null.
     *
     * That mattered more here than anywhere else in this file, because unlike
     * every placement path this write is NOT journalled: `markLocalOnly` was
     * the END of it. The draft stayed on the device, the account never heard
     * about it, and nothing ever retried — a silent loss, reproduced locally
     * (`persistedTaskId: null` with an empty id map while state still held
     * `task-1`).
     *
     * Draining the journal first turns the common case — the task's own write
     * is merely still in flight — into a delivered draft. If the id is still
     * unknown afterwards the honest banner below stands: nothing is claimed
     * that did not happen.
     */
    if (client && !persistedTaskId) {
      try {
        await replayJournaledWrites();
      } catch {
        // Best-effort: the re-resolve below decides what the user is told.
      }
      persistedTaskId = await askAccountTaskId(
        client,
        localProposal.task_id,
        acceptKey,
      );
    }

    // Resolving the task may have yielded to an account pass. This version
    // has no durable proposal creation to replay if that pass paused sends.
    if (client && deps.captureDeliveryPaused?.()) {
      markLocalOnly(
        "New proposal not sent. Confirm your account and try again.",
      );
      return "paused" as const;
    }
    if (!client || !persistedTaskId) {
      markLocalOnly(savedOnThisDeviceBanner("Your new proposal"));
      return;
    }
    const proposalResult = await createTimeBlockProposal(client, {
      task_id: persistedTaskId,
      proposed_start: localProposal.proposed_start,
      proposed_end: localProposal.proposed_end,
      rationale_note: localProposal.rationale,
    });
    if (proposalResult.provider !== "supabase") {
      return;
    }

    recordAccountAlias(
      "proposals",
      localProposal.id,
      proposalResult.proposal.id,
    );

    await syncPersistedWorkflowRows(client);
  }

  async function persistEditedLocalProposal(
    localProposal: Phase2TimeBlockProposal,
  ) {
    const session = guardDeviceAccount();
    const client = createSupabaseBrowserClient();
    const persistedProposalId =
      client && (await askAccountProposalId(client, localProposal, session));
    if (!session.isCurrent()) return;

    if (!client || !persistedProposalId) {
      markLocalOnly(savedOnThisDeviceBanner("Your proposal edit"));
      return;
    }

    // Calendar hunt #4: queue the new time on the device first, so a failed
    // send is retried instead of lost. (Approving the Google event checks
    // the account holds the time on screen, so a time that has not landed
    // yet is never sent to Google.)
    let journalled;
    try {
      journalled = await journalProposalEditWrite({
        workflowProposalId: localProposal.id,
        persistedProposalId,
        proposedStart: localProposal.proposed_start,
        proposedEnd: localProposal.proposed_end,
      });
    } catch {
      if (!session.isCurrent()) return;
      // The device cannot hold it: send directly, as before.
      markDeviceStorageBlocked({ preservePendingLocalChanges: true });
      if (deps.captureDeliveryPaused?.()) {
        markLocalOnly(
          "Proposal edit not saved. Confirm your account and try again.",
        );
        return;
      }
      await editTimeBlockProposal(client, persistedProposalId, {
        proposed_start: localProposal.proposed_start,
        proposed_end: localProposal.proposed_end,
      });
      if (session.isCurrent()) await syncPersistedWorkflowRows(client);
      return;
    }

    if (!session.isCurrent()) return;
    try {
      await replayJournaledWrites();
    } catch {
      // Best-effort: the edit stays journalled and the next replay retries.
    }

    if (!session.isCurrent()) return;
    const pending = await hasPendingWrite(journalled.client_write_id);
    if (!session.isCurrent()) return;
    if (pending) {
      markLocalOnly(savedOnThisDeviceAndSendingBanner("Your proposal edit"));
      return;
    }

    await syncPersistedWorkflowRows(client);
  }

  async function persistRejectedLocalProposal(
    localProposal: Phase2TimeBlockProposal,
  ): Promise<boolean> {
    const session = guardDeviceAccount();
    // A genuinely local proposal can be dismissed even while signed out.
    // A failed account lookup, however, must never count as a dismissal.
    const { id, task_id } = localProposal;
    if (!proposalAcceptKey(id, task_id) && !accountProposalId(id, task_id)) {
      markLocalOnly(savedOnThisDeviceBanner("Your rejected proposal"));
      return true;
    }

    const client = deps.captureDeliveryPaused?.()
      ? null
      : createSupabaseBrowserClient();
    const persistedProposalId =
      client && (await askAccountProposalId(client, localProposal, session));
    if (!session.isCurrent()) return false;
    if (!client || !persistedProposalId || deps.captureDeliveryPaused?.()) {
      markLocalOnly("Rejection not sent. Confirm your account and try again.");
      return false;
    }
    const result = await rejectTimeBlockProposal(client, persistedProposalId);
    if (!session.isCurrent() || result.provider !== "supabase") return false;
    // A failed refresh must not undo a rejection the account already saved.
    try {
      await syncPersistedWorkflowRows(client);
    } catch (error) {
      if (session.isCurrent()) markPersistedLoadFailure(error);
    }
    return session.isCurrent();
  }

  /**
   * #737 C1 S3: the OTHER placement path — accepting a proposal — journalled
   * on exactly the same terms.
   *
   * The one difference from `persistPlannedTask` is that the account may
   * ALREADY hold this proposal, so its id is pinned when known. Passing it
   * through matters: without it `place_time_block` would mint a second
   * proposal row for one logical block and leave the original pending. That is
   * why both paths were wired in this slice rather than one — shipping the
   * `client_write_id` column with one placement route un-stamped would leave a
   * silent duplicate-producing path behind.
   */
  async function persistAcceptedLocalProposal(
    localProposal: Phase2TimeBlockProposal,
    localBlock: Phase2MockCalendarBlock | null,
  ) {
    await journalAndReplayPlacement({
      workflowTaskId: localProposal.task_id,
      persistedTaskId: accountTaskId(localProposal.task_id),
      workflowProposalId: localProposal.id,
      persistedProposalId: accountProposalId(
        localProposal.id,
        localProposal.task_id,
      ),
      workflowBlockId: localBlock?.id ?? null,
      clientWriteId: localBlock?.placement_write_id,
      proposedStart: localProposal.proposed_start,
      proposedEnd: localProposal.proposed_end,
      rationale: localProposal.rationale,
    });
  }

  /**
   * #737 C1 S5: the undo is journalled too, so the sync can never overrule it.
   *
   * What this replaces, and why it was a bug worth its own slice: the whole
   * body used to be the account call behind
   * `if (!client || !persistedBlockId) { markLocalOnly("Your plan change"); return; }`.
   * After S3 made the PLACEMENT durable, that early return became a data
   * defect rather than a harmless fallback — the placement was queued, the
   * undo was not, and the next reconnect delivered a block the user had
   * explicitly deleted (#778 disclosed the exact sequence).
   *
   * Both cases are journalled with the placement key when available.
   *
   *  - the placement is STILL QUEUED -> the entry names it, and
   *    `resolveSupersededWrites` annuls both before either is dispatched. No
   *    network call is made, because none is owed: the account never heard
   *    about the block in the first place.
   *  - the placement LEFT THE QUEUE -> the handler checks the block alias
   *    or the original key, since another tab may have seen a refusal.
   */
  async function persistUnplannedBlock(
    localBlockId: string,
    localBlock?: Phase2MockCalendarBlock,
  ) {
    const persistedBlockId = accountBlockId(
      localBlockId,
      localBlock?.placement_write_id,
    );

    // Prefer the key saved with the block. Old snapshots carried just the
    // local id and still need to find the matching queued placement.
    const supersedes =
      localBlock?.placement_write_id ??
      deps.resolvePlacementKey?.(localBlockId) ??
      (await findQueuedWriteToSupersede(
        "plan_placement",
        (payload) => payload.workflow_block_id === localBlockId,
      ));

    let journalled;
    try {
      journalled = await journalPlanUnplacementWrite({
        workflowBlockId: localBlockId,
        persistedProposalId: localBlock?.proposal_id
          ? accountProposalId(
              localBlock.proposal_id,
              localBlock.task_id,
              localBlock.placement_write_id,
            )
          : deps.resolvePlacementProposal?.(localBlockId),
        persistedTaskId: localBlock?.task_id
          ? accountTaskId(localBlock.task_id)
          : null,
        persistedBlockId,
        supersedesClientWriteId: supersedes,
      });
    } catch {
      markDeviceStorageBlocked();
      return;
    }

    try {
      await replayJournaledWrites();
    } catch {
      // Best-effort: the change stays journalled and the next replay retries.
    }

    if (await hasPendingWrite(journalled.client_write_id)) {
      markLocalOnly(savedOnThisDeviceAndSendingBanner("Your plan change"));
      return;
    }

    const client = createSupabaseBrowserClient();
    if (client) await syncPersistedWorkflowRows(client);
  }

  /**
   * #737 C1 S5: the accept-then-drop half of the same fix.
   *
   * #778 named this as the second shape of the resurrection: accept a draft
   * offline (a `task_draft_accept` is queued), drop the task offline, and the
   * replay still creates it on the account as `active`. Identical mechanism to
   * `persistUnplannedBlock` — annul the queued accept, or send the real
   * `dropped` transition if the accept already landed.
   *
   * Only DROP gets this treatment, not defer or carry-forward: those move a
   * task the user still wants, so the accept must still be delivered and the
   * transition applied on top of it. Drop is the one that says "this should
   * not exist", which is the only intent an annulment can honestly represent.
   */
  /**
   * Resolves with what happened to the drop, so Review can roll a refused
   * drop back the same way it rolls back put off and carry forward. Only a
   * direct account write can be refused; a queued drop is reported as
   * local-only until it lands.
   */
  async function persistDroppedTask(
    localTaskId: string,
  ): Promise<TaskReviewPersistenceResult> {
    const persistedTaskId = accountTaskId(localTaskId);

    const acceptKey = deps.resolveAccept?.(localTaskId)?.key;
    const queuedAccept = acceptKey
      ? (await hasPendingWrite(acceptKey))
        ? acceptKey
        : null
      : // Known on the account: its own decision has been sent, so a queued one
        // with the same number belongs to another task.
        persistedTaskId
        ? null
        : await findQueuedWriteToSupersede(
            "task_draft_accept",
            (payload) => payload.workflow_task_id === localTaskId,
          );
    // Without an account id here, another tab delivered the decision: its key
    // still finds the task on the account.
    const supersedes = persistedTaskId
      ? queuedAccept
      : (queuedAccept ?? acceptKey ?? null);

    // Nothing queued to annul AND the account already knows this task: this is
    // an ordinary transition with no compensating role, so it keeps the
    // established path rather than growing a second one.
    if (!supersedes && persistedTaskId) {
      return persistTaskReviewTransition(localTaskId, "dropped", {
        settle: true,
        accountId: persistedTaskId,
      });
    }

    let journalled;
    try {
      journalled = await journalTaskDropWrite({
        workflowTaskId: localTaskId,
        persistedTaskId,
        supersedesClientWriteId: supersedes,
      });
    } catch {
      markDeviceStorageBlocked();
      return { status: "local-only" };
    }

    try {
      await replayJournaledWrites();
    } catch {
      // Best-effort: the drop stays journalled and the next replay retries.
    }

    if (await hasPendingWrite(journalled.client_write_id)) {
      markLocalOnly(savedOnThisDeviceAndSendingBanner("Your change"));
      return { status: "local-only" };
    }

    const client = createSupabaseBrowserClient();
    if (client) await syncPersistedWorkflowRows(client);
    return { status: "persisted" };
  }

  async function persistTaskReviewTransition(
    localTaskId: string,
    targetStatus: ReviewTaskTargetStatus,
    options?: { settle: true; accountId?: string },
  ): Promise<TaskReviewPersistenceResult> {
    const client = createSupabaseBrowserClient();
    const persistedTaskId = options?.accountId ?? accountTaskId(localTaskId);

    if (!client) {
      markLocalOnly(savedOnThisDeviceBanner("Your recovery choice"));
      return { status: "local-only" };
    }

    // Existing Drop and promotion callers keep their throwing contract.
    // Review opts into outcomes so a failed refresh cannot undo a write receipt.
    const sendDirectly = async (
      accountTaskId: string,
    ): Promise<TaskReviewPersistenceResult> => {
      try {
        if (deps.captureDeliveryPaused?.())
          throw new Error(
            "Change not sent. Confirm your account and try again.",
          );
        await applyTaskReviewTransition(client, accountTaskId, targetStatus);
      } catch (error) {
        if (!options?.settle) throw error;
        return { status: "failed", error };
      }
      return refreshAfterWrite();
    };
    const refreshAfterWrite =
      async (): Promise<TaskReviewPersistenceResult> => {
        try {
          await syncPersistedWorkflowRows(client);
        } catch (error) {
          if (!options?.settle) throw error;
          return { status: "persisted-refresh-failed", error };
        }
        return { status: "persisted" };
      };

    // A task the account already knows is sent directly, so Review can report
    // the settled result (#1079). The drop path above also lands here when it
    // has nothing to annul.
    if (persistedTaskId) {
      return sendDirectly(persistedTaskId);
    }
    if (targetStatus === "dropped") {
      markLocalOnly(savedOnThisDeviceBanner("Your recovery choice"));
      return { status: "local-only" };
    }

    // Calendar hunt #3: a task with NO account id yet (its triage accept is
    // still queued) used to be reported as saved on this device and then the
    // change was lost: Retry had nothing to resend and the next sync undid
    // it. Queue it on the device instead, like a drop. The queued accept that
    // creates the task is how replay finds its account id — FIFO sends that
    // accept first.
    const acceptClientWriteId =
      deps.resolveAccept?.(localTaskId)?.key ??
      (await findQueuedWriteToSupersede(
        "task_draft_accept",
        (payload) => payload.workflow_task_id === localTaskId,
      ));

    let journalled;
    try {
      journalled = await journalTaskReviewWrite({
        workflowTaskId: localTaskId,
        persistedTaskId: null,
        targetStatus,
        acceptClientWriteId,
      });
    } catch {
      // The device cannot hold it either: it is only in this tab.
      markLocalOnly(savedOnThisDeviceBanner("Your recovery choice"));
      markDeviceStorageBlocked();
      return { status: "local-only" };
    }

    try {
      await replayJournaledWrites();
    } catch {
      // Best-effort: the change stays journalled and the next replay retries.
    }

    if (await hasPendingWrite(journalled.client_write_id)) {
      markLocalOnly(savedOnThisDeviceAndSendingBanner("Your change"));
      return { status: "local-only" };
    }

    return refreshAfterWrite();
  }

  /**
   * Issue #984 — the account half of the accepted-backlog task editor.
   *
   * Deliberately NOT modeled on the journal-backed persist* functions above:
   * the contract for this operation explicitly rules out promising offline
   * account replay for an edit, so there is no journal entry to write and no
   * replay to drain. This confirms the write against the account BEFORE
   * returning, so the caller only ever reports "success" for an edit the
   * account actually holds — never a queued one.
   *
   * Local/account id and area aliases are resolved here, same as
   * `persistTaskReviewTransition` above: the caller only ever knows the
   * WORKFLOW-space task id and area id.
   *
   * Deliberately does NOT call `syncPersistedWorkflowRows` (unlike the
   * transition helpers above): this write touches exactly the one row it
   * targeted, with no server-side side effects on any other row, so there is
   * nothing else for a wholesale account resync to usefully refresh. A
   * wholesale resync reads a full account snapshot and then REPLACES the
   * local task list with it (`mergePersistedRows`) — awaited from inside an
   * edit whose own caller is about to reflect ONE task's confirmed fields,
   * that snapshot read is a window in which an unrelated concurrent local
   * action (or an account switch) could be overwritten or misattributed by
   * the wholesale merge. `editBacklogTaskWithPersistence` (WorkflowContext)
   * does the only reflection this operation needs: writing the confirmed
   * `title`/`description`/`area_id`/`updated_at` into the ONE matching local
   * task, guarded by `isSameSignedInUser` below and a fresh re-check that
   * the task hasn't changed locally since the edit started.
   */
  async function persistBacklogTaskEdit(
    localTaskId: string,
    patch: {
      title: string;
      description: string | null;
      area_id: string;
      // FR-049 (#1025): optional — omitted means this edit never touched
      // the return day (see `TaskEditAccountPatch`'s own doc comment for
      // why that has to stay distinguishable from "clear it").
      due_at?: string | null;
    },
    expectedUpdatedAt: string,
  ): Promise<
    | { status: "persisted"; task: Task; userId: string }
    | { status: "conflict" }
    | { status: "unreachable" }
  > {
    const client = createSupabaseBrowserClient();
    if (!client) {
      throw new Error("Demo backlog task edits use local workflow state.");
    }

    const persistedTaskId = await askAccountTaskId(
      client,
      localTaskId,
      acceptKeyOf(localTaskId),
    );
    const persistedAreaId = persistedAreaIdForWorkflowId(
      patch.area_id,
      persistedAreasRef.current,
    );

    // Nothing to guard the write against yet (task never synced) or the
    // chosen area has no account row (never synced or since removed). Either
    // way there is no account row this edit could safely reach, and #984
    // rules out an offline promise for this operation — so this is reported
    // as unreachable rather than silently degrading to a local-only save.
    if (!persistedTaskId || !persistedAreaId) {
      return { status: "unreachable" };
    }

    const result = await editBacklogTaskAccountRow(
      client,
      persistedTaskId,
      {
        title: patch.title,
        description: patch.description,
        area_id: persistedAreaId,
        ...(patch.due_at !== undefined ? { due_at: patch.due_at } : {}),
      },
      expectedUpdatedAt,
    );

    if (result.status === "conflict") {
      return { status: "conflict" };
    }

    return { status: "persisted", task: result.task, userId: result.userId };
  }

  /**
   * Issue #984 — an IDENTITY comparison, not merely "is anyone signed in".
   * `editBacklogTaskAccountRow` returns the id of the user who actually
   * performed the write; the caller re-checks with a FRESH
   * `requireSupabaseUser` call — after whatever awaits happened in between —
   * comparing the two ids before treating the write's row as safe to reflect
   * into the CURRENT tab's state. A sign-out, or a switch to a genuinely
   * different account, in that gap must never graft the earlier write onto a
   * tab that now belongs to someone else — checking only "is anyone signed
   * in" would pass that case, since the new user IS authenticated.
   */
  async function isSameSignedInUser(expectedUserId: string): Promise<boolean> {
    const client = createSupabaseBrowserClient();
    if (!client) {
      return false;
    }
    try {
      const currentUser = await requireSupabaseUser(
        client,
        "Sign in before saving task edits.",
      );
      return currentUser.id === expectedUserId;
    } catch {
      return false;
    }
  }

  // #588: surfaces the real outcome so callers can gate "day closed" copy on
  // it. #737-A slice 2 made the outcomes TRUE rather than changing them:
  //
  //  - the review is written to the DEVICE JOURNAL first, so "local-only" now
  //    means a new tab can read it back, where before it meant the review
  //    lived in one tab's sessionStorage and closing that tab lost it;
  //  - the account write is a replay of the journal entry, carrying its
  //    client_write_id, so a retry can never create a second review row;
  //  - "persisted" is still claimed only when the account actually has it.
  //
  // A journal write that fails returns "device-blocked" rather than throwing.
  // Throwing would send the caller down `markPersistedSaveFailure`, whose
  // banner says "Saving to your account didn't work" — the wrong cause
  // entirely, since the account was never reached and the DEVICE is what
  // refused. The caller still maps it to its failure verdict and must not
  // claim the day closed.
  //
  // A NETWORK failure no longer fails at all: the review is safely journalled
  // and the next replay retries it, which is "local-only".
  async function persistReviewEntry(
    next: WorkflowState,
    periodStart: string,
  ): Promise<"persisted" | "local-only" | "device-blocked"> {
    const persistedAreaId = selectedAreaId
      ? persistedAreaIdForWorkflowId(selectedAreaId, persistedAreasRef.current)
      : null;

    // Pinned at save time by the CALLER, and pinned to the user's LOCAL
    // calendar day (`localIsoDate`). Two reasons it is a parameter now:
    //
    //  - replay may not run until a later day, and a review must stay filed
    //    under the day it closed (the original reason);
    //  - the caller records the same day in its own "which days are closed"
    //    state, and the two must be the SAME instant's day, not two reads of
    //    the clock either side of a network round trip.
    //
    // It used to be `new Date().toISOString().slice(0, 10)` — the UTC day —
    // while the Close moment counted its blocks over the LOCAL day. Those
    // disagree every evening west of Greenwich, which is precisely when the
    // Close moment is the surface being shown.
    const today = periodStart;

    let journalled;
    try {
      journalled = await journalReviewWrite({
        workflowAreaId: selectedAreaId,
        persistedAreaId,
        reviewType: "daily",
        periodStart: today,
        periodEnd: today,
        summaryJson: {
          verdict: "saved",
          completed_sessions: next.executionSessions.filter(
            (session) => session.status === "completed",
          ).length,
          missed_sessions: next.executionSessions.filter(
            (session) => session.status === "missed",
          ).length,
          distracted_sessions: next.executionSessions.filter(
            (session) => session.status === "distracted",
          ).length,
          open_tasks: next.tasks.filter((task) =>
            ["active", "backlog", "scheduled", "blocked"].includes(task.status),
          ).length,
          scheduled_blocks: next.calendarBlocks.filter((block) =>
            ["scheduled", "running"].includes(block.status),
          ).length,
          recent_log: next.reviewLog.slice(0, 8),
        },
      });
    } catch {
      // The device itself refused to hold the review. Nothing has it, and the
      // banner must name that cause rather than blaming the account.
      markDeviceStorageBlocked();
      return "device-blocked";
    }

    try {
      await replayJournaledWrites();
    } catch {
      // Best-effort: the review stays journalled and the next replay retries.
    }

    if (await hasPendingWrite(journalled.client_write_id)) {
      markLocalOnly(savedOnThisDeviceAndSendingBanner("Your review"));
      return "local-only";
    }

    const client = createSupabaseBrowserClient();
    if (client) await syncPersistedWorkflowRows(client);
    return "persisted";
  }

  /**
   * #737 C1 card 1: starting a session writes NOTHING to the account.
   *
   * `start_execution_session` used to insert a row here, and because
   * `execution_sessions.outcome` is `not null` over six user-facing values it
   * had to invent one — `'partial'`. That is audit P0#1: an outcome on the
   * user's record that they never chose, left behind by every session they
   * did not finish, and read back as a phantom "running" session forever.
   *
   * A running session is device state now
   * (`lib/execute/runningSession.ts`). The account row is created ONCE, from
   * the outcome the user picks in the end sheet, by `persistMarkedSession`
   * below. Nothing is claimed at start, so nothing here may say "saved".
   *
   * Kept as a named no-op rather than deleted so the start path still has an
   * explicit statement of this rule at the call site.
   */
  async function persistStartedSession(
    _localSession: Phase2MockExecutionSession,
  ): Promise<void> {
    return;
  }

  /**
   * The end sheet's chosen outcome, journalled and then replayed — the ONE
   * write a focus session ever produces.
   *
   * Device first, exactly like wins and reviews (#737-A slice 2): the outcome
   * reaches IndexedDB before any network call, so "saved on this device" is
   * true the moment the user is told it and a closed tab cannot lose it. The
   * account write is a replay of that record, deduplicated server-side on
   * `client_write_id` by `record_execution_session`.
   *
   * `paused` is not an outcome and never becomes a row: pausing is a
   * statement about the clock, not about how the work went.
   */
  async function persistMarkedSession(
    localSession: Phase2MockExecutionSession,
    status: Phase2MockExecutionSession["status"],
    actualMinutes?: number,
    notes?: string | null,
    capOutcome?: Phase2MockExecutionSession["cap_outcome"],
  ): Promise<SessionSaveResult> {
    if (status === "paused" || status === "running") {
      return "not-an-outcome";
    }

    const outcome = recordableOutcomeForStatus(status);
    if (!outcome) {
      return "not-an-outcome";
    }

    if (!localSession.task_id) {
      // Nothing to file the session against. Truthful, and the caller must
      // not claim a save.
      markLocalOnly(
        savedOnThisDeviceAndSendingBanner("Your focus session result"),
      );
      return "local-only";
    }

    const persistedTaskId = accountTaskId(localSession.task_id);
    const persistedBlockId = localSession.calendar_block_id
      ? accountBlockId(localSession.calendar_block_id)
      : null;

    let journalled;
    try {
      journalled = await journalExecutionSessionWrite({
        clientWriteId: clockWriteId(localSession.id),
        acceptWriteId: deps.resolveAccept?.(localSession.task_id)?.key,
        workflowTaskId: localSession.task_id,
        persistedTaskId,
        workflowBlockId: localSession.calendar_block_id,
        persistedProposalId: localSession?.calendar_block_id
          ? deps.resolvePlacementProposal?.(localSession.calendar_block_id)
          : null,
        placementWriteId: localSession?.calendar_block_id
          ? deps.resolvePlacementKey?.(localSession.calendar_block_id)
          : undefined,
        persistedBlockId,
        outcome,
        actualMinutes: actualMinutes ?? localSession.actual_minutes ?? 0,
        pausedMinutes: localSession.paused_minutes ?? 0,
        distractionMinutes: localSession.distraction_minutes ?? 0,
        productivityRating: status === "completed" ? 4 : 1,
        notes:
          notes !== undefined
            ? notes
            : status === "stuck"
              ? "Need a smaller next step."
              : null,
        capOutcome: capOutcome ?? null,
        deferTask: false,
      });
    } catch {
      // The device itself refused to hold it. Nothing has the outcome, and
      // the banner must name that cause rather than blaming the account.
      markDeviceStorageBlocked();
      return "device-blocked";
    }

    try {
      await replayJournaledWrites();
    } catch {
      // Best-effort: the outcome stays journalled and the next replay retries.
    }

    if (await hasPendingWrite(journalled.client_write_id)) {
      markLocalOnly(
        savedOnThisDeviceAndSendingBanner("Your focus session result"),
      );
      return "local-only";
    }

    const client = createSupabaseBrowserClient();
    if (client) await syncPersistedWorkflowRows(client);
    return "persisted";
  }

  // #613: atomic cap-DEFER — the session outcome AND the task deferral commit
  // as ONE transaction, so the pair can never half-land. Under #737 C1 the
  // session has no row yet at this point, so the atomic call is
  // `record_execution_session(..., p_defer_task => true)` rather than
  // `apply_execution_session_defer`; the guarantee is identical and the
  // journal adds device durability the old path never had.
  async function persistDeferredTaskWithSession(
    localSession: Phase2MockExecutionSession | undefined,
    localTaskId: string,
    actualMinutes: number,
    notes: string | null,
  ): Promise<"persisted" | "local-only"> {
    const persistedTaskId = accountTaskId(localTaskId);
    const persistedBlockId = localSession?.calendar_block_id
      ? accountBlockId(localSession.calendar_block_id)
      : null;

    let journalled;
    try {
      journalled = await journalExecutionSessionWrite({
        clientWriteId: clockWriteId(localSession?.id),
        acceptWriteId: deps.resolveAccept?.(localTaskId)?.key,
        workflowTaskId: localTaskId,
        persistedTaskId,
        workflowBlockId: localSession?.calendar_block_id ?? null,
        persistedProposalId: localSession?.calendar_block_id
          ? deps.resolvePlacementProposal?.(localSession.calendar_block_id)
          : null,
        placementWriteId: localSession?.calendar_block_id
          ? deps.resolvePlacementKey?.(localSession.calendar_block_id)
          : undefined,
        persistedBlockId,
        outcome: "blocked",
        actualMinutes: actualMinutes ?? localSession?.actual_minutes ?? 0,
        pausedMinutes: localSession?.paused_minutes ?? 0,
        distractionMinutes: localSession?.distraction_minutes ?? 0,
        productivityRating: 1,
        notes: notes ?? "Need a smaller next step.",
        capOutcome: "deferred",
        deferTask: true,
      });
    } catch {
      markDeviceStorageBlocked();
      return "local-only";
    }

    try {
      await replayJournaledWrites();
    } catch {
      // Best-effort: the deferral stays journalled and the next replay retries.
    }

    if (await hasPendingWrite(journalled.client_write_id)) {
      markLocalOnly(savedOnThisDeviceAndSendingBanner("Your deferral"));
      return "local-only";
    }

    const client = createSupabaseBrowserClient();
    if (client) await syncPersistedWorkflowRows(client);
    return "persisted";
  }

  return {
    persistCapture,
    persistAcceptedTaskDraft,
    persistPlannedTask,
    persistCreatedLocalProposal,
    persistEditedLocalProposal,
    persistRejectedLocalProposal,
    persistAcceptedLocalProposal,
    persistUnplannedBlock,
    persistDroppedTask,
    persistTaskReviewTransition,
    persistReviewEntry,
    persistStartedSession,
    persistMarkedSession,
    persistDeferredTaskWithSession,
    persistBacklogTaskEdit,
    askAccountTaskId,
    isSameSignedInUser,
  };
}

export type PersistenceSyncOps = ReturnType<typeof createPersistenceSync>;
