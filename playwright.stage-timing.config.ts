import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e/stage",
  testMatch: "page-timing.spec.ts",
  workers: 1,
  retries: 0,
  use: { browserName: "chromium", headless: true },
});
