import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import type * as Account from "../../src/lib/durability/deviceAccount";
import type * as Journal from "../../src/lib/durability/pendingWriteJournal";
import type * as Durable from "../../src/lib/durability/durableWrites";

declare global {
  interface Window {
    journalFixture: {
      journal: typeof Journal;
      durable: typeof Durable;
      account: typeof Account;
      send: (id: string) => Promise<void>;
    };
  }
}

const origin = "http://localhost:43917";
async function install(context: BrowserContext) {
  const modules: Record<string, string> = {
    "/pendingWriteJournal": "durability/pendingWriteJournal",
    "/deliveredLinks": "durability/deliveredLinks",
    "/deliveryReceipts": "durability/deliveryReceipts",
    "/deviceAccount": "durability/deviceAccount",
    "/persistenceFailureKind": "persistenceFailureKind",
    "/durableWrites": "durability/durableWrites",
    "/workflow/droppedProposal": "workflow/droppedProposal",
    "/dayClose": "review/dayClose",
    "/time/localDay": "time/localDay",
  };
  await context.route(origin + "/**", async (route) => {
    const name = new URL(route.request().url()).pathname;
    if (name === "/") {
      return route.fulfill({
        contentType: "text/html",
        body: '<title>Local journal test</title><script type="importmap">{"imports":{"@/lib/review/dayClose":"/dayClose"}}</script>',
      });
    }
    // This fixture never accepts a draft. Keep the clock's account client
    // outside the browser fixture, and fail if that assumption changes.
    if (name === "/execute/clockTask") {
      return route.fulfill({
        contentType: "text/javascript",
        body: 'export function moveClockToAccountTask(){throw new Error("Unexpected clock move")}',
      });
    }
    const file = modules[name];
    if (!file) return route.abort();
    const source = await readFile(
      path.resolve(__dirname, "../../src/lib", file + ".ts"),
      "utf8",
    );
    const js = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    return route.fulfill({ contentType: "text/javascript", body: js });
  });
}

async function openTab(
  context: BrowserContext,
  owner: string,
  send: (id: string) => Promise<void>,
) {
  const page = await context.newPage();
  await page.exposeFunction("accountSend", send);
  await page.goto(origin);
  await page.evaluate(async (owner) => {
    const load = (url: string) => import(url);
    const journal = await load("/pendingWriteJournal");
    const account = await load("/deviceAccount");
    account.setDeviceAccount(owner);
    window.journalFixture = {
      journal,
      durable: await load("/durableWrites"),
      account,
      send: Reflect.get(window, "accountSend"),
    };
  }, owner);
  return page;
}

test("a waiting undo pass cannot cancel the account that signed in later", async ({
  context,
}) => {
  await install(context);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = await openTab(context, "one", async () => hold);
  const waiter = await openTab(context, "two", async () => {});
  await waiter.evaluate(async () => {
    const { journal, account } = window.journalFixture;
    await journal.enqueuePendingWrite({
      entity: "plan_placement",
      clientWriteId: "placement-b",
      payload: { workflow_block_id: "same" },
    });
    await journal.enqueuePendingWrite({
      entity: "plan_unplacement",
      clientWriteId: "undo-b",
      payload: { supersedes_client_write_id: "placement-b" },
    });
    account.setDeviceAccount("one");
  });
  const held = holder.evaluate(() =>
    window.journalFixture.journal.withPendingWriteReplayLock(() =>
      window.journalFixture.send("hold"),
    ),
  );
  await expect
    .poll(() =>
      holder.evaluate(async () =>
        (await navigator.locks.query()).held!.some(
          (lock) => lock.name === "lifeos-pending-write-replay",
        ),
      ),
    )
    .toBeTruthy();
  // Admission can time out before the account switch. Observe the durable
  // pair after the queued callback has run, regardless of caller timing.
  const stale = waiter.evaluate(async () => {
    try {
      return await window.journalFixture.durable.resolveSupersededWrites();
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "Your account changed. Try again."
      )
        return { cancelled: 0 };
      throw error;
    }
  });
  try {
    await expect
      .poll(() =>
        waiter.evaluate(async () =>
          (await navigator.locks.query()).pending!.some(
            (lock) => lock.name === "lifeos-pending-write-replay",
          ),
        ),
      )
      .toBeTruthy();
    await waiter.evaluate(() =>
      window.journalFixture.account.setDeviceAccount("two"),
    );
  } finally {
    release();
  }
  await held;
  expect(await stale).toEqual({ cancelled: 0 });
  await waiter.evaluate(() =>
    navigator.locks.request("lifeos-pending-write-replay", () => {}),
  );
  expect(
    await waiter.evaluate(() =>
      window.journalFixture.journal.visiblePendingWriteCount(),
    ),
  ).toBe(2);
  expect(
    await waiter.evaluate(() =>
      window.journalFixture.durable.resolveSupersededWrites(),
    ),
  ).toEqual({ cancelled: 1 });
});

