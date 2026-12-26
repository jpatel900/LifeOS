import "fake-indexeddb/auto";
import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { setDeviceAccount } from "../durability/deviceAccount";
import {
  clearReceipts,
  keepReceipt,
  type DeliveryReceipt,
} from "../durability/deliveryReceipts";
import {
  clearRunningSession,
  writeRunningSession,
} from "../execute/runningSession";
import { createInitialWorkflowState, type WorkflowState } from "../workflow";
import {
  accountBlockIdIn,
  accountClockTask,
  accountProposalIdIn,
  accountTaskIdIn,
} from "./accountIds";

// A tab can have sent another tab's row with the same number. For a row with a
// key, what it then remembers about the number must never be the answer.

const RIGHT = "550e8400-e29b-41d4-a716-446655440201";
const WRONG = "550e8400-e29b-41d4-a716-446655440202";
const USER = "22222222-2222-4222-8222-222222222222";
const byNumber = new Map(
  ["task-1", "block-1", "proposal-1"].map((id) => [id, WRONG]),
);

const onScreen = (keyed: boolean) =>
  ({
    ...createInitialWorkflowState(),
    tasks: [
      {
        id: "task-1",
        ...(keyed
          ? { accept_write_id: "accept", accept_proposal_id: "proposal-1" }
          : {}),
      },
    ],
    calendarBlocks: [
      {
        id: "block-1",
        proposal_id: "proposal-1",
        ...(keyed ? { placement_write_id: "placement" } : {}),
      },
    ],
  }) as unknown as WorkflowState;

const deliver = (key: string, ids: DeliveryReceipt["ids"]) =>
  keepReceipt({
    key,
    parent: "task_draft_accept",
    ids,
    owner: USER,
    not_for: [],
    delivered_at: new Date().toISOString(),
  });
const clock = (activeTaskId: string, acceptWriteId?: string) =>
  writeRunningSession({
    sessionId: "44444444-4444-4444-8444-444444444444",
    acceptWriteId,
    activeTaskId,
    running: true,
    total: 1500,
    remaining: 1300,
    startedAtMs: Date.now(),
  });

beforeEach(async () => {
  setDeviceAccount(USER);
  clearRunningSession();
  await clearReceipts();
});

const answers = {
  task: (state: WorkflowState) => accountTaskIdIn(state, "task-1", byNumber),
  block: (state: WorkflowState) => accountBlockIdIn(state, "block-1", byNumber),
  proposal: (state: WorkflowState) =>
    accountProposalIdIn(state, "proposal-1", byNumber),
  "focus clock": (state: WorkflowState) =>
    accountClockTask(state, "task-1", byNumber).id,
};

it.each(Object.entries(answers))(
  "answers for a %s only by its key",
  async (_name, answer) => {
    expect(answer(onScreen(false))).toBe(WRONG); // as the live build does
    expect(answer(onScreen(true))).toBeNull();
    await deliver("accept", { taskId: RIGHT, proposalId: RIGHT });
    await deliver("placement", { blockId: RIGHT });
    expect(answer(onScreen(true))).toBe(RIGHT);
    setDeviceAccount("33333333-3333-4333-8333-333333333333");
    expect(answer(onScreen(true))).toBeNull();
  },
);

it("follows the clock's own key when its task has left the page", async () => {
  const gone = createInitialWorkflowState();
  const asked = () => accountClockTask(gone, "task-1", byNumber);
  clock("task-1", "accept");
  expect(asked()).toEqual({ id: null, delivered: false });
  await deliver("accept", { taskId: RIGHT });
  expect(asked()).toEqual({ id: RIGHT, delivered: true });
  // Signed out it gives no account id, but it is not only this browser's.
  setDeviceAccount(null);
  expect(asked()).toEqual({ id: null, delivered: true });
});

it("is in doubt when the clock and the task on screen have different keys", async () => {
  clock("task-1", "of-the-clock");
  await deliver("accept", { taskId: RIGHT });
  await deliver("of-the-clock", { taskId: WRONG });
  expect(accountClockTask(onScreen(true), "task-1", byNumber).id).toBeNull();
});

it("leaves one door to the number for rows on screen", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? files(`${dir}/${entry.name}`)
        : /(?<!\.test)\.tsx?$/.test(entry.name)
          ? [`${dir}/${entry.name}`]
          : [],
    );
  // The provider's reads are the queue's `resolve…` lookups, and those get no
  // number for a row with a key, see `withoutNumbers`.
  expect(
    files("src")
      .filter((file) =>
        /persistedIdForLocalId\(|ByLocalIdRef\.current\s*\.get\(/.test(
          readFileSync(file, "utf8"),
        ),
      )
      .sort(),
  ).toEqual([
    "src/lib/WorkflowContext.tsx",
    "src/lib/workflowContext/accountIds.ts",
    "src/lib/workflowContext/reducerCore.ts",
  ]);
}, 30_000);
