import { randomUUID } from "node:crypto";
import { documentBlock, documentFence, documentSourceHeader } from "../../packages/core/documents/source";
import { loginAsDefault } from "../helpers";
import { test, expect } from "./fixtures";

test.use({ recordDesktop: false });

test("Web and desktop step through only the differences between two stored versions", async ({ desktop, page }, info) => {
  const { api } = desktop;
  const slug = await loginAsDefault(page);
  expect(slug).toBe(desktop.slug);
  const doc = await api.createIssue("Review diagram", { kind: "doc", description: "Initial" });
  const path = `/api/documents/${doc.id}/content`;
  const stable = documentBlock(randomUUID(), "Shared paragraph");
  const id = randomUUID();
  const diagram = (label: string) => documentBlock(id, documentFence("multica-diagram", JSON.stringify({
    schemaVersion: 1, id, kind: "uml", edges: [],
    nodes: [{ id: "n1", type: "class", label, position: { x: 40, y: 60 }, width: 160, height: 90 }],
  })));
  const read = async () => {
    const result = await api.cortexRequest(path);
    expect(result.status).toBe(200);
    return result.body;
  };
  const commit = async (blocks: string) => {
    const base = await read();
    const result = await api.cortexRequest(path + "/commit", "POST", {
      mutation_id: randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      document_format: 1, body: documentSourceHeader + "\n\n" + blocks,
    });
    expect(result.status).toBe(200);
    expect(result.body.version).toBe(base.version + 1);
    return String(result.body.version);
  };
  const first = await commit(documentBlock(randomUUID(), "Old paragraph") + stable + diagram("Draft"));
  const second = await commit(stable + diagram("Review") + documentBlock(randomUUID(), "New paragraph"));
  await commit(documentBlock(randomUUID(), "Latest paragraph") + diagram("Published"));
  const current = await read();
  await page.goto(`/${slug}/documents/${doc.id}`);
  await desktop.openDocument(doc.id);
  for (const client of [page, desktop.page]) {
    await expect(client.locator("[data-document-body]").first()).toContainText("Latest paragraph");
    await client.getByRole("tab", { name: "Versions", exact: true }).click();
    await client.getByRole("switch", { name: "Compare saved versions" }).click();
    await client.getByLabel("Left version", { exact: true }).selectOption(first);
    await client.getByLabel("Right version", { exact: true }).selectOption(second);
    const region = client.getByRole("region", { name: "Version comparison" });
    const rows = region.locator("section[data-document-difference]");
    await expect(rows.locator(":scope > p")).toHaveText(["Removed", "Unchanged", "Modified", "Added"]);
    const absent = "Not present in this version";
    for (const [version, expected] of [
      [first, ["Old paragraph", "Shared paragraph", "Draft", absent]],
      [second, [absent, "Shared paragraph", "Review", "New paragraph"]],
    ] as const) {
      const cells = rows.getByRole("article", { name: "v" + version, exact: true });
      await expect(cells).toContainText([...expected]);
      await expect(cells.nth(2).locator(".react-flow__node")).toHaveText(expected[2]);
    }
    await expect(region).not.toContainText(/Latest paragraph|Published/);
    await expect(rows.nth(1)).toHaveAttribute("data-document-difference", "false");
    await expect(region.locator('[data-document-difference="true"]')).toHaveCount(3);
    const next = region.getByRole("button", { name: "Next difference", exact: true });
    for (const index of [0, 2, 3, 0]) {
      await next.click();
      await expect(rows.nth(index)).toBeFocused();
      await expect(rows.nth(index)).toBeInViewport();
    }
    await region.screenshot({ path: info.outputPath(client === page ? "web.png" : "desktop.png") });
    expect(await read()).toEqual(current);
  }
});
