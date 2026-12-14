import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { documentBlock, documentSourceHeader } from "../packages/core/documents/source";
import { ensureDocumentHeadingIds } from "../packages/core/documents/headings";
import { createMixedExportFixture } from "./document-export-fixture";
import { TestApiClient } from "./fixtures";

type Journey = {
  api: TestApiClient;
  page: Page;
  slug: string;
  openDocument: (id: string) => Promise<void>;
  download: (label: string, destination: string) => Promise<void>;
};

const digest = (body: string) => createHash("sha256").update(body).digest("hex");

async function review(page: Page, kind: string) {
  await page.getByRole("button", { name: "Comment on selection", exact: true }).click();
  await expect(page.locator(`[data-document-anchor-draft="${kind}"]`)).toBeVisible();
  const shell = page.getByTestId("comment-composer-shell");
  if (await shell.isVisible()) await shell.click();
  const composer = page.locator('[data-mc="comment-composer"] .ProseMirror');
  await composer.fill(`Review ${kind} target`);
  await composer.press("ControlOrMeta+Enter");
  await expect(page.locator(`[data-document-comment-anchor="${kind}"]`)).toHaveCount(1);
  await expect(page.locator("[data-document-anchor-draft]")).toHaveCount(0);
}

export async function mixedDocumentJourney(
  { api, page, slug, openDocument, download }: Journey,
  info: TestInfo,
) {
  for (const service of ["OFFICE_PREVIEW_URL", "PLANTUML_URL", "MERMAID_ANALYSIS_URL"]) {
    expect(process.env[service], service).toBeTruthy();
  }
  const { doc, body } = await createMixedExportFixture(api);
  const path = "/api/documents/" + doc.id;
  const peer = new TestApiClient();
  const localId = randomUUID();
  const quoteId = randomUUID();
  const original = ensureDocumentHeadingIds([
    documentSourceHeader + "\n\n",
    documentBlock(localId, "First entry"),
    documentBlock(randomUUID(), "Second entry"),
    documentBlock(quoteId, "Discuss **stable phrase** here."),
    documentBlock(randomUUID(),
      "# Review\n\n## Review\n\n- Verify `item`\n- [Reference](https://example.org/)\n\n```text\nCode sample\n```",
    ),
    // The export fixture has an extra blank line between top-level blocks.
    body.slice(documentSourceHeader.length).trimStart().replace(/\n{3}(?=<!-- multica:block )/g, "\n\n"),
  ].join(""));
  const remote = original.replace("Second entry", "Second entry PeerRevision");
  const offline = original.replace("First entry", "First entry OfflineRevision");
  const merged = offline.replace("Second entry", "Second entry PeerRevision");
  const get = async (actor: TestApiClient, suffix = "/content") => {
    const response = await actor.cortexRequest(path + suffix);
    expect(response.status).toBe(200);
    return response.body;
  };
  const commit = async (actor: TestApiClient, value: string) => {
    const base = await get(actor);
    const result = await actor.cortexRequest(path + "/content/commit", "POST", {
      body: value, document_format: 1, mutation_id: randomUUID(),
      base_version: base.version, expected_document_revision: base.document_revision,
    });
    expect(result.status).toBe(200);
    expect(digest(result.body.body)).toBe(digest(value));
    return result.body;
  };
  try {
    const { user } = await peer.login(`mixed-${randomUUID()}@multica.ai`, "Second writer");
    await api.addTestWorkspaceMember(doc.workspace_id, user.id);
    peer.setWorkspaceId(doc.workspace_id);
    peer.setWorkspaceSlug(slug);
    await peer.markUserOnboarded();
    expect((await api.cortexRequest(path + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: user.id, role: "edit" }],
    })).status).toBe(200);
    const first = await commit(api, original);
    expect(first.version).toBe(2);
    expect(digest((await get(peer)).body)).toBe(digest(original));
    await openDocument(doc.id);
    const editor = page.locator("[data-document-body]").first();
    const local = editor.locator(`[data-document-block-id="${localId}"] p`).first();
    await expect(local).toHaveText("First entry", { timeout: 60000 });
    await expect(page.getByRole("img", { name: "PlantUML", exact: true }).first()).toBeVisible({ timeout: 30000 });
    const drafts = () => page.evaluate(id => Object.keys(localStorage)
      .filter(key => key.startsWith("document-draft:1:") && key.includes(id))
      .map(key => JSON.parse(localStorage.getItem(key)!).body as string), doc.id);
    await page.context().setOffline(true);
    try {
      await local.click();
      await page.keyboard.press("End");
      await page.keyboard.insertText(" OfflineRevision");
      await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
      expect((await drafts()).map(digest)).toEqual([digest(offline)]);
      const second = await commit(peer, remote);
      expect(second.version).toBe(first.version + 1);
    } finally {
      await page.context().setOffline(false);
    }
    // Exercise the online handler explicitly after restoring the emulated network.
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect.poll(async () => (await get(peer)).version, { timeout: 30000 }).toBe(first.version + 2);
    expect(digest((await get(peer)).body)).toBe(digest(merged));
    await expect.poll(drafts).toHaveLength(0);
    await expect(editor).toContainText("PeerRevision");
    await expect(local).toContainText("OfflineRevision");

    const text = editor.locator(`[data-document-block-id="${quoteId}"] strong`);
    await text.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    await review(page, "text");
    await editor.locator("[data-document-attachment]").first().click();
    await page.keyboard.press("Escape");
    await review(page, "image");
    const formula = editor.locator('[role="gridcell"][data-cell-address="A1"]').first();
    await expect(formula).toHaveText("20.0%");
    await formula.click();
    await review(page, "cell");
    await editor.locator(".react-flow__node").first().click();
    await review(page, "diagram");

    type Comment = {
      id: string;
      document_anchor: { kind: string; base_version: number; location: { valid: boolean } };
    };
    const anchors = async () => {
      const response = await peer.cortexRequest(`/api/issues/${doc.id}/comments`);
      expect(response.status).toBe(200);
      const rows: Comment[] = response.body;
      return rows.map(({ id, document_anchor: anchor }) => ({
        id,
        kind: anchor.kind,
        version: anchor.base_version,
        valid: anchor.location.valid,
      })).sort((a, b) => a.kind.localeCompare(b.kind));
    };
    const comments = await anchors();
    expect(comments).toEqual(["cell", "diagram", "image", "text"].map(kind =>
      ({ id: expect.any(String), kind, version: first.version + 2, valid: true })));

    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^v${first.version + 1} ·`) }).click();
    await page.getByRole("button", { name: "Restore this version", exact: true }).click();
    await page.getByRole("button", { name: "Confirm restore", exact: true }).click();
    await expect.poll(async () => (await get(peer)).version, { timeout: 30000 }).toBe(first.version + 3);
    await page.getByRole("button", { name: "Back to document", exact: true }).click();
    await expect(local).toHaveText("First entry");
    await expect(editor).toContainText("PeerRevision");
    expect(await anchors()).toEqual(comments);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("switch", { name: "Compare saved versions" }).click();
    await page.getByLabel("Left version", { exact: true }).selectOption(String(first.version + 2));
    await page.getByLabel("Right version", { exact: true }).selectOption(String(first.version + 3));
    const comparison = page.getByRole("region", { name: "Version comparison" });
    await expect(comparison).toContainText("OfflineRevision");
    await comparison.getByRole("button", { name: "Next difference", exact: true }).click();
    await page.getByRole("switch", { name: "Compare saved versions" }).click();

    await page.getByRole("button", { name: "Back to document", exact: true }).click();
    await expect(local).toHaveText("First entry");
    await expect(formula).toHaveText("20.0%");
    await writeFile(info.outputPath("restored.sha256"), digest(remote));
    for (const [label, ext] of [["DOCX", "docx"], ["Markdown ZIP", "zip"], ["PDF", "pdf"]]) {
      await page.getByRole("button", { name: "Export document", exact: true }).click();
      const output = info.outputPath("journey." + ext);
      await download(label, output);
      const bytes = await readFile(output);
      expect(bytes.subarray(0, ext === "pdf" ? 5 : 2).toString()).toBe(ext === "pdf" ? "%PDF-" : "PK");
      expect(bytes.length).toBeGreaterThan(1000);
      await expect(page.getByRole("dialog")).toBeHidden();
    }
    for (const [index, value] of [original, remote, merged, remote].entries()) {
      const version = first.version + index;
      const saved = await get(peer, "/versions/" + version);
      expect(saved.version).toBe(version);
      expect(saved.title).toBe(doc.title);
      expect(saved.source_hash).toBe(digest(value));
      if (index === 3) {
        expect(saved.action).toBe("restore");
        expect(saved.restored_from).toBe(first.version + 1);
      }
      expect(digest(saved.body)).toBe(digest(value));
    }
    const last = await get(api);
    expect(last.version).toBe(first.version + 3);
    expect(last.document_revision).toBe(first.document_revision + 3);
    expect(digest(last.body)).toBe(digest(remote));
  } finally {
    await peer.cleanup();
  }
}
