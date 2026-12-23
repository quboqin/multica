import "./e2e/env";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e/desktop",
  outputDir: process.env.DESKTOP_E2E_OUTPUT_DIR ?? ".artifacts/desktop/results",
  timeout: 180000,
  workers: 1,
  retries: 0,
  use: { actionTimeout: 20000 },
});
