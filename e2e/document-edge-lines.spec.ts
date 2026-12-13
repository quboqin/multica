import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { documentBlock, documentFence, documentSourceHeader } from "../packages/core/documents/source";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 15000 });

test("keeps multiline relationship labels readable on the canvas and in print", async ({ page }, info) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Edge lines", { kind: "doc" });
    const path = `/api/documents/${doc.id}/content`;
    const base = (await api.cortexRequest(path)).body;
    const id = crypto.randomUUID();
    const links = [
      ["forward", "a", "b", "审核完成\r\nReady for release"],
      ["back", "b", "a", "Return\n退回修改"],
      ["loop", "c", "c", "Retry\r再次检查"],
      ["long", "c", "d", "长标签不应丢失任何一处原始换行\n\nAll steps completed"],
    ] as const;
    const raw = JSON.stringify({
      schemaVersion: 1, id, kind: "uml",
      nodes: ["a", "b", "c", "d"].map((key, index) => ({
        id: key, type: "class", label: key.toUpperCase(),
        position: { x: index % 2 * 480, y: index < 2 ? 0 : 230 }, width: 128, height: 96,
      })),
      edges: links.map(([key, source, target, label]) => ({
        id: key, source, target, label, relation: "inheritance",
      })),
    });
    const body = documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", raw));
    const seed = await api.cortexRequest(path + "/commit", "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body, document_format: 1,
    });
    expect(seed.status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const canvas = page.locator('[data-native-diagram="uml"]:visible');
    const texts = canvas.locator(".react-flow__edge-text");
    await expect(texts).toHaveCount(links.length, { timeout: 30000 });
    const measure = () => texts.evaluateAll(nodes => nodes.map(node => {
      const text = node as SVGTextElement;
      const box = text.getBBox();
      const bg = text.parentElement!.querySelector("rect")!.getBBox();
      const r = text.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        id: text.closest(".react-flow__edge")!.getAttribute("data-id"),
        hit: hit?.closest(".react-flow__edge")?.getAttribute("data-id"),
        first: text.getStartPositionOfChar(0).y,
        last: text.getStartPositionOfChar(text.getNumberOfChars() - 1).y,
        scale: text.getScreenCTM()!.a,
        enclosed:
          bg.x <= box.x && bg.y < box.y &&
          bg.x + bg.width >= box.x + box.width &&
          bg.y + bg.height > box.y + box.height,
      };
    }));
    await expect(texts.first()).toBeVisible();
    await canvas.scrollIntoViewIfNeeded();
    const checkLines = async () => {
      const rows = await measure();
      expect(rows).toHaveLength(links.length);
      for (const [key, , , label] of links) {
        const row = rows.find(item => item.id === key)!;
        expect(row.hit, key).toBe(key);
        expect(row.enclosed, key).toBe(true);
        expect(row.last - row.first, key).toBeGreaterThan(key === "long" ? 20 : 10);
        const edge = canvas.locator(`.react-flow__edge[data-id="${key}"]`);
        await expect(edge).toHaveAttribute("aria-label", label);
      }
      return rows[0]!.scale;
    };
    const scale = await checkLines();
    await canvas.screenshot({ path: info.outputPath("edge-lines.png") });
    await canvas.getByRole("button", { name: "Zoom in" }).click();
    await expect.poll(async () => (await measure())[0]!.scale).toBeGreaterThan(scale);
    await checkLines();
    await canvas.getByRole("button", { name: "Fit diagram" }).click();
    const field = canvas.getByRole("textbox", { name: "Label", exact: true });
    for (const [key, , , label] of links) {
      const edge = canvas.locator(`.react-flow__edge[data-id="${key}"]`);
      if (key === "long") {
        await edge.focus();
        await page.keyboard.press("Enter");
      } else {
        await edge.locator(".react-flow__edge-textbg").click();
      }
      await expect(edge).toHaveClass(/\bselected\b/);
      await expect(field).toHaveValue(label.replace(/\r\n?/g, "\n"));
    }
    const print = canvas.locator("[data-document-print-graphic] img");
    await expect(print).toHaveCount(1);
    const lines = await print.evaluate(async (image: HTMLImageElement) => {
      await image.decode();
      const svg = await (await fetch(image.src)).text();
      const xml = new DOMParser().parseFromString(svg, "image/svg+xml");
      return Array.from(xml.querySelectorAll("[data-export-edge]"), text =>
        Array.from(text.querySelectorAll("tspan"), span => span.textContent),
      );
    });
    expect(lines).toEqual(links.map(([, , , label]) => label.split(/\r\n?|\n/)));
    const current = (await api.cortexRequest(path)).body;
    expect(current.body).toBe(body);
    expect(current.version).toBe(seed.body.version);
    expect(current.document_revision).toBe(seed.body.document_revision);
    expect(errors).toEqual([]);
  } finally {
    await api.cleanup();
  }
});
