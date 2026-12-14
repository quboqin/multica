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

it.each(["1.", "10.", "a.", "IV)"])("retains extra spaces on soft and hard lines of a single paragraph under %s", marker => {
  const pad = " ".repeat(marker.length + 1);
  roundTrip([
    marker + " Start", pad + "  soft  line  ", pad + "  hard", pad + "`x  y`", "", "End",
  ].join("\r\n"), editor => {
    const item = editor.state.doc.child(0).child(0);
    expect(item.childCount).toBe(1);
    const paragraph = item.child(0);
    expect(paragraph.child(0).text).toBe("Start\n  soft  line");
    expect(paragraph.child(1).type.name).toBe("hardBreak");
    expect(paragraph.child(2).text).toBe("  hard\n");
    expect(paragraph.lastChild!.marks[0]?.type.name).toBe("code");
    expect(editor.getMarkdown().split("\n").slice(1)).toEqual([
      pad + "  soft  line  ", pad + "  hard", pad + "`x  y`", "", "End",
    ]);
  });
});

it("uses the emitted number width across 9 and 10 and leaves lazy text intact", () => {
  roundTrip("9. Nine\nlazy\n1. Ten\n   aligned\n\n   **More**\n\n   - child", editor => {
    const list = editor.state.doc.child(0);
    expect(list.child(0).child(0).textContent).toBe("Nine\nlazy");
    expect(list.child(1).child(0).textContent).toBe("Ten\naligned");
    expect(list.child(1).child(1).firstChild!.marks[0]?.type.name).toBe("bold");
    expect(list.child(1).child(2).type.name).toBe("bulletList");
    expect(editor.getMarkdown()).toContain("9. Nine\n   lazy\n10. Ten\n    aligned");
  });
});

it("aligns a nested main paragraph once without altering its following literal code", () => {
  roundTrip("1. Parent\n   10. Child\n         extra\n\n       ~~~js\n         code\n       ~~~", editor => {
    const child = editor.state.doc.child(0).child(0).child(1).child(0);
    expect(child.child(0).textContent).toBe("Child\n  extra");
    expect(child.child(1).type.name).toBe("codeBlock");
    expect(child.child(1).textContent).toBe("  code");
  });
});

it.each(["1.", "10.", "a.", "IV)"])("returns from a nested %s to the parent's paragraph", marker => {
  const pad = " ".repeat(marker.length + 1);
  roundTrip([
    marker + " Heading", "", pad + "10. Child", "", pad + "    *Detail*", "",
    pad + "**Parent**", pad + "tail", "", "End",
  ].join("\r\n"), editor => {
    const parent = editor.state.doc.firstChild!.firstChild!;
    const child = parent.child(1).firstChild!;
    expect(child.childCount).toBe(2);
    expect(child.child(1).textContent).toBe("Detail");
    expect(parent.child(2).textContent).toBe("Parent\ntail");
    expect(parent.child(2).firstChild!.marks[0]?.type.name).toBe("bold");
    expect(editor.getMarkdown()).toContain("Heading\n" + pad + "\n" + pad + "10. Child");
  });
});

it("keeps repeated paragraphs at each actual level and a later child list in order", () => {
  roundTrip([
    "1. A", "   1. B", "      1. C", "", "         **Same**", "", "      **Same**",
    "", "   **Same**", "", "   2. D", "", "End",
  ].join("\n"), editor => {
    const parent = editor.state.doc.firstChild!.firstChild!;
    const child = parent.child(1).firstChild!;
    const grandchild = child.child(1).firstChild!;
    expect(grandchild.childCount).toBe(2);
    expect(grandchild.child(1).textContent).toBe("Same");
    expect(child.child(2).textContent).toBe("Same");
    expect(parent.child(2).textContent).toBe("Same");
    expect(parent.child(3).attrs.start).toBe(2);
    expect(parent.child(3).textContent).toBe("D");
  });
});

