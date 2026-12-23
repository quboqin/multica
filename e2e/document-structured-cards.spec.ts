import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

test("preserves file cards in numbered blocks and column lists when editing a structured document", async ({ page }, info) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1600, height: 1200 });
  const api = await createTestApi();
  let copy: string | undefined;
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Structured file lists", { kind: "doc" });
    const active = await api.uploadOfficeAttachment(doc.id, "mixed.txt", Buffer.from("mixed\n"));
    const sample = await api.uploadOfficeAttachment(doc.id, "sample.txt", Buffer.from("code only\n"));
    const card = (name: string, id = active.id) => `!file[${name}](/api/attachments/${id}/download)`;
    const example = card("示例.txt", sample.id);
    const header = documentSourceHeader + "\n\n";
    const numbered = documentBlock(randomUUID(), "1. " + card("预算__甲__.txt") + "\n2. Next item");
    const heading = randomUUID();
    const list = header + documentBlock(randomUUID(), [
      `<!-- multica:heading ${heading} -->`, "", "## Report", "", "- Item", "  " + card("列表__丙__.txt"), "  **List tail**", "", "End of fixture",
    ].join("\n"));
    const sibling = header + documentBlock(randomUUID(), "> " + card("引用__乙__.txt") + "\n\n~~~text\n" + example + "\n~~~");
    const id = randomUUID();
    const columns = [
      { id: randomUUID(), body: list.replaceAll("\n", "\r\n") },
      { id: randomUUID(), body: sibling },
    ];
    const body = header + numbered + documentBlock(id, documentFence("multica-columns",
      JSON.stringify({ schemaVersion: 1, id, columns })));
    const path = "/api/documents/" + doc.id;
    const base = (await api.cortexRequest(path + "/content")).body;
    const saved = await api.cortexRequest(path + "/content/commit", "POST", {
      body, mutation_id: randomUUID(), document_format: 1,
      base_version: base.version, expected_document_revision: base.document_revision,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.body).toBe(body);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
    await expect(editor).toContainText("End of fixture", { timeout: 60000 });
    const checkCards = async (root: typeof editor) => {
      await expect(root.locator("ol li").first().getByText("预算__甲__.txt", { exact: true })).toBeVisible();
      await expect(root.locator("ol li").nth(1)).toHaveText("Next item");
      const left = root.locator(".document-column").first();
      const right = root.locator(".document-column").nth(1);
      await expect(left.getByRole("heading", { name: "Report" })).toBeVisible();
      await expect(left.locator("ul li").getByText("列表__丙__.txt", { exact: true })).toBeVisible();
      await expect(left.locator("ul li strong")).toHaveText("List tail");
      await expect(right.locator("blockquote").getByText("引用__乙__.txt", { exact: true })).toBeVisible();
      await expect(right.locator("pre")).toHaveText(example);
    };
    await expect(editor.locator(".file-card-node")).toHaveCount(3);
    await checkCards(editor);
    await page.getByRole("button", { name: "Export document", exact: true }).click();
    const [file, response] = await Promise.all([
      page.waitForEvent("download"),
      page.waitForResponse(r => new URL(r.url()).pathname === path + "/exports/snapshot"),
      page.getByRole("button", { name: "Markdown ZIP", exact: true }).click(),
    ]);
    await file.saveAs(info.outputPath("structured-cards.zip"));
    expect(response.status()).toBe(200);
    const snapshot = await response.json();
    expect(snapshot.body).toBe(body);
    expect(snapshot.resources).toHaveLength(1);
    expect(snapshot.resources[0].attachment_id).toBe(active.id);
    expect(snapshot.missing_resources).toEqual([]);
    await writeFile(info.outputPath("cards.json"), JSON.stringify({
      body, active: active.id, sample: sample.id, version: snapshot.version, hash: snapshot.source_hash,
    }));
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^v${saved.body.version} ·`) }).click();
    const history = page.getByRole("region", { name: "Version preview", exact: true }).locator("article");
    await expect(history).toContainText("End of fixture");
    await checkCards(history);
    await history.screenshot({ path: info.outputPath("structured.png") });
    expect((await api.cortexRequest(path + "/content")).body).toMatchObject({
      body, version: saved.body.version, document_revision: saved.body.document_revision,
    });

    await page.getByRole("button", { name: "Back to document", exact: true }).click();
    await editor.getByText("End of fixture", { exact: true }).click();
    await page.keyboard.press("End");
    const commit = page.waitForResponse(r =>
      r.request().method() === "POST" && new URL(r.url()).pathname === path + "/content/commit");
    await page.keyboard.insertText(" 中文");
    await page.keyboard.press("Tab");
    expect((await commit).status()).toBe(200);
    const current = (await api.cortexRequest(path + "/content")).body;
    expect(current.version).toBe(saved.body.version + 1);
    expect(current.body).toContain("End of fixture 中文");
    const parsed = parseDocumentSource(current.body);
    expect(parsed.blocks[0]!.raw).toBe(numbered);
    expect(parsed.blocks[1]!.id).toBe(id);
    const updated = parsed.blocks[1]!.columns!;
    expect(updated.map(c => c.id)).toEqual(columns.map(c => c.id));
    expect(updated[1]!.body).toBe(sibling);
    expect(updated[0]!.source.blocks[0]!.id).toBe(parseDocumentSource(list).blocks[0]!.id);
    expect(updated[0]!.source.blocks[0]!.headings?.[0]?.id).toBe(heading);
    expect(updated[0]!.body).toContain(card("列表__丙__.txt"));
    await page.reload();
    await expect(editor).toContainText("End of fixture 中文");
    await expect(editor.locator(".file-card-node")).toHaveCount(3);
    await checkCards(editor);

    const cloned = await api.cortexRequest(path + "/copies", "POST", {
      mutation_id: randomUUID(), source_version: current.version, title: "Private list copy",
      body: current.body, document_format: 1,
    });
    expect(cloned.status).toBe(201);
    copy = cloned.body.id;
    const duplicate = (await api.cortexRequest("/api/documents/" + copy + "/content")).body.body;
    const ids = [...String(duplicate).matchAll(/\/api\/attachments\/([a-f0-9-]+)\/download/g)].map(m => m[1]);
    expect(ids).toHaveLength(4);
    expect(ids[0]).not.toBe(active.id);
    expect(ids).toEqual([ids[0], ids[0], ids[0], sample.id]);
    expect(parseDocumentSource(duplicate).blocks[1]!.columns![1]!.body).toContain(example);
  } finally {
    if (copy) await api.deleteIssue(copy);
    await api.cleanup();
  }
});
