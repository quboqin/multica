import { Editor } from "@tiptap/core";
import { expect, it } from "vitest";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "@multica/core/documents/source";
import { createEditorExtensions } from "./index";
import { parseDocumentEditorSource } from "./document-source";

const header = documentSourceHeader + "\n\n";
const card = "!file[预算__原文__.txt](/api/attachments/019abcde-2222-7111-8111-111111111111/download)";

it.each(["editor", "tokenizer"])("keeps file cards inside valid structured list items through the %s", (path) => {
  const intro = "Long paragraph ".repeat(300) + "\n\n";
  const numbered = documentBlock(crypto.randomUUID(), intro + "1. " + card + "\n2. next\n\n" + intro + "Last paragraph");
  const list = header + documentBlock(crypto.randomUUID(), "- Before\n  " + card + "\n  **After**");
  const id = crypto.randomUUID();
  const sibling = header + documentBlock(crypto.randomUUID(), "~~~text\n" + card + "\n~~~");
  const source = header + numbered + documentBlock(id, documentFence("multica-columns", JSON.stringify({
    schemaVersion: 1, id, columns: [
      { id: crypto.randomUUID(), body: list.replaceAll("\n", "\r\n") },
      { id: crypto.randomUUID(), body: sibling },
    ],
  })));
  const editor = new Editor({ extensions: createEditorExtensions({ documentMode: true, disableMentions: true }) });
  function load(body: string) {
    if (path === "editor") {
      editor.commands.setContent(parseDocumentEditorSource(body, text => editor.markdown!.parse(text)), { emitUpdate: false });
    } else {
      editor.commands.setContent(body, { contentType: "markdown", emitUpdate: false });
    }
    const doc = editor.state.doc;
    const cards: string[] = [];
    const code: string[] = [];
    doc.descendants((node, pos) => {
      if (node.type.name === "fileCard") cards.push(doc.resolve(pos).node(-1).type.name);
      if (node.type.name === "codeBlock") code.push(node.textContent);
    });
    expect(doc.textContent).toContain("Last paragraph");
    expect(cards).toEqual(["orderedList", "bulletList"]);
    expect(editor.getHTML()).toContain("<strong>After");
    expect(code).toEqual([card]);
    editor.state.doc.check();
  }
  try {
    load(source);
    expect(editor.getMarkdown()).toBe(source);
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === "After") editor.commands.insertContentAt(pos + 5, "中文");
    });
    const edited = editor.getMarkdown();
    expect(edited).toContain("After中文");
    const parsed = parseDocumentSource(edited);
    expect(parsed.blocks[0]!.raw).toBe(numbered);
    expect(parsed.blocks[1]!.columns![1]!.body).toBe(sibling);
    load(edited);
    expect(editor.getMarkdown()).toBe(edited);
  } finally {
    editor.destroy();
  }
});
