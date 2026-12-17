// Installed in the trusted image. Only the guest supervisor creates a fresh
// private directory and drops privileges to the disposable test account.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { commands, digest, exact, hex, limits, requireValid, sha } from "./policy.mjs";
import { sampleLimit } from "./manager.mjs";
import { safePath } from "./objects.mjs";

/** @import { Source } from "./contracts.js" */

/** @param {string} root @param {Source} source */
export function unpack(root, { tree, files, batch, input_digest }) {
  requireValid(Array.isArray(files) && files.length > 0 && files.length <= 50000 &&
    Buffer.isBuffer(batch) && batch.length <= 256 * 1024 ** 2 &&
    input_digest === digest([sha(tree), files, digest(batch)]), "INPUT");
  mkdirSync(root, { mode: 0o700 });
  let offset = 0;
  for (const file of files) {
    exact(file, "mode hash size path");
    const { mode, hash, size, path } = file;
    requireValid(["100644", "100755"].includes(mode) && Number.isSafeInteger(size) && size >= 0, "MODE");
    const header = sha(hash) + " blob " + size + "\n";
    const start = offset + header.length;
    const data = batch.subarray(start, start + size);
    requireValid(batch.toString("ascii", offset, start) === header && data.length === size &&
      createHash("sha1").update("blob " + size + "\0").update(data).digest("hex") === hash, "BLOB");
    offset = start + size;
    requireValid(batch[offset++] === 10);
    const dest = join(root, safePath(path));
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, data, { flag: "wx", mode: mode === "100755" ? 0o700 : 0o600 });
  }
  requireValid(offset === batch.length);
}

// No candidate-controlled environment, callbacks, shell command or cwd.
// The hypervisor adapter retains ownership of process groups and cleanup.
/** @param {{task_id:string,command_id:string}} input */
export function invocation(input) {
  exact(input, "task_id command_id");
  requireValid(hex(input.task_id) && ["install-v1", "processtree-v1"].includes(input.command_id), "COMMAND");
  const { cwd, argv } = commands[input.command_id === "install-v1" ? "install" : "processtree"];
  return {
    cwd, argv: [...argv], timeout_ms: limits.run,
    env: {
      PATH: "/usr/local/go/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/private/job/home", TMPDIR: "/private/job/tmp",
      GOENV: "off", GOWORK: "off", GOTOOLCHAIN: "local", GOPROXY: "off", GOSUMDB: "off",
      GOCACHE: "/private/job/cache", GOPATH: "/private/job/go", GIT_CONFIG_NOSYSTEM: "1",
    },
  };
}

// The image supervisor supplies the protected process observer. Only that
// observer can wait for the child, count cases and attest to a clean exit.
/** @param {{task_id:string, command_id:string}} input
 * @param {(file:string, args:string[], options:import("node:child_process").SpawnOptions) => unknown} observe */
export function launch(input, observe) {
  const { cwd, argv: [file, ...args], env, timeout_ms } = invocation(input);
  return observe(file, args, {
    cwd: join("/private/job/source", cwd), env, shell: false, detached: true,
    stdio: ["ignore", "pipe", "pipe"], timeout: timeout_ms, killSignal: "SIGKILL",
  });
}

