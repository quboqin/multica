import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { TestApiClient } from "./fixtures";
import { openAccountMenu } from "./helpers";

test.use({ trace: "off", video: "off", viewport: { width: 1440, height: 960 } });

test("opening a sibling document tab preserves editing until the user actually logs out", async ({ page, context }) => {
  const author = new TestApiClient(context.request);
  const key = "session-" + randomUUID();
  const email = key + "@e2e.test";
  const user = (await author.login(email, "Draft author")).user;
  const ws = await author.ensureWorkspace("Document session", key);
  await author.markUserOnboarded();
  try {
    const doc = await author.createIssue("Review draft", { kind: "doc", description: "Original" });
    const path = `/${ws.slug}/documents/${doc.id}`;
    const content = `/api/documents/${doc.id}/content`;
    const writes: string[] = [];
    context.on("request", request => {
      if (request.url().endsWith(content + "/commit") && request.method() === "POST")
        writes.push(request.method());
    });
    const editable = '[data-document-body] .tiptap[contenteditable="true"]';
    await page.goto(path);
    const field = page.locator(editable).first();
    await expect(field).toHaveText("Original");
    const other = await context.newPage();
    await other.goto(path);
    await expect(other.locator(editable).first()).toHaveText("Original");
    await expect(field).toHaveText("Original");

    // Keep the local edit pending without interrupting the sibling's logout.
    await page.route("**/api/me", route => route.abort("internetdisconnected"));
    await field.fill("Local review");
    const drafts = () => page.evaluate(id => Object.keys(localStorage)
      .filter(k => k.startsWith("document-draft:1:") && k.includes(id))
      .map(k => JSON.parse(localStorage.getItem(k)!)), doc.id);
    await expect.poll(drafts).toMatchObject([{ body: "Local review", scope: { actorId: user.id } }]);
    const saved = await drafts();
    await openAccountMenu(other);
    const logout = other.waitForResponse(r => r.url().endsWith("/auth/logout") && r.request().method() === "POST");
    await other.getByRole("menuitem", { name: "Log out" }).click();
    expect((await logout).ok()).toBe(true);
    await expect(other).toHaveURL(/\/login/);
    await expect(page.getByText(/The signed-in account changed/)).toBeVisible();
    await expect(field).toHaveCount(0);
    await expect(page.getByText("Local review", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Download source" })).toHaveCount(0);
    expect(await drafts()).toEqual(saved);
    expect(writes).toEqual([]);
    expect((await author.cortexRequest(content)).body).toMatchObject({ version: 1, body: "Original" });
  } finally {
    await author.cleanup();
  }
});
