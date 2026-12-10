// @vitest-environment node
import { expect, it } from "vitest";
import { documentHeadings, ensureDocumentHeadingIds } from "./headings";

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
