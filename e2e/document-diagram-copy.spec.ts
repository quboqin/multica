import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 } });

test("copies flowchart and UML graphs through the clipboard and edits only the new class", async ({ page, context }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Copy two native graphs", { kind: "doc" });
    const read = async () => (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const base = await read();
    const original = ["flowchart", "uml"].map(kind => {
      const id = crypto.randomUUID();
      const nodes = ["left", "right"].map((name, index) => ({
        id: name, type: kind === "uml" ? "class" : "rectangle", label: name,
        position: { x: index * 240, y: 0 }, width: 180, height: 120,
      }));
      const edges = [{ id: "link", source: "left", target: "right", label: "left", relation: kind === "uml" ? "inheritance" : "arrow", future: "large" }];
      const raw = JSON.stringify({ schemaVersion: 1, id, kind, nodes, edges })
        .replace('"large"', "900719925474099312345");
      return { id, raw };
    });
    const block = (key: string, content: string) => `<!-- multica:block ${key} -->\n${content}\n`;
    const body = "<!-- multica-document:1 -->\n\n" + [
      block(crypto.randomUUID(), "Start here"),
      ...original.map(({ id, raw }) => block(id, "```multica-diagram\n" + raw + "\n```")),
      block(crypto.randomUUID(), "End here"),
    ].join("\n");
    const seeded = await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body, document_format: 1,
    });
    expect(seeded.status).toBe(200);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator('[data-document-body] [contenteditable="true"]').first();
    const graphs = editor.locator("[data-native-diagram]");
    await expect(graphs).toHaveCount(2);
    await editor.getByText("Start here", { exact: true }).click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+c");
    await expect.poll(() => page.evaluate(async (ids) => {
      const item = (await navigator.clipboard.read()).find(entry => entry.types.includes("text/html"));
      if (!item) return false;
      const html = await (await item.getType("text/html")).text();
      return ids.every(id => html.includes(id));
    }, original.map(({ id }) => id))).toBe(true);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
    await expect.poll(() => editor.evaluate(root => {
      const selection = window.getSelection();
      return document.activeElement === root && selection?.isCollapsed &&
        selection.anchorNode?.textContent === "End here" && selection.anchorOffset === "End here".length;
    })).toBe(true);
    await page.keyboard.press("ControlOrMeta+v");
    await expect(graphs).toHaveCount(4);
    await expect.poll(async () => (await read()).version).toBe(base.version + 2);
    const saved = await read();
    const sources = (text: string) => text.split("```multica-diagram\n").slice(1).map(part => part.split("\n```")[0]!);
    const raw = sources(saved.body);
    expect(raw).toHaveLength(4);
    expect(raw.slice(0, 2)).toEqual(original.map(item => item.raw));
    const ids = new Set<string>(["left", "right", "link", ...original.map(item => item.id)]);
    for (const copy of raw.slice(2)) {
      expect(copy).toContain("900719925474099312345");
      const { id, nodes, edges } = JSON.parse(copy);
      expect(saved.body).toContain(`<!-- multica:block ${id} -->`);
      expect(edges).toMatchObject([{ source: nodes[0].id, target: nodes[1].id, label: "left" }]);
      ids.add(id).add(nodes[0].id).add(nodes[1].id).add(edges[0].id);
    }
    expect(ids.size).toBe(13);
    await page.reload();
    await expect(graphs).toHaveCount(4);
    const copy = editor.locator('[data-native-diagram="uml"]').nth(1);
    await copy.locator(".react-flow__node").first().click();
    await copy.getByLabel("Label", { exact: true }).fill("客户副本");
    await expect.poll(async () => (await read()).version).toBe(base.version + 3);
    const updated = sources((await read()).body);
    expect(updated).toEqual([...raw.slice(0, 3), raw[3]!.replace('"label":"left"', '"label":"客户副本"')]);

    const last = JSON.parse(updated[3]!);
    await copy.locator(`.react-flow__node[data-id="${last.nodes[1].id}"]`).click();
    await copy.getByRole("button", { name: "Delete selected", exact: true }).click();
    await expect(copy.locator(".react-flow__node")).toHaveCount(1);
    await expect(copy.locator(".react-flow__edge")).toHaveCount(0);
    await expect.poll(async () => (await read()).version).toBe(base.version + 4);
    const trimmed = sources((await read()).body);
    expect(trimmed).toEqual([...updated.slice(0, 3), JSON.stringify({ ...last, nodes: [last.nodes[0]], edges: [] })]);
    await page.reload();
    await expect(copy.locator(".react-flow__node")).toHaveCount(1);
    await expect(copy.getByText("客户副本", { exact: true })).toBeVisible();
    await copy.screenshot({ path: test.info().outputPath("native-copy-trimmed.png") });
    expect(errors).toEqual([]);
  } finally {
    await api.cleanup();
  }
});
