import { expect, test, type BrowserContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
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
