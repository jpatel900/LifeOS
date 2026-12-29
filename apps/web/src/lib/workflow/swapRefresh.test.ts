import { promoteBacklogTask } from "./triage";
import { it, expect } from "vitest";
import { swapWipSlot, waitingSwap } from "./wipSwap";
import {
  acceptLatestDraft,
  backlogLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "@/__tests__/helpers/workflowReachability";

function fullDay() {
  let state = workflowSeed();
  for (const text of ["Prepare notes", "Sort samples", "Read the outline"])
    state = acceptLatestDraft(captureWorkflow(state, text));
  return state;
}

it("ignores an incomplete stored offer without dropping its pending draft", () => {
  const state = acceptLatestDraft(
    captureWorkflow(fullDay(), "Check the labels"),
  );
  const old = JSON.parse(JSON.stringify(state)) as typeof state;
  const holder = old.wipRefusal!.slot_holders[0]!;
  Reflect.deleteProperty(old.wipRefusal!, "slot_holders");
  expect(waitingSwap(old)).toBeNull();
  expect(swapWipSlot(old, holder.task_id)).toBe(old);
  expect(old.taskDrafts).toEqual(state.taskDrafts);
});

it("does not release a task from a stale offer after another slot opened", () => {
  const state = acceptLatestDraft(
    captureWorkflow(fullDay(), "Check the labels"),
  );
  const [first, second] = state.wipRefusal!.slot_holders;
  const changed = {
    ...state,
    tasks: state.tasks.map((task) =>
      task.id === second.task_id ? { ...task, status: "done" as const } : task,
    ),
  };
  expect(waitingSwap(changed)).toBeNull();
  expect(swapWipSlot(changed, first.task_id)).toBe(changed);
});

it("retires a displayed choice after the task or the draft was renamed", () => {
  const state = acceptLatestDraft(
    captureWorkflow(fullDay(), "Check the labels"),
  );
  const first = state.wipRefusal!.slot_holders[0];
  const renamed = {
    ...state,
    tasks: state.tasks.map((task) =>
      task.id === first.task_id ? { ...task, title: "New title" } : task,
    ),
  };
  expect(waitingSwap(renamed)).toBeNull();
  expect(swapWipSlot(renamed, first.task_id)).toBe(renamed);
  const edited = {
    ...state,
    taskDrafts: state.taskDrafts.map((draft) => ({
      ...draft,
      title: "Changed text",
    })),
  };
  expect(waitingSwap(edited)).toBeNull();
  expect(swapWipSlot(edited, first.task_id)).toBe(edited);
});

it("moves the waiting backlog task into the slot it takes", () => {
  const state = backlogLatestDraft(
    captureWorkflow(fullDay(), "Check the labels"),
  );
  const waiting = state.tasks.find((task) => task.status === "backlog")!;
  const full = promoteBacklogTask(state, waiting.id);
  const holder = full.wipRefusal!.slot_holders[0]!;
  const swapped = swapWipSlot(full, holder.task_id);
  expect(swapped.tasks.find((task) => task.id === waiting.id)?.status).toBe(
    "active",
  );
  expect(swapped.tasks.find((task) => task.id === holder.task_id)?.status).toBe(
    "backlog",
  );
});
