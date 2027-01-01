import { describe, expect, it } from "vitest";
import {
  resolveDeviceSaveNotice,
  resolvePendingWriteRecoveryAction,
  resolveUnlinkedWorkNotice,
  UNLINKED_WORK_STAYS_HERE,
} from "./deviceSaveNotice";
import {
  ACCOUNT_NEEDS_APP_UPDATE,
  ACCOUNT_SAVE_FAILED,
  ACCOUNT_SAVED_DEVICE_STORAGE_BLOCKED,
  ACCOUNT_UNREACHABLE_NOW,
  DEVICE_STORAGE_BLOCKED,
  SIGNED_OUT_SAVING_ON_THIS_DEVICE,
  SOME_WORK_ON_THIS_DEVICE,
  savedOnThisDeviceAndSendingBanner,
} from "./statusVocabulary";
import type { WorkflowSyncStatus } from "./workflowContext/types";

function status(
  overrides: Partial<WorkflowSyncStatus> = {},
): WorkflowSyncStatus {
  return {
    storage: "available",
    account: "synced",
    message: null,
    pendingLocalChanges: false,
    ...overrides,
  };
}

describe("resolveDeviceSaveNotice (#734)", () => {
  it.each([
    { proposalAlreadyDecided: true },
    { proposalSkipped: { reason: "dropped" as const } },
  ])("can acknowledge only the visible skipped change %j", (change) => {
    const onNoticeShown = () => {};
    const current = status({ ...change, onNoticeShown });
    expect(resolveDeviceSaveNotice(current)?.onShown).toBe(onNoticeShown);
    expect(
      resolveDeviceSaveNotice({ ...current, storage: "blocked" })?.onShown,
    ).toBeUndefined();
  });
  it("explains a refused placement after the account read without claiming unsent work", () => {
    expect(resolveDeviceSaveNotice(status({ placementRefused: true }))).toEqual(
      {
        tone: "calm",
        signedOut: false,
        message:
          "A task was already closed in your account, so its new time was not added.",
      },
    );
  });
  it("explains why the queued change was skipped", () => {
    expect(
      resolveDeviceSaveNotice(status({ proposalAlreadyDecided: true }))
        ?.message,
    ).toBe(
      "This time was already accepted, rejected or replaced. Your change wasn’t applied.",
    );
  });
  it.each([
    ["dropped", "the task was dropped."],
    ["finished", "the task is already finished."],
    ["placed", "the task already has a time on your plan."],
  ] as const)(
    "names the task and the reason when a queued time is %s",
    (reason, why) => {
      expect(
        resolveDeviceSaveNotice(
          status({ proposalSkipped: { reason, taskTitle: "Review notes" } }),
        )?.message,
      ).toBe(`Skipped the proposed time for “Review notes” because ${why}`);
    },
  );
  it("keeps both replay refusals visible alongside an earlier day close", () => {
    const notice = resolveDeviceSaveNotice(
      status({
        dailyCloseDifferenceDays: ["2026-12-23"],
        replayRefusals: [
          "task_drop",
          "rollup",
          "task_review",
          "plan_unplacement",
        ],
      }),
    );
    expect(notice?.message).toContain("Google Calendar");
    expect(notice?.message).toContain(
      "Your account already has a summary for this period. We kept that version.",
    );
    expect(notice?.message).toContain("drop a task");
    expect(notice?.message).toContain("review status");
    expect(notice?.message).toContain("unplan a block");
    expect(notice?.message).toContain("2026-12-23");
  });

  it("says nothing once everything has reached the account", () => {
    expect(resolveDeviceSaveNotice(status())).toBeNull();
  });

  it("says nothing while LifeOS is still looking", () => {
    expect(resolveDeviceSaveNotice(status({ account: "checking" }))).toBeNull();
  });

  it("stays calm when nobody is signed in, and offers the door", () => {
    const notice = resolveDeviceSaveNotice(
      status({
        account: "local-only",
        message: SIGNED_OUT_SAVING_ON_THIS_DEVICE,
        pendingLocalChanges: true,
        signedOut: true,
      }),
    );

    expect(notice).toEqual({
      tone: "calm",
      message: SIGNED_OUT_SAVING_ON_THIS_DEVICE,
      signedOut: true,
    });
  });

  it("falls back to the signed-out sentence when no message is set", () => {
    const notice = resolveDeviceSaveNotice(
      status({ account: "local-only", signedOut: true }),
    );

    expect(notice?.message).toBe(SIGNED_OUT_SAVING_ON_THIS_DEVICE);
  });

  it("stays calm when the account simply can't be reached", () => {
    const notice = resolveDeviceSaveNotice(
      status({
        account: "local-only",
        message: ACCOUNT_UNREACHABLE_NOW,
        pendingLocalChanges: true,
      }),
    );

    expect(notice).toEqual({
      tone: "calm",
      message: ACCOUNT_UNREACHABLE_NOW,
      signedOut: false,
    });
  });

  it("stays calm when the account is reached but some work stayed here", () => {
    const notice = resolveDeviceSaveNotice(
      status({
        account: "synced",
        message: SOME_WORK_ON_THIS_DEVICE,
        pendingLocalChanges: true,
      }),
    );

    expect(notice).toEqual({
      tone: "calm",
      message: SOME_WORK_ON_THIS_DEVICE,
      signedOut: false,
    });
  });

  it("raises alarm only when a save actually failed", () => {
    const notice = resolveDeviceSaveNotice(
      status({
        account: "sync-error",
        message: ACCOUNT_SAVE_FAILED,
        pendingLocalChanges: true,
      }),
    );

    expect(notice).toEqual({
      tone: "alarm",
      message: ACCOUNT_SAVE_FAILED,
      signedOut: false,
    });
  });

  it("raises alarm when the browser refuses to hold work on this device", () => {
    const notice = resolveDeviceSaveNotice(
      status({ storage: "blocked", account: "local-only", signedOut: true }),
    );

    expect(notice).toEqual({
      tone: "alarm",
      message: DEVICE_STORAGE_BLOCKED,
      signedOut: false,
    });
  });

  it("reports blocked device recovery while keeping confirmed account delivery clear", () => {
    expect(resolveDeviceSaveNotice(status({ storage: "blocked" }))).toEqual({
      tone: "alarm",
      message: ACCOUNT_SAVED_DEVICE_STORAGE_BLOCKED,
      signedOut: false,
    });
  });

  it.each([
    { account: "synced", pendingLocalChanges: true },
    { account: "synced", pendingSaveFailed: true },
    { account: "synced", signedOut: true },
    { account: "sync-error", message: "Readback failed" },
    { account: "checking" },
  ] as Partial<WorkflowSyncStatus>[])(
    "never claims account delivery when work remains or account truth is uncertain: %s",
    (overrides) => {
      expect(
        resolveDeviceSaveNotice(status({ storage: "blocked", ...overrides })),
      ).toEqual({
        tone: "alarm",
        message: DEVICE_STORAGE_BLOCKED,
        signedOut: false,
      });
    },
  );

  it("never dresses an ordinary state as a failure", () => {
    const ordinary: WorkflowSyncStatus[] = [
      status({ account: "local-only", signedOut: true }),
      status({ account: "local-only", message: ACCOUNT_UNREACHABLE_NOW }),
      status({ account: "synced", pendingLocalChanges: true }),
    ];

    for (const state of ordinary) {
      expect(resolveDeviceSaveNotice(state)?.tone).toBe("calm");
    }
  });

  // #967 visibility: a persisted, durable "this write's last attempt failed"
  // signal must reach the same shared notice both consumers read.
  describe("pendingSaveFailed (#967)", () => {
    it("raises alarm when a queued write's last save attempt is known to have failed, even though the account is otherwise reached", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "synced",
          pendingLocalChanges: true,
          pendingSaveFailed: true,
        }),
      );

      expect(notice).toEqual({
        tone: "alarm",
        message: ACCOUNT_SAVE_FAILED,
        signedOut: false,
      });
    });

    it("stays calm for an ordinary queued write with no failed attempt", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "synced",
          pendingLocalChanges: true,
          pendingSaveFailed: false,
        }),
      );

      expect(notice).toEqual({
        tone: "calm",
        message: SOME_WORK_ON_THIS_DEVICE,
        signedOut: false,
      });
    });

    it("says nothing once the failed write is no longer pending (successful drain clears it)", () => {
      // A cleared journal entry means BOTH flags flip together in the real
      // provider (`refreshPendingLocalChanges`, `refreshJournalledDurableState`)
      // — this proves the pure function's own silence-on-resolution half of
      // that: with nothing queued, a stale `pendingSaveFailed: true` alone
      // cannot manufacture a notice.
      const notice = resolveDeviceSaveNotice(
        status({
          account: "synced",
          pendingLocalChanges: false,
          pendingSaveFailed: true,
        }),
      );

      expect(notice).toBeNull();
    });

    // #967 root/independent review: `verify967-notice-state.mjs` reproduced
    // the actual resolver staying calm for these two exact local-only
    // shapes, both with a real failed attempt on record. A non-null message
    // is not automatically a specific, actionable one — most of
    // `markLocalOnly`'s callers pass exactly this generic, "will add it as
    // soon as it can" language, and one of them (`savedOnThisDeviceAndSendingBanner`)
    // is the precise misleading promise #967 exists to end.
    it("raises alarm for local-only with the generic ACCOUNT_UNREACHABLE_NOW default, when a save actually failed", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "local-only",
          message: ACCOUNT_UNREACHABLE_NOW,
          pendingLocalChanges: true,
          pendingSaveFailed: true,
        }),
      );

      expect(notice).toEqual({
        tone: "alarm",
        message: ACCOUNT_SAVE_FAILED,
        signedOut: false,
      });
    });

    it("raises alarm for local-only with a generic per-write 'saved here and sending' banner, when a save actually failed", () => {
      const genericBanner = savedOnThisDeviceAndSendingBanner("Your win");
      const notice = resolveDeviceSaveNotice(
        status({
          account: "local-only",
          message: genericBanner,
          pendingLocalChanges: true,
          pendingSaveFailed: true,
        }),
      );

      expect(notice).toEqual({
        tone: "alarm",
        message: ACCOUNT_SAVE_FAILED,
        signedOut: false,
      });
    });

    it("does not override the one genuinely specific actionable message (ACCOUNT_NEEDS_APP_UPDATE) with the generic failed-save sentence", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "local-only",
          message: ACCOUNT_NEEDS_APP_UPDATE,
          pendingLocalChanges: true,
          pendingSaveFailed: true,
        }),
      );

      expect(notice).toEqual({
        tone: "calm",
        message: ACCOUNT_NEEDS_APP_UPDATE,
        signedOut: false,
      });
    });

    it("stays calm for local-only with no failed attempt, regardless of message", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "local-only",
          message: ACCOUNT_UNREACHABLE_NOW,
          pendingLocalChanges: true,
          pendingSaveFailed: false,
        }),
      );

      expect(notice).toEqual({
        tone: "calm",
        message: ACCOUNT_UNREACHABLE_NOW,
        signedOut: false,
      });
    });

    it("preserves signed-out priority even when a failed attempt is also known", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "local-only",
          signedOut: true,
          message: SIGNED_OUT_SAVING_ON_THIS_DEVICE,
          pendingLocalChanges: true,
          pendingSaveFailed: true,
        }),
      );

      expect(notice).toEqual({
        tone: "calm",
        message: SIGNED_OUT_SAVING_ON_THIS_DEVICE,
        signedOut: true,
      });
    });

    it("preserves device-storage-blocked priority even when a failed attempt is also known", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          storage: "blocked",
          account: "local-only",
          pendingLocalChanges: true,
          pendingSaveFailed: true,
        }),
      );

      expect(notice).toEqual({
        tone: "alarm",
        message: DEVICE_STORAGE_BLOCKED,
        signedOut: false,
      });
    });
  });

  // #967 typed failure category: `pendingSaveFailureKind` is a SAFE AGGREGATE
  // across only the currently-failed journal rows (see its doc in
  // `workflowContext/types.ts`). A known-only aggregate gets the same calm,
  // specific `ACCOUNT_NEEDS_APP_UPDATE` treatment as an already-specific
  // message; any mix, any unknown row, or a legacy/absent aggregate must
  // never be blanket-hidden and keeps the generic alarm.
  describe("pendingSaveFailureKind (#967 typed failure category)", () => {
    it.each(["local-only", "synced", "sync-error"] as const)(
      "directs a proven invalid write to a recovery copy while account status is %s",
      (account) => {
        expect(
          resolveDeviceSaveNotice(
            status({
              account,
              message: SOME_WORK_ON_THIS_DEVICE,
              pendingLocalChanges: true,
              pendingSaveFailed: true,
              pendingSaveFailureKind: "invalid-write",
            }),
          ),
        ).toEqual({
          tone: "alarm",
          message:
            "Your account cannot save some changes as written. They stay on this device. Download a copy in Health.",
          signedOut: false,
        });
      },
    );

    it("shows the specific app-update message, calm, when every failed row is known server-capability-missing (local-only)", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "local-only",
          message: ACCOUNT_UNREACHABLE_NOW,
          pendingLocalChanges: true,
          pendingSaveFailed: true,
          pendingSaveFailureKind: "server-capability-missing",
        }),
      );

      expect(notice).toEqual({
        tone: "calm",
        message: ACCOUNT_NEEDS_APP_UPDATE,
        signedOut: false,
      });
    });

    it("shows the specific app-update message, calm, when every failed row is known server-capability-missing (synced, pending local changes)", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "synced",
          message: SOME_WORK_ON_THIS_DEVICE,
          pendingLocalChanges: true,
          pendingSaveFailed: true,
          pendingSaveFailureKind: "server-capability-missing",
        }),
      );

      expect(notice).toEqual({
        tone: "calm",
        message: ACCOUNT_NEEDS_APP_UPDATE,
        signedOut: false,
      });
    });

    it("keeps the generic alarm for a mixed aggregate (some rows known, at least one not)", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "synced",
          pendingLocalChanges: true,
          pendingSaveFailed: true,
          pendingSaveFailureKind: "unknown",
        }),
      );

      expect(notice).toEqual({
        tone: "alarm",
        message: ACCOUNT_SAVE_FAILED,
        signedOut: false,
      });
    });

    it("keeps the generic alarm for an unknown-only aggregate, unchanged from before this field existed", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "local-only",
          pendingLocalChanges: true,
          pendingSaveFailed: true,
          pendingSaveFailureKind: "unknown",
        }),
      );

      expect(notice).toEqual({
        tone: "alarm",
        message: ACCOUNT_SAVE_FAILED,
        signedOut: false,
      });
    });

    it("treats a legacy or absent aggregate as unknown, not as known-only", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "local-only",
          pendingLocalChanges: true,
          pendingSaveFailed: true,
          pendingSaveFailureKind: undefined,
        }),
      );

      expect(notice).toEqual({
        tone: "alarm",
        message: ACCOUNT_SAVE_FAILED,
        signedOut: false,
      });
    });

    it("still lets the one genuinely specific actionable message win over the known-only branch", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "local-only",
          message: ACCOUNT_NEEDS_APP_UPDATE,
          pendingLocalChanges: true,
          pendingSaveFailed: true,
          pendingSaveFailureKind: "server-capability-missing",
        }),
      );

      expect(notice).toEqual({
        tone: "calm",
        message: ACCOUNT_NEEDS_APP_UPDATE,
        signedOut: false,
      });
    });

    it("preserves signed-out priority over a known-only aggregate", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          account: "local-only",
          signedOut: true,
          message: SIGNED_OUT_SAVING_ON_THIS_DEVICE,
          pendingLocalChanges: true,
          pendingSaveFailed: true,
          pendingSaveFailureKind: "server-capability-missing",
        }),
      );

      expect(notice).toEqual({
        tone: "calm",
        message: SIGNED_OUT_SAVING_ON_THIS_DEVICE,
        signedOut: true,
      });
      expect(
        resolveDeviceSaveNotice(
          status({
            account: "local-only",
            signedOut: true,
            message: SIGNED_OUT_SAVING_ON_THIS_DEVICE,
            pendingLocalChanges: true,
            pendingSaveFailed: true,
            pendingSaveFailureKind: "invalid-write",
          }),
        ),
      ).toEqual(notice);
    });

    it("preserves device-storage-blocked priority over a known-only aggregate", () => {
      const notice = resolveDeviceSaveNotice(
        status({
          storage: "blocked",
          account: "local-only",
          pendingLocalChanges: true,
          pendingSaveFailed: true,
          pendingSaveFailureKind: "server-capability-missing",
        }),
      );

      expect(notice).toEqual({
        tone: "alarm",
        message: DEVICE_STORAGE_BLOCKED,
        signedOut: false,
      });
      expect(
        resolveDeviceSaveNotice(
          status({
            storage: "blocked",
            account: "local-only",
            pendingLocalChanges: true,
            pendingSaveFailed: true,
            pendingSaveFailureKind: "invalid-write",
          }),
        ),
      ).toEqual(notice);
    });
  });
});

