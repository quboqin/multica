import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { expect, type Page } from "@playwright/test";
import { TestApiClient } from "./fixtures";

// The Expo package is CommonJS while this Playwright suite is ESM.
const { buildDocumentUpdate, isUnsupportedDocument }: typeof import("../apps/mobile/data/resource-edits") =
  createRequire(import.meta.url)("../apps/mobile/data/resource-edits");

export async function checkLegacyWrite(
  api: TestApiClient,
  page: Page,
  slug: string,
  openDocument: (id: string) => Promise<unknown>,
) {
  const doc = await api.createIssue("Original", { kind: "doc", description: "Plain text" });
  const issue = "/api/issues/" + doc.id;
  const path = "/api/documents/" + doc.id;
  const read = async (suffix = "/content") => {
    const response = await api.cortexRequest(path + suffix);
    expect(response.status).toBe(200);
    return response.body;
  };
  const base = await read();
  const initial = await api.cortexRequest(issue);
  expect(initial.body).toMatchObject({ description: base.body, document_revision: base.document_revision });
  const stale = { title: "Stale title", expected_document_revision: base.document_revision };
  const put = (body: object) => api.cortexRequest(issue, "PUT", body);

  // The CLI sends only changed fields. Older mobile editors also send both field bases.
  expect((await put({ expected_document_revision: base.document_revision, title: "CLI", description: "First edit" })).status).toBe(200);
  const plain = await read();
  expect(plain).toMatchObject({
    title: "CLI", body: "First edit", document_format: 0,
    version: base.version + 1, document_revision: base.document_revision + 1,
  });
  for (const change of [stale, { ...stale, description: "Late edit" }]) {
    expect(await put(change)).toMatchObject({
      status: 409, body: { code: "document_conflict", document_revision: plain.document_revision },
    });
  }
  expect(await read()).toEqual(plain);

  // The mobile editor reads the issue DTO, not the document content endpoint.
  const mobileRead = async () => {
    const response = await api.cortexRequest(issue);
    expect(response.status).toBe(200);
    const { title, description, document_revision, document_format } = response.body;
    return {
      protected: isUnsupportedDocument({ description, document_format }),
      base: { title, body: description, revision: document_revision },
    };
  };
  const phone = await mobileRead();
  expect(phone.protected).toBe(false);
  expect((await put(buildDocumentUpdate(phone.base, "Mobile", "Second edit"))).status).toBe(200);
  const second = await read();
  expect(second).toMatchObject({
    title: "Mobile", body: "Second edit", document_format: 0,
    version: plain.version + 1, document_revision: plain.document_revision + 1,
  });

  const paragraphId = randomUUID();
  const pending = buildDocumentUpdate((await mobileRead()).base, "Mobile", "Delayed edit");
  const diagramId = randomUUID();
  const neighbors = [
    `<!-- multica:block ${diagramId} -->`,
    "```multica-diagram",
    `{"schemaVersion":1,"id":"${diagramId}","kind":"flowchart","nodes":[{"id":"a","type":"rectangle","label":"Start","position":{"x":0,"y":0},"width":180,"height":100}],"edges":[],"future":900719925474099312345}`,
    "```", "", `<!-- multica:block ${randomUUID()} -->`, "",
    "```multica-future", '{"keep":90071992547409931234}', "```", "", "",
  ].join("\n");
  const source = `<!-- multica-document:1 -->\n\n<!-- multica:block ${paragraphId} -->\nStable paragraph\n\n` + neighbors;
  const upgrade = await api.cortexRequest(path + "/content/commit", "POST", {
    base_version: second.version, expected_document_revision: second.document_revision,
    mutation_id: randomUUID(), document_format: 1, body: source,
  });
  expect(upgrade.status).toBe(200);
  const current = await read();
  expect(current).toMatchObject({
    document_format: 1, body: source, title: second.title,
    version: second.version + 1, document_revision: second.document_revision + 1,
  });
  const reader = new TestApiClient();
  const identity = await reader.login(`legacy-reader-${randomUUID()}@multica.ai`, "Legacy reader");
  await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
  reader.setWorkspaceId(doc.workspace_id);
  reader.setWorkspaceSlug(slug);
  expect((await api.cortexRequest(path + "/access", "PUT", {
    scope: "private", scope_role: "view", expected_revision: 1,
    collaborators: [{ user_id: identity.user.id, role: "view" }],
  })).status).toBe(200);
  expect((await reader.cortexRequest(path + "/content")).body.body).toBe(source);
  expect((await reader.cortexRequest(issue, "PUT", stale)).status).toBe(403);
  expect((await reader.cortexRequest(path + "/versions")).status).toBe(403);

  const versions = await read("/versions");
  const rename = { title: "Renamed", expected_document_revision: current.document_revision };
  expect((await api.cortexRequest(issue)).body).toMatchObject({
    description: source, document_revision: current.document_revision,
  });
  expect(await put(stale)).toMatchObject({ status: 409, body: { code: "document_conflict" } });
  expect(await put({ description: "Missing revision" })).toMatchObject({
    status: 409, body: { code: "document_version_required" },
  });
  const upgraded = await mobileRead();
  expect(upgraded.protected).toBe(true);
  expect(upgraded.base.body).toBe(source);
  expect(() => buildDocumentUpdate(upgraded.base, "Mobile", "Flattened")).toThrow();
  // A previously prepared request can arrive after the final mobile read.
  expect(await put(pending)).toMatchObject({ status: 412, body: { code: "document_format_required" } });
  const legacy = {
    expected_document_revision: current.document_revision,
    title_base: current.title, description_base: current.body,
    title: "Mobile", description: "Second edit",
  };
  for (const change of [{ ...rename, description: "Flattened" }, legacy]) {
    expect(await put(change)).toMatchObject({ status: 412, body: { code: "document_format_required" } });
  }
  expect(await read()).toEqual(current);
  expect(await read("/versions")).toEqual(versions);
  expect((await put(rename)).status).toBe(200);
  const renamed = await read();
  expect(renamed).toEqual({ ...current, title: rename.title, version: current.version + 1 });

  await openDocument(doc.id);
  const paragraph = page.locator(`[data-document-body] [data-document-block-id="${paragraphId}"] p`).first();
  await expect(paragraph).toHaveText("Stable paragraph", { timeout: 30000 });
  await paragraph.click();
  await page.keyboard.press("Home");
  const saved = page.waitForResponse((response) =>
    response.request().method() === "POST" && response.url().endsWith(path + "/content/commit"));
  await page.keyboard.insertText("新版 ");
  await page.keyboard.press("Tab");
  expect((await saved).status()).toBe(200);
  const edited = await read();
  expect(edited).toMatchObject({
    version: renamed.version + 1, document_revision: renamed.document_revision + 1,
    document_format: 1, title: rename.title, body: source.replace("Stable paragraph", "新版 Stable paragraph"),
  });
  await page.reload();
  await expect(paragraph).toHaveText("新版 Stable paragraph", { timeout: 30000 });
  for (const snapshot of [base, plain, second, current, renamed, edited]) {
    expect(await read("/versions/" + snapshot.version)).toMatchObject({
      title: snapshot.title, body: snapshot.body, source_hash: snapshot.source_hash,
    });
  }
  expect(await read()).toEqual(edited);
}
