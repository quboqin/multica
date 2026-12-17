import { test, expect } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

test("exports same-name file cards from a retained document and its private copy", async ({ page }, info) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  let copy: string | undefined;
  try {
    const slug = await loginAsDefault(page);
    const origin = await api.createIssue("File card source");
    const doc = await api.createIssue("Export retained files", { kind: "doc" });
    const name = "预算[甲](终)__归档__.txt";
    const contents = [Buffer.from("第一份\r\n"), Buffer.from("第二份\n")];
    const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    const first = await api.uploadOfficeAttachment(origin.id, name, contents[0]);
    const second = await api.uploadOfficeAttachment(origin.id, name, contents[1]);
    const label = name.replace(/[[\]\\()]/g, "\\$&");
    const card = (id: string) => `!file[${label}](/api/attachments/${id}/download)`;
    const source = (a: string, b: string) => [
      "Retained card list",
      card(a),
      `<div data-type="fileCard" data-filename="${name}" data-href="/api/attachments/${b}/download"></div>`,
      card(a) + "\n" + card(b),
      "End of cards",
    ].join("\n\n");
    const url = "/api/documents/" + doc.id;
    const body = source(first.id, second.id);
    const base = (await api.cortexRequest(url + "/content")).body;
    const saved = await api.cortexRequest(url + "/content/commit", "POST", {
      mutation_id: randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body, document_format: 0,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.body).toBe(body);
    expect((await api.cortexRequest("/api/issues/" + origin.id, "DELETE")).status).toBe(204);
    const cloned = await api.cortexRequest(url + "/copies", "POST", {
      mutation_id: randomUUID(), source_version: saved.body.version, title: "Private file copy", body, document_format: 0,
    });
    expect(cloned.status).toBe(201);
    copy = cloned.body.id;
    expect(copy).toBeTruthy();
    expect((await api.cortexRequest(`/api/documents/${copy}/access`)).body.scope).toBe("private");
    for (const [index, id] of [doc.id, copy].entries()) {
      const path = "/api/documents/" + id;
      const current = (await api.cortexRequest(path + "/content")).body;
      const ids = [...String(current.body).matchAll(/\/api\/attachments\/([a-f0-9-]+)\/download/g)].map(m => m[1]);
      expect(ids).toHaveLength(4);
      expect(ids[0]).not.toBe(ids[1]);
      expect(current.body).toBe(source(ids[0], ids[1]));
      if (index === 0) expect(current.body).toBe(body);
      else for (const original of [first.id, second.id]) expect(ids).not.toContain(original);
      await page.goto(`/${slug}/documents/${id}`);
      const root = page.locator("[data-document-body]").first();
      await expect(root).toContainText("End of cards", { timeout: 60000 });
      await expect(root.getByText(name, { exact: true })).toHaveCount(4);
      await page.getByRole("button", { name: "Export document", exact: true }).click();
      const [download, response] = await Promise.all([
        page.waitForEvent("download"),
        page.waitForResponse(r => new URL(r.url()).pathname === path + "/exports/snapshot"),
        page.getByRole("button", { name: "Markdown ZIP", exact: true }).click(),
      ]);
      const archive = info.outputPath(index + ".zip");
      await download.saveAs(archive);
      const zip = await readFile(archive);
      for (const file of new Set(ids)) expect(zip.includes(`assets/${file}.txt`)).toBe(true);
      expect(response.status()).toBe(200);
      const snapshot = await response.json();
      expect(snapshot.body).toBe(current.body);
      expect(snapshot.missing_resources).toEqual([]);
      expect(snapshot.resources).toHaveLength(2);
      for (const [n, bytes] of contents.entries()) {
        expect(snapshot.resources).toContainEqual(expect.objectContaining({
          attachment_id: ids[n], filename: name, sha256: digest(bytes), size_bytes: bytes.length,
        }));
      }
      await writeFile(info.outputPath(index + ".json"), JSON.stringify({ids, body: current.body, hash: current.source_hash, version: current.version}));
      const after = (await api.cortexRequest(path + "/content")).body;
      expect(after.body).toBe(current.body);
      expect(after.version).toBe(current.version);
      expect(after.document_revision).toBe(current.document_revision);
      if (index === 0) await api.deleteIssue(doc.id);
    }
  } finally {
    if (copy) await api.deleteIssue(copy);
    await api.cleanup();
  }
});
