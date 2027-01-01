import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { workflowSeed } from "@/__tests__/helpers/workflowReachability";
import { setDeviceAccount } from "../durability/deviceAccount";
import { workflowReducer, type WorkflowAction } from "./reducerCore";
import { hasSnapshotWork, snapshotCursor } from "./snapshotOwnership";
import { useTaskMapDraftActions } from "./taskMapDraft";

// A tick that does not reach the account stays on the screen. What is sent
// next carries the whole map, so that tick, or its removal, goes along.
// Everything here is real except the account itself.

const USER = "22222222-2222-4222-8222-222222222222";
const TASK = "33333333-3333-4333-8333-333333333333";
const DAY = "2026-08-01T00:00:00.000Z";

const account = vi.hoisted(() => ({
  online: true,
  version: 0,
  task: {} as Record<string, unknown>,
}));

type Answer = () => Promise<{ data: unknown; error: null }>;
interface Query {
  eq(column: string, value: unknown): Query;
  select(): Query;
  single: Answer;
  maybeSingle: Answer;
}

/** One query on the task. It sends nothing until its answer is awaited. */
function query(patch?: Record<string, unknown>): Query {
  const filters: [string, unknown][] = [];
  const answer = async () => {
    if (!account.online) throw new TypeError("Offline");
    if (filters.some(([column, value]) => account.task[column] !== value))
      return { data: null, error: null };
    if (patch) {
      account.version += 1;
      account.task = {
        ...account.task,
        ...patch,
        updated_at: new Date(Date.parse(DAY) + account.version).toISOString(),
      };
    }
    return { data: structuredClone(account.task), error: null };
  };
  const chain: Query = {
    eq(column, value) {
      filters.push([column, value]);
      return chain;
    },
    select: () => chain,
    single: answer,
    maybeSingle: answer,
  };
  return chain;
}

vi.mock("../supabase/browser", () => ({
  createSupabaseBrowserClient: () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: USER } }, error: null }),
    },
    from: () => ({ select: () => query(), update: query }),
  }),
}));

const map = (second: string) => ({
  schema_version: "1.0" as const,
  nodes: [
    { id: "one", title: "Fold the base", role: "required" as const },
    { id: "two", title: second, role: "required" as const },
  ],
  edges: [{ from: "one", to: "two" }],
});
const ticks = (task: object | undefined) =>
  (
    task as { progression_map?: { nodes: { done?: boolean }[] } } | undefined
  )?.progression_map?.nodes.map((node) => !!node.done);

/** A page that is signed in and has read the account. */
async function openPage() {
  const stateRef = { current: workflowSeed() };
  const dispatch = (action: WorkflowAction) => {
    stateRef.current = workflowReducer(stateRef.current, action);
  };
  const read = async () =>
    dispatch({
      type: "syncPersistedWorkflow",
      cursor: snapshotCursor(stateRef.current),
      payload: {
        captures: [],
        tasks: [structuredClone(account.task) as never],
        proposals: [],
        blocks: [],
        sessions: [],
        reviewLog: [],
        idAliases: {
          captures: new Map(),
          tasks: new Map(),
          proposals: new Map(),
          blocks: new Map(),
          sessions: new Map(),
        },
      },
    });
  dispatch({ type: "bindSnapshotAccount", userId: USER });
  await read();
  const { result } = renderHook(() =>
    useTaskMapDraftActions({
      dispatch,
      taskMapDraftRef: { current: { phase: "idle" } },
      setTaskMapDraft: vi.fn(),
      stateRef,
      persistedAreasRef: { current: [] },
      persistedTaskIdByLocalIdRef: { current: new Map() },
      askAccountTaskId: async () => TASK,
      markLocalOnly: vi.fn(),
      syncPersistedWorkflowRows: read,
    }),
  );
  return {
    approve: (second: string) =>
      act(() => result.current.approveTaskMapDraftAction(TASK, map(second))),
    toggle: (step: string) =>
      act(() => result.current.toggleTaskMapNodeCompletionAction(TASK, step)),
    shown: () => ticks(stateRef.current.tasks[0]),
    unsent: () => hasSnapshotWork(stateRef.current),
  };
}

beforeEach(() => {
  setDeviceAccount(USER);
  account.online = true;
  account.version = 0;
  account.task = {
    id: TASK,
    user_id: USER,
    area_id: "11111111-1111-4111-8111-111111111111",
    project_id: null,
    source_capture_item_id: null,
    title: "Fold three cranes",
    description: null,
    status: "active",
    priority_score: null,
    priority_confidence: null,
    task_type: null,
    energy_type: null,
    estimated_minutes_low: null,
    estimated_minutes_high: null,
    due_at: null,
    definition_of_done: null,
    first_tiny_step: null,
    progression_map: null,
    map_status: null,
    map_schema_version: null,
    map_approved_at: null,
    created_at: DAY,
    updated_at: DAY,
  };
});
afterEach(() => setDeviceAccount(undefined));

it("sends a tick that failed along with the next tick", async () => {
  const page = await openPage();
  await page.approve("Pull the wings");
  account.online = false;
  await page.toggle("one");
  expect(page.shown()).toEqual([true, false]);
  expect(ticks(account.task)).toEqual([false, false]);

  account.online = true;
  await page.toggle("two");
  expect({ account: ticks(account.task), screen: page.shown() }).toEqual({
    account: [true, true],
    screen: [true, true],
  });
  expect(page.unsent()).toBe(false);
});

it("does not bring a removed tick back with the next map", async () => {
  const page = await openPage();
  await page.approve("Pull the wings");
  await page.toggle("one");
  expect(ticks(account.task)).toEqual([true, false]);
  account.online = false;
  await page.toggle("one");
  expect(page.shown()).toEqual([false, false]);

  account.online = true;
  await page.approve("Flatten the wings");
  expect({ account: ticks(account.task), screen: page.shown() }).toEqual({
    account: [false, false],
    screen: [false, false],
  });
  expect(page.unsent()).toBe(false);
});
