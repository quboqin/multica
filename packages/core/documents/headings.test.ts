// @vitest-environment node
import { expect, it, vi } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { parseDocumentSource, encodeDocumentSource } from "./source";
import { markdownSourceRanges } from "./markdown-ranges";
import { documentHeadings, documentOutline, ensureDocumentHeadingIds } from "./headings";

it.each(["\n", "\r\n"])("matches complete display-math delimiters when assigning headings (%j)", (newline) => {
  const formula = "$$ x + y\n\n# formula text\n\nz $$".replaceAll("\n", newline);
  const body = ["# Before", formula, "## After", "$$", "## Unclosed is text"].join(newline + newline);
  expect(documentHeadings(body).map(h => h.text)).toEqual(["Before", "After", "Unclosed is text"]);
  const upgraded = ensureDocumentHeadingIds(body);
  expect(upgraded).toContain(formula);
  expect(documentHeadings(upgraded).map(h => h.text)).toEqual(["Before", "After", "Unclosed is text"]);
  expect(ensureDocumentHeadingIds(upgraded)).toBe(upgraded);
});

it("does not pair a literal code delimiter with later prose", () => {
  const body = "```text\n$$\n```\n\n## Visible\n\n$$\n\n## Also visible";
  expect(documentHeadings(body).map(h => h.text)).toEqual(["Visible", "Also visible"]);
});

it.each([
  "```text\n$$\n```",
  "<!--\n$$\n-->",
  "    $$",
  "> $$",
])("ignores literal delimiters before a real formula: %s", (literal) => {
  const formula = "$$ a\n\n# hidden\n\nb $$";
  const body = `${literal}\n\n## Visible\n\n${formula}\n\nSetext title\n============`;
  expect(documentHeadings(body).map(h => h.text)).toEqual(["Visible", "Setext title"]);
  const upgraded = ensureDocumentHeadingIds(body);
  expect(upgraded).toContain(literal);
  expect(upgraded).toContain(formula);
  expect(documentHeadings(upgraded).every(h => h.id)).toBe(true);
});
it("assigns separate persistent identities to duplicate titles without touching fenced examples", () => {
  const body = "# One\n\n## Same\n\nText\n\n# Two\n\n## Same\n\n```md\n# Not a section\n```\n\n$$\n# math\n$$\n";
  const upgraded = ensureDocumentHeadingIds(body);
  const headings = documentHeadings(upgraded);
  expect(headings.map((h) => h.text)).toEqual(["One", "Same", "Two", "Same"]);
  expect(new Set(headings.map((h) => h.id)).size).toBe(4);
  expect(ensureDocumentHeadingIds(upgraded)).toBe(upgraded);
  expect(documentHeadings(upgraded.replace("## Same", "## Renamed"))[1]?.id).toBe(headings[1]?.id);
  expect(upgraded).toContain("```md\n# Not a section\n```");
});
it("treats duplicate source identities as ambiguous and repairs them only on explicit upgrade", () => {
  const body = ensureDocumentHeadingIds("## A\n\n## B");
  const [a, b] = documentHeadings(body);
  const duplicate = body.replace(b!.id!, a!.id!);
  expect(documentHeadings(duplicate).every((h) => !h.id)).toBe(true);
  expect(new Set(documentHeadings(ensureDocumentHeadingIds(duplicate)).map((h) => h.id)).size).toBe(2);
});

vi.mock("mdast-util-from-markdown", { spy: true });

it.each(["\n", "\r\n"])("shares the original legacy syntax but still masks math for headings (%j)", (newline) => {
  const formula = "$$ x\n\n# formula text\n\ny $$";
  const body = ["# 重复", "[guide][id]", "正文 😀\n\n".repeat(1200), formula, "## 重复", "[id]: /guide"].join("\n\n").replaceAll("\n", newline);
  const parse = vi.mocked(fromMarkdown).mockClear();
  const source = parseDocumentSource(body);
  expect(parse).not.toHaveBeenCalled();
  const outline = documentOutline(body, source, true);
  expect(parse.mock.calls.filter(([input]) => input === body)).toHaveLength(1);
  expect(parse.mock.calls.filter(([input]) => input !== body)).toHaveLength(1);
  expect(outline.headings.map(h => [h.text, h.occurrence])).toEqual([["重复", 0], ["重复", 1]]);
  expect(outline.headings[1]!.start).toBe(body.indexOf("## 重复"));
  expect(outline.markdownRanges).toEqual(markdownSourceRanges(body));
  expect(documentOutline(body, source, false).markdownRanges).toBeUndefined();
  expect(encodeDocumentSource(source)).toBe(body);
});