function enqueue(page: Page, id: string) {
  return page.evaluate(
    (id) =>
      window.journalFixture.journal.enqueuePendingWrite({
        entity: "win",
        clientWriteId: id,
        payload: { title: id },
      }),
    id,
  );
}

test("cancelPendingWritePair rejects a supplied snapshot after the peer replaces its target", async ({
  context,
}) => {
  await install(context);
  const first = await openTab(context, "one", async () => {});
  const second = await openTab(context, "one", async () => {});
  const pair = await first.evaluate(async () => {
    const { journal } = window.journalFixture;
    const target = await journal.enqueuePendingWrite({
      entity: "plan_placement",
      clientWriteId: "target",
      payload: { revision: 1 },
    });
    const undo = await journal.enqueuePendingWrite({
      entity: "plan_unplacement",
      clientWriteId: "undo",
      payload: { supersedes_client_write_id: "target" },
    });
    return { target, undo };
  });
  const replacement = await second.evaluate(() =>
    window.journalFixture.journal.enqueuePendingWrite({
      entity: "plan_placement",
      clientWriteId: "target",
      payload: { revision: 2 },
    }),
  );
  expect(
    await first.evaluate(
      ({ target, undo }) =>
        window.journalFixture.journal.cancelPendingWritePair(
          target,
          undo,
          window.journalFixture.account.guardDeviceAccount().assertCurrent,
        ),
      pair,
    ),
  ).toBe(false);
  expect(
    await first.evaluate(() =>
      window.journalFixture.journal.listPendingWrites(),
    ),
  ).toEqual([replacement, pair.undo]);
});

function drain(page: Page) {
  return page.evaluate(() =>
    window.journalFixture.journal.replayPendingWrites({
      win: (row) => window.journalFixture.send(row.client_write_id),
    }),
  );
}

test("a stalled lock holder defers a peer, which drains on release", async ({
  context,
}) => {
  await install(context);
  const holder = await openTab(context, "one", async () => {});
  const sent: string[] = [];
  const peer = await openTab(context, "one", async (id) => {
    sent.push(id);
  });
  await enqueue(peer, "waiting-key");
  await holder.evaluate(() => {
    void navigator.locks.request(
      "lifeos-pending-write-replay",
      () => new Promise<void>(() => {}),
    );
  });
  await expect
    .poll(() =>
      peer.evaluate(async () =>
        (await navigator.locks.query()).held?.some(
          (lock) => lock.name === "lifeos-pending-write-replay",
        ),
      ),
    )
    .toBe(true);
  try {
    expect(await drain(peer)).toMatchObject({ deferred: true, synced: 0 });
    expect(sent).toEqual([]);
    expect(
      await peer.evaluate(() =>
        window.journalFixture.journal.visiblePendingWriteCount(),
      ),
    ).toBe(1);
  } finally {
    await holder.close();
  }
  await expect.poll(() => sent).toEqual(["waiting-key"]);
  await expect
    .poll(() =>
      peer.evaluate(() =>
        window.journalFixture.journal.visiblePendingWriteCount(),
      ),
    )
    .toBe(0);
});

test("without Web Locks two handlers can receive the same key and a late failure leaves the queue empty", async ({
  context,
}) => {
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "locks", { value: undefined });
  });
  await install(context);
  const attempts: string[] = [];
  const accepted = new Set<string>();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = await openTab(context, "one", async (id) => {
    attempts.push(id);
    accepted.add(id);
    await hold;
    throw new Error("Reply lost after acceptance");
  });
  const second = await openTab(context, "one", async (id) => {
    attempts.push(id);
    accepted.add(id);
  });
  await enqueue(first, "shared-key");
  const pending = drain(first);
  try {
    await expect.poll(() => attempts.length).toBe(1);
    await drain(second);
  } finally {
    release();
  }
  await pending;
  expect(attempts).toEqual(["shared-key", "shared-key"]);
  expect([...accepted]).toEqual(["shared-key"]);
  expect(
    await first.evaluate(() =>
      window.journalFixture.journal.listPendingWrites(),
    ),
  ).toEqual([]);
});