it("keeps literal code and a genuine continuation on the child before returning to the parent", () => {
  roundTrip([
    "1. Heading", "   1. Child", "", "      ~~~js", "        code", "      ~~~", "",
    "      **Child**", "", "   **Parent**", "", "End",
  ].join("\n"), editor => {
    const parent = editor.state.doc.firstChild!.firstChild!;
    const child = parent.child(1).firstChild!;
    expect(child.child(1).type.name).toBe("codeBlock");
    expect(child.child(1).textContent).toBe("  code");
    expect(child.child(2).textContent).toBe("Child");
    expect(parent.child(2).textContent).toBe("Parent");
  });
});

it.each(["1.", "10.", "a.", "IV)"])("keeps code before, inside and after a nested list under %s", marker => {
  const pad = " ".repeat(marker.length + 1);
  roundTrip([
    marker + " Heading", "", pad + "~~~text", pad + "  before", pad + "~~~", "",
    pad + "10. Child", "", pad + "    *Detail*", "",
    pad + "    ~~~text", pad + "      same", pad + "    ~~~", "",
    pad + "```text", pad + "  same", pad + "```", "",
    pad + "**Parent**", "", pad + "~~~js", pad + "  first  ", "", pad + "\tlast", pad + "~~~", "", "End",
  ].join("\r\n"), editor => {
    const parent = editor.state.doc.firstChild!.firstChild!;
    const child = parent.child(2).firstChild!;
    expect(parent.child(1).textContent).toBe("  before");
    expect(child.childCount).toBe(3);
    expect(child.child(2).textContent).toBe("  same");
    expect(parent.child(3).type.name).toBe("codeBlock");
    expect(parent.child(3).textContent).toBe("  same");
    expect(parent.child(4).textContent).toBe("Parent");
    expect(parent.child(5).textContent).toBe("  first  \n\n\tlast");
  });
});

it("returns literal fences to successive ancestors without a blank line before the fence", () => {
  roundTrip([
    "1. First", "   1. Second", "      1. Third", "", "         ~~~js", "           code", "         ~~~",
    "      ~~~js", "        code", "      ~~~", "   ~~~js", "     code", "   ~~~", "", "End",
  ].join("\n"), editor => {
    let item = editor.state.doc.firstChild!.firstChild!;
    for (let level = 1; level <= 3; level++) {
      expect(item.lastChild!.type.name).toBe("codeBlock");
      expect(item.lastChild!.textContent).toBe("  code");
      if (level < 3) item = item.child(1).firstChild!;
    }
  });
});

it.each(["1.", "10.", "a.", "IV)"])("separates child and parent quotes and headings under %s", marker => {
  const pad = " ".repeat(marker.length + 1);
  roundTrip([
    marker + " Heading", "", pad + "10. Child", "", pad + "    ### Same", "",
    pad + "    > **Same**", "", pad + "> **Same**", pad + "> continued", "",
    pad + "### Same", "", "End",
  ].join("\r\n"), editor => {
    const parent = editor.state.doc.firstChild!.firstChild!;
    const child = parent.child(1).firstChild!;
    expect(child.childCount).toBe(3);
    expect(child.child(1).attrs.level).toBe(3);
    expect(child.child(2).textContent).toBe("Same");
    expect(parent.child(2).type.name).toBe("blockquote");
    expect(parent.child(2).textContent).toBe("Same\ncontinued");
    expect(parent.child(2).firstChild!.firstChild!.marks[0]?.type.name).toBe("bold");
    expect(parent.child(3).attrs.level).toBe(3);
  });
});

it("returns a heading without promoting quoted or fenced heading text", () => {
  roundTrip([
    "1. Parent", "   1. Child", "", "      ### Child title", "   ### Parent title", "",
    "   > ### Quoted", "   >", "   > ~~~text", "   >   ### literal", "   > > literal", "   > ~~~", "", "End",
  ].join("\n"), editor => {
    const parent = editor.state.doc.firstChild!.firstChild!;
    const child = parent.child(1).firstChild!;
    expect(child.childCount).toBe(2);
    expect(child.child(1).textContent).toBe("Child title");
    expect(parent.child(2).textContent).toBe("Parent title");
    expect(parent.child(3).child(0).textContent).toBe("Quoted");
    expect(parent.child(3).child(1).type.name).toBe("codeBlock");
    expect(parent.child(3).child(1).textContent).toBe("  ### literal\n> literal");
  });
});

