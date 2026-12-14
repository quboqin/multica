import { selectCodeLine } from "./document-code-selection";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 15000 });
for (const kind of ["flowchart", "uml"] as const) {
  test(`edits, reconnects and reopens native ${kind} source`, async ({
    page,
    context,
  }) => {
    test.setTimeout(150000);
    const api = await createTestApi();
    try {
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue(`Native ${kind}`, {
        kind: "doc",
        description: "Diagram draft",
      });
      await page.goto(`/${slug}/documents/${doc.id}`);
      await page
        .getByRole("button", {
          name: kind === "uml" ? "Insert UML diagram" : "Insert flowchart",
          exact: true,
        })
        .click();
      const canvas = page.locator(`[data-native-diagram="${kind}"]:visible`);
      const shape = kind === "uml" ? "Class" : "Rectangle";
      await canvas.getByRole("button", { name: shape, exact: true }).click();
      await canvas.getByRole("button", { name: shape, exact: true }).click();
      await expect(canvas.locator(".react-flow__node")).toHaveCount(2);
      if (kind === "flowchart")
        for (const shape of ["Rounded rectangle", "Decision", "Text"])
          await canvas
            .getByRole("button", { name: shape, exact: true })
            .click();
      await canvas
        .getByRole("button", { name: "Fit diagram", exact: true })
        .click();
      const first = canvas.locator(".react-flow__node").first(),
        second = canvas.locator(".react-flow__node").nth(1);
      await first.click();
      await canvas.getByLabel("Label", { exact: true }).fill("客户 User");
      if (kind === "uml") {
        await canvas
          .getByLabel("Fields", { exact: true })
          .fill("+ name: string");
        await canvas
          .getByLabel("Methods", { exact: true })
          .fill("+ run(): void");
        await canvas
          .getByLabel("Relationship", { exact: true })
          .selectOption("inheritance");
      }
      await first
        .locator(".react-flow__handle-right")
        .dragTo(second.locator(".react-flow__handle-left"));
      await expect(canvas.locator(".react-flow__edge")).toHaveCount(1);
      await expect(page.getByText("Saved", { exact: true })).toBeVisible();
      const before = (
        await api.cortexRequest(`/api/documents/${doc.id}/content`)
      ).body;
      const decode = (body: string) =>
        JSON.parse(body.split("```multica-diagram\n")[1]!.split("\n```")[0]!);
      const model = decode(before.body);
      expect(model.nodes[0].label).toBe("客户 User");
      expect(model.edges[0]).toMatchObject({
        source: model.nodes[0].id,
        target: model.nodes[1].id,
        relation: kind === "uml" ? "inheritance" : "arrow",
      });
      await context.setOffline(true);
      await first.click();
      await canvas
        .getByLabel("Label", { exact: true })
        .fill("Offline diagram draft");
      const box = await first.boundingBox();
      await page.mouse.move(box!.x + 30, box!.y + 30);
      await page.mouse.down();
      await page.mouse.move(box!.x - 10, box!.y + 60, { steps: 5 });
      await page.mouse.up();
      const resize = await first
        .locator(".react-flow__resize-control.bottom.right.handle")
        .boundingBox();
      await page.mouse.move(
        resize!.x + resize!.width / 2,
        resize!.y + resize!.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(resize!.x + 40, resize!.y + 25, { steps: 5 });
      await page.mouse.up();
      const beforeKeyBody = await page.evaluate(
        (documentId) =>
          JSON.parse(
            Object.entries(localStorage).find(
              ([key]) =>
                key.startsWith("document-draft:1:") && key.includes(documentId),
            )![1],
          ).body,
        doc.id,
      );
      await first.focus();
      await page.keyboard.press("ArrowRight");
      await expect(canvas.getByLabel("Label", { exact: true })).toHaveValue(
        "Offline diagram draft",
      );
      expect(
        (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
      ).toBe(before.body);
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(page.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 15000,
      });
      const after = (
        await api.cortexRequest(`/api/documents/${doc.id}/content`)
      ).body;
      const changed = decode(after.body);
      expect(changed.nodes[0].id).toBe(model.nodes[0].id);
      expect(changed.nodes[0].position).not.toEqual(model.nodes[0].position);
      expect(changed.nodes[0].position.x).toBe(
        decode(beforeKeyBody).nodes[0].position.x + 5,
      );
      expect(changed.nodes[0].width).toBeGreaterThan(model.nodes[0].width);
      expect(changed.nodes[0].height).toBeGreaterThan(model.nodes[0].height);
      expect(changed.nodes[0].label).toBe("Offline diagram draft");
      expect(after.body).not.toContain('"selected"');
      expect(after.body).not.toContain('"viewport"');
      const reloadStartedAt = Date.now();
      const reloadedContent = page.waitForResponse((response) =>
        new URL(response.url()).pathname === `/api/documents/${doc.id}/content` &&
        response.request().method() === "GET" &&
        response.request().timing().startTime >= reloadStartedAt,
      );
      await page.reload();
      expect((await reloadedContent).status()).toBe(200);
      await expect(
        canvas.getByText("Offline diagram draft", { exact: true }),
      ).toBeVisible();
      await expect(canvas.locator(".react-flow__edge")).toHaveCount(1);
      if (kind === "uml") {
        await expect(
          canvas.getByText("+ name: string", { exact: true }),
        ).toBeVisible();
        await expect(
          canvas.getByText("+ run(): void", { exact: true }),
        ).toBeVisible();
      }
      await page.screenshot({
        path: test.info().outputPath(`native-${kind}.png`),
        fullPage: true,
      });
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page
        .getByRole("button", { name: new RegExp(`^v${before.version} ·`) })
        .click();
      await expect(
        canvas.getByText("客户 User", { exact: true }),
      ).toBeVisible();
      await expect(
        canvas.getByRole("button", { name: shape, exact: true }),
      ).toHaveCount(0);
      const print = canvas.locator("[data-document-print-graphic] img");
      await expect(print).toHaveCount(1);
      await print.evaluate(async (image: HTMLImageElement) => image.decode());
      await page
        .getByRole("button", { name: "Restore this version", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Confirm restore", exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: "Confirm restore", exact: true }),
      ).not.toBeVisible();
      await page
        .getByRole("button", { name: "Back to document", exact: true })
        .click();
      await expect(
        canvas.getByText("客户 User", { exact: true }),
      ).toBeVisible();
      expect(
        (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
      ).toBe(before.body);
    } finally {
      await api.cleanup();
    }
  });
}

test("inserts editable Mermaid source, shows syntax failure and restores a saved version", async ({
  page,
}) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page),
      doc = await api.createIssue("Mermaid source and history", {
        kind: "doc",
        description: "Text",
      });
    await page.goto(`/${slug}/documents/${doc.id}`);
    await page
      .getByRole("button", { name: "Insert Mermaid", exact: true })
      .click();
    const block = page.locator(".code-block-wrapper:visible"),
      code = block.locator(":scope > pre code"),
      preview = block.locator(".mermaid-diagram-preview");
    await expect(preview.locator("iframe")).toBeVisible({ timeout: 20000 });
    const replaceEdge = async (previous: string, next: string) => {
      await selectCodeLine(code, previous);
      await page.keyboard.insertText(next);
      await expect(code).toHaveText(`flowchart LR\n${next}`);
    };
    const path = `/api/documents/${doc.id}/content`;
    const committed = (text: string) => page.waitForResponse(response =>
      new URL(response.url()).pathname === path + "/commit" &&
      response.request().method() === "POST" &&
      response.request().postDataJSON().body.includes(text),
    );
    const approved = committed("B[Approved]");
    await replaceEdge("  A[Start] --> B[End]", "  A[客户] --> B[Approved]");
    await expect(preview.frameLocator("iframe").locator("body")).toContainText(
      "Approved",
    );
    expect((await approved).status()).toBe(200);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    const saved = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    expect(saved.document_format).toBe(1);
    expect(saved.body).toContain("A[客户]");
    const writes: string[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname === `${path}/commit` && request.method() === "POST") {
        writes.push(request.postDataJSON().body);
      }
    });
    const invalid = saved.body.replace("A[客户] --> B[Approved]", "A[Unclosed");
    const unchanged = async () => {
      const current = await api.cortexRequest(path);
      expect(current.status).toBe(200);
      expect(current.body).toMatchObject({
        body: saved.body, version: saved.version, document_revision: saved.document_revision,
      });
      expect(writes).toEqual([]);
    };
    await replaceEdge("  A[客户] --> B[Approved]", "  A[Unclosed");
    await expect(preview.locator(".mermaid-diagram-error")).toBeVisible();
    await expect(preview.locator("iframe")).toHaveCount(0);
    await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Resolve document conflict" })).toContainText("Parse error");
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download source", exact: true }).click();
    const file = test.info().outputPath("mermaid-draft.md");
    await (await download).saveAs(file);
    expect(await readFile(file, "utf8")).toBe(invalid);
    await unchanged();
    await page.reload();
    await page.getByRole("button", { name: /^Recover local drafts / }).click();
    await expect(code).toContainText("A[Unclosed");
    await expect(preview.locator(".mermaid-diagram-error")).toBeVisible();
    await unchanged();

    const repaired = saved.body.replace("B[Approved]", "B[Repaired]");
    const synced = committed("B[Repaired]");
    await replaceEdge("  A[Unclosed", "  A[客户] --> B[Repaired]");
    await expect(preview.frameLocator("iframe").locator("body")).toContainText("Repaired");
    expect((await synced).status()).toBe(200);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    expect(writes).toEqual([repaired]);
    expect((await api.cortexRequest(path)).body).toMatchObject({ body: repaired, version: saved.version + 1 });
    // Recovery forks the draft. Remove this test's original only after verifying its repaired copy.
    const recoveries = page.getByRole("region", { name: "Recover local drafts" });
    await expect(recoveries.getByRole("button", { name: /^Recover local drafts / })).toHaveCount(1);
    await recoveries.screenshot({ path: test.info().outputPath("recovery-after-save.png") });
    await recoveries.getByRole("button", { name: "Discard this local draft", exact: true }).click();
    await expect(recoveries).toHaveCount(0);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page
      .getByRole("button", { name: new RegExp(`^v${saved.version} ·`) })
      .click();
    await page
      .getByRole("button", { name: "Restore this version", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Confirm restore", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Confirm restore", exact: true }),
    ).not.toBeVisible();
    await page
      .getByRole("button", { name: "Back to document", exact: true })
      .click();
    await expect(preview.frameLocator("iframe").locator("body")).toContainText(
      "Approved",
    );
    expect(
      (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
    ).toBe(saved.body);
  } finally {
    await api.cleanup();
  }
});
