import "./e2e/env";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testMatch: process.env.DIAGNOSTIC_STAGE_PHASE === "ui"
    ? ["stage/ui.spec.ts", "document-sheet-capacity.spec.ts"]
    : process.env.DIAGNOSTIC_STAGE_PHASE === "auth" ? ["stage/auth.spec.ts"] : ["stage/documents.spec.ts"],
  timeout: process.env.DIAGNOSTIC_STAGE_PHASE === "growth" ? 3800000 : 1100000,
  workers: 1,
  retries: 0,
  use: { baseURL: process.env.STAGE_FRONTEND_URL, viewport: { width: 1600, height: 1100 },
    trace: "retain-on-failure", screenshot: "only-on-failure" },
  outputDir: process.env.STAGE_BROWSER_OUTPUT || "test-results/stage",
});
