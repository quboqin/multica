import { expect, test, type Locator } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { readDiagram } from "../packages/core/documents/diagram";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 15000 });

for (const kind of ["flowchart", "uml"] as const) {
  test(`moves and resizes the ${kind} node without losing its extensions on undo and redo`, async ({ page }) => {
    test.setTimeout(180000);
    const api = await createTestApi();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.name));
    try {
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue("Diagram geometry", { kind: "doc" });
      const path = `/api/documents/${doc.id}/content`;
      const read = async () => (await api.cortexRequest(path)).body;
      const base = await read();
      const id = crypto.randomUUID();
      const nodes = ["n1", "n2", "n3"].map((key, i) => ({
        id: key, type: kind === "uml" ? "class" : "rectangle", label: key,
        position: { x: i * 245, y: 60, extension: "large" }, width: 160, height: 90, extra: "large",
      }));
      const edges = [{ id: "e1", source: "n1", target: "n2", label: "", relation: kind === "uml" ? "inheritance" : "arrow" }];
      const source = (first = nodes[0]!) => JSON.stringify({
        schemaVersion: 1, id, kind, nodes: [first, ...nodes.slice(1)], edges,
      }).replaceAll('"large"', "900719925474099312345");
      const body = documentSourceHeader + "\n\n" + documentBlock(crypto.randomUUID(), "Diagram history")
        + documentBlock(id, documentFence("multica-diagram", source()));
      const seed = await api.cortexRequest(path + "/commit", "POST", {
        mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
        body, document_format: 1,
      });
      expect(seed.status).toBe(200);
      await page.goto(`/${slug}/documents/${doc.id}`);
      const canvas = page.locator(`[data-native-diagram="${kind}"]:visible`);
      const first = canvas.locator('.react-flow__node[data-id="n1"]');
      await expect(first).toBeVisible({ timeout: 30000 });
      const drag = async (locator: Locator, dx: number, dy: number) => {
        const box = (await locator.boundingBox())!;
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + dx, y + dy, { steps: 8 });
        await page.mouse.up();
      };
      const saved = async (action: () => Promise<void>, delta: number) => {
        const response = page.waitForResponse("**" + path + "/commit");
        await action();
        expect((await response).status()).toBe(200);
        const current = await read();
        expect(current.version).toBe(seed.body.version + delta);
        const raw = parseDocumentSource(current.body).blocks.find(block => block.id === id)!.payload!;
        const node = readDiagram(raw).nodes[0]!;
        expect(raw).toBe(source({
          ...nodes[0]!, position: { ...nodes[0]!.position, ...node.position },
          width: node.width, height: node.height,
        }));
        return { raw, node, current };
      };
      await first.click();
      const moved = await saved(() => drag(first, 25, 38), 1);
      expect(moved.node.position.x).toBeGreaterThan(0);
      expect(moved.node.position.y).toBeGreaterThan(60);
      expect(moved.node).toMatchObject({ width: 160, height: 90 });
      const handle = first.locator(".react-flow__resize-control.top.left.handle");
      const resized = await saved(() => drag(handle, -17, -20), 2);
      expect(resized.node.width).toBeGreaterThan(160);
      expect(resized.node.height).toBeGreaterThan(90);
      expect(resized.node.position.x + resized.node.width).toBeCloseTo(moved.node.position.x + 160);
      expect(resized.node.position.y + resized.node.height).toBeCloseTo(moved.node.position.y + 90);
      await page.locator('[data-document-body] .tiptap').getByText("Diagram history", { exact: true }).click();
      const undo = await saved(() => page.keyboard.press("ControlOrMeta+z"), 3);
      expect(undo.raw).toBe(moved.raw);
      const redo = await saved(() => page.keyboard.press("ControlOrMeta+Shift+z"), 4);
      expect(redo.raw).toBe(resized.raw);
      await page.reload();
      await expect(first).toBeVisible();
      const edge = canvas.locator(".react-flow__edge");
      await expect(edge).toHaveCount(1);
      const label = canvas.getByLabel("Label", { exact: true });
      const remove = canvas.getByRole("button", { name: "Delete selected" });
      for (const element of [first, edge]) {
        await element.focus();
        await page.keyboard.press("Enter");
        await expect(element).toHaveClass(/\bselected\b/);
        await expect(label).toBeVisible();
        await expect(remove).toBeVisible();
        await expect(element).toBeFocused();
        if (kind === "uml" && element === first)
          await canvas.screenshot({ path: test.info().outputPath("uml-selected.png") });
        await page.keyboard.press("Escape");
        await expect(element).not.toHaveClass(/\bselected\b/);
        await expect(label).toHaveCount(0);
        await expect(remove).toHaveCount(0);
        if (kind === "uml" && element === first)
          await canvas.screenshot({ path: test.info().outputPath("uml-deselected.png") });
      }
      const current = await read();
      expect(current.body).toBe(redo.current.body);
      expect(current.version).toBe(redo.current.version);
      expect(current.document_revision).toBe(redo.current.document_revision);
      expect(errors).toEqual([]);
    } finally {
      await api.cleanup();
    }
  });
}
