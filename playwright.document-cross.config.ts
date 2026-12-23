import { defineConfig } from "@playwright/test";
import desktop from "./playwright.desktop.config";

const baseURL = process.env.PLAYWRIGHT_BASE_URL;
if (!baseURL || !/^http:\/\/(localhost|127\.0\.0\.1):\d+\/?$/.test(baseURL)) {
  throw new Error("Set PLAYWRIGHT_BASE_URL to the local document test Web origin");
}

// The ordinary desktop suite runs without a Web server.
export default defineConfig(desktop, {
  testMatch: "**/*.cross.ts",
  use: { baseURL, trace: "off", video: "off" },
});
