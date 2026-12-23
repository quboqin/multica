// @vitest-environment node
import { MarkdownManager } from "@tiptap/markdown";
import { expect, it } from "vitest";
import { paragraphMathStart } from "./paragraph-math";

const rules = new MarkdownManager().instance.Lexer.rules.inline.gfm;

it("continues past multiple closed spans to the next formula in the same paragraph", () => {
  const text = "`$$ first` and ``x\n$$ ` y``\n$$ real";
  expect(paragraphMathStart(text, rules)).toBe(text.lastIndexOf("$$") - 1);
});

it("indexes unmatched runs of distinct lengths without hiding a later formula", () => {
  const prefix = Array.from({ length: 2045 }, (_, index) => "`".repeat(index + 1)).join("x");
  const text = prefix + "\n$$ real";
  expect(paragraphMathStart(text, rules)).toBe(prefix.length);
});
