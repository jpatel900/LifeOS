import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import CapturePage from "../app/capture/page";
import { AppShell } from "../app/components/AppShell";
import { stubParseCaptureFetch } from "./helpers/parseCaptureFetch";

// #687: the demoted stage pages (/capture, /triage, /execute, ...) are
// redirect shims into the moments home under the shipping config. This suite
// exercises the cockpit surfaces themselves, which render only under the
// #590 rollback (NEXT_PUBLIC_MOMENTS_HOME=false) — pin that config here.
const ORIGINAL_MOMENTS_HOME = process.env.NEXT_PUBLIC_MOMENTS_HOME;
beforeEach(() => {
  // beforeEach, not beforeAll: process.env is process-global and shared by
  // every test file in a vitest worker, so re-pin before each test rather
  // than once per file.
  process.env.NEXT_PUBLIC_MOMENTS_HOME = "false";
});
afterAll(() => {
  if (ORIGINAL_MOMENTS_HOME === undefined) {
    delete process.env.NEXT_PUBLIC_MOMENTS_HOME;
  } else {
    process.env.NEXT_PUBLIC_MOMENTS_HOME = ORIGINAL_MOMENTS_HOME;
  }
});

const mockPathname = vi.fn(() => "/capture");

const device = vi.hoisted(() => ({ enqueueCapture: vi.fn(), canStage: true }));
vi.mock("@/lib/capture/offlineQueue", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/lib/capture/offlineQueue")>();
  device.enqueueCapture.mockImplementation(original.enqueueCapture);
  return { ...original, enqueueCapture: device.enqueueCapture };
});
vi.mock("@/lib/workflowContext/captureParse", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/lib/workflowContext/captureParse")>();
  return {
    ...original,
    createCaptureParseOps: (
      deps: Parameters<typeof original.createCaptureParseOps>[0],
    ) =>
      original.createCaptureParseOps({
        ...deps,
        canStageFallback: () =>
          device.canStage && (deps.canStageFallback?.() ?? true),
      }),
  };
});

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname(),
  useRouter: () => ({
    // Keep the mocked pathname in sync with in-app navigation so the
    // pathname-derived stage actually transitions between cockpit stages.
    push: (path: string) => mockPathname.mockReturnValue(path),
  }),
}));

describe("Capture cockpit", () => {
  let restoreFetch: () => void;

  beforeEach(() => {
    mockPathname.mockReturnValue("/capture");
    restoreFetch = stubParseCaptureFetch();
  });

  afterEach(() => {
    restoreFetch();
  });

  // #703: capture has ONE action and never parses. Saving is synchronous —
  // the thought is persisted verbatim and the surface says where it went. It
  // deliberately does NOT navigate to triage any more: no draft exists yet
  // (sorting is a separate action there), and staying put means the next
  // thought can go straight in.
  it("saves a thought through the single primary action and says where it went", async () => {
    // CapturePage is an async Server Component (Next 15 `searchParams` is a
    // Promise) — resolve it before handing the element to `render`.
    const capturePageElement = await CapturePage({
      searchParams: Promise.resolve({}),
    });
    render(<AppShell>{capturePageElement}</AppShell>);

    fireEvent.change(
      await screen.findByPlaceholderText("Drop the thought here."),
      {
        target: { value: "Draft agenda for the planning meeting" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Capture" }));

    expect(
      await screen.findByText("Saved — it's waiting in Triage", undefined, {
        timeout: 5000,
      }),
    ).toBeDefined();

    // No parse ran at the front door: no wait, no failure state.
    expect(screen.queryByTestId("capture-page-parsing")).toBeNull();
    expect(screen.queryByTestId("capture-page-degraded")).toBeNull();
  });

  it("blocks empty saves and keeps one primary capture action", async () => {
    // CapturePage is an async Server Component (Next 15 `searchParams` is a
    // Promise) — resolve it before handing the element to `render`.
    const capturePageElement = await CapturePage({
      searchParams: Promise.resolve({}),
    });
    render(<AppShell>{capturePageElement}</AppShell>);

    expect(
      await screen.findByText(
        "Saved exactly as you write it. Sort it into a task later, in Triage.",
      ),
    ).toBeDefined();
    // The second save button is gone, not renamed.
    expect(screen.queryByTestId("capture-page-save-raw")).toBeNull();
    expect(screen.getByRole("button", { name: "Capture" })).toBeDisabled();
    expect(screen.getAllByRole("button", { name: "Capture" })).toHaveLength(1);
  });

  it("reports each offline thought by its own receipt and gives a failed one back", async () => {
    const receipts: { saved(): void; refused(): void }[] = [];
    const hold = () =>
      new Promise<void>((resolve, reject) => {
        receipts.push({
          saved: resolve,
          refused: () => reject(new DOMException("Full")),
        });
      });
    device.enqueueCapture
      .mockImplementationOnce(hold)
      .mockImplementationOnce(hold);
    device.canStage = false;
    const capturePageElement = await CapturePage({
      searchParams: Promise.resolve({}),
    });
    render(<AppShell>{capturePageElement}</AppShell>);
    const field = await screen.findByPlaceholderText("Drop the thought here.");
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: false,
    });
    try {
      for (const text of ["Call the plumber", "Buy stamps"]) {
        fireEvent.change(field, { target: { value: text } });
        fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
        fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
        // No receipt yet, so nothing may claim to be saved.
        expect(screen.queryByTestId("cockpit-toast")).toBeNull();
      }
      fireEvent.change(field, { target: { value: "Water pl" } });
      await act(async () => receipts[0].refused());
      await act(async () => receipts[1].saved());
      // The second one's good news does not replace the warning.
      expect(screen.getByTestId("cockpit-toast")).toHaveTextContent(
        "Couldn’t keep this capture",
      );
      expect(field).toHaveValue("Water pl");
      expect(
        screen.getByText(/Couldn’t keep an earlier capture/),
      ).toBeInTheDocument();
      fireEvent.change(field, { target: { value: "" } });
      expect(field).toHaveValue("Call the plumber");
      expect(screen.getByText(/Your text is back here/)).toBeInTheDocument();
    } finally {
      Reflect.deleteProperty(navigator, "onLine");
      device.canStage = true;
    }
  });
});