it("splits adjacent quotes only where their list owner changes", () => {
  roundTrip([
    "1. A", "   1. B", "      1. C", "", "          > C", "         > C2",
    "      > B", "   > A", "   > A2", "", "End",
  ].join("\n"), editor => {
    const a = editor.state.doc.firstChild!.firstChild!;
    const b = a.child(1).firstChild!;
    expect(a.child(2).textContent).toBe("A\nA2");
    expect(b.child(2).textContent).toBe("B");
    expect(b.child(1).firstChild!.child(1).textContent).toBe("C\nC2");
  });
});

it("keeps an unmarked lazy continuation in the child quote", () => {
  roundTrip("1. Parent\n   1. Child\n\n      > Inner\n   continued\n\n   > Outer\n\nEnd", editor => {
    const parent = editor.state.doc.firstChild!.firstChild!;
    expect(parent.child(1).firstChild!.child(1).textContent).toBe("Inner\ncontinued");
    expect(parent.child(2).textContent).toBe("Outer");
  });
});

it.each(["a.", "A.", "i.", "I."])("separates a nested %s marker from its parent paragraph", marker => {
  roundTrip(["1. Parent", "", "   " + marker + " Child", "", "      > Note", "", "End"].join("\n"), editor => {
    const parent = editor.state.doc.child(0).child(0);
    expect(parent.child(1).type.name).toBe("orderedList");
    const lines = editor.getMarkdown().split("\n");
    expect(lines[0]).toBe("1. Parent");
    expect(lines[1]).toMatch(/^ *$/);
    expect(lines[2]).toBe("   " + marker + " Child");
  });
});

for (const parent of ["- Parent", "- [ ] Parent", "- [x] Parent", ""]) {
  for (const marker of ["1.", "10."]) {
    it(`keeps the code boundary after a quote in ${parent || "a root list"} / ${marker}`, () => {
      const prefix = parent ? "  " : "";
      const pad = prefix + " ".repeat(marker.length + 1);
      const blocks = [0, 1, 2, 3, 4, 5].flatMap(extra => [
        "", pad + "> Note", "", pad + " ".repeat(extra) + "**Detail**",
      ]);
      roundTrip([...(parent ? [parent, ""] : []), prefix + marker + " Child", ...blocks, "", "End"].join("\r\n"), editor => {
        const list = editor.state.doc.firstChild!;
        const item = (parent ? list.firstChild!.child(1) : list).firstChild!;
        for (let extra = 0; extra < 6; extra++) {
          const block = item.child(2 + extra * 2);
          if (extra < 4) {
            expect(block.type.name).toBe("paragraph");
            expect(block.textContent).toBe(" ".repeat(extra) + "Detail");
            expect(block.lastChild!.marks[0]?.type.name).toBe("bold");
          } else {
            expect(block.type.name).toBe("codeBlock");
            expect(block.textContent).toBe(" ".repeat(extra - 4) + "**Detail**");
          }
        }
      });
    });
  }
}

it("restores a first continuation before the list collector trims its indent", () => {
  roundTrip("1. One\n\n       literal\n         next\n\n2. Two\n\n     **More**\n\nEnd", editor => {
    const list = editor.state.doc.firstChild!;
    expect(list.child(0).child(1).type.name).toBe("codeBlock");
    expect(list.child(0).child(1).textContent).toBe("literal\n  next");
    expect(list.child(1).child(1).textContent).toBe("  More");
    expect(list.child(1).child(1).lastChild!.marks[0]?.type.name).toBe("bold");
  });
});

