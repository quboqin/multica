import { test, expect } from "./fixtures";

for (const target of ["text", "image", "mermaid", "plantuml"] as const) {
  test(`desktop ${target} anchor survives relocation and same-ID restoration`, async ({ desktop }) => {
    const { page, api } = desktop;
    const doc = await api.createIssue(`Desktop ${target} anchor`, { kind: "doc", description: "Initial" });
    const id = crypto.randomUUID();
    const block = (value: string) => `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n${value}\n`;
    let value = "A unique **review phrase** ends here.";
    if (target === "image") {
      const image = await api.uploadOfficeAttachment(doc.id, "anchor.png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGP47+BAFcQwatCoQaMGjRo0atCoQQNvEAAugV3uHENqYgAAAABJRU5ErkJggg==", "base64"));
      value = `![Review image](/api/attachments/${image.id}/download)`;
    } else if (target === "mermaid") value = "```mermaid\nflowchart LR\nA[Review] --> B[Done]\n```";
    else if (target === "plantuml") value = "```plantuml\n@startuml\nAlice -> Bob: Review\n@enduml\n```";
    const commit = async (body: string) => {
      const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
      const result = await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
        body, document_format: 1, mutation_id: crypto.randomUUID(),
        base_version: base.version, expected_document_revision: base.document_revision,
      });
      expect(result.status).toBe(200);
    };
    await commit(block(value));
    await desktop.openDocument(doc.id);
    const source = page.locator(`[data-document-body] [data-document-block-id="${id}"]`);
    if (target === "text") {
      await source.locator("strong").evaluate((el) => {
        const range = document.createRange(); range.selectNodeContents(el);
        window.getSelection()?.removeAllRanges(); window.getSelection()?.addRange(range);
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });
    } else if (target === "image") {
      await source.locator("[data-document-attachment]").click();
      await page.keyboard.press("Escape");
    } else {
      if (target === "plantuml") {
        const preview = source.getByRole("img", { name: "PlantUML", exact: true });
        await expect(preview).toBeVisible();
        await preview.click();
      } else {
        const preview = source.locator("iframe");
        await expect(preview).toBeVisible();
        await preview.scrollIntoViewIfNeeded();
        const bounds = await preview.boundingBox();
        expect(bounds).not.toBeNull();
        // The sandbox is pointer-transparent; the host owns tap and drag.
        const point = { x: bounds!.x + bounds!.width * 0.25, y: bounds!.y + bounds!.height * 0.85 };
        expect(await page.evaluate(({ x, y }) => {
          const hit = document.elementFromPoint(x, y);
          return !!hit?.closest(".mermaid-diagram-scroll") && !hit.closest("button");
        }, point)).toBe(true);
        await page.mouse.click(point.x, point.y);
        await expect(page.getByRole("application")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByRole("application")).toHaveCount(0);
      }
    }
    const kind = target === "text" || target === "image" ? target : "diagram";
    await page.getByRole("button", { name: "Comment on selection", exact: true }).click();
    await expect(page.locator(`[data-document-anchor-draft="${kind}"]`)).toBeVisible();
    const shell = page.getByTestId("comment-composer-shell");
    if (await shell.isVisible()) await shell.click();
    const composer = page.locator('[data-mc="comment-composer"] .ProseMirror');
    await composer.fill(`Review ${target}`);
    await composer.press("ControlOrMeta+Enter");
    const badge = page.locator(`[data-document-comment-anchor="${kind}"]`);
    await expect(badge).toHaveCount(1);
    const roots = (await api.cortexRequest(`/api/issues/${doc.id}/comments`)).body;
    const root = roots.find((c: { document_anchor?: { kind: string } }) => c.document_anchor?.kind === kind);
    expect(root.document_anchor.block_id).toBe(id);
    expect(root.document_anchor.location.valid).toBe(true);
    expect((await api.cortexRequest(`/api/issues/${doc.id}/comments`, "POST", { parent_id: root.id, content: "Inherited desktop reply" })).status).toBe(201);
    const relocated = block(target === "text" ? "Inserted prefix. " + value : value)
      .replace("<!-- multica-document:1 -->", `<!-- multica-document:1 -->\n\n<!-- multica:block ${crypto.randomUUID()} -->\nUnrelated preceding block.\n`);
    await commit(relocated);
    await page.reload();
    const locate = badge.getByRole("button", { name: "Locate source", exact: true });
    await locate.click();
    if (target === "text") await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe("review phrase");
    await commit(block("Target removed."));
    await page.reload();
    await expect(locate).toBeDisabled();
    await expect(page.getByText("Inherited desktop reply", { exact: true })).toBeVisible();
    await commit(block(value));
    await page.reload();
    await expect(locate).toBeEnabled();
    await locate.click();
    await expect(source).toBeInViewport();
  });
}
