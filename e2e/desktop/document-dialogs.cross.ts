import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { loginAsDefault } from "../helpers";
import { expect, test } from "./fixtures";

test.use({ recordDesktop: false, trace: "off", video: "off" });

function latch() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release };
}

for (const client of ["web", "desktop"]) {
  for (const failure of ["503", "network"]) {
    for (const scenario of ["export", "snapshot", "share", "sent"]) {
      test(`${client} reconnect ${failure} closes ${scenario}`, async ({ desktop, page: browser }, info) => {
        const native = client === "desktop";
        const page = native ? desktop.page : browser;
        const { api, slug } = desktop;
        const doc = await api.createIssue("Saved document", { kind: "doc", description: "Private content" });
        const path = "/api/documents/" + doc.id;
        const rights = async () => {
          const result = await api.cortexRequest(path + "/access");
          expect(result.status).toBe(200);
          expect(result.body.can_manage).toBe(true);
          return result.body.revision as number;
        };
        const initial = await rights();
        // Keep the actual PUT and isolate its late completion from the separate
        // access-change notification, which can close the form before reconnect.
        if (scenario === "sent") {
          await page.routeWebSocket(url => url.pathname === "/ws", socket => {
            socket.onMessage(() => socket.send(JSON.stringify({ type: "auth_ack" })));
          });
          if (native) await page.reload();
        }
        if (native) await desktop.openDocument(doc.id);
        else {
          expect(await loginAsDefault(page)).toBe(slug);
          await page.goto("/" + slug + "/documents/" + doc.id);
        }
        const editor = page.locator("[data-document-body]").first();
        await expect(editor).toContainText("Private content", { timeout: 20000 });
        const folder = info.outputPath("files");
        mkdirSync(folder, { recursive: true });
        let downloads = 0;
        if (native) {
          await desktop.app.evaluate(({ BrowserWindow }, folder) => {
            BrowserWindow.getAllWindows()[0].webContents.session.on("will-download", (_, item) => {
              item.setSavePath(folder + "/" + item.getFilename());
            });
          }, folder);
        } else {
          page.on("download", async download => {
            downloads++;
            await download.saveAs(folder + "/file.zip");
          });
        }
        const files = () => readdirSync(folder).length;
        const sharing = scenario === "share" || scenario === "sent";
        const open = () => page.getByRole("button", { name: sharing ? "Share" : "Export document", exact: true }).click();
        const dialog = page.getByRole("dialog");
        const action = dialog.getByRole("button", { name: sharing ? "Save sharing" : "Markdown ZIP" });
        await open();
        await expect(action).toBeEnabled();
        const counts = { content: 0, exports: 0, writes: 0 };
        page.on("request", request => {
          const url = new URL(request.url()).pathname;
          if (url === path + "/content") counts.content++;
          if (url.startsWith(path + "/exports")) counts.exports++;
          if (url === path + "/access" && request.method() === "PUT") counts.writes++;
        });
        const me = latch();
        const delayed = latch();
        const responseReady = latch();
        const delivered = latch();
        let queries = 0;
        let failed = 0;
        const checking = "**/api/me";
        await page.route(checking, async route => {
          if (route.request().method() !== "GET") return route.continue();
          queries++;
          await me.held;
          if (failure === "network") await route.abort();
          else await route.fulfill({ status: 503, json: { error: "Unavailable" } });
          failed++;
        });
        const sent = scenario === "sent";
        const inFlight = sent || scenario === "snapshot";
        if (inFlight) {
          let snapshots = 0;
          await page.route(url => url.pathname === path + (sent ? "/access" : "/exports/snapshot"), async route => {
            if (sent ? route.request().method() !== "PUT" : ++snapshots !== 2) return route.continue();
            const response = await route.fetch();
            expect(response.status()).toBe(200);
            responseReady.release();
            await delayed.held;
            await route.fulfill({ response });
            delivered.release();
          });
          await action.click();
          await responseReady.held;
        }
        const before = { ...counts };
        expect(before.writes).toBe(sent ? 1 : 0);
        if (scenario === "snapshot") expect(before.exports).toBe(2);
        await page.context().setOffline(true);
        await page.context().setOffline(false);
        await expect.poll(() => queries).toBeGreaterThan(0);
        await expect(editor).toBeHidden();
        const exposed = await dialog.isVisible();
        if (!inFlight && exposed && failure === "503") await action.click();
        me.release();
        await expect.poll(() => failed).toBeGreaterThan(0);
        if (!inFlight && failure === "network" && await action.isVisible()) await action.click();
        if (inFlight && (failure === "503" || sent)) {
          delayed.release();
          await delivered.held;
        }
        if (sent) await expect.poll(rights).toBe(initial + 1);
        console.log("PORTAL", JSON.stringify({ client, scenario, failure, exposed, before, blocked: counts, files: files(), downloads, revisionDelta: await rights() - initial }));
        expect(exposed).toBe(false);
        await expect(dialog).toHaveCount(0);
        await expect(editor).toBeHidden();
        expect(counts).toEqual(before);
        expect(files()).toBe(0);
        expect(downloads).toBe(0);
        expect(await rights()).toBe(initial + Number(sent));

        await page.unroute(checking);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await expect(editor).toBeVisible();
        delayed.release();
        if (inFlight) await delivered.held;
        await expect(dialog).toHaveCount(0);
        await open();
        await expect(action).toBeEnabled();
        expect(files()).toBe(0);
        expect(counts.writes).toBe(before.writes);
        expect(counts.exports).toBe(before.exports);
        await action.click();
        if (sharing) {
          await expect.poll(rights).toBe(initial + Number(sent) + 1);
          expect(counts.writes).toBe(before.writes + 1);
        } else {
          await expect.poll(() => readdirSync(folder).filter(name => name.endsWith(".zip")).length).toBe(1);
          expect(files()).toBe(1);
          await expect.poll(() => readFileSync(folder + "/" + readdirSync(folder)[0]).subarray(0, 2).toString()).toBe("PK");
          expect(counts.exports).toBe(before.exports + 2);
          if (!native) expect(downloads).toBe(1);
        }
        console.log("EXPLICIT", JSON.stringify({ client, scenario, failure, counts, files: files(), revisionDelta: await rights() - initial }));
      });
    }
  }
}
