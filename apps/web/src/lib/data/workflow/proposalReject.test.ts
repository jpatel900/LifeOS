import { expect, it } from "vitest";
import { ProposalAlreadyDecidedError } from "../../workflow/droppedProposal";
import {
  rejectQueuedProposal,
  rejectTimeBlockProposal,
  type MinimalSupabaseClient,
} from "../workflow";

const userId = "550e8400-e29b-41d4-a716-446655440001";
const row = {
  id: "550e8400-e29b-41d4-a716-446655440501",
  user_id: userId,
  area_id: "550e8400-e29b-41d4-a716-446655440101",
  project_id: null,
  task_id: "550e8400-e29b-41d4-a716-446655440301",
  proposed_start: "2027-03-04T14:00:00.000Z",
  proposed_end: "2027-03-04T15:00:00.000Z",
  rationale_json: { summary: "Practice" },
  conflict_flag: false,
  conflict_details_json: null,
  status: "proposed",
  created_at: "2027-03-01T00:00:00.000Z",
  updated_at: "2027-03-01T00:00:00.000Z",
};

/** A small account: one proposal, and the overrides logged for it. */
function account(status: string) {
  let current = { ...row, status };
  const overrides: unknown[] = [];
  const client = {
    auth: {
      getUser: async () => ({ data: { user: { id: userId } }, error: null }),
    },
    from(table: string) {
      if (table !== "time_block_proposals")
        return {
          insert: async (logged: unknown) => void overrides.push(logged),
        };
      let patch: Partial<typeof row> | null = null;
      let allowed: string[] | null = null;
      const query = {
        update(value: Partial<typeof row>) {
          patch = value;
          return query;
        },
        select: () => query,
        eq: () => query,
        in(_column: string, values: string[]) {
          allowed = values;
          return query;
        },
        maybeSingle: async () => {
          const [change, open] = [patch, allowed];
          patch = allowed = null;
          if (open && !open.includes(current.status))
            return { data: null, error: null };
          if (change) current = { ...current, ...change };
          return { data: current, error: null };
        },
      };
      return query;
    },
  } as unknown as MinimalSupabaseClient;
  return { client, overrides, status: () => current.status };
}

it("treats a second send of the same rejection as done, not as overruled", async () => {
  // The first reply was lost, so the saved rejection goes out again.
  const { client, overrides } = account("proposed");
  const send = () => rejectQueuedProposal(client, row.id, userId, () => true);
  expect(await send()).toMatchObject({ decided: false });
  expect(await send()).toMatchObject({ decided: false });
  expect(overrides).toHaveLength(1);
});

it("accepts a rejection another tab already made", async () => {
  const { client, overrides } = account("rejected");
  await expect(rejectTimeBlockProposal(client, row.id)).resolves.toMatchObject({
    proposal: { id: row.id, status: "rejected" },
  });
  expect(overrides).toHaveLength(0);
});

it.each(["accepted", "superseded"])(
  "still says a proposal that was %s is decided",
  async (status) => {
    const { client, status: stored, overrides } = account(status);
    expect(
      await rejectQueuedProposal(client, row.id, userId, () => true),
    ).toMatchObject({ decided: true });
    await expect(rejectTimeBlockProposal(client, row.id)).rejects.toThrow(
      ProposalAlreadyDecidedError,
    );
    expect(stored()).toBe(status);
    expect(overrides).toHaveLength(0);
  },
);