// This entry point belongs only in the approved disposable guest image.
// A privileged observer collects protected probes independently of stdio.
export async function supervise(input, source, { uid, gid, monitor, events }) {
  requireValid(process.platform === "darwin" && process.arch === "arm64" && process.getuid?.() === 0 &&
    typeof process.setgroups === "function" && Number.isSafeInteger(uid) && uid > 0 &&
    Number.isSafeInteger(gid) && gid > 0, "GUEST");
  const { chownSync, chmodSync, readdirSync } = await import("node:fs");
  const { spawn } = await import("node:child_process");
  const { constants } = await import("node:os");
  process.setgroups([]);
  requireValid(process.getgroups?.().every((group) => group === 0), "GROUPS");
  const root = "/private/job";
  mkdirSync(root, { mode: 0o700 });
  const repo = join(root, "source");
  unpack(repo, source);
  function seal(dir) {
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, file.name);
      if (file.isDirectory()) seal(path);
      else {
        const { mode } = sourceModes.get(path);
        chmodSync(path, mode === "100755" ? 0o555 : 0o444);
      }
    }
    chmodSync(dir, 0o555);
  }
  const sourceModes = new Map(source.files.map((file) => [join(repo, file.path), file]));
  seal(repo);
  for (const sub of ["home", "tmp", "cache", "go"]) {
    const path = join(root, sub);
    mkdirSync(path, { mode: 0o700 });
    chownSync(path, uid, gid);
  }
  chmodSync(root, 0o555);
  // Probe the fixed binaries as the disposable user, outside the source
  // tree. The approved image owns the binary paths and all their ancestors.
  const tools = { cwd: root, env: invocation(input).env, uid, gid, timeout: 5000,
    maxBuffer: 1024, stdio: /** @type {const} */ ("pipe") };
  const go = execFileSync("/usr/local/go/bin/go", ["version"], tools).toString().trim();
  const bash = execFileSync("/bin/bash", ["--noprofile", "--norc", "-c",
    'printf "%s.%s.%s" "${BASH_VERSINFO[0]}" "${BASH_VERSINFO[1]}" "${BASH_VERSINFO[2]}"'], tools).toString();
  requireValid(go === "go version go1.27.4 darwin/arm64" && /^\d+\.\d+\.\d+$/.test(bash), "TOOLS");
  const probe = await monitor.arm(input, source.input_digest, uid, { go, bash });
  requireValid(probe.isolated === true && probe.read_only === true && probe.credentials_absent === true, "MONITOR");
  return launch(input, async (file, argv, options) => {
    const started = Date.now();
    const child = spawn(file === "go" ? "/usr/local/go/bin/go" : "/bin/bash", argv, { ...options, uid, gid, stdio: "ignore", timeout: undefined });
    const sample = await observeChild(child, input, source.input_digest, probe, events, started, constants.signals);
    if (sample.evidence_digest) events.finished({ task_id: input.task_id, input_digest: source.input_digest }, sample);
    return sample;
  });
}

// Only the protected channel sees process lifecycle events. The manager
// supplies the binding out of band. The test account never sees the channel.
export async function observeChild(child, input, inputDigest, probe, events, started, signals) {
  let timed_out = false;
  const timer = setTimeout(() => {
    timed_out = true;
    child.kill("SIGKILL");
  }, limits.run);
  const linked = { task_id: input.task_id, input_digest: inputDigest };
  try {
    const waited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => {
        try { events.started(linked, child.pid); }
        catch (error) { child.kill("SIGKILL"); reject(error); }
      });
      child.once("exit", (code, signal) => resolve({ code, signal, observed: performance.now(), end: Date.now() }));
    });
    const { code, signal, observed, end } = await waited;
    const exit = {
      state: "finished", started_at: new Date(started).toISOString(), finished_at: new Date(end).toISOString(),
      observation: { execution: "started", exit_code: code, signal: signal ? signals[signal] : null },
      timed_out,
    };
    clearTimeout(timer);
    events.exited(linked, exit, observed);
    const remaining = () => sampleLimit - Math.max(performance.now() - observed, Date.now() - end);
    let deadline;
    try {
      const left = remaining();
      requireValid(left > 0, "PROBE_TIMEOUT");
      const timeout = new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error("PROBE_TIMEOUT")), Math.ceil(left));
      });
      const samples = await Promise.race([probe.collectAndStopGroup(child.pid), timeout]);
      requireValid(remaining() >= 0 && samples.group_stopped === true && samples.task_id === input.task_id &&
        samples.input_digest === inputDigest && hex(samples.evidence_digest), "PROBE");
      return { ...exit, cases: samples.cases, evidence_digest: samples.evidence_digest };
    } catch {
      // A failed probe never supplies passing counts. Preserve wait(2).
      return { ...exit, cases: {}, evidence_digest: undefined };
    } finally { clearTimeout(deadline); }
  } finally { clearTimeout(timer); }
}
