import { expect, test, type BrowserContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createTestApi, loginAsDefault } from "./helpers";
import { TestApiClient } from "./fixtures";
import { createMixedExportFixture } from "./document-export-fixture";

test.use({ trace: "off" });

test("mixed document images require a readable browser session and decode both PNGs", async ({ browser }) => {
  const baseURL = process.env.NEXT_PUBLIC_API_URL || `http://localhost:${process.env.PORT || "8080"}`;
  const owner = await browser.newContext({ baseURL });
  const outsider = await browser.newContext({ baseURL });
  const bearerOnly = await browser.newContext({ baseURL });
  const api = new TestApiClient(owner.request);
  const other = new TestApiClient(outsider.request);
  const slug = `image-session-${randomUUID()}`;
  try {
    await api.login(`${slug}@e2e.test`, "Image owner");
    await api.ensureWorkspace("Image session", slug);
    await other.login(`outside-${slug}@e2e.test`, "Outside user");
    const { body } = await createMixedExportFixture(api);
    const paths = Array.from(body.matchAll(/!\[(?:one|two)\]\((\/api\/attachments\/[\w-]+\/download)\)/g), m => m[1]);
    expect(new Set(paths).size).toBe(2);
    const load = async (context: BrowserContext, token: string) => {
      const page = await context.newPage();
      // Only the blank host page is synthetic. Both native image requests reach the API.
      await page.route("/image-session", route => route.fulfill({ contentType: "text/html", body: "<body></body>" }));
      await page.goto("/image-session");
      await page.evaluate(value => localStorage.setItem("multica_token", value), token);
      const outcomes = [];
      for (const path of paths) {
        const response = page.waitForResponse(new URL(path, baseURL).href);
        const size = await page.evaluate(async src => {
          const image = document.createElement("img");
          document.body.append(image);
          image.src = src;
          try {
            await image.decode();
            return [image.naturalWidth, image.naturalHeight];
          } catch {
            return null;
          }
        }, path);
        outcomes.push({ status: (await response).status(), size });
      }
      return outcomes;
    };
    const denied = await load(bearerOnly, api.getToken()!);
    const allowed = await load(owner, api.getToken()!);
    const foreign = await load(outsider, other.getToken()!);
    console.log(JSON.stringify({ denied, allowed, foreign }));
    expect(denied).toEqual(paths.map(() => ({ status: 401, size: null })));
    expect(allowed).toEqual(paths.map(() => ({ status: 200, size: [24, 24] })));
    for (const result of foreign) {
      expect([403, 404]).toContain(result.status);
      expect(result.size).toBeNull();
    }
  } finally {
    await Promise.all([owner.close(), outsider.close(), bearerOnly.close()]);
    await api.deleteWorkspace();
  }
});

