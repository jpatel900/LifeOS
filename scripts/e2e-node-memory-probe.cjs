// TEMPORARY probe: what each Playwright node process believes it is using.
const fs = require("node:fs");
const mb = (n) => Math.round(n / 1048576);
setInterval(() => {
  const m = process.memoryUsage();
  const role = process.argv[1]?.includes("workerProcessEntry")
    ? "worker"
    : "runner";
  fs.appendFileSync(
    process.env.E2E_PROBE_FILE,
    `${new Date().toISOString().slice(11, 19)} ${role} ${process.pid} rss ${mb(m.rss)} heap ${mb(m.heapUsed)}/${mb(m.heapTotal)} external ${mb(m.external)} buffers ${mb(m.arrayBuffers)}\n`,
  );
}, 20000).unref();
