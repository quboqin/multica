import { randomUUID } from "node:crypto";
import { documentBlock, documentBlocks, documentFence, documentSourceHeader, parseDocumentSource } from "../../packages/core/documents/source";
import { selectCodeLine } from "../document-code-selection";
import { createMixedExportFixture } from "../document-export-fixture";
import { loginAsDefault } from "../helpers";
import { test, expect } from "./fixtures";

test.use({ recordDesktop: false });

test("restore a complete Web snapshot and edit its five diagrams in a fresh desktop session", async ({ desktop, page }, info) => {
  const { api, page: native } = desktop;
  const slug = await loginAsDefault(page);
  expect(slug).toBe(desktop.slug);
  const { doc, body } = await createMixedExportFixture(api);
  const path = "/api/documents/" + doc.id;
  const read = async (suffix = "/content") => {
    const result = await api.cortexRequest(path + suffix);
    expect(result.status).toBe(200);
    return result.body;
  };
  const commit = async (value: string) => {
    const base = await read();
    const result = await api.cortexRequest(path + "/content/commit", "POST", {
      mutation_id: randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      document_format: 1, body: value,
    });
    expect(result.status).toBe(200);
    expect(result.body.body).toBe(value);
    return result.body;
  };

  // Reuse the real attachment and diagram payloads but keep each editor full width.
  const blocks = documentBlocks(parseDocumentSource(body));
  const graphics = blocks.filter(b => ["multica-diagram", "plantuml", "mermaid"].includes(b.kind));
  expect(graphics).toHaveLength(5);
  const sheet = blocks.find(b => b.kind === "multica-sheet")!;
  const images = [...body.matchAll(/!\[(?:one|two)\]\(\/api\/attachments\/([^/]+)\/download\)/g)].map(match => match[1]);
  expect(images).toHaveLength(2);
  expect(images[0]).not.toBe(images[1]);
  const textId = randomUUID(), columnsId = randomUUID();
  const columns = ["West", "East"].map(text => ({
    id: randomUUID(), body: documentSourceHeader + "\n\n" + documentBlock(randomUUID(), text),
  }));
  const prefix = (changed: boolean) => [
    documentSourceHeader + "\n\n",
    documentBlock(textId, (changed ? "Revised text" : "Original text") +
      `\n\n![Sample](/api/attachments/${changed ? images[1] : images[0]}/download)`),
    documentBlock(columnsId, documentFence("multica-columns", JSON.stringify({
      schemaVersion: 1, id: columnsId, columns: changed ? [...columns].reverse() : columns,
    }))),
    documentBlock(sheet.id, changed ? sheet.content.replace("=2/10", "=7/10").replace("FFEEDD", "CCEEFF") : sheet.content),
  ].join("");
  const original = graphics.map(block => documentBlock(block.id, block.content)).join("");
  const changed = original.replace("Start]", "Revised]").replace("Hello 中文", "Revised sequence")
    .replace("开始确认", "改后确认").replace("Account 帐号", "Updated 帐号").replaceAll("白板 Canvas", "Updated board");
  const first = await commit(prefix(false) + original);
  const diagramsOnly = await commit(prefix(false) + changed);
  expect((await api.cortexRequest("/api/issues/" + doc.id, "PUT", {
    title: "Revised document", expected_document_revision: diagramsOnly.document_revision,
  })).status).toBe(200);
  const latest = await commit(prefix(true) + changed);
  expect(latest.title).toBe("Revised document");

  await page.goto(`/${slug}/documents/${doc.id}`);
  await page.getByRole("tab", { name: "Versions", exact: true }).click();
  const compare = page.getByRole("switch", { name: "Compare saved versions" });
  await compare.click();
  await page.getByLabel("Left version", { exact: true }).selectOption(String(first.version));
  const right = page.getByLabel("Right version", { exact: true });
  await right.selectOption(String(diagramsOnly.version));
  const diff = page.getByRole("region", { name: "Version comparison" });
  await expect(diff.locator('[data-document-difference="true"]')).toHaveCount(5);
  await right.selectOption(String(latest.version));
  await expect(diff.locator('[data-document-difference="true"]')).toHaveCount(9);
  await expect(diff).toContainText("Original text");
  await expect(diff).toContainText("Revised text");
  await compare.click();
  await page.getByRole("button", { name: new RegExp("^v" + first.version + " ·") }).click();
  await page.getByRole("button", { name: "Restore this version", exact: true }).click();
  await page.getByRole("button", { name: "Confirm restore", exact: true }).click();
  await expect.poll(async () => (await read()).version, { timeout: 20000 }).toBe(latest.version + 1);
  const restored = await read();
  expect(restored).toMatchObject({ title: doc.title, body: first.body, sheets: first.sheets, source_hash: first.source_hash });
  expect(await read("/versions/" + restored.version)).toMatchObject({ action: "restore", restored_from: first.version });
  await page.close();

  await desktop.openDocument(doc.id);
  const editor = native.locator("[data-document-body]").first();
  await expect(editor).toContainText("Original text");
  await expect(editor.locator(".document-column")).toHaveText(["West", "East"]);
  const image = editor.locator(`[data-document-attachment="${images[0]}"] img`);
  await expect(image).toBeVisible();
  await image.evaluate((img: HTMLImageElement) => img.decode());
  const cell = editor.locator('[data-cell-address="A1"]');
  await expect(cell).toHaveText("20.0%");
  await expect(cell).toHaveCSS("font-weight", "700");
  await expect(cell).toHaveCSS("background-color", "rgb(255, 238, 221)");
  await expect(editor.locator(".code-block-wrapper > pre code")).toHaveText([
    "flowchart LR\nA[Start] --> B[End]", "@startuml\nAlice -> Bob: Hello 中文\n@enduml",
  ]);
  let version = restored.version;
  const history = [first, diagramsOnly, latest, restored];
  const edit = async (operation: () => Promise<void>) => {
    const save = native.waitForResponse("**" + path + "/content/commit", { timeout: 25000 });
    await operation();
    const response = await save;
    expect(response.status()).toBe(200);
    version += 1;
    const snapshot = await read();
    expect(snapshot.version).toBe(version);
    history.push(snapshot);
    await expect(native.getByText("Saved", { exact: true })).toBeVisible();
    return snapshot;
  };
  for (const kind of ["flowchart", "uml"]) {
    const diagram = editor.locator(`[data-native-diagram="${kind}"]`);
    const node = diagram.locator(".react-flow__node").first();
    await expect(node).toContainText(kind === "uml" ? "Account 帐号" : "开始确认");
    await node.click();
    await edit(() => diagram.getByLabel("Label", { exact: true }).fill("Restored " + kind));
  }
  const board = editor.getByRole("region", { name: "Whiteboard", exact: true });
  const canvas = board.locator("canvas").first();
  await canvas.scrollIntoViewIfNeeded();
  await board.getByRole("radio", { name: "Rectangle", exact: true }).locator("..").click();
  const box = (await canvas.boundingBox())!;
  await edit(async () => {
    await native.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.35);
    await native.mouse.down();
    await native.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.6, { steps: 5 });
    await native.mouse.up();
  });
  for (const [before, after] of [
    ["A[Start] --> B[End]", "A[Restored] --> B[End]"],
    ["Alice -> Bob: Hello 中文", "Alice -> Bob: Restored"],
  ] as const) {
    const code = editor.locator(".code-block-wrapper > pre code").filter({ hasText: before });
    await selectCodeLine(code, before);
    const previous = history.at(-1)!;
    expect(previous.body).toContain(before);
    const updated = await edit(() => native.keyboard.insertText(after));
    expect(updated.body).toBe(previous.body.replace(before, after));
  }
  const saved = await read();
  const scene = documentBlocks(parseDocumentSource(saved.body)).find(b => b.data?.kind === "excalidraw")!;
  expect(scene.data?.elements).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: "白板 Canvas" }), expect.objectContaining({ type: "rectangle", isDeleted: false }),
  ]));
  await native.reload();
  await expect(editor).toContainText("Restored flowchart");
  await expect(editor).toContainText("Restored uml");
  await expect(editor).toContainText("A[Restored] --> B[End]");
  await expect(editor).toContainText("Alice -> Bob: Restored");
  await expect(canvas).toBeVisible();
  await board.screenshot({ path: info.outputPath("restored-board.png") });
  for (const snapshot of history) {
    expect(await read("/versions/" + snapshot.version)).toMatchObject({ title: snapshot.title, body: snapshot.body });
  }
});
