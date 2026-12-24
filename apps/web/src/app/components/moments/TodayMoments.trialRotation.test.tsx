import "fake-indexeddb/auto";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  renderToday,
  resetTodayMomentsMountTracking,
} from "@/__tests__/helpers/todayMomentsHarness";
import {
  acceptLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "@/__tests__/helpers/workflowReachability";
import { clearPendingWrites } from "@/lib/durability/pendingWriteJournal";
import { clearStoredTaskDrafts } from "@/lib/durability/draftStore";
import { STORAGE_KEY } from "@/lib/workflowContext/reducerCore";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/",
}));

vi.mock("@/lib/reEntry/briefView", async (original) => ({
  ...(await original<typeof import("@/lib/reEntry/briefView")>()),
  createBriefViewRecorder: () => ({ recordIfNeeded: vi.fn() }),
}));

afterEach(async () => {
  resetTodayMomentsMountTracking();
  vi.unstubAllEnvs();
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  await clearPendingWrites();
  await clearStoredTaskDrafts();
});

it("cycles Not this repeatedly and shows the first task after finishing the alternative", async () => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
  let state = workflowSeed();
  for (const title of ["Read the sample agenda", "Find the practice file"]) {
    state = acceptLatestDraft(captureWorkflow(state, title));
  }
  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  renderToday({ initialMoment: "start", now: new Date() });
  const title = () =>
    screen.getByTestId("first-move-card").querySelector("h2")!.textContent;
  await screen.findByTestId("first-move-card");
  const first = title();
  const other = state.tasks.find((task) => task.title !== first)!.title;
  expect(state.tasks.map((task) => task.title)).toContain(first);
  for (const expected of [other, first, other]) {
    fireEvent.click(screen.getByTestId("first-move-swap"));
    expect(title()).toBe(expected);
  }
  fireEvent.click(screen.getByTestId("first-move-start"));
  fireEvent.click(await screen.findByTestId("current-block-hero-done"));
  fireEvent.click(await screen.findByTestId("end-session-outcome-completed"));
  fireEvent.change(screen.getByTestId("end-session-minutes"), {
    target: { value: "15" },
  });
  fireEvent.click(screen.getByTestId("end-session-save"));
  await waitFor(() =>
    expect(screen.queryByTestId("end-session-sheet")).toBeNull(),
  );
  fireEvent.click(screen.getByTestId("moment-switcher-start"));
  await waitFor(() => expect(title()).toBe(first));
});
