// @vitest-environment node
import { expect, it } from "vitest";
import { documentHeadings, ensureDocumentHeadingIds } from "./headings";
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
