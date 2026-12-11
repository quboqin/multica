import { defineConfig } from "@playwright/test";
import "./e2e/env";

export default defineConfig({
  testDir: "./e2e/renderers",
  timeout: 60000,
  workers: 1,
  retries: 0,
});
