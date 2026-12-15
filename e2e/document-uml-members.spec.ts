import { expect, test, type Locator } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 15000 });

test("preserves UML field and method entries across edits, undo and history", async ({ page }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("UML member history", { kind: "doc" });
    const path = `/api/documents/${doc.id}/content`;
    const read = async () => (await api.cortexRequest(path)).body;
    const base = await read();
    const id = crypto.randomUUID();
    const fields = ["+ id: string\r\n  主键", "", "+ name: string", ""];
    const methods = ["+ open()\n  初始化", "", "+ close()\r  关闭"];
    const source = (x: number, attributes = fields, operations = methods) => JSON.stringify({
      schemaVersion: 1, id, kind: "uml",
      nodes: [{
        id: "account", type: "class", label: "Account",
        position: { x, y: 40 }, width: 280, height: 320,
        fields: attributes, methods: operations, extension: "large",
      }],
      edges: [],
    })
    .replace('"large"', "900719925474099312345")
    .replace("主键", "\\u4e3b键")
    .replace("初始化", "\\u521d始化")
    .replaceAll(',"",', ',  "", ');
    const body = documentSourceHeader + "\n\n" + documentBlock(crypto.randomUUID(), "UML member history")
      + documentBlock(id, documentFence("multica-diagram", source(0)));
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
    const canvas = page.locator('[data-native-diagram="uml"]:visible');
    const node = canvas.locator('.react-flow__node[data-id="account"]');
    const attributes = canvas.getByRole("textbox", { name: "Fields", exact: true });
    const operations = canvas.getByRole("textbox", { name: "Methods", exact: true });
    await expect(node).toBeVisible({ timeout: 30000 });
    await node.click();
    await node.focus();
    expect(await saved(() => page.keyboard.press("ArrowRight"), 1)).toBe(source(5));
    const append = async (input: Locator) => {
      await input.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await input.click();
      await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
      await page.keyboard.insertText("新");
      await expect(input).toBeFocused();
    };
    const newFields = [...fields.slice(0, -1), "新"];
    const newMethods = [...methods.slice(0, -1), "+ close()\r  关闭新"];
    const renamed = await saved(() => append(attributes), 2);
    expect(renamed).toBe(source(5, newFields));
    const edited = await saved(() => append(operations), 3);
    expect(edited).toBe(source(5, newFields, newMethods));
    await page.locator('[data-document-body] .tiptap').getByText("UML member history", { exact: true }).click();
    expect(await saved(() => page.keyboard.press("ControlOrMeta+z"), 4)).toBe(renamed);
    expect(await saved(() => page.keyboard.press("ControlOrMeta+Shift+z"), 5)).toBe(edited);
    const confirmed = await read();
    await page.reload();
    await node.focus();
    await page.keyboard.press("Enter");
    await expect(attributes).toHaveValue("+ id: string\n  主键\n\n+ name: string\n新");
    await expect(operations).toHaveValue("+ open()\n  初始化\n\n+ close()\n  关闭新");
    await operations.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await canvas.screenshot({ path: test.info().outputPath("uml-members.png") });
    await operations.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
    expect(await saved(() => page.keyboard.press("Enter"), 6)).toBe(source(5, newFields, [...newMethods, ""]));
    expect(await saved(() => page.keyboard.press("Backspace"), 7)).toBe(edited);
    const before = await read();
    expect(before.body).toBe(confirmed.body);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^v${seed.body.version} ·`) }).click();
    await expect(canvas.getByRole("button", { name: "Fit diagram" })).toBeVisible();
    await node.click();
    await expect(attributes).toHaveAttribute("readonly");
    await expect(operations).toHaveAttribute("readonly");
    await expect(attributes).toHaveValue("+ id: string\n  主键\n\n+ name: string\n");
    await expect(operations).toHaveValue("+ open()\n  初始化\n\n+ close()\n  关闭");
    const current = await read();
    expect(current.body).toBe(before.body);
    expect(current.version).toBe(before.version);
    expect(current.document_revision).toBe(before.document_revision);
    expect(errors).toEqual([]);
  } finally {
    await api.cleanup();
  }
});
