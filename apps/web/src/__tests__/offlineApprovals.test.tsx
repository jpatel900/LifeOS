import "fake-indexeddb/auto";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkflowProvider, useWorkflow } from "@/lib/WorkflowContext";
import {
  clearPendingWrites,
  listPendingWrites,
} from "@/lib/durability/pendingWriteJournal";
import { setDeviceAccount } from "@/lib/durability/deviceAccount";

// A summary approved offline reaches the account later, and the app says so.

const owner = "22222222-2222-4222-8222-222222222222";
const day = "2026-08-01T00:00:00.000Z";
const area = {
  id: "11111111-1111-4111-8111-111111111111",
  user_id: owner,
  name: "Main Job",
  slug: "main-job",
  color: "#4c80cd",
  description: null,
  icon: "briefcase",
  sort_order: 0,
  is_active: true,
  created_at: day,
  updated_at: day,
};
const client = {
  auth: {
    getUser: async () => ({ data: { user: { id: owner } }, error: null }),
    onAuthStateChange: () => ({
      data: { subscription: { unsubscribe() {} } },
    }),
  },
};
vi.mock("@/lib/supabase/browser", () => ({
  createSupabaseBrowserClient: () => client,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/",
}));
vi.mock("@/lib/data/workflow", async (original) => ({
  ...(await original<typeof import("@/lib/data/workflow")>()),
  listAreas: async () => ({ provider: "supabase", areas: [area] }),
  listCaptureItems: async () => ({ provider: "supabase", captures: [] }),
  listPlanningItems: async () => ({ provider: "supabase", proposals: [] }),
  listExecutionReviewItems: async () => ({
    provider: "supabase",
    tasks: [],
    blocks: [],
    sessions: [],
    reviewEntries: [],
  }),
  listWinRecords: async () => ({ provider: "supabase", winRecords: [] }),
  listOverrideRecords: async () => ({
    provider: "supabase",
    overrideRecords: [],
  }),
  listDurationProfiles: async () => ({
    provider: "supabase",
    durationProfiles: [],
  }),
  listSuggestionRecords: async () => ({
    provider: "supabase",
    suggestionRecords: [],
  }),
  syncJournaledRollup: async () => {
    if (!navigator.onLine) throw new TypeError("Offline");
    return { provider: "supabase" };
  },
}));

let workflow: ReturnType<typeof useWorkflow>;
function Probe() {
  workflow = useWorkflow();
  return null;
}
function setOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, value });
  act(() => {
    window.dispatchEvent(new Event(value ? "online" : "offline"));
  });
}

async function openTab() {
  const view = render(
    <WorkflowProvider>
      <Probe />
    </WorkflowProvider>,
  );
  await waitFor(() => expect(workflow.syncStatus.account).toBe("synced"));
  return view;
}

beforeEach(async () => {
  sessionStorage.clear();
  await clearPendingWrites();
});
afterEach(async () => {
  Reflect.deleteProperty(navigator, "onLine");
  setDeviceAccount(undefined);
  await clearPendingWrites();
});

it("shows an approved summary as saved once reconnecting delivered it", async () => {
  const view = await openTab();
  try {
    setOnline(false);
    await act(async () => {
      await workflow.confirmRollup({
        areaId: area.id,
        periodType: "week",
        periodStart: "2026-07-27",
        periodEnd: "2026-08-02",
        summary: { note: "Practice" } as never,
      });
    });
    expect(await listPendingWrites("rollup")).toHaveLength(1);
    expect(workflow.syncStatus.account).toBe("local-only");
    setOnline(true);
    await waitFor(async () => {
      expect(await listPendingWrites()).toHaveLength(0);
      expect(workflow.syncStatus).toMatchObject({
        account: "synced",
        pendingLocalChanges: false,
      });
    });
  } finally {
    view.unmount();
  }
});
