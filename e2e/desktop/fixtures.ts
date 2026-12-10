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
import type { ChildProcess } from "node:child_process";
import { createTestApi } from "../helpers";
import type { TestApiClient } from "../fixtures";
import { observeRendererContext } from "./renderer-context";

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
    const require = createRequire(resolve("apps/desktop/package.json"));
    const { createProgress } = require(resolve("e2e/desktop/progress.cjs")) as {
      createProgress(profile: string): {
        phase<T>(name: string, operation: () => Promise<T>): Promise<T>;
        process(child: ChildProcess): void;
        firstWindow(): void;
        renderer(event: string, fields?: Record<string, unknown>): void;
        close(): void;
      };
    };
    const progress = createProgress(profile);
    const phase = <T,>(name: string, operation: () => Promise<T>) =>
      progress.phase(name, () => base.step(`desktop-fixture:${name}`, operation));
    let api: TestApiClient | undefined;
    let app: ElectronApplication | undefined;
    let stopRendererObservation: (() => Promise<void>) | undefined;
    const errors: string[] = [];
    const log = createWriteStream(join(profile, "main.log"));
    try {
      api = await phase("api-fixture", () => createTestApi());
      const executablePath = await phase("binary", async () => require("electron") as string);
      app = await phase("launch", () => _electron.launch({
        executablePath,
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
      }));
      progress.process(app.process());
      app.process().stdout!.pipe(log);
      app.process().stderr!.pipe(log);
      app.context().setDefaultTimeout(20000);
      const currentApp = app;
      await phase("tracing", () => currentApp.context().tracing.start({ screenshots: true, snapshots: true }));
      const page = await phase("first-window", () => currentApp.firstWindow());
      progress.firstWindow();
      const rendererObservation = observeRendererContext(page, (event, fields) => progress.renderer(event, fields));
      stopRendererObservation = rendererObservation.stop;
      await phase("window-size", () => currentApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].setSize(1600, 1100),
      ));
      page.on("pageerror", (error) => errors.push(error.message));
      const token = api.getToken();
      progress.renderer("evaluate-called");
      rendererObservation.injectionStarted();
      const readiness = await phase("session-injection", () => page.evaluate((token) => {
        console.debug("multica-e2e:session-entered");
        const checkpoint: unknown = Reflect.get(window, "__multicaE2ESessionCheckpoint");
        try { if (typeof checkpoint === "function") checkpoint("entered"); }
        catch { /* A detached diagnostic binding must not block authenticated setup. */ }
        localStorage.setItem("multica_token", token!);
        localStorage.setItem("multica:chat:isOpen", "false");
        console.debug("multica-e2e:storage-written");
        try { if (typeof checkpoint === "function") checkpoint("written"); }
        catch { /* The original storage writes remain authoritative. */ }
        return { readyState: document.readyState, mainWorldReady: window.top === window };
      }, token));
      progress.renderer("evaluate-completed", readiness);
      await phase("reload", () => page.reload());
      await phase("first-assertion", () => expect(
        page.getByRole("button", { name: "New Issue", exact: true }).first(),
      ).toBeVisible({ timeout: 45000 }));
      const currentApi = api;
      const slug = (await phase("workspace-query", () => currentApi.getWorkspaces()))[0]!.slug;
      await phase("test", () => use({
        app: currentApp,
        page,
        api: currentApi,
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
      }));
      expect(errors).toEqual([]);
    } finally {
      try {
        if (app) {
          try {
            const closingApp = app;
            if (info.status !== info.expectedStatus)
              await phase("failure-screenshot", () => closingApp
                .firstWindow()
                .then((page) =>
                  page.screenshot({
                    path: info.outputPath("desktop-failure.png"),
                  }),
                )
                .catch(() => {}));
            await phase("trace-stop", () => closingApp
              .context()
              .tracing.stop({ path: info.outputPath("trace.zip") }));
          } finally {
            const closingApp = app;
            try { await phase("app-close", () => closingApp.close()); }
            finally { await stopRendererObservation?.(); }
          }
        }
      } finally {
        try {
          if (api) {
            const closingApi = api;
            await phase("api-cleanup", () => closingApi.cleanup());
          }
        } finally {
          log.end();
          progress.close();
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
