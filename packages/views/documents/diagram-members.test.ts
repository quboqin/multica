// @vitest-environment node
import { expect, it } from "vitest";
import { editedMembers, memberText } from "./diagram-members";

it.each([
  { before: ["a", "b"], input: "a\n|\nb", after: ["a", "", "b"] },
  { before: ["a\r\nb"], input: "a\n|\nb", after: ["a", "\r\nb"] },
  { before: ["a\r\nb"], input: "a\n\n|b", after: ["a\r\n", "b"] },
  { before: ["😀\rx", "", "x\ny"], input: "😀\n新|x\n\nx\ny", after: ["😀\r新x", "", "x\ny"] },
  { before: ["a\rb", "c\nd"], input: "a\nb|c\nd", after: ["a\rbc\nd"] },
  { before: ["a\rb", "c\nd"], input: "a|b\nc\nd", after: ["ab", "c\nd"] },
  { before: ["a\rb", "c\nd"], input: "a\nx\ny|\nd", after: ["a\rx", "y\nd"] },
  { before: ["a\rb\nc"], input: "a\n|\nc", after: ["a\r\r\nc"] },
  { before: ["a\r", "b\r\n"], input: "a\n\nb新|\n", after: ["a\r", "b新\r\n"] },
  { before: ["a\rb", "c"], input: "|", after: [""] },
])("edits $before at the caret in $input", ({ before, input, after }) => {
  const value = input.replace("|", "");
  const result = editedMembers(before, { value, selectionEnd: input.indexOf("|") });
  expect(result).toEqual(after);
  expect(memberText(result)).toBe(value);
});

it("keeps an entry separator after a member ending in CR", () => {
  expect(memberText(["a\r", "b\r\n", ""])).toBe("a\n\nb\n\n");
});
