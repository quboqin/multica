import { expect, test } from "@playwright/test";
import { documentBlock, documentFence, documentSourceHeader } from "../packages/core/documents/source";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 } });

test("fits the selected diagram version without changing the other comparison pane", async ({ page }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Diagram comparison", { kind: "doc" });
    const path = `/api/documents/${doc.id}/content`;
    let saved = (await api.cortexRequest(path)).body;
    const id = crypto.randomUUID();
    const commit = async (label: string, x: number) => {
      const raw = JSON.stringify({
        schemaVersion: 1, id, kind: "uml",
        nodes: [{ id: "n1", type: "class", label, position: { x, y: 60 }, width: 160, height: 90 }],
        edges: [],
      });
      const result = await api.cortexRequest(path + "/commit", "POST", {
        mutation_id: crypto.randomUUID(), base_version: saved.version,
        expected_document_revision: saved.document_revision, document_format: 1,
        body: documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", raw)),
      });
      expect(result.status).toBe(200);
      expect(result.body.version).toBe(saved.version + 1);
      saved = result.body;
      return String(saved.version);
    };
    const first = await commit("Base", 100);
    const second = await commit("Earlier", 2600);
    const latest = await commit("Latest", 0);
    await page.goto(`/${slug}/documents/${doc.id}`);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("switch", { name: "Compare saved versions" }).click();
    await page.getByLabel("Left version", { exact: true }).selectOption(first);
    const comparison = page.getByRole("region", { name: "Version comparison" });
    const canvases = comparison.locator('[data-native-diagram="uml"]');
    await expect(canvases).toHaveCount(2);
    const left = canvases.first();
    const right = canvases.last();
    const nodes = canvases.locator(".react-flow__node");
    await expect(nodes).toHaveText(["Base", "Latest"]);
    const picker = page.getByLabel("Right version", { exact: true });
    await picker.selectOption(second);
    await expect(nodes).toHaveText(["Base", "Earlier"]);
    await picker.selectOption(latest);
    await expect(nodes).toHaveText(["Base", "Latest"]);
    await nodes.first().click();
    for (const [version, label] of [[second, "Earlier"], [latest, "Latest"]] as const) {
      await picker.selectOption(version);
      await expect(nodes).toHaveText(["Base", label]);
      await expect(nodes.last()).toBeInViewport({ ratio: 0.99 });
      await expect(right.getByRole("textbox", { name: "Label", exact: true })).toHaveCount(0);
      await nodes.last().focus();
      await page.keyboard.press("Enter");
      await expect(right.getByRole("textbox", { name: "Label", exact: true })).toHaveValue(label);
      await expect(left.getByRole("textbox", { name: "Label", exact: true })).toHaveValue("Base");
    }
    await comparison.screenshot({ path: test.info().outputPath("comparison.png") });
    const current = (await api.cortexRequest(path)).body;
    expect(current).toMatchObject({
      body: saved.body, version: saved.version, document_revision: saved.document_revision,
    });
  } finally {
    await api.cleanup();
  }
});
