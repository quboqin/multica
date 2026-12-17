// Installed in the trusted image. Only the guest supervisor creates a fresh
// private directory and drops privileges to the disposable test account.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { commands, digest, exact, hex, limits, requireValid, sha } from "./policy.mjs";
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
