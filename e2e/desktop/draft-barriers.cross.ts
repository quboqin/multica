import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { TestApiClient } from "../fixtures";
import { expect, test } from "./fixtures";

test.use({ recordDesktop: false, trace: "off", video: "off", viewport: { width: 1600, height: 1050 } });

const field = (p: Page) => p.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
const records = (p: Page, id: string) => p.evaluate(id => Object.entries(localStorage)
  .filter(([key]) => key.startsWith("document-draft:1:") && key.includes(id))
  .map(([key, raw]) => ({ key, ...JSON.parse(raw) })), id);
const button = (p: Page, name: string) => p.getByRole("button", { name, exact: true });
const recover = (p: Page) => p.getByRole("button", { name: /^Recover local drafts / }).first();
for (const client of ["web", "desktop"]) {
  const delayed = ["late save", "late copy", "restored save", "restored copy"];
  const destinations = client === "desktop" ? ["sidebar", "issues", "background", "close"] : ["sidebar", "issues"];
  for (const scenario of ["save", "copy", "delete", "replace", "identity-503", "identity-network", ...delayed.map(name => "refresh " + name), ...destinations.flatMap(to => delayed.map(name => to + " " + name))]) {
    test(client + " draft barrier: " + scenario, async ({ page: browser, desktop }, info) => {
      const native = client === "desktop";
      const page = native ? desktop.page : browser;
      const { api: owner, slug } = desktop;
      const actor = native ? new TestApiClient() : new TestApiClient(page.request);
      const { user } = await actor.login("barrier-" + randomUUID() + "@e2e.test", "Editor");
      const doc = await owner.createIssue("Private ledger", { kind: "doc", description: "Original text" });
      const other = await owner.createIssue("Second ledger", { kind: "doc", description: "Another page" });
      await owner.addTestWorkspaceMember(doc.workspace_id, user.id);
      actor.setWorkspaceId(doc.workspace_id);
      actor.setWorkspaceSlug(slug);
      await actor.markUserOnboarded();
      const path = "/api/documents/" + doc.id;
      const commit = path + "/content/commit";
      const copy = path + "/copies";
      const analysis = path + "/analyze/plantuml";
      const url = "/" + slug + "/documents/" + doc.id;
      let revision = 1;
      const share = async (grant: boolean) => {
        const result = await owner.cortexRequest(path + "/access", "PUT", {
          expected_revision: revision, scope: "private", scope_role: "view",
          collaborators: grant ? [{ user_id: user.id, role: "edit" }] : [],
        });
        expect(result.status).toBe(200);
        revision = result.body.revision;
      };
      await share(true);
      expect((await owner.cortexRequest("/api/documents/" + other.id + "/access", "PUT", {
        expected_revision: 1, scope: "private", scope_role: "view", collaborators: [{ user_id: user.id, role: "edit" }],
      })).status).toBe(200);
      // Control delivery on the wire, keeping auth, the WS dispatcher, query resets
      // and the actual access API. An isolated DOM event would skip cache eviction.
      let send: (() => void) | undefined;
      await page.routeWebSocket(url => url.pathname === "/ws", socket => {
        socket.onMessage(() => socket.send(JSON.stringify({ type: "auth_ack" })));
        send = () => socket.send(JSON.stringify({
          type: "document:access_changed", payload: { document_id: doc.id },
        }));
      });
      const notify = async () => {
        await page.evaluate(() => {
          document.documentElement.removeAttribute("data-test-received");
          window.addEventListener("multica:document-access", () =>
            document.documentElement.setAttribute("data-test-received", "yes"), { once: true });
        });
        expect(send).toBeDefined();
        send!();
        await expect(page.locator("html")).toHaveAttribute("data-test-received", "yes");
      };
      if (native) {
        await page.evaluate(token => localStorage.setItem("multica_token", token!), actor.getToken());
        await page.reload();
        await expect(button(page, "New Issue").first()).toBeVisible();
        await desktop.openDocument(doc.id);
      } else await page.goto(url);
      await expect(field(page)).toHaveText("Original text", { timeout: 20000 });
      const copying = scenario.endsWith("copy");
      const endpoint = copying ? copy : commit;
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      const writes: string[] = [];
      const inputs: string[] = [];
      page.on("request", r => {
        if ([commit, copy].includes(new URL(r.url()).pathname) && r.method() === "POST") {
          writes.push(r.postDataJSON().mutation_id);
          inputs.push(r.postData()!);
        }
      });
      const observe = () => page.evaluateHandle(({ id, ws }) => {
        type Cache = { getQueryData: (k: string[]) => { version: number } | undefined;
          refetchQueries: (filter: { queryKey: string[] }) => Promise<void> };
        type Fiber = { return?: Fiber; memoizedProps?: { value?: Cache } };
        const el = document.querySelector("[data-document-body]")!;
        const key = Object.keys(el).find(k => k.startsWith("__reactFiber"))!;
        for (let f = Reflect.get(el, key) as Fiber | undefined; f; f = f.return) {
          const q = f.memoizedProps?.value;
          if (q?.getQueryData) return {
            version: () => q.getQueryData(["documents", ws, "content", id])?.version,
            refresh: () => q.refetchQueries({ queryKey: ["documents", ws, "access", id] }),
          };
        }
        throw new Error("No query client");
      }, { id: doc.id, ws: doc.workspace_id });
      if (scenario.startsWith("identity")) {
        const cache = await observe();
        const memory = scenario.endsWith("network");
        await page.context().setOffline(true);
        await field(page).fill("On disk");
        await expect.poll(() => records(page, doc.id)).toMatchObject([{ body: "On disk" }]);
        const saved = await records(page, doc.id);
        if (memory) {
          await page.evaluate(() => {
            const write = Storage.prototype.setItem;
            Storage.prototype.setItem = function (key, value) {
              if (key.startsWith("document-draft:1:")) throw new DOMException("Full", "QuotaExceededError");
              write.call(this, key, value);
            };
          });
          await field(page).fill("Memory only");
          await expect(page.getByText("Draft is not safely saved on this device", { exact: true })).toBeVisible();
        }
        let failures = 0;
        const route = "**/api/me";
        await page.route(route, async r => {
          if (r.request().method() !== "GET") return r.continue();
          failures++;
          if (memory) await r.abort();
          else await r.fulfill({ status: 503, json: { error: "Unavailable" } });
        });
        const rights = page.waitForResponse("**" + path + "/access");
        await page.context().setOffline(false);
        await expect.poll(() => failures).toBeGreaterThan(0);
        await cache.evaluate(q => q.refresh());
        expect((await rights).status()).toBe(200);
        const download = button(page, "Download source").first();
        const files: string[] = [];
        page.on("download", file => files.push(file.suggestedFilename()));
        const directory = info.outputPath("blocked");
        mkdirSync(directory, { recursive: true });
        if (native) {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: directory, eventsEnabled: true });
          cdp.on("Page.downloadWillBegin", e => files.push(e.suggestedFilename));
        }
        if (await download.isVisible()) await download.click();
        await expect.soft(field(page)).not.toBeVisible({ timeout: 1500 });
        const hidden = !await field(page).isVisible();
        const retained = JSON.stringify(await records(page, doc.id)) === JSON.stringify(saved);
        console.log("GATE", JSON.stringify({ client, scenario, hidden, retained, failures, access: 200, writes: writes.length, downloads: files.length, files: readdirSync(directory).length }));
        expect(files).toEqual([]);
        expect(readdirSync(directory)).toEqual([]);
        expect(writes).toEqual([]);
        expect(retained).toBe(true);
        await page.unroute(route);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await expect(field(page)).toHaveText(memory ? "Memory only" : "On disk");
        return;
      }
      if (copying || scenario === "replace") {
        await page.route("**" + commit, route => route.fulfill({ status: 409, json: { error: "Conflict" } }), { times: 1 });
      }
      if (scenario.includes(" ")) {
        let copyId: string | undefined;
        let done!: () => void;
        const success = new Promise<void>(resolve => { done = resolve; });
        await page.route("**" + endpoint, async route => {
          const result = await route.fetch();
          expect(result.ok()).toBe(true);
          if (copying) copyId = (await result.json()).id;
          done();
          await hold;
          await route.fulfill({ response: result });
        }, { times: 1 });
        const ack = page.waitForResponse("**" + endpoint);
        await field(page).fill("Retained text");
        if (copying) await button(page, "Save private copy").click();
        await success;
        const saved = await records(page, doc.id);
        expect(saved).toMatchObject([{ body: "Retained text" }]);
        const version = (await owner.cortexRequest(path + "/content")).body.version;
        const select = (id: string) => page.locator('a[data-document-link="' + id + '"]').first().click();
        if (scenario.startsWith("refresh")) {
          const restored = scenario.includes("restored");
          const before = page.url();
          const cache = await observe();
          const initialVersion = await cache.evaluate(q => q.version());
          expect(initialVersion).toBeDefined();
          let resume!: () => void;
          const pending = new Promise<void>(resolve => { resume = resolve; });
          await page.route("**/api/me", async r => { await pending; await r.continue(); });
          const denied = page.waitForResponse("**" + path + "/access");
          try {
            await share(false);
            await cache.evaluate(q => q.refresh());
            expect([403, 404]).toContain((await denied).status());
            await expect(field(page)).toHaveCount(0);
            if (restored) await share(true);
            release();
            const response = await ack;
            expect(response.ok()).toBe(true);
            await response.finished();
            await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
            const cached = await cache.evaluate(q => q.version());
            const retained = JSON.stringify(await records(page, doc.id)) === JSON.stringify(saved);
            const hidden = !await field(page).isVisible();
            const download = await button(page, "Download source").isVisible();
            console.log("GATE", JSON.stringify({ client, scenario, denied: (await denied).status(), success: response.status(), initialVersion, cached, retained, hidden, download, sameRoute: page.url() === before, version }));
            expect.soft(cached === undefined || cached === initialVersion).toBe(true);
            expect.soft(page.url()).toBe(before);
            expect.soft(hidden).toBe(true);
            expect.soft(download).toBe(false);
            expect(retained).toBe(true);
            if (!restored) await share(true);
          } finally { release(); resume(); }
          await notify();
          await expect(recover(page)).toBeVisible();
          const replay = page.waitForResponse("**" + endpoint);
          await recover(page).click();
          if (copying) await button(page, "Retry private copy").click();
          else await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          const reconciled = await replay;
          expect(reconciled.ok()).toBe(true);
          if (copying) {
            expect(copyId).toBeTruthy();
            expect((await reconciled.json()).id).toBe(copyId);
          }
          expect(inputs.at(-1)).toBe(inputs.at(-2));
          expect(writes.at(-1)).toBe(writes.at(-2));
          expect(writes).toHaveLength(copying ? 3 : 2);
          expect((await owner.cortexRequest(path + "/content")).body.version).toBe(version);
          console.log("REPLAY", JSON.stringify({ client, scenario, identical: true, version, copyMatched: copying, status: reconciled.status() }));
          return;
        }
        const sidebar = scenario.startsWith("sidebar");
        const background = scenario.startsWith("background");
        const restored = scenario.includes("restored");
        const tab = page.locator('[data-tab-frame][data-active="true"]');
        const initial = native ? await tab.getAttribute("data-tab-id") : null;
        let resume!: () => void;
        const pending = new Promise<void>(resolve => { resume = resolve; });
        try {
          if (sidebar) {
            await select(other.id);
            await expect(field(page)).toHaveText("Another page");
            const rights = "**/api/documents/" + other.id + "/access";
            await page.route(rights, async route => { await pending; await route.continue(); });
            const refreshing = page.waitForRequest(rights);
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
            await refreshing;
            await field(page).fill("Unfinished B");
          } else if (scenario.startsWith("close")) {
            await tab.locator("button").click({ button: "middle" });
            await expect(page.locator('[data-tab-id="' + initial + '"]')).toHaveCount(0);
          } else {
            if (background) {
              await page.getByRole("button", { name: /^New tab$/i }).click();
            } else {
              await page.locator('a[href$="/' + slug + '/issues"]:visible').first().click();
            }
            if (native) {
              if (background) await expect(tab).not.toHaveAttribute("data-tab-id", initial!);
              else await expect(tab).toHaveAttribute("data-tab-id", initial!);
            }
            await expect(page.locator("[data-document-body]:visible")).toHaveCount(0);
          }
          await share(false);
          await notify();
          if (restored) {
            await share(true);
            await notify();
          }
          if (sidebar) await page.context().setOffline(true);
        } finally { release(); resume(); }
        expect((await ack).ok()).toBe(true);
        if (sidebar) {
          await expect(field(page)).toHaveText("Unfinished B");
          await field(page).press("End");
          await page.keyboard.insertText(" offline");
          await expect.poll(() => records(page, other.id)).toMatchObject([{ body: "Unfinished B offline" }]);
          await expect(field(page)).toHaveText("Unfinished B offline");
        } else {
          await expect(page.locator("[data-document-body]:visible")).toHaveCount(0);
        }
        expect(await records(page, doc.id)).toEqual(saved);
        if (!restored) await share(true);
        await page.context().setOffline(false);
        if (sidebar) await select(doc.id);
        else if (native) await desktop.openDocument(doc.id);
        else await page.goto(url);
        const replay = page.waitForResponse("**" + endpoint);
        await recover(page).click();
        if (copying) await button(page, "Retry private copy").click();
        else await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        const reconciled = await replay;
        expect(reconciled.ok()).toBe(true);
        if (copying) {
          expect(copyId).toBeTruthy();
          expect((await reconciled.json()).id).toBe(copyId);
        }
        expect(inputs.at(-1)).toBe(inputs.at(-2));
        expect(writes).toHaveLength(copying ? 3 : 2);
        expect(writes.at(-1)).toBe(writes.at(-2));
        expect((await owner.cortexRequest(path + "/content")).body.version).toBe(version);
        return;
      }

      const insert = () => button(page, "Insert PlantUML").click();
      if (copying || scenario === "replace") {
        await insert();
        await expect(button(page, "Save private copy")).toBeVisible();
        writes.length = 0;
      }
      if (scenario === "replace") {
        const confirm = async (p: Page) => {
          await button(p, "Replace with draft").click();
          await button(p, "Confirm replacement").click();
        };
        await page.route("**" + analysis, route => route.fulfill({ status: 503, json: { error: "busy" } }), { times: 1 });
        const refused = page.waitForResponse("**" + analysis);
        await confirm(page);
        expect((await refused).status()).toBe(503);
        await expect(page.getByRole("alertdialog").getByRole("alert")).toBeVisible();
        expect(writes).toEqual([]);
        const saved = await records(page, doc.id);
        expect(saved[0].body).toContain("plantuml");
        expect((await owner.cortexRequest("/api/issues/" + doc.id, "PUT", {
          title: "Changed title", expected_document_revision: saved[0].base.documentRevision,
        })).status).toBe(200);
        if (native) {
          await page.keyboard.press("Escape");
          await expect(page.getByRole("alertdialog")).toHaveCount(0);
          await page.locator('[data-tab-frame][data-active="true"] button').click({ button: "middle" });
          await expect(page.locator("[data-document-body]")).toHaveCount(0);
          await desktop.openDocument(doc.id);
        } else {
          // A reload destroys the page session and its in-memory controller.
          await page.reload();
        }
        await recover(page).click();
        await page.evaluate(() => {
          for (const event of ["focus", "online", "online"]) window.dispatchEvent(new Event(event));
        });
        const compare = button(page, "Compare latest version");
        await expect.soft(compare).toBeVisible({ timeout: 2500 });
        expect(writes).toEqual([]);
        const refresh = page.waitForResponse("**" + path + "/content");
        await compare.click();
        expect((await refresh).status()).toBe(200);
        expect(writes).toEqual([]);
        expect((await records(page, doc.id)).find(d => d.key === saved[0].key)).toEqual(saved[0]);
        // Let the ordinary preview release the private renderer before testing
        // the single explicit confirmation. The earlier 503 remains mandatory.
        await expect(page.getByRole("img", { name: "PlantUML", exact: true }).first()).toBeVisible();
        const written = page.waitForResponse("**" + commit);
        await confirm(page);
        const response = await written;
        expect(response.status()).toBe(200);
        expect(response.request().postDataJSON()).toMatchObject({ body: saved[0].body, require_current_version: true, base_version: 2 });
        expect(writes).toHaveLength(1);
        return;
      }

      const directory = info.outputPath("local-files");
      mkdirSync(directory, { recursive: true });
      const files: string[] = [];
      page.on("download", file => files.push(file.suggestedFilename()));
      if (native) {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: directory, eventsEnabled: true });
        cdp.on("Page.downloadWillBegin", event => files.push(event.suggestedFilename));
      }
      const saveFile = async () => {
        const file = native ? undefined : page.waitForEvent("download");
        await download.click();
        if (file) await (await file).saveAs(directory + "/document.source.md");
        await expect.poll(() => readdirSync(directory)).toContain("document.source.md");
        expect(readFileSync(directory + "/document.source.md")).toEqual(Buffer.from(saved[0].body));
      };
      let revoked = false;
      await page.route("**" + path + "/access", async route => {
        if (revoked) await hold;
        await route.continue();
      });
      await page.route("**" + analysis, async route => {
        if (scenario === "delete") expect((await owner.cortexRequest("/api/issues/" + doc.id, "DELETE")).status).toBe(204);
        else await share(false);
        revoked = true;
        await route.continue();
      }, { times: 1 });
      const rejection = page.waitForResponse("**" + analysis);
      if (copying) await button(page, "Save private copy").click();
      else await insert();
      expect((await rejection).status()).toBe(404);
      const saved = await records(page, doc.id);
      expect(saved[0].body).toContain("plantuml");
      const download = button(page, "Download source").first();
      try {
        await expect.soft(page.locator("[data-document-body]")).toHaveCount(0, { timeout: 1500 });
        if (await download.isVisible()) {
          await saveFile();
        }
        expect.soft(files).toEqual([]);
        expect.soft(readdirSync(directory)).toEqual([]);
        expect.soft(await page.locator("body").innerText()).not.toMatch(/Private ledger|Original text/);
        await expect.soft(page.getByRole("button", { name: /Download source|Save private copy|Discard|Save draft/ })).toHaveCount(0, { timeout: 500 });
        expect(await records(page, doc.id)).toEqual(saved);
        expect(writes).toEqual([]);
      } finally { release(); }
      if (scenario !== "delete") {
        await share(true);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await saveFile();
        expect(await records(page, doc.id)).toEqual(saved);
      }
    });
  }
}
