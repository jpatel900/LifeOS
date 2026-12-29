// Run against a local production build without an account backend.
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import test from "node:test";

const baseURL = "http://127.0.0.1:" + Number(process.argv[2] || 3686);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
});
test.after(() => browser.close());
const key = "lifeos.moments.captureDraft";
const link = "https://example.org/notebook";
const share = "?shared_text=Inventory&shared_text=" + encodeURIComponent(link);
const expected = "Inventory\n" + link;
async function phone(t) {
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  t.after(() => context.close());
  const p = await context.newPage();
  p.setDefaultTimeout(7000);
  const editor = p.getByTestId("capture-overlay-textarea");
  return { p, context, editor };
}

test("cold /capture link, additional typing, another visit and next day", async (t) => {
  const { p, editor } = await phone(t);
  await p.goto("/capture" + share);
  await expect(editor).toHaveValue(expected);
  await editor.press("End");
  await p.keyboard.insertText(" #2");
  const typed = await editor.inputValue();
  assert.ok(typed.endsWith(" #2"));
  await stableForOneSecond(editor, typed);
  assert.equal(await p.evaluate((k) => sessionStorage.getItem(k), key), typed);
  await p.reload();
  await expect(editor).toHaveValue(typed);
  await p.clock.setFixedTime(new Date(Date.now() + 86400000));
  await p.reload();
  await expect(editor).toHaveValue(typed);
  await p.goto("/?shared_text=Appendix");
  await expect(editor).toHaveValue(typed + "\n\nAppendix");
  assert.doesNotMatch(p.url(), /shared_text/);
});

test("a warm installed shell accepts an unseen share offline", async (t) => {
  const { p, context, editor } = await phone(t);
  await p.goto("/");
  await p.waitForFunction(() => !!navigator.serviceWorker.controller);
  await p.waitForLoadState("networkidle");
  await context.setOffline(true);
  await p.goto("/" + share);
  await expect(editor).toHaveValue(expected);
  await p.keyboard.insertText(" checked");
  await expect(editor).toHaveValue(expected + " checked");
  await throughTomorrow(p, editor, expected + " checked");
});

test("an online share stays out of the shell cache", async (t) => {
  const { p, editor } = await phone(t);
  await p.goto("/");
  await p.waitForFunction(() => !!navigator.serviceWorker.controller);
  await p.goto("/" + share);
  await expect(editor).toHaveValue(expected);
  await p.waitForLoadState("networkidle");
  const stored = await p.evaluate(async () => {
    for (const k of await caches.keys()) {
      const requests = await (await caches.open(k)).keys();
      if (requests.some((r) => new URL(r.url).searchParams.has("shared_text")))
        return true;
    }
    return false;
  });
  assert.equal(stored, false);
});

test("storage denied after arrival leaves a readable draft and warning", async (t) => {
  const { p, editor } = await phone(t);
  await p.addInitScript(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k.startsWith("lifeos.moments.captureDraft"))
        throw new DOMException("Full", "QuotaExceededError");
      return write.call(this, k, v);
    };
  });
  await p.goto("/" + share);
  await expect(editor).toHaveValue(expected);
  await expect(
    p.getByRole("dialog", { name: "Capture a thought" }),
  ).toContainText(/copy.*before.*reload/i);
  await p.getByTestId("capture-overlay-close").click();
  await p.keyboard.press("c");
  await expect(editor).toHaveValue(expected);
  await stableForOneSecond(editor, expected);
  await expect(editor).toHaveValue(expected);
  await p.reload();
  await expect(editor).toHaveValue("");
  await p.clock.setFixedTime(new Date(Date.now() + 86400000));
  await p.reload();
  await expect(editor).toHaveValue("");
});

// Check the field on every frame so a late reset cannot pass unnoticed.
async function stableForOneSecond(editor, text) {
  await expect(editor).toHaveValue(text);
  await editor.evaluate(async (field, value) => {
    const start = performance.now();
    do {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (!field.isConnected || field.value !== value)
        throw new Error("Draft changed during the first second");
    } while (performance.now() - start < 1000);
  }, text);
}

// A day is a clock advance in the same tab on a local build.
async function throughTomorrow(p, editor, text, returnLine = "") {
  await stableForOneSecond(editor, text);
  assert.equal(await p.evaluate((k) => sessionStorage.getItem(k), key), text);
  for (const nextDay of [false, true]) {
    if (nextDay) await p.clock.setFixedTime(new Date(Date.now() + 86400000));
    await p.reload();
    await expect(editor).toHaveValue(text);
    await expect(p.getByTestId("capture-overlay-return-hook")).toHaveValue(
      returnLine,
    );
  }
}

for (const entry of ["button", "shortcut", "palette"]) {
  test(
    entry + " to Capture keeps the first letter, note and optional line",
    async (t) => {
      const { p, editor } = await phone(t);
      await p.goto("/");
      await p.waitForLoadState("networkidle");
      if (entry === "button")
        await p.getByTestId("bottom-navigator-capture").click();
      if (entry === "shortcut") await p.keyboard.press("c");
      if (entry === "palette") {
        await p.keyboard.press("Control+k");
        await p.getByTestId("command-palette-option-open-capture").click();
      }
      await p.keyboard.type("Three parts");
      await p.getByTestId("capture-overlay-return-hook").fill("Folding paper");
      await throughTomorrow(p, editor, "Three parts", "Folding paper");
    },
  );
}

