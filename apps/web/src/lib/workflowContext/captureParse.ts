// WorkflowContext domain module — capture submission + AI parse.
//
// Extracted from lib/WorkflowContext.tsx (issue #590 slice 4, mechanical
// split only — no logic/behavior changes). Covers the raw-capture stage +
// AI-parse round-trip: staging/persisting a raw capture, the offline queue
// hand-off, and driving `captureParse` state through the parse client. None
// of these were hooks in the original file (plain `function`/`async
// function` declarations), so — like persistenceSync.ts — they are wrapped
// in one factory WorkflowContext calls once per render.
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { Area, Person } from "@lifeos/schemas";
import { getOperatorProfile, listPeople } from "../data/workflow";
import {
  AI_SORTING_FAILED_NOT_SORTED,
  SORTING_TIMED_OUT_NOT_SORTED,
} from "../statusVocabulary";
import {
  PARSE_CAPTURE_CLIENT_DEADLINE_MS,
  RequestDeadlineError,
  withRequestDeadline,
} from "../ai/requestDeadline";
import { normalizePersonName, resolvePersonMention } from "../data/personLinks";
import {
  recordCommitmentProposal,
  recordPersonMentionProposal,
} from "../data/workflow";
import { createSupabaseBrowserClient } from "../supabase/browser";
import { enqueueCapture } from "../capture/offlineQueue";
import { deviceTaskMinutes } from "../planning/taskMinutes";
import { buildParsedWorkflowResult } from "../ai/parseCaptureWorkflow";
import { buildParseCaptureClock } from "../ai/parseCaptureClock";
import {
  requestParseCapture,
  type ParseCaptureOperatorProfileContext,
  type ParseCaptureParserMode,
} from "../ai/parseCaptureClient";
import {
  appendParsedWorkflowResult,
  submitRawCapture,
  type WorkflowState,
} from "../workflow";
import {
  captureHasTriageDecision,
  currentCaptureId,
} from "../workflow/captureStatus";
import { persistedAreaIdForWorkflowId } from "./reducerCore";
import type { ApplyWorkflowState } from "./applyWorkflowState";
import type { CaptureParseState } from "./types";

export interface CaptureParseDeps {
  activeParseCaptureIdRef: MutableRefObject<string | null>;
  setCaptureParse: Dispatch<SetStateAction<CaptureParseState>>;
  captureParse: CaptureParseState;
  stateRef: MutableRefObject<WorkflowState>;
  persistedAreasRef: MutableRefObject<Area[]>;
  applyWorkflowState: ApplyWorkflowState;
  persistCapture: (
    localCapture: WorkflowState["captureItems"][number],
  ) => Promise<void>;
  markDeviceStorageBlocked: () => void;
  markPersistedSaveFailure: (error: unknown) => void;
  refreshUnsyncedCount: () => Promise<void>;
}

