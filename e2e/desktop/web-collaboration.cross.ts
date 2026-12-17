import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { TestApiClient } from "../fixtures";
import { test, expect } from "./fixtures";

test.use({ recordDesktop: false });

const editor = (page: Page) => page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
const base = "Opening paragraph\n\nClosing paragraph";

async function replace(page: Page, before: string, after: string) {
  const paragraph = editor(page).getByText(before, { exact: true });
  await paragraph.click();
  // Use real caret movement so ProseMirror and the DOM agree on the range.
  const mac = process.platform === "darwin";
  await page.keyboard.press(mac ? "Meta+ArrowLeft" : "Home");
  await page.keyboard.press(mac ? "Meta+Shift+ArrowRight" : "Shift+End");
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(before);
  await page.keyboard.insertText(after);
  await expect(editor(page).getByText(after, { exact: true })).toBeVisible();
  await page.keyboard.press("Tab");
}

for (const sameParagraph of [false, true]) {
  test(sameParagraph
    ? "desktop retains the offline draft when Web changes the same paragraph"
    : "Web and desktop converge after editing separate paragraphs from the same version",
  async ({ desktop, page }, info) => {
    const { api, slug, page: native } = desktop;
    const web = new TestApiClient(page.request);
    try {
      const identity = await web.login(`coeditor-${randomUUID()}@e2e.test`, "Web coeditor");
      const owner = await api.cortexRequest("/api/me");
      expect(owner.status).toBe(200);
      expect(owner.body.id).toBeTruthy();
      expect(owner.body.id).not.toBe(identity.user.id);
      const doc = await api.createIssue("Shared document", { kind: "doc", description: base });
      await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
      web.setWorkspaceId(doc.workspace_id);
      web.setWorkspaceSlug(slug);
      await web.markUserOnboarded();
      const path = `/api/documents/${doc.id}`;
      const commit = "**" + path + "/content/commit";
      expect((await api.cortexRequest(path + "/access", "PUT", {
        scope: "private", scope_role: "view", expected_revision: 1,
        collaborators: [{ user_id: identity.user.id, role: "edit" }],
      })).status).toBe(200);
      const read = async () => {
        const result = await api.cortexRequest(path + "/content");
        expect(result.status).toBe(200);
        return result.body;
      };
      const initial = await read();
      const both = async (body: string) => {
        for (const client of [page, native]) {
          await expect(editor(client).locator("p")).toHaveText(body.split("\n\n"), { timeout: 20000 });
        }
      };
      await Promise.all([
        desktop.openDocument(doc.id),
        page.goto(`/${slug}/documents/${doc.id}`, { waitUntil: "domcontentloaded" }),
      ]);
      await both(base);
      const joined = sameParagraph
        ? "Web revision\n\nDesktop revision\n\nClosing paragraph"
        : "Web revision\n\nDesktop revision";
      if (!sameParagraph) {
        // Delay only delivery. Both clients and both real commits use the same base.
        let release!: () => void;
        const hold = new Promise<void>(resolve => { release = resolve; });
        await page.route(commit, async route => {
          await hold;
          await route.continue();
        }, { times: 1 });
        const sent = page.waitForRequest(commit);
        const webSave = page.waitForResponse(commit);
        try {
          await replace(page, "Opening paragraph", "Web revision");
          const pending = await sent;
          expect(pending.postDataJSON()).toMatchObject({
            base_version: initial.version, body: "Web revision\n\nClosing paragraph",
          });
          expect(pending.headers()["x-document-editor-id"]).toBe(identity.user.id);
          const desktopSave = native.waitForResponse(commit);
          await replace(native, "Closing paragraph", "Desktop revision");
          const saved = await desktopSave;
          expect(saved.status()).toBe(200);
          expect(saved.request().postDataJSON().base_version).toBe(initial.version);
          expect((await read()).body).toBe("Opening paragraph\n\nDesktop revision");
        } finally {
          release();
        }
        const merged = await webSave;
        expect(merged.status()).toBe(200);
        expect((await merged.json()).merged).toBe(true);
      } else {
        const attempts: number[] = [];
        native.on("response", response => {
          if (response.url().endsWith(path + "/content/commit") && response.request().method() === "POST") {
            attempts.push(response.status());
          }
        });
        await native.context().setOffline(true);
        try {
          await replace(native, "Opening paragraph", "Desktop revision");
          await expect(native.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
          const saved = page.waitForResponse(commit);
          await replace(page, "Opening paragraph", "Web revision");
          expect((await saved).status()).toBe(200);
        } finally {
          await native.context().setOffline(false);
        }
        await native.evaluate(() => window.dispatchEvent(new Event("online")));
        const local = native.getByRole("textbox", { name: "Your draft — edit to merge", exact: true });
        const draft = "Desktop revision\n\nClosing paragraph";
        await expect(local).toHaveValue(draft, { timeout: 20000 });
        await native.reload();
        await native.getByRole("button", { name: /^Recover local drafts / }).click();
        await expect(local).toHaveValue(draft, { timeout: 20000 });
        await expect(native.locator("pre").filter({ hasText: "Web revision" })).toBeVisible();
        expect(attempts).toEqual([409]);
        expect(await read()).toMatchObject({
          version: initial.version + 1, body: "Web revision\n\nClosing paragraph",
        });
        const conflict = native.locator("section").filter({ has: local }).last();
        await conflict.evaluate(section => section.scrollIntoView({ block: "center" }));
        await conflict.screenshot({ path: info.outputPath("desktop-recovered.png") });
        await local.fill(joined);
        await Promise.all([
          native.waitForResponse(commit),
          native.getByRole("button", { name: "Save merged draft", exact: true }).click(),
        ]);
        await expect(local).toHaveCount(0);
        expect(attempts).toEqual([409, 200]);
      }
      await both(joined);
      expect(await read()).toMatchObject({ version: initial.version + 2, body: joined });
      await Promise.all([native.reload(), page.reload()]);
      await both(joined);
      const history = await api.cortexRequest(path + "/versions");
      expect(history.status).toBe(200);
      const actors = history.body.versions.slice(0, 2).map((v: { actor_id: string }) => v.actor_id);
      expect(actors).toEqual(sameParagraph ? [owner.body.id, identity.user.id] : [identity.user.id, owner.body.id]);
    } finally {
      await web.cleanup();
    }
  });
}
