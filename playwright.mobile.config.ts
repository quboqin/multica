import "./e2e/env";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

// Playwright orchestrates TestApiClient and Maestro; no browser fixture is used.
export default defineConfig({
  testDir: "./e2e/mobile",
  // Playwright clears this directory on startup. Keep Maestro and cleanup receipts outside it.
  outputDir: process.env.NATIVE_MOBILE_OUTPUT && join(process.env.NATIVE_MOBILE_OUTPUT, "playwright"),
  timeout: 660000,
  workers: 1,
  retries: 0,
});
