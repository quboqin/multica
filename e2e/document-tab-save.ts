import { expect, type Page, type Request } from "@playwright/test";
import { documentBlock, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import type { TestApiClient } from "./fixtures";

type Destination = { id: string; title: string };

async function delayFirstReceipt(page: Page, path: string) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let status: number | undefined;
  // Keep interception installed until both receipts arrive. Expiring the last
  // handler can resume the other tab's paused request in Chromium.
  let intercepted = false;
  await page.route("**" + path, async (route) => {
    if (intercepted || route.request().method() !== "POST") return route.continue();
    intercepted = true;
    const response = await route.fetch();
    status = response.status();
    await gate;
    await route.fulfill({ response });
  });
  return { release, accepted: () => expect.poll(() => status, { timeout: 20000 }).toBe(200) };
}

export async function checkPendingNavigation(
  api: TestApiClient,
  page: Page,
  open: (destination: Destination) => Promise<unknown>,
  switchTo: (destination: Destination) => Promise<unknown>,
) {
  // Block IDs are document-local. A copied document can have exactly the same IDs.
  const blockId = crypto.randomUUID();
  const source = (text: string) => documentSourceHeader + "\n\n" + documentBlock(blockId, text);
  async function create(title: string, text: string) {
    const doc: { id: string; creator_id: string; workspace_id: string } = await api.createIssue(title, { kind: "doc", description: "Initial" });
    const path = `/api/documents/${doc.id}`;
    const read = async (suffix = "/content") => {
      const result = await api.cortexRequest(path + suffix);
      expect(result.status).toBe(200);
      return result.body;
    };
    const initial = await read();
    const commit = path + "/content/commit";
    const saved = await api.cortexRequest(commit, "POST", {
      mutation_id: crypto.randomUUID(), base_version: initial.version,
      expected_document_revision: initial.document_revision, body: source(text), document_format: 1,
    });
    expect(saved.status).toBe(200);
    const base = await read();
    expect(base).toMatchObject({ title, body: source(text) });
    const scope = { actorId: doc.creator_id, workspaceId: doc.workspace_id, documentId: doc.id };
    const drafts = () => page.evaluate((id) =>
      Object.keys(localStorage)
        .filter((key) => key.startsWith("document-draft:1:") && key.includes(id))
        .map((key) => {
          const { scope, body } = JSON.parse(localStorage.getItem(key)!);
          return { scope, body };
        }), doc.id);
    const paragraph = page.locator(`[data-document-owner="${doc.id}"] .tiptap [data-document-block-id="${blockId}"] p`).first();
    const append = async (suffix: string) => {
      await paragraph.click();
      await page.keyboard.press("End");
      await page.keyboard.insertText(suffix);
    };
    const verify = async (changes: string[]) => {
      const current = await read();
      expect(current).toMatchObject({
        title, body: source(changes[changes.length - 1]),
        version: base.version + changes.length, document_revision: base.document_revision + changes.length,
      });
      expect(parseDocumentSource(current.body).blocks.map((block) => block.id)).toEqual([blockId]);
      for (const [index, value] of [text, ...changes].entries()) {
        expect(await read("/versions/" + (base.version + index))).toMatchObject({ title, body: source(value) });
      }
      await expect.poll(drafts).toEqual([]);
    };
    return { id: doc.id, title, base, commit, paragraph, append, read, scope, drafts, verify };
  }

  const a = await create("Pending navigation A", "First document");
  const b = await create("Independent navigation B", "Second document");
  const first = "First document first save";
  const latest = first + " 最新后续稿";
  const other = "Second document B独立稿";
  const writes: string[] = [];
  const record = (request: Request) => {
    if (request.method() !== "POST") return;
    if (request.url().endsWith(a.commit)) writes.push("A");
    if (request.url().endsWith(b.commit)) writes.push("B");
  };
  const receiptA = await delayFirstReceipt(page, a.commit);
  const receiptB = await delayFirstReceipt(page, b.commit);
  page.on("request", record);
  try {
    await open(a);
    await expect(a.paragraph).toHaveText("First document", { timeout: 30000 });
    const oldEditor = await page.locator('[data-document-body] .tiptap[contenteditable="true"]').elementHandle();
    expect(oldEditor).not.toBeNull();
    const origin = await page.evaluate(() => performance.timeOrigin);
    await a.append(" first save");
    await receiptA.accepted();
    expect(await a.read()).toMatchObject({ body: source(first), version: a.base.version + 1 });
    await a.append(" 最新后续稿");
    await expect.poll(a.drafts).toEqual([{ scope: a.scope, body: source(latest) }]);
    await switchTo(b);
    await expect(b.paragraph).toHaveText("Second document");
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
    expect(await oldEditor!.evaluate((element) => element.isConnected)).toBe(false);
    await expect(page.locator("[data-document-body]")).not.toContainText("First document");
    await b.append(" B独立稿");
    await receiptB.accepted();
    expect(await b.read()).toMatchObject({ body: source(other), version: b.base.version + 1 });
    const savedA = page.waitForResponse((res) =>
      res.request().method() === "POST" && res.url().endsWith(a.commit) && res.request().postDataJSON().body === source(latest));
    receiptA.release();
    expect((await savedA).status()).toBe(200);
    await expect.poll(a.drafts).toEqual([]);
    expect(await b.drafts()).toEqual([{ scope: b.scope, body: source(other) }]);
    await expect(b.paragraph).toHaveText(other);
    const savedB = page.waitForResponse((res) => res.request().method() === "POST" && res.url().endsWith(b.commit));
    receiptB.release();
    expect((await savedB).status()).toBe(200);
    await expect.poll(b.drafts).toEqual([]);
    await switchTo(a);
    await expect(a.paragraph).toHaveText(latest);
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
    await page.reload();
    await expect(a.paragraph).toHaveText(latest);
    await switchTo(b);
    await expect(b.paragraph).toHaveText(other);
    await page.reload();
    await expect(b.paragraph).toHaveText(other);
    await a.verify([first, latest]);
    await b.verify([other]);
    expect(writes).toEqual(["A", "B", "A"]);
  } finally {
    receiptA.release();
    receiptB.release();
    page.off("request", record);
    await page.unrouteAll({ behavior: "wait" });
  }
}