test("two tabs drain each owned write once and preserve insertion order", async ({
  context,
}) => {
  await install(context);
  const sent: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = await openTab(context, "one", async (id) => {
    sent.push(id);
    await hold;
  });
  const second = await openTab(context, "one", async (id) => {
    sent.push(id);
  });
  await enqueue(first, "first");
  await enqueue(first, "second");
  const a = drain(first);
  await expect.poll(() => sent.length).toBe(1);
  const b = drain(second);
  try {
    // Wait until the contender reaches either the origin lock or the handler.
    await expect
      .poll(
        async () =>
          sent.length > 1 ||
          (await second.evaluate(async () =>
            (await navigator.locks.query()).pending!.some(
              (lock) => lock.name === "lifeos-pending-write-replay",
            ),
          )),
      )
      .toBeTruthy();
  } finally {
    release();
  }
  await Promise.all([a, b]);
  expect(sent).toEqual(["first", "second"]);
  expect(
    await first.evaluate(() =>
      window.journalFixture.journal.listPendingWrites(),
    ),
  ).toEqual([]);
});

test("tab closure releases the drain and the next owner retries a lost reply under its original key", async ({
  context,
}) => {
  await install(context);
  const attempts: string[] = [];
  const accepted = new Set<string>();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const one = await openTab(context, "one", async (id) => {
    attempts.push(id);
    accepted.add(id);
    await hold;
  });
  const two = await openTab(context, "two", async (id) => {
    attempts.push(id);
    accepted.add(id);
  });
  await enqueue(one, "original");
  await enqueue(two, "second-account");
  const abandoned = drain(one).catch(() => undefined);
  await expect.poll(() => attempts.length).toBe(1);
  const other = drain(two);
  await expect
    .poll(() =>
      two.evaluate(async () =>
        (await navigator.locks.query()).pending!.some(
          (lock) => lock.name === "lifeos-pending-write-replay",
        ),
      ),
    )
    .toBeTruthy();
  await two.evaluate(() => {
    window.journalFixture.account.setDeviceAccount("one");
    window.journalFixture.account.setDeviceAccount("two");
  });
  await one.close();
  release();
  await abandoned;
  expect(await other).toMatchObject({ synced: 0, failed: 0 });
  expect(attempts).toEqual(["original"]);
  expect(await drain(two)).toMatchObject({ synced: 1, failed: 0 });
  await two.evaluate(() =>
    window.journalFixture.account.setDeviceAccount("one"),
  );
  expect(await drain(two)).toMatchObject({ synced: 1, failed: 0 });
  expect(attempts).toEqual(["original", "second-account", "original"]);
  expect([...accepted]).toEqual(["original", "second-account"]);
  expect(
    await two.evaluate(() => window.journalFixture.journal.listPendingWrites()),
  ).toEqual([]);
});

test("a subscribed page updates its title from its account's visible count on peer changes", async ({
  context,
}) => {
  await install(context);
  const first = await openTab(context, "one", async () => {});
  const second = await openTab(context, "one", async () => {});
  await first.evaluate(() => {
    const { journal } = window.journalFixture;
    journal.subscribePendingWriteChanges(async () => {
      document.title = String(await journal.visiblePendingWriteCount());
    });
  });
  await enqueue(second, "mine");
  await expect(first).toHaveTitle("1");
  await second.evaluate(() =>
    window.journalFixture.account.setDeviceAccount("two"),
  );
  await enqueue(second, "theirs");
  await second.evaluate(() =>
    window.journalFixture.account.setDeviceAccount("one"),
  );
  await drain(second);
  await expect(first).toHaveTitle("0");
  expect(
    (
      await second.evaluate(() =>
        window.journalFixture.journal.listPendingWrites(),
      )
    ).map((row) => row.client_write_id),
  ).toEqual(["theirs"]);
});