describe("work that nothing here can link to its task", () => {
  const unlinked = (overrides: Partial<WorkflowSyncStatus> = {}) =>
    status({
      pendingLocalChanges: true,
      pendingSaveFailed: true,
      pendingSaveFailureKind: "unlinked",
      pendingUnlinkedWork: true,
      ...overrides,
    });

  it.each(["synced", "local-only", "sync-error"] as const)(
    "says so instead of offering a pointless retry while the account is %s",
    (account) => {
      expect(resolveDeviceSaveNotice(unlinked({ account }))).toEqual({
        tone: "alarm",
        message: UNLINKED_WORK_STAYS_HERE,
        signedOut: false,
      });
      expect(
        resolvePendingWriteRecoveryAction(unlinked({ account })),
      ).toBeNull();
    },
  );

  it("keeps the retry for other failures beside it", () => {
    const mixed = unlinked({ pendingSaveFailureKind: "unknown" });
    expect(resolveDeviceSaveNotice(mixed)?.message).toBe(ACCOUNT_SAVE_FAILED);
    expect(resolvePendingWriteRecoveryAction(mixed)).toBe("retry");
    expect(resolveUnlinkedWorkNotice(mixed)).toBe(UNLINKED_WORK_STAYS_HERE);
  });

  it("keeps the sign-in door first, and is still told signed out", () => {
    const signedOut = unlinked({ account: "local-only", signedOut: true });
    expect(resolveDeviceSaveNotice(signedOut)?.signedOut).toBe(true);
    expect(resolveUnlinkedWorkNotice(signedOut)).toBe(UNLINKED_WORK_STAYS_HERE);
  });

  it("is silent without such work, and when this browser blocks storage", () => {
    expect(resolveUnlinkedWorkNotice(status())).toBeNull();
    expect(
      resolveUnlinkedWorkNotice(unlinked({ storage: "blocked" })),
    ).toBeNull();
  });
});
