import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { initialSyncStatus } from "@/lib/workflowContext/types";
import {
  ACCOUNT_SAVE_FAILED,
  SIGNED_OUT_SAVING_ON_THIS_DEVICE,
} from "@/lib/statusVocabulary";
import { SyncNotice } from "./cockpit/StatusBanners";
import { MastheadSaveState } from "./moments/MastheadSaveState";

vi.mock("@/lib/supabase/config", () => ({ isSupabaseConfigured: () => true }));
vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

const announced = (container: HTMLElement) =>
  Array.from(
    container.querySelectorAll('[role="status"], [role="alert"], [aria-live]'),
  );

it.each([
  ["home", MastheadSaveState],
  ["older pages", SyncNotice],
])("announces the sentence alone on the %s", (_name, Notice) => {
  const { container, rerender } = render(
    <Notice
      status={{
        ...initialSyncStatus,
        account: "synced",
        pendingSaveFailed: true,
        pendingLocalChanges: true,
      }}
    />,
  );
  const texts = () =>
    announced(container)
      .map((region) => region.textContent)
      .filter(Boolean);
  expect(texts()).toEqual([ACCOUNT_SAVE_FAILED]);

  rerender(
    <Notice
      status={{
        ...initialSyncStatus,
        account: "local-only",
        signedOut: true,
        message: SIGNED_OUT_SAVING_ON_THIS_DEVICE,
      }}
    />,
  );
  expect(screen.getByRole("link", { name: "Sign in" })).toBeVisible();
  expect(texts()).toEqual([SIGNED_OUT_SAVING_ON_THIS_DEVICE]);
  // A region inside a region would read the sentence out twice.
  for (const region of announced(container))
    expect(region.querySelector("button, a, [role]")).toBeNull();
});