it.each(["- Parent", "- [x] Parent", "- [ ] Parent"])("counts tab stops before stripping %s", parent => {
  roundTrip([
    parent, "", "  1. Child", "", "     > Note", "", "\t\t**Detail**",
    "", "  2. Other", "", "\t\t\tliteral", "", "End",
  ].join("\n"), editor => {
    const list = editor.state.doc.firstChild!.firstChild!.child(1);
    const paragraph = list.firstChild!.child(2);
    expect(paragraph.textContent).toBe("   Detail");
    expect(paragraph.lastChild!.marks[0]?.type.name).toBe("bold");
    expect(list.child(1).child(1).type.name).toBe("codeBlock");
    expect(list.child(1).child(1).textContent).toBe("   literal");
  });
});

it("keeps tabs in task child fences literal", () => {
  roundTrip("- [x] Parent\n\n  1. Child\n\n     ```js\n     first\n\n     \t\tnext\n     ```\n\nEnd", editor => {
    const item = editor.state.doc.firstChild!.firstChild!.child(1).firstChild!;
    expect(item.child(1).textContent).toBe("first\n\n\t\tnext");
  });
});

it.each([2, 3, 4])("measures the body column after %i marker spaces", gap => {
  const pad = " ".repeat(5 + gap);
  roundTrip([
    "- Parent", "", "  10." + " ".repeat(gap) + "Child", "",
    pad + "> Note", "", pad + "   **Detail**", "", pad + "> More", "",
    pad + "    literal", "", "End",
  ].join("\n"), editor => {
    const child = editor.state.doc.firstChild!.firstChild!.child(1).firstChild!;
    expect(child.child(2).type.name).toBe("paragraph");
    expect(child.child(2).textContent).toBe("   Detail");
    expect(child.child(4).type.name).toBe("codeBlock");
    expect(child.child(4).textContent).toBe("literal");
  });
});

it("keeps blank lines inside a single indented code block without joining separate fences", () => {
  roundTrip([
    "- [x] Parent", "", "  1. Child", "", "         line1", "", "           line2",
    "", "     ```", "     separate", "     ```", "", "End",
  ].join("\n"), editor => {
    const child = editor.state.doc.firstChild!.firstChild!.child(1).firstChild!;
    expect(child.child(1).type.name).toBe("codeBlock");
    expect(child.child(1).textContent).toBe("line1\n\n  line2");
    expect(child.child(2).textContent).toBe("separate");
    expect(child.childCount).toBe(3);
  });
});

it("retains a tab-indented continuation when a task shares a list with ordinary bullets", () => {
  roundTrip("- First\n\n- [x] Task\n\n  1. Child\n\n     > Note\n\n\t\tPending\n\nEnd", editor => {
    const task = editor.state.doc.child(1).firstChild!;
    expect(task.attrs.checked).toBe(true);
    expect(task.child(1).firstChild!.child(2).textContent).toBe("   Pending");
  });
});

it.each(["> sample", "# title", "- item", "1. literal", "IV) literal", "plain"])(
  "keeps %s literal at the start of indented code before a real quote and heading",
  first => {
    roundTrip([
      "- [x] Task", "", "  10. Child", "", "          " + first, "            next", "",
      "      > Real", "", "      ### Actual", "", "End",
    ].join("\r\n"), editor => {
      const task = editor.state.doc.firstChild!.firstChild!;
      expect(task.attrs.checked).toBe(true);
      const child = task.child(1).firstChild!;
      expect(child.child(1).type.name).toBe("codeBlock");
      expect(child.child(1).textContent).toBe(first + "\n  next");
      expect(child.child(2).type.name).toBe("blockquote");
      expect(child.child(3).type.name).toBe("heading");
    });
  },
);

it("keeps numbered code after an earlier block separate from the following child list", () => {
  roundTrip([
    "1. Parent", "", "   > Note", "", "       1. literal", "       2. next", "",
    "   1. Real", "", "End",
  ].join("\n"), editor => {
    const parent = editor.state.doc.firstChild!.firstChild!;
    expect(parent.child(2).type.name).toBe("codeBlock");
    expect(parent.child(2).textContent).toBe("1. literal\n2. next");
    expect(parent.child(3).type.name).toBe("orderedList");
    expect(parent.child(3).textContent).toBe("Real");
  });
});

