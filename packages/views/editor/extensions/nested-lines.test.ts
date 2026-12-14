import { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { preprocessMarkdown } from "../utils/preprocess";
import { createEditorExtensions } from "./index";

describe("bullet continuations inside an ordered item", () => {
  let editor: Editor;
  beforeEach(() => {
    editor = new Editor({ extensions: createEditorExtensions({ disableMentions: true }) });
  });
  afterEach(() => editor.destroy());

  function load(body: string) {
    editor.commands.setContent(preprocessMarkdown(body, { cdnDomain: "" }), { contentType: "markdown" });
    editor.state.doc.check();
    return editor.state.doc.child(0).child(0);
  }

  it("reads a compact bullet followed by a nested list and a loose paragraph", () => {
    const outer = load("- **Parent**\n   1. Child\n      > Child note\n\n  **Parent note**\n\nEnd");
    expect(outer.child(0).type.name).toBe("paragraph");
    expect(outer.child(0).firstChild!.marks[0]?.type.name).toBe("bold");
    expect(outer.child(1).type.name).toBe("orderedList");
    expect(outer.child(2).textContent).toBe("Parent note");
  });

  it("keeps a simple nested list starting at one compact", () => {
    load("- Heading\n   1. Child\n\nEnd");
    expect(editor.getMarkdown()).toBe("- Heading\n   1. Child\n\nEnd");
  });

  it("separates a sublist starting at ten even without a returning block", () => {
    load("- Heading\n\n  10. Child\n\nEnd");
    expect(editor.getMarkdown()).toMatch(/Heading\n *\n {2}10\. Child/);
  });

  for (const parent of ["- Parent", "- [ ] Parent", "- [x] Parent"]) {
    for (const start of [1, 10]) {
      it(`keeps ${start}. and the returning quote separate under ${parent}`, () => {
        const pad = " ".repeat(4 + String(start).length);
        let body = [parent, "", `  ${start}. Child`, "", pad + "> Child note", "", "  > Parent note", "", "End"].join("\r\n");
        for (let pass = 0; pass < 3; pass++) {
          const outer = load(body);
          const list = outer.child(1);
          expect(list.type.name).toBe("orderedList");
          expect(list.attrs.start).toBe(start);
          expect(list.child(0).lastChild!.textContent).toBe("Child note");
          expect(outer.child(2).type.name).toBe("blockquote");
          expect(outer.child(2).textContent).toBe("Parent note");
          if (parent.includes("[")) expect(outer.attrs.checked).toBe(parent.includes("[x]"));
          body = editor.getMarkdown();
        }
      });
    }

    it("returns to " + parent + " for headings, code and display math after a sublist", () => {
      for (const block of ["### Title", "~~~js\n    code\n  ~~~", "$$\n  a + b\n  $$"]) {
        const item = load([parent, "", "  1. Child", "", "     > Child note", "", "  " + block, "", "End"].join("\n"));
        expect(item.childCount).toBe(3);
        const original = item.toJSON();
        expect(load(editor.getMarkdown()).toJSON()).toEqual(original);
      }
    });

    it("separates a lettered sublist from " + parent + " on every save", () => {
      let body = [parent, "", "  a. Child", "", "     > Child note", "", "  > Parent note", "", "End"].join("\n");
      for (let pass = 0; pass < 3; pass++) {
        const outer = load(body);
        expect(outer.child(1).type.name).toBe("orderedList");
        expect(outer.child(1).child(0).lastChild!.textContent).toBe("Child note");
        expect(outer.lastChild!.textContent).toBe("Parent note");
        body = editor.getMarkdown();
        expect(body).toMatch(/Parent\n *\n +a\. Child/);
      }
    });
  }

  for (const marker of ["1.", "10.", "IV)"]) {
    for (const first of [true, false]) {
      it(`keeps line breaks and extra spaces in ${marker} with a bullet ${first ? "first" : "after prose"}`, () => {
        const pad = " ".repeat(marker.length + 1);
        let body = [
          marker + " Item",
          ...(first ? [] : ["", pad + "First"]),
          "",
          pad + "- sub",
          pad + "  next",
          pad + "- step  ",
          pad + "    done",
          "",
          pad + "**After**",
          "",
          "End",
        ].join(first ? "\n" : "\r\n");
        for (let pass = 0; pass < 4; pass++) {
          const outer = load(body);
          const bullets = outer.child(first ? 1 : 2);
          expect(bullets.type.name).toBe("bulletList");
          expect(bullets.child(0).child(0).textContent).toBe("sub\nnext");
          const step = bullets.child(1).child(0);
          expect(step.child(1).type.name).toBe("hardBreak");
          expect(step.child(2).text).toBe("  done");
          expect(outer.lastChild!.child(0).marks[0]?.type.name).toBe("bold");
          body = editor.getMarkdown();
          expect(body).toContain(pad + "- sub\n" + pad + "  next\n" + pad + "- step  \n" + pad + "    done");
        }
      });
    }
  }

  it("keeps both checkboxes and the following outer paragraph when tasks come first", () => {
    let body = "1. Item\n\n   - [ ] sub\n     next\n   - [x] step\n     done\n\n   **After**\n\nEnd";
    for (let pass = 0; pass < 4; pass++) {
      const outer = load(body);
      const tasks = outer.child(1);
      expect(tasks.type.name).toBe("taskList");
      expect(tasks.childCount).toBe(2);
      expect(tasks.child(0).attrs.checked).toBe(false);
      expect(tasks.child(1).attrs.checked).toBe(true);
      expect(tasks.child(0).lastChild!.textContent).toBe("next");
      expect(tasks.child(1).lastChild!.textContent).toBe("done");
      expect(outer.child(2).child(0).marks[0]?.type.name).toBe("bold");
      body = editor.getMarkdown();
    }
  });

  it("uses each marker's actual indent for nested code and deeper bullets", () => {
    let body = [
      "1. One", "", "  - sub", "    next", "", "        code", "          more",
      "", "2. Two", "", "   - sub", "     next", "", "     - child", "         kept",
      "", "3. Three", "", "    - sub", "      next", "", "          code", "            more",
    ].join("\n");
    for (let pass = 0; pass < 4; pass++) {
      load(body);
      const list = editor.state.doc.child(0);
      for (const index of [0, 1, 2]) {
        const bullet = list.child(index).child(1).child(0);
        expect(bullet.child(0).textContent).toBe("sub\nnext");
        if (index === 1) {
          expect(bullet.child(1).type.name).toBe("bulletList");
          expect(bullet.child(1).child(0).child(0).textContent).toBe("child\n  kept");
        } else {
          expect(bullet.child(1).type.name).toBe("codeBlock");
          expect(bullet.child(1).textContent).toBe("code\n  more");
        }
      }
      body = editor.getMarkdown();
    }
  });

  it("does not take the first character of a less-indented outer paragraph as task padding", () => {
    let body = "1. Item\n\n    - [x] sub\n      next\n\n    **After**\n\nEnd";
    for (let pass = 0; pass < 4; pass++) {
      const outer = load(body);
      expect(outer.child(1).child(0).lastChild!.textContent).toBe("next");
      expect(outer.lastChild!.textContent).toBe(" After");
      expect(outer.lastChild!.lastChild!.marks[0]?.type.name).toBe("bold");
      body = editor.getMarkdown();
    }
  });
});
