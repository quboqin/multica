import { test, expect } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { runCommand, assertStageSuccess } from "../../scripts/native-desktop-diagnostic.mjs";
import { join, resolve } from "node:path";
import { seed } from "./fixtures";

test("native document edit and source guards preserve server content", async () => {
  const maestro = process.env.NATIVE_MAESTRO_BIN;
  const device = process.env.NATIVE_MOBILE_DEVICE;
  const output = process.env.NATIVE_MOBILE_OUTPUT;
  if (!maestro || !device || !output) throw new Error("Use the isolated native mobile diagnostic driver");
  const fixture = await seed();
  let controls;
  let cleaned = false;
  try {
    const args = ["--device", device, "test", "--format", "junit", "--output", join(output, "mobile.xml"), "--test-output-dir", join(output, "maestro-results")];
    if (process.env.DIAGNOSTIC_MOBILE_PLATFORM === "android" && process.env.NATIVE_ANDROID_LAUNCH_DIRECTORY)
      args.push("--debug-output", process.env.NATIVE_ANDROID_LAUNCH_DIRECTORY, "--flatten-debug-output");
    for (const [key, value] of Object.entries(fixture.variables)) args.push("-e", `${key}=${value}`);
    args.push(resolve("e2e/mobile/documents.yaml"));
    controls = await runCommand(maestro, args, {
      cwd: process.cwd(), env: process.env, log: join(output, "maestro.log"), timeoutMs: 600000, cleanupGroup: true,
    });
    expect(controls.timedOut, "Native controls exceeded their bounded deadline").toBe(false);
    expect(controls.code, "Maestro native controls; see sanitized maestro.log").toBe(0);
    assertStageSuccess("maestro", controls);
    expect(await fixture.verify()).toEqual({ ordinaryWrite: true, structuredUnchanged: true, futureUnchanged: true });
  } finally {
    try {
      await fixture.cleanup();
      cleaned = true;
    } finally {
      writeFileSync(join(output, "cleanup.json"), JSON.stringify({ cleaned, controls }));
    }
  }
});