it("keeps a numbered line in code when a compact bullet leaves a leading column", () => {
  roundTrip([
    "- Parent", "", "  1. Child", "", "         1. literal", "         next", "",
    "     > Real", "", "End",
  ].join("\n"), editor => {
    const child = editor.state.doc.firstChild!.firstChild!.child(1).firstChild!;
    expect(child.child(1).textContent).toBe("1. literal\nnext");
    expect(child.child(1).type.name).toBe("codeBlock");
    expect(child.child(2).textContent).toBe("Real");
  });
});

it("preserves private-use characters, marker punctuation and fence metadata", () => {
  roundTrip("1. Read \uE0000;\n\n   ~~~js info\n   1) literal \uE0000;\n   i. text\n   ~~~\n\nEnd", editor => {
    const parent = editor.state.doc.firstChild!.firstChild!;
    expect(parent.firstChild!.textContent).toBe("Read \uE0000;");
    expect(parent.child(1).textContent).toBe("1) literal \uE0000;\ni. text");
    expect(parent.child(1).attrs).toMatchObject({ language: "js", meta: "info" });
  });
});

it.each([0, 1, 2, 3])("keeps a real quote with %i extra columns outside code", extra => {
  const quote = " ".repeat(3 + extra) + "> Actual";
  roundTrip(["1. Parent", "", quote, "", "   ### Heading", "", "End"].join("\n"), editor => {
    const parent = editor.state.doc.firstChild!.firstChild!;
    expect(parent.child(1).type.name).toBe("blockquote");
    expect(parent.child(2).type.name).toBe("heading");
  });
});

it("keeps literal numbering in a nested ordered item without absorbing its real sibling", () => {
  roundTrip([
    "1. Parent", "", "   10. Child", "", "           1. literal", "           next", "",
    "       > Real", "", "   11. Sibling", "", "End",
  ].join("\n"), editor => {
    const nested = editor.state.doc.firstChild!.firstChild!.child(1);
    const child = nested.firstChild!;
    expect(child.child(1).type.name).toBe("codeBlock");
    expect(child.child(1).textContent).toBe("1. literal\nnext");
    expect(child.child(2).textContent).toBe("Real");
    expect(nested.child(1).textContent).toBe("Sibling");
  });
});

for (const label of ["a.", "IV)", "AA."]) {
  it.each(["1. literal", "a. literal"])("keeps %s as indented code under " + label, value => {
    const pad = " ".repeat(label.length + 1);
    roundTrip([
      label + " Parent", "", pad + "    " + value, pad + "      next", "",
      pad + "> Real", "", pad + "1. Child", "", "End",
    ].join("\r\n"), editor => {
      const parent = editor.state.doc.firstChild!.firstChild!;
      expect(parent.child(1).type.name).toBe("codeBlock");
      expect(parent.child(1).textContent).toBe(value + "\n  next");
      expect(parent.child(2).type.name).toBe("blockquote");
      expect(parent.child(3).type.name).toBe("orderedList");
      expect(parent.child(3).textContent).toBe("Child");
    });
  });
}

it("keeps fenced numbering inside a Roman sibling with no following quote", () => {
  roundTrip([
    "IV) First", "", "V) Second", "", "   ~~~text", "   1. literal", "   a. value", "   ~~~", "", "End",
  ].join("\n"), editor => {
    const list = editor.state.doc.firstChild!;
    expect(list.childCount).toBe(2);
    const code = list.lastChild!.child(1);
    expect(code.type.name).toBe("codeBlock");
    expect(code.textContent).toBe("1. literal\na. value");
  });
});

