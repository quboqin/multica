import { TestApiClient } from "./fixtures";
import { expect, test, type Locator } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createTestApi } from "./helpers";
import { createMixedExportFixture } from "./document-export-fixture";

test.use({
  viewport: { width: 1440, height: 1000 },
  actionTimeout: 20000,
  screenshot: "only-on-failure",
});

test("exports five graphic types and nested columns through the product page", async ({
  page,
}, info) => {
  test.setTimeout(240000);
  test.skip(
    !process.env.OFFICE_PREVIEW_URL || !process.env.PLANTUML_URL,
    "Mixed graphics require private Office and PlantUML converters",
  );
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const workspace = (await api.getWorkspaces())[0]!;
    await page.addInitScript((token) => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, api.getToken());
    const { doc, body } = await createMixedExportFixture(api);
    const current = (
      await api.cortexRequest(`/api/documents/${doc.id}/content`)
    ).body;
    const saved = await api.cortexRequest(
      `/api/documents/${doc.id}/content/commit`,
      "POST",
      {
        mutation_id: crypto.randomUUID(),
        body,
        document_format: 1,
        base_version: current.version,
        expected_document_revision: current.document_revision,
      },
    );
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await page.goto(`/${workspace.slug}/documents/${doc.id}`);
    await expect(page.locator("[data-document-body]").first()).toContainText(
      "全部正文",
      { timeout: 60000 },
    );
    await expect(
      page.getByRole("img", { name: "PlantUML", exact: true }).first(),
    ).toBeVisible({ timeout: 30000 });
    // A new preview can look identical while competing for the renderer.
    const preview = await page.locator(".ProseMirror [data-document-plantuml]").elementHandle();
    if (!preview) throw new Error("Missing editor PlantUML preview");
    for (const [label, extension] of [
      ["DOCX", "docx"],
      ["Markdown ZIP", "zip"],
      ["PDF", "pdf"],
    ]) {
      await page
        .getByRole("button", { name: "Export document", exact: true })
        .click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await expect.poll(() => preview.evaluate(node =>
        node.isConnected && !!node.closest('[aria-hidden="true"]'),
      )).toBe(true);
      const download = page.waitForEvent("download", { timeout: 120000 });
      await page.getByRole("button", { name: label, exact: true }).click();
      const file = await download;
      const output = info.outputPath("mixed." + extension);
      await file.saveAs(output);
      const bytes = readFileSync(output);
      expect(bytes.subarray(0, extension === "pdf" ? 5 : 2).toString()).toBe(
        extension === "pdf" ? "%PDF-" : "PK",
      );
      expect(bytes.length).toBeGreaterThan(1000);
      await expect(page.getByRole("dialog")).toBeHidden();
      await expect.poll(() => preview.evaluate(node =>
        node.isConnected && !node.closest('[aria-hidden="true"]') && !!node.querySelector("img"),
      )).toBe(true);
    }
    await page.screenshot({
      path: info.outputPath("mixed-product-page.png"),
      animations: "disabled",
    });
    const after = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    expect(after.body).toBe(body);
    expect(after.version).toBe(saved.body.version);
    expect(after.document_revision).toBe(saved.body.document_revision);
    expect(errors).toEqual([]);
  } finally {
    await api.cleanup();
  }
});
test("downloads fixed DOCX and Markdown ZIP with actual images and private PDF", async ({
  page, browser,
}, info) => {
  test.setTimeout(240000);
  test.skip(
    !process.env.OFFICE_PREVIEW_URL,
    "Mixed export verification requires the private Gotenberg service",
  );
  const api = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const slug = (await api.getWorkspaces())[0]!.slug;
    await page.addInitScript((token) => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, api.getToken());
    const doc = await api.createIssue("Export 中文 fixture", {
      kind: "doc",
      description: "Initial",
    });
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGP47+BAFcQwatCoQaMGjRo0atCoQQNvEAAugV3uHENqYgAAAABJRU5ErkJggg==",
      "base64",
    );
    const a = await api.uploadOfficeAttachment(doc.id, "same.png", png);
    const b = await api.uploadOfficeAttachment(doc.id, "same.png", png);
    const current = (
      await api.cortexRequest(`/api/documents/${doc.id}/content`)
    ).body;
    const repeated = "\t~~~mermaid\n\tflowchart LR\n\tA[Left] --> B[Right]\n\t~~~";
    const list = [
      "a. LIST_FIRST", repeated,
      "IV) LIST_MIDDLE", " $$", " x", " ~~~plantuml", " LIST_FORMULA_ONLY", " ~~~", " $$",
      "mix. LIST_LAST", repeated,
      "", "Nested examples", "",
      "1. Deep parent", "", "   a. Deep child", "", "      IV) Deep leaf", "",
      "          > Deep quote", "          > ~~~mermaid", "          > flowchart LR",
      "          >   G-->H", "          > ~~~", "", "      > Deep return", "", "   > Deep outer", "",
      "Peer examples", "",
      "1. Peer parent", "", "   a. Peer first", "", "      > Peer quote", "   b. Peer second", "",
      "   > Peer outer", "", "Other examples", "",
      "10. Alphabet parent", "", "    a. Alphabet child", "", "       > Alphabet note", "",
      "    > Alphabet return", "", "Next example", "",
      "IV) Roman parent", "", "    IV) Roman child", "", "        > Roman note", "",
      "        > ~~~mermaid", "        > flowchart LR", "        >   E-->F", "        > ~~~", "",
      "    > Roman return", "", "Diagram example",
      "", "IV) QUOTED_ITEM", "", "    1. Subitem", "",
      "       > ~~~mermaid", "       > flowchart LR", "       >   C-->D", "       > ~~~",
      "", "    > QUOTED_TAIL",
    ].join("\n");
    const body = `# Full heading\n\n完整正文 **Bold** and *italic*.\n\n1. First item\n2. Second item\n\n| Value | Result |\n| --- | --- |\n| 2 + 3 | 5 |\n\n![First image](/api/attachments/${a.id}/download)\n\n![Second image](/api/attachments/${b.id}/download)\n\n\x60\x60\x60mermaid\nflowchart LR\nA[Start] --> B[Finish]\n\x60\x60\x60\n\n$$\nx\n~~~mermaid\nFORMULA_LITERAL_M\n~~~\n~~~plantuml\nFORMULA_LITERAL_P\n~~~\n$$\n\n${list}\n\nLast paragraph.`;
    const saved = await api.cortexRequest(
      `/api/documents/${doc.id}/content/commit`,
      "POST",
      {
        mutation_id: crypto.randomUUID(),
        body,
        document_format: 0,
        base_version: current.version,
        expected_document_revision: current.document_revision,
      },
    );
    expect(saved.status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    await expect(page.locator("[data-document-body]").first()).toContainText(
      "Full heading",
      { timeout: 60000 },
    );
    const formats = [
      { label: "DOCX", extension: "docx" },
      { label: "Markdown ZIP", extension: "zip" },
      { label: "PDF", extension: "pdf" },
    ];
    for (const format of formats) {
      await page
        .getByRole("button", { name: "Export document", exact: true })
        .click();
      await expect(page.getByRole("dialog")).toBeVisible();
      if (format.extension === "docx")
        await page.screenshot({
          path: info.outputPath("document-export-menu.png"),
          animations: "disabled",
        });
      const downloaded = page.waitForEvent("download", { timeout: 120000 });
      await page
        .getByRole("button", { name: format.label, exact: true })
        .click();
      const file = await downloaded;
      expect(file.suggestedFilename()).toBe(
        `Export 中文 fixture-v${saved.body.version}.${format.extension}`,
      );
      const path = info.outputPath("document." + format.extension);
      await file.saveAs(path);
      const bytes = readFileSync(path);
      expect(
        bytes.subarray(0, format.extension === "pdf" ? 5 : 2).toString(),
      ).toBe(format.extension === "pdf" ? "%PDF-" : "PK");
      expect(bytes.length).toBeGreaterThan(1000);
      if (format.extension === "zip") {
        for (const n of [1, 2, 3, 4, 5, 6])
          expect(bytes.includes(Buffer.from(`assets/diagram-${n}.png`))).toBe(true);
        expect(bytes.includes(Buffer.from("assets/diagram-7.png"))).toBe(false);
      }
      await expect(page.getByRole("dialog")).toBeHidden();
    }
    const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
    const parent = editor.locator("li").filter({ hasText: "QUOTED_ITEM" });
    await expect(parent.locator(":scope > ol > li")).toContainText("Subitem");
    await expect(parent.locator(":scope > blockquote")).toContainText("QUOTED_TAIL");

    const checkNested = async (root: Locator, editing = false) => {
      const deep = root.locator("li").filter({ hasText: "Deep parent" });
      const middle = deep.locator(":scope > ol > li");
      const leaf = middle.locator(":scope > ol > li");
      await expect(leaf).toContainText(editing ? "Deep leaf" : "IV) Deep leaf");
      const deepQuotes = leaf.locator(":scope > blockquote");
      await expect(deepQuotes).toHaveCount(1);
      await expect(deepQuotes.locator(":scope > p").first()).toHaveText("Deep quote");
      if (!editing) {
        await leaf.scrollIntoViewIfNeeded();
        const frame = deepQuotes.locator(".mermaid-diagram-frame");
        await expect(frame).toBeVisible();
        await expect(frame).toHaveAttribute("srcdoc", /<svg/);
      }
      await expect(middle.locator(":scope > blockquote")).toHaveText("Deep return");
      await expect(deep.locator(":scope > blockquote")).toHaveText("Deep outer");
      const peer = root.locator("li").filter({ hasText: "Peer parent" });
      const siblings = peer.locator(":scope > ol > li");
      await expect(siblings).toHaveCount(2);
      await expect(siblings.first().locator(":scope > blockquote")).toHaveText("Peer quote");
      await expect(siblings.nth(1)).toHaveText(editing ? "Peer second" : "b. Peer second");
      await expect(peer.locator(":scope > blockquote")).toHaveText("Peer outer");
      for (const [title, marker] of [["Alphabet", "a."], ["Roman", "IV)"]] as const) {
        const outer = root.locator("li").filter({ hasText: title + " parent" });
        const child = outer.locator(":scope > ol > li");
        await expect(child).toContainText((editing ? "" : marker + " ") + title + " child");
        const quotes = child.locator(":scope > blockquote");
        await expect(quotes.first()).toHaveText(title + " note");
        if (title === "Roman" && !editing) {
          await expect(quotes).toHaveCount(2);
          await child.scrollIntoViewIfNeeded();
          const frame = quotes.nth(1).locator(".mermaid-diagram-frame");
          await expect(frame).toBeVisible();
          await expect(frame).toHaveAttribute("srcdoc", /<svg/);
        }
        await expect(outer.locator(":scope > blockquote")).toHaveText(title + " return");
      }
    };
    await checkNested(editor, true);
    const history = page.getByRole("region", { name: "Version preview", exact: true }).locator("article");
    const openSavedVersion = async () => {
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page.getByRole("button", { name: new RegExp("^v" + saved.body.version + " ·") }).click();
      await expect(history).toContainText("Nested examples");
    };
    await openSavedVersion();
    const item = history.locator("li").filter({ hasText: "IV) QUOTED_ITEM" });
    await expect(item.locator(":scope > ol > li")).toContainText("Subitem");
    await expect(item.locator(":scope > blockquote")).toHaveText("QUOTED_TAIL");
    await expect(item.locator(":scope > ol > li > blockquote")).toHaveCount(1);
    await item.scrollIntoViewIfNeeded();
    const graphic = item.locator(":scope > ol > li > blockquote .mermaid-diagram-frame");
    await expect(graphic).toBeVisible();
    await expect(graphic).toHaveAttribute("srcdoc", /<svg/);
    await item.screenshot({ path: info.outputPath("typed-list.png"), animations: "disabled" });
    const identity = await reader.login(`list-${crypto.randomUUID()}@e2e.test`, "List reader");
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const access = await api.cortexRequest("/api/documents/" + doc.id + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: identity.user.id, role: "view" }],
    });
    expect(access.status).toBe(200);
    const viewer = await context.newPage();
    await viewer.addInitScript(token => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, reader.getToken());
    const content = viewer.waitForResponse(response =>
      new URL(response.url()).pathname === "/api/documents/" + doc.id + "/content" &&
      response.request().method() === "GET",
    );
    await viewer.goto(page.url());
    expect((await content).status()).toBe(200);
    const article = viewer.locator("[data-document-body]");
    await expect(article).toContainText("Nested examples");
    await checkNested(article);
    await expect(article.locator('[contenteditable="true"]')).toHaveCount(0);
    // Sharing invalidates the owner's document session and closes the preview.
    // Reopen the same saved version after access has been verified again.
    await openSavedVersion();
    await checkNested(history);
    await history.locator("li").filter({ hasText: "Deep parent" }).screenshot({
      path: info.outputPath("typed-depth.png"), animations: "disabled",
    });
    await history.locator("li").filter({ hasText: "Roman parent" }).screenshot({
      path: info.outputPath("typed-children.png"), animations: "disabled",
    });
    const after = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    expect(after.version).toBe(saved.body.version);
    expect(after.document_revision).toBe(saved.body.document_revision);
    expect(after.body).toBe(body);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await reader.cleanup();
    await api.cleanup();
  }
});
