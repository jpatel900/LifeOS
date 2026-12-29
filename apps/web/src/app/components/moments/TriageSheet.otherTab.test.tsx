import "fake-indexeddb/auto";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TriageSheet } from "@/app/components/moments/TriageSheet";
import { WorkflowProvider } from "@/lib/WorkflowContext";
import {
  captureWorkflow,
  workflowSeed,
} from "@/__tests__/helpers/workflowReachability";
import { STORAGE_KEY } from "@/lib/workflowContext/reducerCore";
import { editDraft } from "@/lib/workflow/triage";
import {
  clearStoredTaskDrafts,
  listStoredTaskDrafts,
  reconcileStoredTaskDrafts,
} from "@/lib/durability/draftStore";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/",
}));

beforeEach(async () => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
  sessionStorage.clear();
  localStorage.clear();
  await clearStoredTaskDrafts();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await clearStoredTaskDrafts();
});

function openTriage() {
  return render(
    <WorkflowProvider>
      <TriageSheet open selectedAreaId={null} onClose={() => {}} />
    </WorkflowProvider>,
  );
}

it.each(["reload", "today", "accept", "reject"])(
  "preserves the other tab's confirmed draft text on %s",
  async (action) => {
    const original = captureWorkflow(
      workflowSeed(),
      "Prepare the sample schedule",
    );
    const draft = original.taskDrafts[0]!;
    const title = "Prepare the sample schedule for the blue team";
    const step = "Start with the second list";
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(original));
    let view = openTriage();
    const item = "triage-sheet-item-" + draft.id;
    try {
      expect(await screen.findByTestId(item)).toHaveTextContent(draft.title);
      await waitFor(async () =>
        expect((await listStoredTaskDrafts())[0]?.title).toBe(draft.title),
      );

      // A second tab finishes an edit using the same reducer and device mirror.
      const edited = editDraft(original, draft.id, {
        title,
        first_tiny_step: step,
      });
      await act(async () => {
        await reconcileStoredTaskDrafts(edited.taskDrafts);
      });
      const latest = { id: draft.id, title, first_tiny_step: step };
      expect(await listStoredTaskDrafts()).toMatchObject([
        { ...latest, status: "pending" },
      ]);
      expect(screen.getByTestId(item)).not.toHaveTextContent(title);
      if (action === "reload") {
        view.unmount();
        view = openTriage();
        await waitFor(() =>
          expect(screen.getByTestId(item)).toHaveTextContent(title),
        );
      } else {
        fireEvent.click(
          screen.getByTestId("triage-sheet-" + action + "-" + draft.id),
        );
        await waitFor(() =>
          expect(screen.getByTestId(item)).toHaveTextContent(title),
        );
        expect(screen.getByTestId(item)).toHaveTextContent(step);
        expect(
          screen.getByRole("status", { name: "Draft decision" }),
        ).toHaveTextContent(/changed.*review/i);
        expect(screen.queryByTestId("triage-map-offer")).toBeNull();
        // Wait for the device transaction or a refusal that keeps the row.
        await waitFor(async () => {
          const row = (await listStoredTaskDrafts())[0]!;
          const refused = screen.queryByTestId(item) !== null;
          expect(row.status !== "pending" || refused).toBe(true);
        });
      }
      // A refusal or using the latest text is safe. Replacing it with old text isn't.
      expect
        .soft(await act(async () => listStoredTaskDrafts()))
        .toMatchObject([latest]);
      const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY)!);
      expect(saved.tasks.map((t: { title: string }) => t.title)).not.toContain(
        draft.title,
      );
      expect(saved.tasks).toHaveLength(original.tasks.length);
      if (action !== "reload") {
        fireEvent.click(
          screen.getByTestId("triage-sheet-" + action + "-" + draft.id),
        );
        await waitFor(async () => {
          expect(await listStoredTaskDrafts()).toMatchObject([
            {
              ...latest,
              status: action === "reject" ? "rejected" : "accepted",
            },
          ]);
        });
        if (action === "today")
          expect(
            await screen.findByTestId("triage-map-offer"),
          ).toHaveTextContent(title);
      }
    } finally {
      view.unmount();
    }
  },
);
