import { readDayShapePreferences } from "@/lib/onboarding/onboarding";

type Estimate = {
  estimated_minutes_high?: number | null;
  estimated_minutes_low?: number | null;
};

/** Use a task's own estimate first. Manually adjusted blocks keep their times. */
export function taskMinutes(task?: Estimate, sessionMinutes?: number) {
  return (
    task?.estimated_minutes_high ??
    task?.estimated_minutes_low ??
    sessionMinutes ??
    45
  );
}

/** Read device preferences at the action boundary, never inside Start's pure model. */
export function deviceTaskMinutes(task?: Estimate) {
  return taskMinutes(task, readDayShapePreferences()?.sessionMinutes);
}
