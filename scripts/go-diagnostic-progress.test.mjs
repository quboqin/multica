import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProgressSampler } from "./go-diagnostic-progress.mjs";

test("progress follows only owned descendants and identifies compiler packages without exposing argv", (t) => {
  const root = mkdtempSync(join(tmpdir(), "go-progress-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "uptime"), "1000 0");
  const process = (pid, parent, exe, args, children = "", cpu = 20, start = 100) => {
    const dir = join(root, String(pid)); mkdirSync(join(dir, "task", String(pid)), { recursive: true });
    const fields = Array(22).fill("0"); fields[0] = "S"; fields[1] = String(parent); fields[11] = String(cpu); fields[19] = String(start);
    writeFileSync(join(dir, "stat"), `${pid} (secret name)) ${fields.join(" ")}`);
    try { symlinkSync(exe, join(dir, "exe")); } catch { /* Updating the same observed process. */ }
    writeFileSync(join(dir, "cmdline"), args.join("\0"));
    writeFileSync(join(dir, "task", String(pid), "children"), children);
  };
  process(10, 1, "/usr/bin/timeout", ["secret"], "20 30 99");
  process(20, 10, "/go/pkg/tool/compile", ["compile", "-p", "example.test/server/internal/handler", "secret"], "", 100);
  process(30, 10, "/tmp/go-build123/b42/handler.test", ["handler.test", "-test.run=secret"], "", 50);
  process(99, 1, "/other/agent.test", ["other-job-secret"]);
  const sample = createProgressSampler(10, { procRoot: root, modulePath: "example.test/server", ticksPerSecond: 100 });
  const first = sample("started");
  assert.deepEqual(first.processes.map(p => p.pid), [10, 20, 30]);
  assert.equal(first.processes[1].category, "compile");
  assert.equal(first.processes[1].package, "example.test/server/internal/handler");
  assert.equal(first.processes[2].category, "test");
  assert.equal(first.processes[2].testBinary, "handler.test");
  assert.equal(first.processes[2].package, "unknown");
  assert.doesNotMatch(JSON.stringify(first), /secret|cmdline|argv|environment|other-job/);
  process(20, 10, "", ["compile", "-p", "unverified/package"], "", 150);
  const second = sample("during");
  assert.equal(second.processes[1].cpuDeltaSeconds, 0.5);
  assert.equal(second.processes[1].package, "unknown");
  assert.equal(second.processes[1].elapsedSeconds, 999);
  process(10, 1, "", [], "20", 20, 200);
  assert.deepEqual(sample("reused-root").processes, []);
});
