import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

test("distinguishes document file cards from code in the editor, history and export", async ({ page }, info) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1600, height: 1200 });
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("File card boundaries", { kind: "doc" });
    const active = await api.uploadOfficeAttachment(doc.id, "mixed.txt", Buffer.from("mixed\n"));
    const sample = await api.uploadOfficeAttachment(doc.id, "sample.txt", Buffer.from("code only\n"));
    const card = (name: string, id = active.id) => `!file[${name}](/api/attachments/${id}/download)`;
    const example = card("示例.txt", sample.id);
    const body = [
      "Mixed intro", card("预算__甲__.txt"), "After **emphasis**", "",
      "> Quote", "> " + card("引用__乙__.txt"), "> Tail", "",
      "- Item", "  " + card("列表__丙__.txt"), "  List tail", "",
      card("https://example.org/report.txt"), "",
      "~~~text", example, "~~~", "",
      "    " + example, "",
      "End of fixture",
    ].join("\r\n");
    const path = "/api/documents/" + doc.id;
    const base = (await api.cortexRequest(path + "/content")).body;
    const saved = await api.cortexRequest(path + "/content/commit", "POST", {
      body, mutation_id: randomUUID(), document_format: 0,
      base_version: base.version, expected_document_revision: base.document_revision,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.body).toBe(body);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
    await expect(editor).toContainText("End of fixture", { timeout: 60000 });
    const checkCards = async (root: typeof editor) => {
      await expect(root.getByText("预算__甲__.txt", { exact: true })).toBeVisible();
      await expect(root.locator("strong")).toHaveText("emphasis");
      await expect(root.locator("blockquote")).toContainText("引用__乙__.txt");
      await expect(root.locator("ul li")).toContainText("列表__丙__.txt");
      await expect(root.locator("ul li")).toContainText("List tail");
      await expect(root.getByText("https://example.org/report.txt", { exact: true })).toBeVisible();
      await expect(root.locator("pre")).toHaveText([example, example]);
    };
    await checkCards(editor);
    await page.getByRole("button", { name: "Export document", exact: true }).click();
    const [file, response] = await Promise.all([
      page.waitForEvent("download"),
      page.waitForResponse(r => new URL(r.url()).pathname === path + "/exports/snapshot"),
      page.getByRole("button", { name: "Markdown ZIP", exact: true }).click(),
    ]);
    await file.saveAs(info.outputPath("mixed-cards.zip"));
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
    await history.screenshot({ path: info.outputPath("mixed.png") });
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
    expect(current.body.split(example)).toHaveLength(3);
    expect(current.body.split(active.id)).toHaveLength(5);
    await page.reload();
    await expect(editor).toContainText("End of fixture 中文");
    await checkCards(editor);
  } finally {
    await api.cleanup();
  }
});
