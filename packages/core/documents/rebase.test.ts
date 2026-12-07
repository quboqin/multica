// @vitest-environment node
import { expect, it } from "vitest";
import { rebaseDocumentDraft } from "./rebase";
import { documentBlock, documentSourceHeader } from "./source";
const a = "019abcde-1111-7111-8111-111111111111", b = "019abcde-2222-7111-8111-111111111111";
const prefix = documentSourceHeader + "\n\n";
it.each([
  ["a\n\nb", "A\n\nb", "a\n\nB", "A\n\nB"],
  ["a", "b", "a", "b"],
  ["a", "a", "b", "b"],
  ["a", "b", "c", null],
  ["a\nb\nc", "insert\na\nb\nc", "a\nb\nC", "insert\na\nb\nC"],
  ["a\nb", "a", "a\nB", null],
])("rebases local edits without overwriting acknowledged content", (sent, local, saved, expected) => {
  expect(rebaseDocumentDraft(sent!, local!, saved!)).toBe(expected);
});
it("preserves raw unknown blocks when rebasing ordinary content", () => {
  const raw = documentBlock(b, "```multica-future\n90071992547409931234\n```");
  const base = prefix + documentBlock(a, "a") + raw;
  const local = prefix + documentBlock(a, "A") + raw;
  expect(rebaseDocumentDraft(base, local, base)).toBe(local);
  expect(rebaseDocumentDraft(base, local, prefix + documentBlock(a, "a") + raw + documentBlock(crypto.randomUUID(), "remote"))).toContain(raw);
});
it("rejects moving a block while the acknowledged version changes its body", () => {
  const base = prefix + documentBlock(a, "a") + documentBlock(b, "b");
  const moved = prefix + documentBlock(b, "b") + documentBlock(a, "a");
  const changed = prefix + documentBlock(a, "A") + documentBlock(b, "B");
  expect(rebaseDocumentDraft(base, moved, changed)).toBeNull();
});
