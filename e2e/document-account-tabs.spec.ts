import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { TestApiClient } from "./fixtures";

test.use({ trace: "off", video: "off", viewport: { width: 1440, height: 960 } });

for (const duringRead of [false, true]) {
  test(`switching accounts ${duringRead ? "after the verification read" : "before refocus"} cannot sign or delete a pending document edit`, async ({ page, context }) => {
    test.setTimeout(120000);
    const suffix = randomUUID();
    const owner = new TestApiClient();
    const editor = new TestApiClient(context.request);
    const email = `editor-${suffix}@e2e.test`;
    const ownerEmail = `owner-${suffix}@e2e.test`;
    try {
      await owner.login(ownerEmail, "Document owner");
      const ws = await owner.ensureWorkspace("Account switch", "switch-" + suffix);
      await owner.markUserOnboarded();
      const identity = await editor.login(email, "Document editor");
      await owner.addTestWorkspaceMember(ws.id, identity.user.id);
      editor.setWorkspaceId(ws.id);
      editor.setWorkspaceSlug(ws.slug);
      await editor.markUserOnboarded();
      const doc = await owner.createIssue("Shared draft", { kind: "doc", description: "Original" });
      const path = `/${ws.slug}/documents/${doc.id}`;
      const content = `/api/documents/${doc.id}/content`;
      expect((await owner.cortexRequest(`/api/documents/${doc.id}/access`, "PUT", {
        scope: "private", scope_role: "view", expected_revision: 1,
        collaborators: [{ user_id: identity.user.id, role: "edit" }],
      })).status).toBe(200);
      const writes: string[] = [];
      page.on("request", req => {
        if (req.url().endsWith(content + "/commit")) writes.push(req.headers()["x-document-editor-id"] ?? "");
      });
      await page.route("**" + content + "/commit", route => route.abort("failed"), { times: 1 });
      await page.goto(path, { waitUntil: "domcontentloaded" });
      const editable = '[data-document-body] .tiptap[contenteditable="true"]';
      const body = page.locator(editable).first();
      await expect(body).toContainText("Original", { timeout: 30000 });
      await body.click();
      await page.keyboard.press("End");
      await page.keyboard.insertText(" private edit");
      await expect.poll(() => writes).toEqual([identity.user.id]);
      const drafts = () => page.evaluate(id => Object.keys(localStorage)
        .filter(key => key.startsWith("document-draft:1:") && key.includes(id))
        .map(key => JSON.parse(localStorage.getItem(key)!).body), doc.id);
      const stored = await drafts();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toContain("Original private edit");

      // Use the other tab's cookie jar, leaving the first tab's auth store untouched.
      const second = await context.newPage();
      const switchAccount = () => new TestApiClient(second.request).login(ownerEmail, "Document owner");
      const warning = page.getByText(/The signed-in account changed/);
      if (duringRead) {
        await page.bringToFront();
        await page.route("**" + content, async route => {
          const verified = await route.fetch();
          expect(verified.status()).toBe(200);
          await switchAccount();
          await route.fulfill({ response: verified });
        }, { times: 1 });
        const refused = page.waitForResponse(response => response.url().endsWith(content + "/commit"));
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        const result = await refused;
        expect(result.status()).toBe(412);
        expect(await result.json()).toMatchObject({ code: "document_editor_changed" });
        await expect(warning).toBeVisible();
      } else {
        await switchAccount();
      }
      await second.goto(path, { waitUntil: "domcontentloaded" });
      await expect(second.locator(editable).first()).toContainText("Original", { timeout: 15000 });
      await expect(second.getByText(/private edit/)).toHaveCount(0);
      const download = { name: "Download source", exact: true };
      await expect(second.getByRole("button", download)).toHaveCount(0);
      await page.bringToFront();
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(warning).toBeVisible();
      await expect(body).toHaveCount(0);
      await expect(page.getByRole("button", download)).toHaveCount(0);
      await expect(page.getByText(/private edit/)).toHaveCount(0);
      await warning.locator("..").screenshot({ path: test.info().outputPath("editor-changed.png") });
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      expect((await owner.cortexRequest(content)).body).toMatchObject({ version: 1, body: "Original" });
      expect(await drafts()).toEqual(stored);
      expect(writes).toEqual(Array(duringRead ? 2 : 1).fill(identity.user.id));

      await new TestApiClient(second.request).login(email, "Document editor");
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const recover = page.getByRole("button", { name: /^Recover local drafts/ });
      await expect(recover).toBeVisible();
      const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", download).click()]);
      expect(await readFile(await file.path(), "utf8")).toBe(stored[0]);
      await recover.click();
      await expect(body).toContainText("Original private edit");
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect.poll(async () => (await owner.cortexRequest(content)).body.version).toBe(2);
      const versions = (await owner.cortexRequest(`/api/documents/${doc.id}/versions`)).body.versions;
      expect(versions).toHaveLength(2);
      expect(versions[0].actor_id).toBe(identity.user.id);
      expect(writes).toEqual(Array(duringRead ? 3 : 2).fill(identity.user.id));
      await second.close();
      await page.close();
    } finally {
      await owner.cleanup();
    }
  });
}
