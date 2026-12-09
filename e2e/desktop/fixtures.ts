import {
  test as base,
  expect,
  _electron,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { createRequire } from "node:module";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { resolve, join } from "node:path";
import { createTestApi } from "../helpers";
import type { TestApiClient } from "../fixtures";

interface DesktopSession {
  app: ElectronApplication;
  page: Page;
  api: TestApiClient;
  slug: string;
  openDocument(id: string): Promise<void>;
}

export const test = base.extend<{ desktop: DesktopSession }>({
  desktop: async ({}, use, info) => {
    const repo = process.cwd();
    if (!existsSync(resolve("apps/desktop/out/main/index.js")))
      throw new Error(
        "Build the desktop app for the isolated API before testing",
      );
    const artifactRoot = resolve(process.env.DESKTOP_E2E_PROFILE_DIR ?? ".artifacts/desktop");
    mkdirSync(artifactRoot, { recursive: true });
    const profile = mkdtempSync(join(artifactRoot, "session-"));
    const api = await createTestApi();
    let app: ElectronApplication | undefined;
    const errors: string[] = [];
    const log = createWriteStream(join(profile, "main.log"));
    try {
      const require = createRequire(resolve("apps/desktop/package.json"));
      app = await _electron.launch({
        executablePath: require("electron"),
        args: [...(process.platform === "linux" ? ["--no-sandbox"] : []), resolve("e2e/desktop/runtime.cjs")],
        recordVideo: { dir: info.outputPath("video") },
        env: {
          ...process.env,
          DESKTOP_APP_SUFFIX: "",
          MULTICA_E2E_PROFILE: profile,
          MULTICA_E2E_REPO: repo,
          MULTICA_E2E_API:
            process.env.NEXT_PUBLIC_API_URL ||
            `http://localhost:${process.env.PORT || "8080"}`,
        },
      });
      app.process().stdout!.pipe(log);
      app.process().stderr!.pipe(log);
      app.context().setDefaultTimeout(20000);
      await app.context().tracing.start({ screenshots: true, snapshots: true });
      const page = await app.firstWindow();
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].setSize(1600, 1100),
      );
      page.on("pageerror", (error) => errors.push(error.message));
      await page.evaluate((token) => {
        localStorage.setItem("multica_token", token!);
        localStorage.setItem("multica:chat:isOpen", "false");
      }, api.getToken());
      await page.reload();
      await expect(
        page.getByRole("button", { name: "New Issue", exact: true }).first(),
      ).toBeVisible({ timeout: 45000 });
      const slug = (await api.getWorkspaces())[0]!.slug;
      await use({
        app,
        page,
        api,
        slug,
        openDocument: async (id) => {
          await app!.evaluate(
            ({ BrowserWindow }, path) =>
              BrowserWindow.getAllWindows()[0].webContents.send(
                "workspace:open-path",
                { path, navigate: true },
              ),
            `/${slug}/documents/${id}`,
          );
          await expect(
            page.locator(`[data-document-owner="${id}"]`),
          ).toBeVisible({ timeout: 20000 });
        },
      });
      expect(errors).toEqual([]);
    } finally {
      try {
        if (app) {
          try {
            if (info.status !== info.expectedStatus)
              await app
                .firstWindow()
                .then((page) =>
                  page.screenshot({
                    path: info.outputPath("desktop-failure.png"),
                  }),
                )
                .catch(() => {});
            await app
              .context()
              .tracing.stop({ path: info.outputPath("trace.zip") });
          } finally {
            await app.close();
          }
        }
      } finally {
        try {
          await api.cleanup();
        } finally {
          log.end();
          await info.attach("desktop-profile", {
            body: profile,
            contentType: "text/plain",
          });
        }
      }
    }
  },
});

export { expect };
