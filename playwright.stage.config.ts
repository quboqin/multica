import "./e2e/env";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e/stage",
  timeout: process.env.DIAGNOSTIC_STAGE_PHASE === "growth" ? 3800000 : 1100000,
  workers: 1,
  retries: 0,
});
