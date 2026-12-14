// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { collectAttachmentSequence } from "../attachments/image-sequence";
import { documentBlock, documentSourceHeader, encodeDocumentSource, parseDocumentSource } from "./source";

vi.mock("mdast-util-from-markdown", async (original) => {
  const actual = await original<typeof import("mdast-util-from-markdown")>();
  return { ...actual, fromMarkdown: vi.fn(actual.fromMarkdown) };
});
beforeEach(() => vi.mocked(fromMarkdown).mockClear());

it("derives ordered previews from the document parse, including references defined in later blocks", () => {
  const body = documentSourceHeader + "\n\n" + documentBlock(
    "019abcde-1111-7111-8111-111111111111",
    '![reference][later]\n\n<img src="https://example.test/html.png?a=1&amp;b=2" alt="HTML">\n\n'
    + '    !file[example.png](/uploads/example.png)\n\n'
    + '!file[report.pdf](https://example.test/report.pdf)\n\n'
    + '```md\n![excluded](https://example.test/code.png)\n!file[excluded](https://example.test/code.pdf)\n```\n\n',
  ) + documentBlock(
    "019abcde-1111-7111-8111-222222222222",
    '[later]: https://example.test/reference.png\n\n![last](https://example.test/last.png)\n',
  );
  const parsed = parseDocumentSource(body);
  expect(encodeDocumentSource(parsed)).toBe(body);
  const items = collectAttachmentSequence([{ content: body, references: parsed.attachmentReferences, standalone: false }], () => true);
  expect(items.map((item) => item.url)).toEqual([
    "https://example.test/reference.png",
    "https://example.test/html.png?a=1&b=2",
    "https://example.test/report.pdf",
    "https://example.test/last.png",
  ]);
  expect(fromMarkdown).toHaveBeenCalledTimes(1);
});

it("never adopts preview references from a different draft or saved body", () => {
  const body = documentSourceHeader + "\n\n" + documentBlock(
    "019abcde-1111-7111-8111-333333333333", "![old](https://example.test/stale.png)",
  );
  const parsed = parseDocumentSource(body);
  const changed = body.replace("stale.png", "current.png");
  const items = collectAttachmentSequence([{ content: changed, references: parsed.attachmentReferences }], () => true);
  expect(items.map((item) => item.url)).toEqual(["https://example.test/current.png"]);
  expect(fromMarkdown).toHaveBeenCalledTimes(2);
});