test("document images wait for authenticated bytes and disappear on reader revocation", async ({ page, browser }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext();
  const viewer = await context.newPage();
  const ownerRequests: string[] = [];
  const readerRequests: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await page.setViewportSize({ width: 1600, height: 1100 });
    const slug = await loginAsDefault(page);
    const identity = await reader.login(`images-${randomUUID()}@e2e.test`, "Image reader");
    const doc = await api.createIssue("Document images", { kind: "doc", description: "Initial" });
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGP47+BAFcQwatCoQaMGjRo0atCoQQNvEAAugV3uHENqYgAAAABJRU5ErkJggg==",
      "base64",
    );
    const paths: string[] = [];
    for (const name of ["First", "Second"]) {
      const image = await api.uploadOfficeAttachment(doc.id, name + ".png", png);
      paths.push(`/api/attachments/${image.id}`);
    }
    const body = paths.map((path, i) => `Image sample ${i + 1}\n\n![Photo ${i}](${path}/download)`).join("\n\n");
    const url = `/api/documents/${doc.id}`;
    const base = (await api.cortexRequest(url + "/content")).body;
    const saved = await api.cortexRequest(url + "/content/commit", "POST", {
      body, mutation_id: randomUUID(), document_format: 0,
      base_version: base.version, expected_document_revision: base.document_revision,
    });
    expect(saved.status).toBe(200);
    const access = await api.cortexRequest(url + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: identity.user.id, role: "view" }],
    });
    expect(access.status).toBe(200);
    const downloads = paths.map(path => path + "/download");
    for (const target of [page, viewer]) {
      const requests = target === page ? ownerRequests : readerRequests;
      target.on("response", response => {
        const index = downloads.indexOf(new URL(response.url()).pathname);
        if (index >= 0 && response.request().method() === "GET")
          requests.push([index, response.request().resourceType(), response.status()].join("-"));
      });
    }

    // Hold metadata for one image and the authenticated byte fetch for the other.
    const held = new Set<string>();
    await page.route("**/api/attachments/**", async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (request.resourceType() === "fetch" && request.method() === "GET") {
        if (path === paths[0] || path === downloads[1]) {
          held.add(path === paths[0] ? "metadata" : "bytes");
          await gate;
        }
      }
      await route.continue();
    });
    const path = `/${slug}/documents/${doc.id}`;
    const images = (target: typeof page) => target.locator(`[data-document-owner="${doc.id}"] img[alt^="Photo "]`);
    const decode = async (pictures: ReturnType<typeof images>) => {
      await expect(pictures).toHaveCount(2, { timeout: 60000 });
      await expect.poll(() => pictures.evaluateAll(nodes => Promise.all(nodes.map(async node => {
        if (!(node instanceof HTMLImageElement) || !node.hasAttribute("src")) return null;
        try {
          await node.decode();
          return [node.naturalWidth, node.naturalHeight];
        } catch { return null; }
      })))).toEqual([[24, 24], [24, 24]]);
    };
    await page.goto(path);
    await expect(images(page)).toHaveCount(2, { timeout: 60000 });
    await expect.poll(() => held.size).toBe(2);
    const pending = await images(page).evaluateAll(nodes => nodes.map(node => node.hasAttribute("src")));
    const owner = page.locator(`[data-document-owner="${doc.id}"]`);
    await expect(owner.locator('[contenteditable="true"]').first()).toBeVisible();
    await owner.screenshot({ path: test.info().outputPath("attachment-pending.png") });
    const imageLayout = () => images(page).evaluateAll(nodes => nodes.map(node => {
      const box = node.getBoundingClientRect();
      return [box.width, box.height, box.top - nodes[0]!.getBoundingClientRect().top];
    }));
    const reserved = await imageLayout();
    const placeholders = await images(page).evaluateAll(nodes => nodes.map(node => ({
      hidden: getComputedStyle(node).opacity === "0",
      size: [node.clientWidth, node.clientHeight],
    })));
    release();
    await decode(images(page));
    await expect(images(page).first()).toHaveCSS("opacity", "1");
    expect(await imageLayout()).toEqual(reserved);
    await owner.screenshot({ path: test.info().outputPath("attachment-loaded.png") });
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^v${saved.body.version} ·`) }).click();
    await decode(page.locator('article img[alt^="Photo "]'));
    await page.getByRole("button", { name: "Back to document", exact: true }).click();
    await decode(images(page));
    await viewer.addInitScript(token => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, reader.getToken());
    await viewer.goto(path);
    await decode(images(viewer));
    await expect(viewer.locator('[data-document-body] [contenteditable="true"]')).toHaveCount(0);
    const revoked = await api.cortexRequest(url + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: access.body.revision, collaborators: [],
    });
    expect(revoked.status).toBe(200);
    await expect(images(viewer)).toHaveCount(0);
    for (const download of downloads) {
      expect([403, 404]).toContain((await reader.cortexRequest(download)).status);
    }
    await decode(images(page));
    const after = (await api.cortexRequest(url + "/content")).body;
    expect([after.body, after.version, after.document_revision]).toEqual([body, saved.body.version, saved.body.document_revision]);
    console.log(JSON.stringify({ pending, ownerRequests, readerRequests }));
    expect(pending).toEqual([false, false]);
    expect(placeholders).toEqual(Array(2).fill({ hidden: true, size: [24, 24] }));
    for (const requests of [ownerRequests, readerRequests])
      expect(requests.sort()).toEqual(["0-fetch-200", "1-fetch-200"]);
  } finally {
    release();
    await context.close();
    await reader.cleanup();
    await api.cleanup();
  }
});
