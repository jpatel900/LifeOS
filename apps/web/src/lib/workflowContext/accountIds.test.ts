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
import {
  acceptLatestDraft,
  captureWorkflow,
  workflowSeed,
} from "../../__tests__/helpers/workflowReachability";
import { acceptProposal } from "../workflow";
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

// One thought, taken as a task and put in the plan. An older version kept the
// same rows without their keys.
const accepted = acceptLatestDraft(
  captureWorkflow(workflowSeed(), "Prepare the agenda"),
);
const keyed = acceptProposal(accepted, accepted.timeBlockProposals[0]!.id);
const task = keyed.tasks[0]!;
const block = keyed.calendarBlocks[0]!;
const PROPOSAL = block.proposal_id!;
const ACCEPT = task.accept_write_id!;
const PLACEMENT = block.placement_write_id!;
const unkeyed = {
  ...keyed,
  tasks: [
    { ...task, accept_write_id: undefined, accept_proposal_id: undefined },
  ],
  calendarBlocks: [{ ...block, placement_write_id: undefined }],
};
const byNumber = new Map(
  [task.id, block.id, PROPOSAL].map((id) => [id, WRONG]),
);
type Screen = ReturnType<typeof workflowSeed>;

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
  task: (state: Screen) => accountTaskIdIn(state, task.id, byNumber),
  block: (state: Screen) => accountBlockIdIn(state, block.id, byNumber),
  proposal: (state: Screen) => accountProposalIdIn(state, PROPOSAL, byNumber),
  "focus clock": (state: Screen) =>
    accountClockTask(state, task.id, byNumber).id,
};

it.each(Object.entries(answers))(
  "answers for a %s only by its key",
  async (_name, answer) => {
    expect(answer(unkeyed)).toBe(WRONG); // as the live build does
    expect(answer(keyed)).toBeNull();
    await deliver(ACCEPT, { taskId: RIGHT, proposalId: RIGHT });
    await deliver(PLACEMENT, { blockId: RIGHT });
    expect(answer(keyed)).toBe(RIGHT);
    setDeviceAccount("33333333-3333-4333-8333-333333333333");
    expect(answer(keyed)).toBeNull();
  },
);

it("follows the clock's own key when its task has left the page", async () => {
  const gone = workflowSeed();
  const asked = () => accountClockTask(gone, task.id, byNumber);
  clock(task.id, ACCEPT);
  expect(asked()).toEqual({ id: null, delivered: false });
  await deliver(ACCEPT, { taskId: RIGHT });
  expect(asked()).toEqual({ id: RIGHT, delivered: true });
  // Signed out it gives no account id, but it is not only this browser's.
  setDeviceAccount(null);
  expect(asked()).toEqual({ id: null, delivered: true });
});

it("is in doubt when the clock and the task on screen have different keys", async () => {
  clock(task.id, "of-the-clock");
  await deliver(ACCEPT, { taskId: RIGHT });
  await deliver("of-the-clock", { taskId: WRONG });
  expect(accountClockTask(keyed, task.id, byNumber).id).toBeNull();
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
