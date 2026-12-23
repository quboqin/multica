import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 15000 });

for (const kind of ["flowchart", "uml"] as const) {
  test(`preserves existing line breaks in ${kind} labels across edits and history`, async ({ page }) => {
    test.setTimeout(180000);
    const api = await createTestApi();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.name));
    try {
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue("Label history", { kind: "doc" });
      const path = `/api/documents/${doc.id}/content`;
      const read = async () => (await api.cortexRequest(path)).body;
      const base = await read();
      const id = crypto.randomUUID();
      const uml = kind === "uml";
      const nodeLabel = uml ? "Account\r\n账户" : "Start\n开始";
      const edgeLabel = uml ? "Parent\n父类" : "Next\r\n下一步";
      const source = (x: number, label: string, relationLabel: string) => JSON.stringify({
        schemaVersion: 1, id, kind,
        nodes: [label, "Target"].map((text, index) => ({
          id: "n" + index, type: uml ? "class" : "rectangle", label: text,
          position: { x: index ? 420 : x, y: 40 }, width: 170, height: 150,
          ...(uml ? { fields: ["+ id"], methods: ["+ open()"] } : {}), extension: "large",
        })),
        edges: [{ id: "link", source: "n0", target: "n1", label: relationLabel, relation: uml ? "inheritance" : "arrow" }],
      }).replaceAll('"large"', "900719925474099312345");
      const body = documentSourceHeader + "\n\n" + documentBlock(crypto.randomUUID(), "Label history")
        + documentBlock(id, documentFence("multica-diagram", source(0, nodeLabel, edgeLabel)));
      const seed = await api.cortexRequest(path + "/commit", "POST", {
        mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
        body, document_format: 1,
      });
      expect(seed.status).toBe(200);
      const saved = async (action: () => Promise<void>, delta: number) => {
        const response = page.waitForResponse("**" + path + "/commit");
        await action();
        expect((await response).status()).toBe(200);
        const current = await read();
        expect(current.version).toBe(seed.body.version + delta);
        return parseDocumentSource(current.body).blocks.find(block => block.id === id)!.payload!;
      };
      await page.goto(`/${slug}/documents/${doc.id}`);
      const canvas = page.locator(`[data-native-diagram="${kind}"]:visible`);
      const first = canvas.locator('.react-flow__node[data-id="n0"]');
      const edge = canvas.locator(".react-flow__edge");
      const label = canvas.getByRole("textbox", { name: "Label", exact: true });
      await expect(first).toBeVisible({ timeout: 30000 });
      await first.click();
      await first.focus();
      const moved = await saved(() => page.keyboard.press("ArrowRight"), 1);
      expect(moved).toBe(source(5, nodeLabel, edgeLabel));
      const append = async () => {
        await label.click();
        await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
        await page.keyboard.insertText("新");
        await expect(label).toBeFocused();
      };
      await expect(label).toHaveValue(nodeLabel.replaceAll("\r\n", "\n"));
      const renamed = await saved(append, 2);
      expect(renamed).toBe(source(5, nodeLabel + "新", edgeLabel));
      await edge.focus();
      await page.keyboard.press("Enter");
      await expect(edge).toHaveClass(/\bselected\b/);
      await expect(label).toHaveValue(edgeLabel.replaceAll("\r\n", "\n"));
      const edited = await saved(append, 3);
      expect(edited).toBe(source(5, nodeLabel + "新", edgeLabel + "新"));
      await page.locator('[data-document-body] .tiptap').getByText("Label history", { exact: true }).click();
      expect(await saved(() => page.keyboard.press("ControlOrMeta+z"), 4)).toBe(renamed);
      expect(await saved(() => page.keyboard.press("ControlOrMeta+Shift+z"), 5)).toBe(edited);
      const before = await read();
      await page.reload();
      await first.click();
      await expect(label).toHaveValue(nodeLabel.replaceAll("\r\n", "\n") + "新");
      await label.scrollIntoViewIfNeeded();
      if (!uml) await canvas.screenshot({ path: test.info().outputPath("flowchart-label.png") });
      if (uml) {
        const methods = canvas.getByRole("textbox", { name: "Methods", exact: true });
        await methods.click();
        await expect(methods).toBeFocused();
        await expect(methods).toHaveValue("+ open()");
      }
      await edge.focus();
      await page.keyboard.press("Enter");
      await expect(label).toHaveValue(edgeLabel.replaceAll("\r\n", "\n") + "新");
      if (uml) {
        await label.scrollIntoViewIfNeeded();
        await canvas.screenshot({ path: test.info().outputPath("uml-edge-label.png") });
      }
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page.getByRole("button", { name: new RegExp(`^v${seed.body.version} ·`) }).click();
      await expect(canvas.getByRole("button", { name: "Fit diagram" })).toBeVisible();
      await first.click();
      await expect(label).toHaveAttribute("readonly");
      await expect(label).toHaveValue(nodeLabel.replaceAll("\r\n", "\n"));
      await edge.focus();
      await page.keyboard.press("Enter");
      await expect(label).toHaveValue(edgeLabel.replaceAll("\r\n", "\n"));
      const current = await read();
      expect(current.body).toBe(before.body);
      expect(current.version).toBe(before.version);
      expect(current.document_revision).toBe(before.document_revision);
      expect(errors).toEqual([]);
    } finally {
      await api.cleanup();
    }
  });
}
