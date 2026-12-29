import { expect, it } from "vitest";
import {
  parseCapture,
  parseCaptures,
  parseExecutionSession,
  parseExecutionSessions,
  parseTask,
  parseTasks,
} from "@/lib/data/workflow/shared";

// A dispatch label or a value to paste verbatim. Only the date columns are dates.
const label = "2027-02-14T00:01:02.123456+05:30";
const instant = "2027-02-13T18:31:02.123456Z";
const base = {
  id: "33333333-3333-4333-8333-333333333333",
  user_id: "22222222-2222-4222-8222-222222222222",
  area_id: "11111111-1111-4111-8111-111111111111",
  created_at: label,
};
const task = {
  ...base,
  project_id: null,
  source_capture_item_id: null,
  title: label,
  description: label,
  status: "active",
  priority_score: null,
  priority_confidence: null,
  task_type: null,
  energy_type: null,
  estimated_minutes_low: null,
  estimated_minutes_high: null,
  due_at: label,
  definition_of_done: null,
  first_tiny_step: label,
  updated_at: label,
};
const capture = {
  ...base,
  raw_text: label,
  raw_audio_ref: null,
  return_hook: label,
  client_capture_id: null,
  capture_mode: "text",
  inferred_area_confidence: null,
  status: "new",
};
const session = {
  ...base,
  task_id: null,
  calendar_block_id: null,
  planned_minutes: 10,
  actual_minutes: 10,
  paused_minutes: 0,
  distraction_minutes: 0,
  productivity_rating: null,
  energy_rating: null,
  outcome: "completed",
  cap_outcome: null,
  notes: label,
};

it("still normalizes an actual deadline and concurrency stamp to the right instant", () => {
  for (const read of [parseTask(task), ...parseTasks([task])])
    expect(read).toMatchObject({ due_at: instant, updated_at: instant });
});

it("retains literal task titles and notes on the reply and the next read", () => {
  for (const read of [parseTask(task), ...parseTasks([task])])
    expect.soft(read).toMatchObject({ title: label, description: label });
});

it("retains an exact first move", () => {
  for (const read of [parseTask(task), ...parseTasks([task])])
    expect.soft(read.first_tiny_step).toBe(label);
});

it("retains the original capture and return note", () => {
  for (const read of [parseCapture(capture), ...parseCaptures([capture])])
    expect.soft(read).toMatchObject({ raw_text: label, return_hook: label });
});

it("retains a literal end-of-session note", () => {
  for (const read of [
    parseExecutionSession(session),
    ...parseExecutionSessions([session]),
  ])
    expect.soft(read.notes).toBe(label);
});
