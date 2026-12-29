import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Run the actual supervisor with two small local servers and a test command
// that reports their assigned ports. Neither Next nor a browser is needed.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planner-e2e-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(name, contents) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  }
  write("apps/web/next-env.d.ts", "");
  write("apps/web/tsconfig.json", "{}");
  write(
    "node_modules/next/dist/bin/next.js",
    `
    require("node:fs").appendFileSync("boots", process.env.PORT + "\\n");
    const server = require("node:http").createServer((req, res) => {
      if (req.url === "/welcome" && process.env.NEXT_PUBLIC_DEMO_SEED === "false")
        require("node:fs").writeFileSync("warm-welcome", "ok");
      res.end("ok");
    });
    server.listen(Number(process.env.PORT), "127.0.0.1");
    // Bound the fixture lifetime even if the supervisor fails to stop it.
    setTimeout(() => server.close(), 15000).unref();
  `,
  );
  write(
    "node_modules/@playwright/test/cli.js",
    `
    const { PLAYWRIGHT_PORT, PLAYWRIGHT_SEEDED_PORT } = process.env;
    console.log(PLAYWRIGHT_PORT, PLAYWRIGHT_SEEDED_PORT);
    if (!require("node:fs").existsSync("warm-welcome"))
      console.error("Onboarding was cold when the tests started");
    const args = process.argv.slice(3);
    const boots = require("node:fs").readFileSync("boots", "utf8").trim().split("\\n");
    console.log("run", JSON.stringify({ args, boots: boots.length }));
    process.exitCode = args.includes("--grep-invert")
      ? Number(args.includes(process.env.FAILING_PART))
      : Number(args[0]);
  `,
  );
  write(
    "scripts/e2e-memory-log.mjs",
    fs.readFileSync(new URL("../e2e-memory-log.mjs", import.meta.url)),
  );
  return write(
    "scripts/run-playwright-e2e.mjs",
    fs.readFileSync(new URL("../run-playwright-e2e.mjs", import.meta.url)),
  );
}

async function available(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

for (const code of [0, 1]) {
  test(`releases both servers after the browser tests exit ${code}`, async (t) => {
    const run = spawnSync(process.execPath, [fixture(t), String(code)], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      encoding: "utf8",
      timeout: 20000,
    });
    assert.equal(run.status, code, run.stderr);
    const ports = run.stdout.split("\n")[0].split(" ").map(Number);
    assert.equal(new Set(ports).size, 2);
    assert.doesNotMatch(run.stderr, /Onboarding was cold/);
    assert.deepEqual(await Promise.all(ports.map(available)), [true, true]);
  });
}

for (const failing of [undefined, "--shard=1/2", "--shard=2/2"]) {
  test(`plays the whole suite in two parts on fresh servers (failing part: ${failing ?? "none"})`, async (t) => {
    const run = spawnSync(
      process.execPath,
      [fixture(t), "--grep-invert", "@signed-in"],
      {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          ...(failing ? { FAILING_PART: failing } : {}),
        },
        encoding: "utf8",
        timeout: 30000,
      },
    );
    assert.equal(run.status, failing ? 1 : 0, run.stderr);
    const parts = [...run.stdout.matchAll(/^run (.*)$/gm)].map((m) =>
      JSON.parse(m[1]),
    );
    // Both parts always run, and each one gets two servers of its own.
    assert.deepEqual(parts, [
      {
        args: [
          "--grep-invert",
          "@signed-in",
          "--shard=1/2",
          "--output=test-results/part-1",
        ],
        boots: 2,
      },
      {
        args: [
          "--grep-invert",
          "@signed-in",
          "--shard=2/2",
          "--output=test-results/part-2",
        ],
        boots: 4,
      },
    ]);
    const ports = run.stdout.split("\n")[0].split(" ").map(Number);
    assert.deepEqual(await Promise.all(ports.map(available)), [true, true]);
  });
}
