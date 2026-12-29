import fs from "node:fs";

// GitHub stops a runner that is out of memory with only "received a shutdown
// signal", which says nothing about the cause. These lines are the evidence:
// whether a dev server, the browser or something else was growing.
const pageSize = 4096;
const mb = (bytes) => Math.round(bytes / 1024 / 1024);

function readProcesses() {
  const processes = [];
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const nameEnd = stat.lastIndexOf(")");
      const fields = stat.slice(nameEnd + 2).split(" ");
      processes.push({
        name: stat.slice(stat.indexOf("(") + 1, nameEnd),
        group: Number(fields[2]),
        rss: Number(fields[21]) * pageSize,
      });
    } catch {
      // The process ended while we were reading it.
    }
  }
  return processes;
}

function sample(servers) {
  const available = /MemAvailable:\s+(\d+)/.exec(
    fs.readFileSync("/proc/meminfo", "utf8"),
  );
  const disk = fs.statfsSync(".");
  const processes = readProcesses();
  const total = (matches) =>
    mb(processes.filter(matches).reduce((sum, { rss }) => sum + rss, 0));
  return [
    `available ${Math.round(Number(available?.[1] ?? 0) / 1024)}`,
    // Each server leads its own process group (`detached` in startServer).
    ...servers.map(
      ({ source, serverProcess }) =>
        `${source} ${total(({ group }) => group === serverProcess.pid)}`,
    ),
    `browser ${total(({ name }) => name.includes("edge"))}`,
    `disk ${mb(disk.bavail * disk.bsize)}`,
  ].join(", ");
}

/** Logs memory use in MB until the process exits. Linux (CI) only. */
export function logMemory(servers, intervalMs = 20_000) {
  if (process.platform !== "linux") return;
  setInterval(() => {
    try {
      console.log(`[e2e-memory] MB: ${sample(servers)}`);
    } catch (error) {
      console.warn("[e2e-memory] could not read memory:", error);
    }
  }, intervalMs).unref();
}