export function createCaptureParseOps(deps: CaptureParseDeps) {
  const {
    activeParseCaptureIdRef,
    setCaptureParse,
    captureParse,
    stateRef,
    persistedAreasRef,
    applyWorkflowState,
    persistCapture,
    markDeviceStorageBlocked,
    markPersistedSaveFailure,
    refreshUnsyncedCount,
  } = deps;

  async function parseCaptureIntoDrafts(
    capture: WorkflowState["captureItems"][number],
    parserMode: ParseCaptureParserMode,
  ) {
    // This ref identifies an attempt, not just a capture: a retry may use the
    // same capture id while an older, uncancellable lookup is still pending.
    const attemptId = `${capture.id}:${crypto.randomUUID()}`;
    activeParseCaptureIdRef.current = attemptId;
    try {
      await withRequestDeadline(
        PARSE_CAPTURE_CLIENT_DEADLINE_MS,
        async (signal) => {
          setCaptureParse({
            phase: "parsing",
            captureId: currentCaptureId(stateRef.current, capture.id),
            parserMode,
          });
          const ensureCurrentAttempt = () => {
            signal.throwIfAborted();
            if (activeParseCaptureIdRef.current !== attemptId) {
              throw new Error("Parse attempt was replaced.");
            }
          };
          const failIfNoAreas = () => {
            if (stateRef.current.areas.length > 0) return false;
            setCaptureParse({
              phase: "failed",
              captureId: currentCaptureId(stateRef.current, capture.id),
              status: "unknown",
              message:
                "Add an area before sorting. Your thought remains in Capture.",
              canRetryWithMock: false,
            });
            return true;
          };
          if (failIfNoAreas()) return;

          // Attach the signed-in user's token for route authentication and tracing.
          // Lookup failure reaches the route without a token; the route fails closed.
          let authorization: string | undefined;
          try {
            const authClient = createSupabaseBrowserClient();
            if (authClient) {
              const { data } = await authClient.auth.getSession();
              const accessToken = data.session?.access_token?.trim();
              if (accessToken) {
                authorization = `Bearer ${accessToken}`;
              }
            }
          } catch {
            // The route rejects a missing token without calling a provider.
          }

          ensureCurrentAttempt();
          // S3 (#255): live charter/profile read path. S2 landed the context-assembly
          // module, storage, and injection; the request-time read was deferred to
          // this slice. Read persisted charters + the operator profile and forward
          // them through the S2 plumbing. An empty charter/profile leaves the prompt
          // byte-identical to baseline (S2 parity), and any read failure degrades to
          // the pre-S3 name-only context — personalization must never block parsing.
          const persistedAreas = persistedAreasRef.current;
          const charterBySlug = new Map(
            persistedAreas.map((area) => [
              area.slug,
              typeof area.charter_text === "string" ? area.charter_text : null,
            ]),
          );

          let operatorProfileContext:
            | ParseCaptureOperatorProfileContext
            | undefined;
          try {
            const profileClient = createSupabaseBrowserClient();
            if (profileClient) {
              const profile = await getOperatorProfile(profileClient);
              if (profile) {
                operatorProfileContext = {
                  profileText: profile.profile_text,
                  compensationRules: profile.compensation_rules,
                };
              }
            }
          } catch {
            // Personalization is best-effort; a failed profile read must never block
            // parsing. Fall through with no operator profile (S2 empty-profile parity).
          }

          ensureCurrentAttempt();
          // S3 (#255): load existing people so a proposed mention can resolve against
          // one (normalized_name matching) instead of always proposing a new person.
          // Best-effort — a failed read degrades resolution to "new", never blocks.
          let peopleForResolution: Person[] = [];
          try {
            peopleForResolution = await listPeople(
              createSupabaseBrowserClient(),
            );
          } catch {
            // People read is best-effort; fall through with no candidates.
          }

          ensureCurrentAttempt();
          const result = await requestParseCapture({
            signal,
            rawText: capture.raw_text,
            areaContext: stateRef.current.areas.map((area) => {
              const slug = area.name.toLowerCase().replace(/\s+/g, "-");
              return {
                slug,
                name: area.name,
                charterText: charterBySlug.get(slug) ?? null,
              };
            }),
            operatorProfile: operatorProfileContext,
            clock: buildParseCaptureClock(),
            parserMode,
            authorization,
          });

          ensureCurrentAttempt();
          let warning: string | undefined;
          if (result.ok) {
            if (activeParseCaptureIdRef.current !== attemptId) return;
            if (failIfNoAreas()) return;
            const built = buildParsedWorkflowResult({
              response: result.response,
              capture,
              workflowAreaId: capture.area_id,
              areas: stateRef.current.areas,
            });
            // Set the device duration at the handoff, after parsing and
            // before any proposal can be edited or accepted.
            for (const proposal of built.timeBlockProposalDrafts) {
              const draft = built.taskDrafts.find(
                (t) => t.id === proposal.task_draft_id,
              );
              if (draft)
                proposal.proposed_end = new Date(
                  Date.parse(proposal.proposed_start) +
                    deviceTaskMinutes(draft) * 60000,
                ).toISOString();
            }
            // Bug hunt #9: a sort that found no task leaves the thought in
            // "not sorted yet" (never marked sorted with nothing to show),
            // and says so below.
            const foundNoTask = built.taskDrafts.length === 0;
            const parsed = foundNoTask
              ? {
                  ...built,
                  captureItem: {
                    ...built.captureItem,
                    status: "triage_required" as const,
                  },
                }
              : built;
            if (foundNoTask) {
              const projectTitle = parsed.projectDrafts[0]?.title?.trim();
              warning = projectTitle
                ? `Sorting found a bigger project here ("${projectTitle}"), not a single task, so the thought stays here. Capture its first step as a new thought, or sort it again.`
                : "Sorting didn't find a task in this one, so it stays here as a thought. You can sort it again later.";
            }
            try {
              applyWorkflowState(
                appendParsedWorkflowResult(stateRef.current, parsed),
              );
            } catch (error) {
              // The apply helper changes the ref before dispatch. Check the
              // actual staged result, even if unrelated work arrived meanwhile.
              const current = stateRef.current;
              const staged =
                current.captureItems.includes(parsed.captureItem) &&
                parsed.taskDrafts.every((draft) =>
                  current.taskDrafts.includes(draft),
                ) &&
                parsed.projectDrafts.every((draft) =>
                  current.projectDrafts.includes(draft),
                ) &&
                parsed.timeBlockProposalDrafts.every((draft) =>
                  current.timeBlockProposalDrafts.includes(draft),
                ) &&
                (!parsed.ambiguityAssessment ||
                  current.ambiguityAssessments.includes(
                    parsed.ambiguityAssessment,
                  ));
              if (!staged) throw error;
              // Do not roll back concurrent work or offer a retry that adds duplicates.
              setCaptureParse({
                phase: "parsed",
                captureId: currentCaptureId(stateRef.current, capture.id),
                parser: result.parser,
                status: result.status,
                warning:
                  "Sorting finished, but the screen may not have updated. Your original thought is kept.",
              });
              return;
            }

            // Born instrumented (NS-INV-3): record person/commitment proposals as
            // pending suggestions. Fire-and-forget — a learning-write failure must
            // never affect parsing or triage. Nothing is persisted to `people` here;
            // approval happens in triage (NS-INV-4).
            try {
              const learningClient = createSupabaseBrowserClient();
              for (const draft of parsed.taskDrafts) {
                const area_id = persistedAreaIdForWorkflowId(
                  draft.area_id,
                  persistedAreasRef.current,
                );
                for (const mention of draft.person_mentions) {
                  // Resolve against existing people by normalized name; a match records
                  // the linked person id, otherwise the proposal is a new-person one.
                  const resolution = resolvePersonMention(
                    mention,
                    peopleForResolution,
                  );
                  recordPersonMentionProposal(learningClient, {
                    area_id,
                    draft_id: draft.id,
                    name: mention.name,
                    role: mention.role,
                    confidence: mention.confidence,
                    match: resolution.kind === "matched" ? "matched" : "new",
                    matched_person_id:
                      resolution.kind === "matched"
                        ? resolution.person.id
                        : null,
                  });
                }
                if (draft.is_commitment) {
                  recordCommitmentProposal(learningClient, {
                    area_id,
                    draft_id: draft.id,
                    title: draft.title,
                    confidence: draft.confidence,
                  });
                }
              }
            } catch {
              warning ??=
                "Sorting finished. Some details could not be updated.";
            }
          }

          if (activeParseCaptureIdRef.current !== attemptId) {
            return;
          }

          // #1091 follow-up: sync may have swapped this capture's device id
          // for its account id while the request was out; settle on the id
          // the row has now.
          const settledCaptureId = currentCaptureId(
            stateRef.current,
            capture.id,
          );
          setCaptureParse(
            result.ok
              ? {
                  phase: "parsed",
                  captureId: settledCaptureId,
                  parser: result.parser,
                  // Bug hunt #10: a request the server auto-degraded to basic
                  // sorting (AI provider down) reports as AI unavailable, so
                  // the notice does not claim AI sorting is turned off.
                  status:
                    result.parser === "mock" && result.degraded
                      ? "ai_unavailable"
                      : result.status,
                  ...(warning ? { warning } : {}),
                }
              : {
                  phase: "failed",
                  captureId: settledCaptureId,
                  status: result.status,
                  message: result.error,
                  canRetryWithMock: result.canRetryWithMock,
                },
          );
        },
      );
    } catch (error) {
      if (activeParseCaptureIdRef.current !== attemptId) return;
      setCaptureParse({
        phase: "failed",
        captureId: currentCaptureId(stateRef.current, capture.id),
        status: "unknown",
        message:
          error instanceof RequestDeadlineError
            ? SORTING_TIMED_OUT_NOT_SORTED
            : AI_SORTING_FAILED_NOT_SORTED,
        canRetryWithMock: true,
      });
    }
  }

  // FR-027: offline → save the raw capture to the durable device queue with NO
  // parse wait and end synchronously as saved; it syncs to the spine on reconnect
  // (parse happens later at triage). We deliberately do NOT stage it into local
  // captureItems — it would double-appear once the reconnect sync loads the
  // server row. Offline scope is raw capture only (no offline triage).
  function enqueueOfflineCapture(
    rawText: string,
    areaId: string | null,
    returnHook?: string | null,
  ) {
    void enqueueCapture({ rawText, areaId, returnHook: returnHook ?? null })
      .then(() => refreshUnsyncedCount())
      .catch(() => {
        // Bug hunt #4: the device queue refused the thought (full quota,
        // blocked site data). A raw capture must never be lost, so keep it in
        // this tab's triage pile through the normal capture path, and say in
        // the alarm tone that this browser is not keeping it on the device.
        stageAndPersistRawCapture(rawText, areaId, returnHook);
        markDeviceStorageBlocked();
      });
  }

  // Stage + persist the raw capture item WITHOUT parsing it. Since #703 this
  // is what capture *is* — the single `submitCaptureText` path calls it and
  // nothing else parses at capture time. Parsing a stored capture is a
  // separate, later, explicit step (`sortCaptureIntoDrafts`, driven from
  // triage).
  function stageAndPersistRawCapture(
    rawText: string,
    areaId: string | null,
    returnHook?: string | null,
  ) {
    const previous = stateRef.current;
    const next = submitRawCapture(previous, { rawText, areaId, returnHook });
    const localCapture = next.captureItems.find(
      (capture) =>
        !previous.captureItems.some((item) => item.id === capture.id),
    );

    // Raw capture is staged and persisted before any parse attempt.
    applyWorkflowState(next);

    if (localCapture) {
      void persistCapture(localCapture).catch((error) => {
        markPersistedSaveFailure(error);
      });
    }

    return localCapture;
  }

  // #703 (owner-ratified 2026-07-19): the ONE capture path. Capture is now a
  // pure raw save — it persists the thought verbatim and never starts a parse.
  // Sorting a capture into drafts moved to an explicit triage action
  // (`sortCaptureIntoDrafts` below), so the front door has no AI wait, no
  // parse failure to handle, and no second button to choose between. This
  // absorbed the former `submitCaptureRaw`: both buttons already called
  // `stageAndPersistRawCapture` and produced the identical capture item, so
  // collapsing them removes a fork, not a capability.
  //
  // Deliberately carries NO `captureParse.phase === "parsing"` guard: a sort
  // running in triage must never block capturing a new thought — they are
  // different surfaces now, and a capture that cannot be written is the one
  // failure this app must never have (FR-027).
  function submitCaptureText(
    rawText: string,
    areaId: string | null,
    returnHook?: string | null,
  ) {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      enqueueOfflineCapture(rawText, areaId, returnHook);
      return;
    }

    stageAndPersistRawCapture(rawText, areaId, returnHook);
  }

  // #703: the relocated parse trigger. Drives the EXISTING
  // `parseCaptureIntoDrafts` over an already-persisted capture item — the same
  // function, the same `/api/parse-capture` route, the same NS-INV-1
  // context-assembly authority path the capture surface used to reach. Nothing
  // about how untrusted capture text is delimited changes by moving the
  // trigger (INV-8): this function never assembles a prompt, it only names
  // which stored capture to send.
  //
  // On-demand only — called from a user tap in triage, never on a timer, on
  // mount, or from a sync. One sort at a time (FR-026: no parse queue).
  function sortCaptureIntoDrafts(
    captureId: string,
    parserMode: ParseCaptureParserMode = "auto",
  ) {
    if (captureParse.phase === "parsing") {
      return;
    }

    const capture = stateRef.current.captureItems.find(
      (item) => item.id === captureId,
    );
    if (!capture) {
      return;
    }

    // A stale rendered row must not sort a capture already staged in the ref.
    // Bug hunt #9: a capture whose sort found only a project (no task) may be
    // sorted again; the new result replaces that project draft.
    if (captureHasTriageDecision(stateRef.current, captureId)) return;

    void parseCaptureIntoDrafts(capture, parserMode);
  }

  function retryCaptureParseWithMock() {
    if (captureParse.phase !== "failed") {
      return;
    }

    sortCaptureIntoDrafts(
      currentCaptureId(stateRef.current, captureParse.captureId),
      "mock",
    );
  }

  return {
    parseCaptureIntoDrafts,
    stageAndPersistRawCapture,
    submitCaptureText,
    sortCaptureIntoDrafts,
    retryCaptureParseWithMock,
  };
}

export type CaptureParseOps = ReturnType<typeof createCaptureParseOps>;
