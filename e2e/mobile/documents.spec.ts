import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { join, resolve } from "node:path";
import { seed } from "./fixtures";

test("native document edit and source guards preserve server content", async () => {
  const maestro = process.env.NATIVE_MAESTRO_BIN;
  const device = process.env.NATIVE_MOBILE_DEVICE;
  const output = process.env.NATIVE_MOBILE_OUTPUT;
  if (!maestro || !device || !output) throw new Error("Use the isolated native mobile diagnostic driver");
  const fixture = await seed();
  try {
    const args = ["--device", device, "test", "--format", "junit", "--output", join(output, "mobile.xml"), "--test-output-dir", join(output, "maestro-results")];
    for (const [key, value] of Object.entries(fixture.variables)) args.push("-e", `${key}=${value}`);
    args.push(resolve("e2e/mobile/documents.yaml"));
    const log = createWriteStream(join(output, "maestro.log"));
    const child = spawn(maestro, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    const stopGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    };
    let expired = false;
    let force: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      expired = true;
      stopGroup("SIGTERM");
      force = setTimeout(() => stopGroup("SIGKILL"), 3000);
    }, 600000);
    try {
      const code = await new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve(code ?? 1));
      });
      expect(expired, "Native controls exceeded their bounded deadline").toBe(false);
      expect(code, "Maestro native controls; see sanitized maestro.log").toBe(0);
      expect(await fixture.verify()).toEqual({ ordinaryWrite: true, structuredUnchanged: true, futureUnchanged: true });
    } finally {
      clearTimeout(timer);
      if (force) clearTimeout(force);
      stopGroup("SIGKILL");
      log.end();
    }
  } finally { await fixture.cleanup(); }
});
