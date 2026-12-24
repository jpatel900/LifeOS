import { STORAGE_KEY } from "@/lib/workflowContext/reducerCore";
import {
  acceptLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "./workflowReachability";

// A recoverable legacy clock points at a task the provider can load.
export function seedRunningSession() {
  const state = acceptLatestDraft(
    captureWorkflow(workflowSeed(), "Draft the client proposal"),
  );
  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  const nowMs = Date.now();
  window.localStorage.setItem(
    "lifeos.running-session",
    JSON.stringify({
      task_id: state.tasks[0]!.id,
      running: true,
      remaining: 1500,
      total: 1500,
      saved_at_ms: nowMs,
      started_at_ms: nowMs,
    }),
  );
}
