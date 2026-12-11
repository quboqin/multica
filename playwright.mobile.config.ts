import "./e2e/env";
import { defineConfig } from "@playwright/test";

// Playwright orchestrates TestApiClient and Maestro; no browser fixture is used.
export default defineConfig({
  testDir: "./e2e/mobile",
  outputDir: process.env.NATIVE_MOBILE_OUTPUT,
  timeout: 660000,
  workers: 1,
  retries: 0,
});
