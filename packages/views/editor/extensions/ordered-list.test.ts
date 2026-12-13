import { Editor } from "@tiptap/core";
import { afterEach, expect, it } from "vitest";
import { createEditorExtensions } from "./index";
import { preprocessMarkdown } from "../utils/preprocess";

let editor: Editor;
afterEach(() => editor.destroy());

function roundTrip(source: string, check: (editor: Editor) => void) {
  editor = new Editor({ extensions: createEditorExtensions({ disableMentions: true }) });
  let body = source;
  for (let pass = 0; pass < 6; pass++) {
    editor.commands.setContent(preprocessMarkdown(body, { cdnDomain: "" }), { contentType: "markdown" });
    editor.state.doc.check();
    check(editor);
    const saved = editor.getMarkdown();
    if (pass) expect(saved).toBe(body);
    body = saved;
  }
}

it.each(["1.", "10.", "a.", "IV)"])("keeps successive paragraphs aligned below %s", marker => {
  const pad = " ".repeat(marker.length + 1);
  roundTrip([
    marker + " Heading", "", pad + "**First**", "", pad + "**Second**",
    "", pad + "[Third](https://example.com)", "", "End",
  ].join("\r\n"), editor => {
    const item = editor.state.doc.firstChild!.firstChild!;
    expect(item.childCount).toBe(4);
    expect(item.child(2).type.name).toBe("paragraph");
    expect(item.child(2).textContent).toBe("Second");
    expect(item.child(2).firstChild!.marks[0]?.type.name).toBe("bold");
    expect(item.child(3).textContent).toBe("Third");
    expect(item.child(3).firstChild!.marks[0]?.type.name).toBe("link");
  });
});

it("preserves extra leading spaces, internal spaces and inline code on soft lines", () => {
  roundTrip("10. Heading\n\n    First\n\n      extra  spaces\n    more   words\u2028 after\n    `a  b`\n\nEnd", editor => {
    const paragraph = editor.state.doc.firstChild!.firstChild!.child(2);
    expect(paragraph.textContent).toBe("  extra  spaces\nmore   words\u2028 after\na  b");
    expect(paragraph.lastChild!.marks[0]?.type.name).toBe("code");
  });
});

it("keeps nested item paragraphs separate from literal code", () => {
  roundTrip("1. Parent\n   1. Child\n\n      One\n\n      **Two**\n\n      ~~~js\n        x\n      ~~~\n\n      Three\n\nEnd", editor => {
    const child = editor.state.doc.firstChild!.firstChild!.child(1).firstChild!;
    expect(child.child(2).textContent).toBe("Two");
    expect(child.child(3).type.name).toBe("codeBlock");
    expect(child.child(3).textContent).toBe("  x");
    expect(child.child(4).textContent).toBe("Three");
  });
});

it("keeps file cards and inline formatting between paragraphs", () => {
  const card = "!file[费用__表__.txt](/api/attachments/019abcde-2222-7111-8111-111111111111/download)";
  roundTrip("1. Item\n\n   First\n\n   " + card + "\n\n   **After**  \n   more\n\nEnd", editor => {
    const item = editor.state.doc.firstChild!.firstChild!;
    expect(item.child(2).type.name).toBe("fileCard");
    expect(item.child(3).textContent).toBe("Aftermore");
    expect(item.child(3).child(1).type.name).toBe("hardBreak");
    expect(editor.getMarkdown()).toContain(card);
  });
});

it("keeps block math lines and relative indentation between continuations", () => {
  roundTrip("1. Item\n\n   First\n\n   $$\n   x +\n     y\n   $$\n\n   **After**\n\nEnd", editor => {
    const item = editor.state.doc.firstChild!.firstChild!;
    const expressions: string[] = [];
    item.forEach(node => {
      if (node.type.name === "blockMath") expressions.push(node.attrs.expression);
    });
    expect(expressions).toEqual(["x +\n  y"]);
    expect(item.lastChild!.textContent).toBe("After");
  });
});

it("keeps the document's reference definitions when retokenizing a continuation", () => {
  editor = new Editor({ extensions: createEditorExtensions({ disableMentions: true }) });
  editor.commands.setContent("1. Item\n\n   First\n\n   [Manual][ref]\n\nEnd\n\n[ref]: /guide", { contentType: "markdown" });
  const link = editor.state.doc.firstChild!.firstChild!.child(2).firstChild!;
  expect(link.text).toBe("Manual");
  expect(link.marks[0]?.attrs.href).toBe("/guide");
});
