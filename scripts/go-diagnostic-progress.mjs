import { readFileSync, readlinkSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { execFileSync } from "node:child_process";

function stat(procRoot, pid) {
  const raw = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
  const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/);
  return { pid, parent: Number(fields[1]), cpuTicks: Number(fields[11]) + Number(fields[12]), startTicks: Number(fields[19]) };
}

function identity(procRoot, pid, modulePath) {
  const executable = basename(readlinkSync(join(procRoot, String(pid), "exe")));
  const result = { category: "other", package: "unknown" };
  if (["compile", "asm", "link", "cgo"].includes(executable)) {
    result.category = "compile";
    const args = readFileSync(join(procRoot, String(pid), "cmdline"), "utf8").split("\0");
    const at = args.indexOf("-p"), pkg = at < 0 ? undefined : args[at + 1];
    if (modulePath && (pkg === modulePath || pkg?.startsWith(`${modulePath}/`)) && /^[\w./-]+$/.test(pkg)) result.package = pkg;
  } else if (/^[\w.-]+\.test$/.test(executable)) {
    result.category = "test";
    result.testBinary = executable;
  } else if (executable === "go") {
    result.category = "go-driver";
  }
  return result;
}

// Traverse only descendants of this stage, including children created by worker
// threads. Never enumerate unrelated /proc PIDs or emit argv/environment data.
export function createProgressSampler(rootPid, { procRoot = "/proc", modulePath, ticksPerSecond } = {}) {
  if (ticksPerSecond === undefined) {
    try { ticksPerSecond = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" })); } catch { ticksPerSecond = 0; }
  }
  let rootStart;
  try { rootStart = stat(procRoot, rootPid).startTicks; } catch { /* A short stage may already have exited. */ }
  let previous = new Map();
  return (phase) => {
    const snapshot = { at: new Date().toISOString(), phase, rootPid, processes: [] };
    const current = new Map();
    let uptime;
    try { uptime = Number(readFileSync(join(procRoot, "uptime"), "utf8").split(" ")[0]); } catch { /* Report unavailable ages as null. */ }
    const seen = new Set();
    const visit = (pid, parent) => {
      if (seen.has(pid)) return;
      seen.add(pid);
      try {
        const state = stat(procRoot, pid);
        if (parent === undefined ? rootStart === undefined || state.startTicks !== rootStart : state.parent !== parent) return;
        const key = `${pid}:${state.startTicks}`;
        current.set(key, state.cpuTicks);
        let info;
        try { info = identity(procRoot, pid, modulePath); } catch { info = { category: "unknown", package: "unknown" }; }
        snapshot.processes.push({ pid, parentPid: state.parent, startTicks: state.startTicks, ...info,
          elapsedSeconds: ticksPerSecond > 0 && Number.isFinite(uptime) ? Math.max(0, uptime - state.startTicks / ticksPerSecond) : null,
          cpuTicks: state.cpuTicks,
          cpuDeltaSeconds: ticksPerSecond > 0 && previous.has(key) ? Math.max(0, state.cpuTicks - previous.get(key)) / ticksPerSecond : null });
        const taskRoot = join(procRoot, String(pid), "task");
        for (const tid of readdirSync(taskRoot)) {
          if (!/^\d+$/.test(tid)) continue;
          let children;
          try { children = readFileSync(join(taskRoot, tid, "children"), "utf8").trim(); } catch { continue; }
          for (const child of children.split(/\s+/)) if (/^\d+$/.test(child)) visit(Number(child), pid);
        }
      } catch { /* Processes can exit between observations. */ }
    };
    visit(rootPid);
    previous = current;
    return snapshot;
  };
}
