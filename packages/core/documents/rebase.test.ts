// @vitest-environment node
import { expect, it } from "vitest";
import { rebaseDocumentDraft } from "./rebase";
import { documentBlock, documentFence, documentSourceHeader } from "./source";
const a = "019abcde-1111-7111-8111-111111111111", b = "019abcde-2222-7111-8111-111111111111";
const prefix = documentSourceHeader + "\n\n";
const structured = (kind: string, value: string) => prefix + documentBlock(a, documentFence(kind, `{"id":"${a}","schemaVersion":1,${value}}`));
it("rebases different cells while retaining unknown numeric source exactly", () => {
  const make = (x: number, y: number) => structured("multica-sheet", `"cells":{"r:a":{"value":${x}},"r:b":{"value":${y}}},"unknown":{"large":90071992547409931234,"decimal":1.00000000000000000009}`);
  const merged = rebaseDocumentDraft(make(1, 2), make(3, 2), make(1, 4));
  expect(merged).not.toBeNull();
  expect(merged).toContain('"r:a":{"value":3}');
  expect(merged).toContain('"r:b":{"value":4}');
  expect(merged).toContain('"unknown":{"large":90071992547409931234,"decimal":1.00000000000000000009}');
});
it("rebases separate fields of stable diagram objects", () => {
  const make = (x: number, label: string) => structured("multica-diagram", `"nodes":[{"id":"node-a","x":${x},"label":"${label}"}],"edges":[]`);
  const merged = rebaseDocumentDraft(make(1, "A"), make(2, "A"), make(1, "B"));
  expect(merged).toContain('"x":2');
  expect(merged).toContain('"label":"B"');
});
it("keeps same-field competition and deleted-object edits as conflicts", () => {
  const make = (nodes: string) => structured("multica-diagram", `"nodes":${nodes}`);
  const base = make('[{"id":"a","x":1}]');
  const local = make('[{"id":"a","x":2}]');
  expect(rebaseDocumentDraft(base, local, make('[{"id":"a","x":3}]'))).toBeNull();
  expect(rebaseDocumentDraft(base, local, make('[]'))).toBeNull();
});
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
