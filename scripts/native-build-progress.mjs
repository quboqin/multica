import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statfsSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { basename } from 'node:path';
import { promisify } from 'node:util';
const exec = promisify(execFile);

// These are observed output milestones, not inferred task completion or CPU attribution.
export function buildMilestone(line) {
  const text = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
  const native = /^(> Task )?(:[\w:.-]+)\[(arm64-v8a|armeabi-v7a|x86_64|x86)\](?: (UP-TO-DATE|FROM-CACHE|SKIPPED|NO-SOURCE|FAILED)| .*started\.)?$/.exec(text);
  let category;
  if (/^> Task :/.test(text)) category = 'gradle-task-output';
  else if (/^Resolve mutations for .* started\./.test(text)) category = 'gradle-mutations-started';
  else if (/^:[\w:.-]+ .*started\./.test(text) || (native && text.endsWith(' started.'))) category = 'gradle-task-started';
  else if (/\b(?:CompileC|CompileSwift|SwiftCompile|Compiling)\b/.test(text)) category = 'compile-output';
  else if (/\b(?:Ld |Linking )/.test(text)) category = 'link-output';
  else if (/\b(?:Downloading|Download|Fetching)\b/.test(text)) category = 'download-output';
  else if (/\b(?:BUILD SUCCESSFUL|BUILD SUCCEEDED)\b/.test(text)) category = 'build-success';
  else if (/\b(?:BUILD FAILED|BUILD FAILURE)\b/.test(text)) category = 'build-failed';
  else if (/\b(?:Finished|Booted)\b/.test(text)) category = 'readiness-output';
  if (!category) return null;
  const result = { category, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
  if (native) {
    result.abi = native[3];
    result.task = native[2] + '[' + native[3] + ']';
    if (native[4]) result.outcome = native[4];
  }
  const task = /^> Task (:[A-Za-z0-9_:.-]+)(?: (UP-TO-DATE|FROM-CACHE|SKIPPED|NO-SOURCE|FAILED))?$/.exec(text);
  if (task) { result.task = task[1]; if (task[2]) result.outcome = task[2]; }
  return result;
}

export function ownedProcesses(output, rootPID) {
  const rows = output.trim().split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) return [];
    const name = basename(match[5]).toLowerCase();
    const category = ['java', 'gradle', 'xcodebuild', 'clang', 'clang++', 'ld', 'ruby', 'pod', 'node', 'curl', 'git', 'bash', 'sh'].includes(name) ? name : 'other';
    return [{ pid: Number(match[1]), parentPID: Number(match[2]), cpuPercent: Number(match[3]), rssBytes: Number(match[4]) * 1024, category }];
  });
  const owned = new Set([rootPID]);
  for (let changed = true; changed;) {
    changed = false;
    for (const row of rows) if (owned.has(row.parentPID) && !owned.has(row.pid)) { owned.add(row.pid); changed = true; }
  }
  return rows.filter(row => owned.has(row.pid));
}

export function observeBuild(cwd, emit) {
  let rootPID, pending = Promise.resolve();
  const buffers = { stdout: '', stderr: '' };
  const output = (data, stream) => {
    buffers[stream] += data.toString();
    const lines = buffers[stream].split(/\r?\n/);
    buffers[stream] = lines.pop().slice(-16384);
    for (const line of lines) {
      const value = buildMilestone(line);
      if (value) emit({ event: 'build-output', at: new Date().toISOString(), stream, ...value });
    }
  };
  const sample = async () => {
    if (!rootPID) return;
    try {
      const { stdout } = await exec('ps', ['-axo', 'pid=,ppid=,pcpu=,rss=,comm='], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 });
      const disk = statfsSync(cwd);
      emit({ event: 'build-resources', at: new Date().toISOString(), rootPID, processes: ownedProcesses(stdout, rootPID),
        hostFreeBytes: freemem(), hostTotalBytes: totalmem(), diskAvailableBytes: disk.bavail * disk.bsize });
    } catch { emit({ event: 'build-observation-unavailable', at: new Date().toISOString(), rootPID }); }
  };
  const queue = () => { pending = pending.then(sample); };
  const timer = setInterval(queue, 5000);
  return {
    output,
    event(value) { if (value.event === 'spawn') { rootPID = value.pid; queue(); } },
    async close() { clearInterval(timer); await pending; await sample(); },
  };
}