test("two arrivals in the same tab, after a typed note", async (t) => {
  const { p, editor } = await phone(t);
  await p.goto("/?capture=1");
  await editor.fill("Keep my note");
  await p.evaluate(
    (parts) => {
      for (const part of parts) {
        history.pushState(
          null,
          "",
          "/?capture=1&shared_text=" + encodeURIComponent(part),
        );
        dispatchEvent(new PopStateEvent("popstate"));
      }
    },
    ["Plan", "Map"],
  );
  const text = "Keep my note\n\nPlan\n\nMap";
  await expect(editor).toHaveValue(text);
  await p.goBack();
  await expect(editor).toHaveValue(text);
  assert.doesNotMatch(p.url(), /shared_text/);
  await throughTomorrow(p, editor, text);
});

test("a day after a signed-out share, both parts remain once", async (t) => {
  const { p, editor } = await phone(t);
  await p.goto("/" + share);
  await throughTomorrow(p, editor, expected);
});

test("denied reads and writes keep text visible for copying, without a reload promise", async (t) => {
  const { p, editor } = await phone(t);
  await p.addInitScript(() => {
    Object.defineProperty(window, "sessionStorage", {
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    });
  });
  await p.goto("/" + share);
  await expect(editor).toHaveValue(expected);
  await stableForOneSecond(editor, expected);
  await expect(
    p.getByRole("dialog", { name: "Capture a thought" }),
  ).toContainText(/copy.*before.*reload/i);
  await p.reload();
  await expect(editor).toHaveValue("");
  await p.clock.setFixedTime(new Date(Date.now() + 86400000));
  await p.reload();
  await expect(editor).toHaveValue("");
});

test("shared title and link follow a partly typed draft opened by the URL", async (t) => {
  const { p, editor } = await phone(t);
  await p.goto("/?capture=1");
  await editor.fill("  Item one  ");
  await p.goto("/?capture=1&" + share.substring(1));
  await throughTomorrow(p, editor, "  Item one  \n\n" + expected);
});

test("a guest's share stays apart from another account's two fields", async (t) => {
  const { p, editor } = await phone(t);
  const owner = "11111111-1111-4111-8111-111111111111";
  await p.goto("/?capture=1");
  await editor.fill("Private note");
  await p.getByTestId("capture-overlay-return-hook").fill("Private line");
  await p.evaluate((id) => {
    const k = "lifeos.phase2.workflow";
    const state = JSON.parse(sessionStorage.getItem(k));
    if (!state) throw new Error("No tab snapshot");
    state.snapshotOwnership = {
      version: 1,
      epoch: 0,
      revision: 0,
      userId: id,
      rows: {},
    };
    sessionStorage.setItem(k, JSON.stringify(state));
  }, owner);
  await p.goto("/" + share);
  await stableForOneSecond(editor, expected);
  for (const visit of ["arrival", "reload", "tomorrow"]) {
    if (visit === "tomorrow")
      await p.clock.setFixedTime(new Date(Date.now() + 86400000));
    if (visit !== "arrival") await p.reload();
    await expect(editor).toHaveValue(expected);
    await expect(p.getByTestId("capture-overlay-return-hook")).toHaveValue("");
    const fields = await p.evaluate(
      (k) => [k, k + ".return"].map((name) => sessionStorage.getItem(name)),
      key + ".owner." + owner,
    );
    assert.deepEqual(fields, ["Private note", "Private line"]);
  }
});

test("inserted multilingual text and line breaks stay intact", async (t) => {
  const { p, editor } = await phone(t);
  await p.goto("/?capture=1");
  await expect(editor).toBeFocused();
  const text = "Label 🟢\n第二页\nhttps://example.org/?a=1&b=2";
  await p.keyboard.insertText(text);
  await throughTomorrow(p, editor, text);
});

test("submitting an offline share leaves one pending copy the following day", async (t) => {
  const { p, context, editor } = await phone(t);
  await p.goto("/");
  await p.waitForFunction(() => !!navigator.serviceWorker.controller);
  await p.waitForLoadState("networkidle");
  await context.setOffline(true);
  await p.goto("/" + share);
  await expect(editor).toHaveValue(expected);
  await editor.press("Enter");
  await p.getByTestId("capture-overlay-conclusion").click();
  await expect(editor).toBeHidden();
  for (const visit of ["submitted", "reload", "tomorrow"]) {
    if (visit === "tomorrow")
      await p.clock.setFixedTime(new Date(Date.now() + 86400000));
    if (visit !== "submitted") await p.reload();
    assert.equal(await p.evaluate((k) => sessionStorage.getItem(k), key), null);
    const readRows = () =>
      p.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const db = indexedDB.open("lifeos-capture-queue");
            db.onerror = () => reject(db.error);
            db.onsuccess = () => {
              const read = db.result
                .transaction("pending")
                .objectStore("pending")
                .getAll();
              read.onerror = () => reject(read.error);
              read.onsuccess = () => {
                db.result.close();
                resolve(read.result.map((row) => row.raw_text));
              };
            };
          }),
      );
    await expect.poll(readRows).toEqual([expected]);
  }
});

test("a warmed phone follows an offline /capture bookmark with repeated fields", async (t) => {
  const { p, context, editor } = await phone(t);
  await p.goto("/");
  await p.waitForFunction(() => !!navigator.serviceWorker.controller);
  await p.waitForLoadState("networkidle");
  await context.setOffline(true);
  await p.goto("/capture" + share);
  await expect(editor).toHaveValue(expected);
  assert.doesNotMatch(p.url(), /shared_text/);
  await throughTomorrow(p, editor, expected);
});