it.each(["a.  ", "IV)   ", "Z.    "])("counts the entire separator of %s before indented code", prefix => {
  const pad = " ".repeat(prefix.length);
  roundTrip([
    prefix + "Child", "", pad + "    1. literal", pad + "    next", "", pad + "> Real", "", "End",
  ].join("\n"), editor => {
    const item = editor.state.doc.firstChild!.firstChild!;
    expect(item.child(1).type.name).toBe("codeBlock");
    expect(item.child(1).textContent).toBe("1. literal\nnext");
    expect(item.child(2).type.name).toBe("blockquote");
  });
});

for (const parent of ["", "- Parent", "- [x] Parent"]) {
  it.each([
    ["a.\t", 4, 8],
    ["a. \t", 4, 8],
    ["IV)\t", 4, 8],
    ["IV) \t", 4, 8],
  ] as const)("uses physical tab stops for %s under " + (parent || "the root"), (label, root, nested) => {
    const pad = " ".repeat(parent ? nested : root);
    roundTrip([
      ...(parent ? [parent, ""] : []), (parent ? "  " : "") + label + "Child", "",
      pad + "    1. literal", pad + "    a.\tvalue", "", pad + "> Real", "", "End",
    ].join("\r\n"), editor => {
      const first = editor.state.doc.firstChild!.firstChild!;
      if (parent.includes("[x]")) expect(first.attrs.checked).toBe(true);
      const item = parent ? first.child(1).firstChild! : first;
      expect(item.child(1).type.name).toBe("codeBlock");
      expect(item.child(1).textContent).toBe("1. literal\na.\tvalue");
      expect(item.child(2).type.name).toBe("blockquote");
      expect(item.child(2).textContent).toBe("Real");
    });
  });
}

it("counts only one structural column for a five-column separator", () => {
  roundTrip([
    "IV) \tChild", "", "            1. literal", "            next", "", "        > Real", "", "End",
  ].join("\n"), editor => {
    const item = editor.state.doc.firstChild!.firstChild!;
    expect(item.childCount).toBe(2);
    expect(item.child(1).type.name).toBe("codeBlock");
    expect(item.child(1).textContent).toBe("    1. literal\n    next\n\n> Real");
  });
});

it.each([
  ["- Parent", "a.    ", 8],
  ["- Parent", "IV) ", 6],
  ["- [x] Parent", "a.\t", 8],
  ["1. Parent", "IV)    ", 10],
  ["", "IV)    ", 7],
] as const)("keeps a quoted fence and the next quote separate under %s / %s", (parent, label, width) => {
  const pad = " ".repeat(width);
  const indent = parent.startsWith("1") ? "   " : parent ? "  " : "";
  roundTrip([
    ...(parent ? [parent, ""] : []), indent + label + "Child", "",
    pad + "> ~~~txt", pad + "> 1. literal", pad + "> a.\tvalue", pad + "> ~~~", "",
    pad + "> Real", "", "End",
  ].join("\r\n"), editor => {
    const first = editor.state.doc.firstChild!.firstChild!;
    const item = parent ? first.child(1).firstChild! : first;
    expect(item.childCount).toBe(3);
    expect(item.child(1).type.name).toBe("blockquote");
    const code = item.child(1).firstChild!;
    expect(code.type.name).toBe("codeBlock");
    expect(code.attrs.language).toBe("txt");
    expect(code.textContent).toBe("1. literal\na.\tvalue");
    expect(item.child(2).type.name).toBe("blockquote");
    expect(item.child(2).textContent).toBe("Real");
  });
});

it("leaves quote markers inside an ordinary fence at their original depth", () => {
  roundTrip([
    "a.    Child", "", "      ~~~txt", "      > literal", "        > nested", "      ~~~", "",
    "      > Real", "", "End",
  ].join("\n"), editor => {
    const item = editor.state.doc.firstChild!.firstChild!;
    expect(item.child(1).type.name).toBe("codeBlock");
    expect(item.child(1).textContent).toBe("> literal\n  > nested");
    expect(item.child(2).type.name).toBe("blockquote");
    expect(item.child(2).textContent).toBe("Real");
  });
});
