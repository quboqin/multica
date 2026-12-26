// @vitest-environment node
import { expect, it } from "vitest";
import { compareDocumentSources } from "./diff";
import { documentBlock, documentSourceHeader } from "./source";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const source = (...blocks: [number, string][]) => documentSourceHeader + "\n\n" + blocks.map(([n, body]) => documentBlock(id(n), body)).join("");

it("aligns stable identities across additions, deletion and movement without matching identical text", () => {
  const rows = compareDocumentSources(source([1, "Same"], [2, "Same"], [3, "Deleted"]), source([4, "Added"], [2, "Same"], [1, "Edited"]));
  expect(rows.map(({ id: key, change }) => [key, change])).toEqual([[id(1), "modified"], [id(2), "moved"], [id(3), "removed"], [id(4), "added"]]);
  expect(rows[0]!.leftBlock!.source).toBe(rows[2]!.leftBlock!.source);
  expect(rows[1]!.rightBlock!.source).toBe(rows[3]!.rightBlock!.source);
  expect(rows[0]!.leftBlock!.source).not.toBe(rows[0]!.rightBlock!.source);
  expect(rows[1]!.rightBlock!.block).toBe(rows[1]!.rightBlock!.source.parsed.blocks[1]);
  expect(rows[2]!.rightBlock).toBeUndefined();
  expect(rows[3]!.leftBlock).toBeUndefined();
  expect(compareDocumentSources(source([1, "Same"]), source([2, "Before"], [1, "Same"]))[0]?.change).toBe("unchanged");
});
it("detects formula, format and unknown field changes even when displayed values agree", () => {
  const sheet = (formula: string, style: string) => '```multica-sheet\n' + JSON.stringify({ id: id(1), schemaVersion: 1, rows: ["r"], columns: ["c"], cells: { "r:c": { formula, style } } }) + '\n```';
  expect(compareDocumentSources(source([1, sheet("=1+1", "currency")]), source([1, sheet("=2", "number")]))[0]?.change).toBe("modified");
});
it("compares legacy block sequences without inventing identity for repeated or edited paragraphs", () => {
  const rows = compareDocumentSources("# A\n\nSame\n\nSame\n\nTail", "# A\n\nChanged\n\nSame\n\nTail");
  expect(rows.filter((row) => row.change === "unchanged").map((row) => row.left)).toContain("Tail");
  expect(rows.some((row) => row.change === "added" && row.right === "Changed")).toBe(true);
  expect(rows.some((row) => row.change === "removed")).toBe(true);
});
