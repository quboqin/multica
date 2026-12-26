import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { documentBlock, documentFence, documentSourceHeader } from "../packages/core/documents/source";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 15000 });

test("keeps parallel relationships and self-loops individually selectable on the canvas and distinct in print", async ({ page }, info) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Parallel relationships", { kind: "doc" });
    const path = `/api/documents/${doc.id}/content`;
    const base = (await api.cortexRequest(path)).body;
    const id = crypto.randomUUID();
    const links = [
      ["first", "a", "b", "审核完成后签署归档\nSign", "inheritance"],
      ["second", "a", "b", "准备发布\nRelease", "implementation"],
      ["retry", "c", "c", "Retry", "association"],
      ["check", "c", "c", "Check", "inheritance"],
    ] as const;
    const raw = JSON.stringify({
      schemaVersion: 1, id, kind: "uml",
      nodes: ["a", "b", "c"].map((key, index) => ({
        id: key, type: "class", label: key.toUpperCase(),
        position: { x: index === 1 ? 480 : 0, y: index < 2 ? 0 : 250 }, width: 128, height: 96,
      })),
      edges: links.map(([key, source, target, label, relation]) => ({
        id: key, source, target, label, relation,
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
      const edge = text.closest(".react-flow__edge")!;
      const path = edge.querySelector<SVGPathElement>(".react-flow__edge-path")!;
      const box = text.parentElement!.querySelector("rect")!.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return {
        id: edge.getAttribute("data-id"),
        hit: hit?.closest(".react-flow__edge")?.getAttribute("data-id"),
        endY: path.getPointAtLength(path.getTotalLength()).y,
        scale: text.getScreenCTM()!.a,
        top: box.top,
        bottom: box.bottom,
      };
    }));
    await canvas.scrollIntoViewIfNeeded();
    await expect(texts.first()).toBeVisible();
    const check = async () => {
      const rows = await measure();
      expect(rows).toHaveLength(links.length);
      for (const row of rows) expect(row.hit, row.id!).toBe(row.id);
      for (const [a, b] of [["first", "second"], ["retry", "check"]]) {
        const left = rows.find(row => row.id === a)!;
        const right = rows.find(row => row.id === b)!;
        expect(Math.abs(left.endY - right.endY)).toBeGreaterThan(10);
        expect(Math.max(left.top, right.top)).toBeGreaterThan(Math.min(left.bottom, right.bottom));
      }
      return rows[0]!.scale;
    };
    const scale = await check();
    await canvas.screenshot({ path: info.outputPath("parallel.png") });
    const print = canvas.locator("[data-document-print-graphic] img");
    await expect(print).toHaveCount(1);
    const printed = await print.evaluate(async (image: HTMLImageElement) => {
      await image.decode();
      const svg = await (await fetch(image.src)).text();
      const xml = new DOMParser().parseFromString(svg, "image/svg+xml");
      return Array.from(xml.querySelectorAll("[data-export-edge]"), text =>
        Array.from(text.querySelectorAll("tspan"), line => line.textContent),
      );
    });
    expect(printed).toEqual(links.map(([, , , label]) => label.split("\n")));
    await canvas.getByRole("button", { name: "Zoom in" }).click();
    await expect.poll(async () => (await measure())[0]!.scale).toBeGreaterThan(scale);
    await check();
    await canvas.getByRole("button", { name: "Fit diagram" }).click();
    const labelMeasurements = await canvas.locator('[data-id="first"] .react-flow__edge-text').evaluateHandle(node => {
      const text = node as SVGTextElement;
      const measure = text.getBBox;
      let count = 0;
      text.getBBox = function (...args) {
        count++;
        return measure.apply(this, args);
      };
      return () => {
        text.getBBox = measure;
        return { connected: text.isConnected, count };
      };
    });
    const field = canvas.getByRole("textbox", { name: "Label", exact: true });
    for (const [key, , , label] of links) {
      const edge = canvas.locator(`.react-flow__edge[data-id="${key}"]`);
      await edge.focus();
      await page.keyboard.press("Enter");
      await expect(field).toHaveValue(label);
      await page.keyboard.press("Escape");
      await expect(field).toHaveCount(0);
      await edge.locator(".react-flow__edge-textbg").click();
      await expect(edge).toHaveClass(/\bselected\b/);
      await expect(field).toHaveValue(label);
    }
    expect(await labelMeasurements.evaluate(read => read())).toEqual({ connected: true, count: 0 });
    await labelMeasurements.dispose();
    const current = (await api.cortexRequest(path)).body;
    expect(current.body).toBe(body);
    expect(current.version).toBe(seed.body.version);
    expect(current.document_revision).toBe(seed.body.document_revision);
    const node = (key: string) => canvas.locator(`.react-flow__node[data-id="${key}"]`);
    const saved = page.waitForResponse("**" + path + "/commit");
    await node("a").locator(".react-flow__handle-right").dragTo(node("b").locator(".react-flow__handle-left"));
    await expect(canvas.locator(".react-flow__edge")).toHaveCount(5);
    expect((await saved).status()).toBe(200);
    const after = (await api.cortexRequest(path)).body;
    expect(after.version).toBe(seed.body.version + 1);
    const diagram = JSON.parse(after.body.split("```multica-diagram\n")[1]!.split("\n```")[0]!);
    expect(diagram.edges.slice(0, 4)).toEqual(JSON.parse(raw).edges);
    expect(diagram.edges[4]).toMatchObject({ source: "a", target: "b" });
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^v${seed.body.version} ·`) }).click();
    await expect(canvas.getByRole("button", { name: "Fit diagram" })).toBeVisible();
    await expect(canvas.locator(".react-flow__edge")).toHaveCount(4);
    await canvas.scrollIntoViewIfNeeded();
    await check();
    expect((await api.cortexRequest(path)).body.body).toBe(after.body);
    expect(errors).toEqual([]);
  } finally {
    await api.cleanup();
  }
});

test("fits both self-loops above a single class on mount and after zoom", async ({ page }, info) => {
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Single class loops", { kind: "doc" });
    const path = `/api/documents/${doc.id}/content`;
    const base = (await api.cortexRequest(path)).body;
    const id = crypto.randomUUID();
    const raw = JSON.stringify({
      schemaVersion: 1, id, kind: "uml",
      nodes: [{ id: "c", type: "class", label: "C", position: { x: 0, y: 0 }, width: 128, height: 96 }],
      edges: ["retry", "check"].map(key => ({
        id: key, source: "c", target: "c", label: key, relation: "inheritance",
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
    const labels = canvas.locator(".react-flow__edge-textbg");
    await expect(labels).toHaveCount(2, { timeout: 30000 });
    await canvas.scrollIntoViewIfNeeded();
    const check = async () => {
      for (const key of ["retry", "check"]) {
        const edge = canvas.locator(`.react-flow__edge[data-id="${key}"]`);
        const label = edge.locator(".react-flow__edge-textbg");
        // IntersectionObserver rounds fractional SVG areas. Check each
        // border against the actual clipping rectangle before clicking.
        await expect.poll(() => label.evaluate(rect => {
          const view = rect.closest(".react-flow")!.getBoundingClientRect();
          const box = rect.getBoundingClientRect();
          return Math.min(
            box.top - view.top, view.bottom - box.bottom,
            box.left - view.left, view.right - box.right,
          );
        })).toBeGreaterThan(0);
        await label.click();
        await expect(edge).toHaveClass(/\bselected\b/);
      }
    };
    await check();
    await canvas.getByRole("button", { name: "Zoom in" }).click();
    await canvas.getByRole("button", { name: "Fit diagram" }).click();
    await check();
    await canvas.screenshot({ path: info.outputPath("loops.png") });
    const current = (await api.cortexRequest(path)).body;
    expect(current.body).toBe(body);
    expect(current.version).toBe(seed.body.version);
  } finally {
    await api.cleanup();
  }
});
