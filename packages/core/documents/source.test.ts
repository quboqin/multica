// @vitest-environment node
import { describe, expect, it } from "vitest";
import contract from "./testdata/source-contract.json";
import { documentBlock, documentFence, documentSourceHeader, encodeDocumentSource, parseDocumentSource } from "./source";

const id = "019abcde-1111-7111-8111-111111111111";
const source = (content: string) => documentSourceHeader + "\n\n" + documentBlock(id, content);

describe("document source", () => {
  it.each(contract)("shared contract: $name", (sample) => {
    if (sample.error) {
      expect(() => parseDocumentSource(sample.body)).toThrow();
      return;
    }
    const parsed = parseDocumentSource(sample.body);
    expect(parsed.format).toBe(sample.format);
    expect(parsed.blocks.map((block) => block.id)).toEqual(sample.ids);
    expect(encodeDocumentSource(parsed)).toBe(sample.body);
  });
  it.each([
    "# Legacy\n\ntext\n",
    documentSourceHeader + "\n\n",
    source("## 标题"),
    source(documentFence("multica-sheet", JSON.stringify({ schemaVersion: 1, id, rows: [], future: { retain: true } }))),
    source(documentFence("multica-future", "opaque bytes not understood by this client")),
    source(documentFence("text", documentBlock(id, "```mermaid\ngraph LR\n```"))),
  ])("keeps original bytes: %s", (body) => {
    expect(encodeDocumentSource(parseDocumentSource(body))).toBe(body);
  });

  it.each([
    documentSourceHeader + "\n\nunmarked text",
    documentSourceHeader + "\n\n<!-- multica:block invalid -->\ntext",
    source("one") + documentBlock(id, "two"),
    source(documentFence("multica-sheet", "broken json")),
    source(documentFence("multica-sheet", JSON.stringify({ schemaVersion: 1, id: "wrong" }))),
  ])("rejects ambiguous or invalid source: %s", (body) => {
    expect(() => parseDocumentSource(body)).toThrow();
  });

  it("preserves future fields and makes future blocks read-only", () => {
    const parsed = parseDocumentSource(source(documentFence("multica-sheet", JSON.stringify({
      schemaVersion: 2, id, future: { untouched: true },
    }))));
    expect(parsed.blocks[0]?.readOnly).toBe(true);
    expect(parsed.blocks[0]?.data?.future).toEqual({ untouched: true });
    const unknown = "<!-- multica-document:27 -->\nfuture source";
    expect(encodeDocumentSource(parseDocumentSource(unknown))).toBe(unknown);
  });
});
