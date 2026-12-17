import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { loginAsDefault } from "../helpers";
import { test, expect } from "./fixtures";

test.use({ recordDesktop: false, trace: "off", video: "off", viewport: { width: 1600, height: 1050 } });

for (const client of ["web", "desktop"]) {
  for (const failure of ["503", "network"]) {
    for (const action of ["view", "move", "child", "replace", "memory"]) {
      test(`${client} identity ${failure} retires ${action}`, async ({ desktop, page: browser }, info) => {
        const native = client === "desktop";
        const page = native ? desktop.page : browser;
        const { api, slug } = desktop;
        const picker = action === "view";
        const menu = action === "move" || action === "child";
        const replace = action === "replace";
        const memory = action === "memory";
        const original = "Initial text" + (picker ? "\n\n:::multica-view pending" : "");
        if (menu) await api.createIssue("Previous page", { kind: "doc" });
        const doc = await api.createIssue("Action target", { kind: "doc", description: original });
        if (menu) await api.createIssue("Following page", { kind: "doc" });
        const source = "Collection " + randomUUID().slice(0, 8);
        const title = "Private " + randomUUID().slice(0, 8);
        let marker = "";
        if (picker) {
          const collection = await api.createCollection(source);
          const view = await api.cortexRequest("/api/issue-views", "POST", {
            name: title, collection_id: collection.id, visibility: "private", scope_type: "workspace",
            definition_version: 1, query: {}, display: {},
          });
          expect(view.status).toBe(201);
          marker = ":::multica-view " + view.body.id;
        }
        const path = "/api/documents/" + doc.id;
        const commit = path + "/content/commit";
        const read = async () => (await api.cortexRequest(path + "/content")).body;
        const draft = () => page.evaluate(id => Object.entries(localStorage)
          .filter(([key]) => key.startsWith("document-draft:1:") && key.includes(id))
          .map(([, value]) => JSON.parse(value)), doc.id);
        if (native) await desktop.openDocument(doc.id);
        else {
          expect(await loginAsDefault(page)).toBe(slug);
          await page.goto("/" + slug + "/documents/" + doc.id);
        }
        const editor = page.locator("[data-document-body] .tiptap").first();
        await expect(editor).toContainText("Initial text", { timeout: 20000 });
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        const overlay = page.getByRole(menu ? "menu" : replace ? "alertdialog" : "dialog");
        const trigger = menu ? page.locator("header").getByRole("button", { name: "More actions", exact: true }).last()
          : button(picker ? "Choose a view" : replace ? "Replace with draft" : "Export document");
        const submit = menu ? overlay.getByRole("menuitem", { name: action === "move" ? "Move up" : "Add child page" })
          : overlay.getByRole("button", { name: picker ? "Insert" : replace ? "Confirm replacement" : "Markdown ZIP", exact: true });
        const open = async () => {
          await trigger.click();
          if (picker) {
            await overlay.getByText(source, { exact: true }).click();
            await overlay.getByText(title, { exact: true }).click();
            await expect(overlay.getByTestId("insert-view-preview")).toHaveText(marker);
          }
          await expect(submit).toBeEnabled();
        };
        const folder = info.outputPath("downloads");
        let downloads = 0;
        if (memory) {
          mkdirSync(folder, { recursive: true });
          page.on("download", () => { downloads++; });
          if (native) await desktop.app.evaluate(({ BrowserWindow }, folder) => {
            BrowserWindow.getAllWindows()[0].webContents.session.on("will-download", (_, item) => {
              item.setSavePath(folder + "/file.zip");
            });
          }, folder);
          await page.context().setOffline(true);
          await page.evaluate(() => {
            const set = Storage.prototype.setItem;
            Storage.prototype.setItem = function (key, value) {
              if (key.startsWith("document-draft:1:")) throw new DOMException("Full", "QuotaExceededError");
              set.call(this, key, value);
            };
          });
          await editor.fill("Memory only 逐字");
          await expect(page.getByText("Draft is not safely saved on this device", { exact: true })).toBeVisible();
          await expect(editor).toHaveText("Memory only 逐字");
          expect(await draft()).toEqual([]);
        }
        if (replace) {
          await page.route("**" + commit, route => route.fulfill({ status: 409, json: { error: "Conflict" } }), { times: 1 });
          await editor.fill("Replace only after review");
        }
        await open();
        const saved = await draft();
        if (replace) expect(saved).toMatchObject([{ body: "Replace only after review" }]);
        let release!: () => void;
        const hold = new Promise<void>(resolve => { release = resolve; });
        let failed = 0;
        let pending = 0;
        const me = "**/api/me";
        await page.route(me, async route => {
          if (route.request().method() !== "GET") return route.continue();
          pending++;
          await hold;
          if (failure === "network") await route.abort();
          else await route.fulfill({ status: 503, json: { error: "Unavailable" } });
          failed++;
        });
        const counts = { list: 0, detail: 0, move: 0, child: 0, save: 0, exports: 0 };
        const zero = { ...counts };
        page.on("request", request => {
          const url = new URL(request.url()).pathname;
          if (url === "/api/issue-views" || url === "/api/collections") counts.list++;
          if (url.startsWith("/api/issue-views/") || url.startsWith("/api/collections/")) counts.detail++;
          if (url === path + "/move") counts.move++;
          if (url === "/api/issues" && request.method() === "POST") counts.child++;
          if (url === commit) counts.save++;
          if (url.startsWith(path + "/exports")) counts.exports++;
        });
        if (!memory) await page.context().setOffline(true);
        await page.context().setOffline(false);
        await expect.poll(() => pending).toBeGreaterThan(0);
        await expect(editor).toBeHidden();
        const exposed = await overlay.isVisible();
        const access = await api.cortexRequest(path + "/access");
        expect(access.status).toBe(200);
        expect(access.body.can_manage).toBe(true);
        if (exposed && failure === "503" && await submit.isVisible()) await submit.click();
        release();
        await expect.poll(() => failed).toBeGreaterThan(0);
        if (failure === "network" && await submit.isVisible()) await submit.click();
        const heldDraft = await draft();
        const retained = JSON.stringify(heldDraft) === JSON.stringify(saved);
        const intent = heldDraft.some(d => d.operation?.input.require_current_version || d.replacementConflict);
        const inserted = picker && heldDraft.some(d => d.body.includes(marker));
        console.log("HELD", JSON.stringify({ client, failure, action, exposed, retained, intent, inserted, counts, downloads }));
        expect(exposed).toBe(false);
        expect(intent || inserted).toBe(false);
        await expect(overlay).toHaveCount(0);
        await expect(editor).toBeHidden();
        expect(counts).toEqual(zero);
        expect(retained).toBe(true);
        await page.unroute(me);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await expect(editor).toBeVisible();
        await expect(overlay).toHaveCount(0);
        expect(counts).toMatchObject({ move: 0, child: 0, save: 0, exports: 0 });
        expect((await read()).body).toBe(original);
        if (memory) {
          await expect(editor).toHaveText("Memory only 逐字");
          expect(readdirSync(folder)).toEqual([]);
          expect(downloads).toBe(0);
        } else {
          if (replace) expect(await draft()).toEqual(saved);
          await open();
          const response = page.waitForResponse("**" + (menu ? action === "move" ? path + "/move" : "/api/issues" : commit));
          await submit.click();
          const result = await response;
          expect(result.ok()).toBe(true);
          if (replace) expect(result.request().postDataJSON().require_current_version).toBe(true);
          if (!menu) expect((await read()).body).toBe(picker ? "Initial text\n\n" + marker : saved[0].body);
          expect(counts[action === "move" ? "move" : action === "child" ? "child" : "save"]).toBe(1);
        }
        console.log("REOPEN", JSON.stringify({ client, failure, action, counts, downloads }));
      });
    }
  }
}
