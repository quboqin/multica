// @vitest-environment node
import { expect, it, vi } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { documentHeadings, markdownHeadings } from "./headings";
import { documentBlock, documentSourceHeader, encodeDocumentSource, parseDocumentSource } from "./source";
vi.mock("mdast-util-from-markdown", { spy: true });
const id = "019abcde-1111-7111-8111-111111111111";
it("uses the root syntax for headings instead of parsing each structured Markdown block again", () => {
  const content = "<!-- multica:heading 019abcde-1111-7111-8111-111111111112 -->\n\n## **Title**\n\n" + "Paragraph.\n\n".repeat(100);
  const expected = markdownHeadings(content);
  vi.mocked(fromMarkdown).mockClear();
  const body = documentSourceHeader + "\n\n" + documentBlock(id, content);
  const headings = documentHeadings(body);
  expect(headings.map(({level,text,start,id,markerStart,markerEnd}) => ({level,text,start,id,markerStart,markerEnd}))).toEqual(expected);
  expect(fromMarkdown).toHaveBeenCalledTimes(1);
});
it.each(["\n", "\r\n"])("keeps block-relative heading offsets and math/fence exclusions with %j", (eol) => {
  const content = ["<!-- multica:heading 019abcde-1111-7111-8111-111111111112 -->", "", "## Visible `code`", "", "```md", "# hidden", "```", "", "$$", "# hidden math", "$$", "", "Tail", "====", ""].join(eol);
  const expected = markdownHeadings(content);
  const body = documentSourceHeader + eol + eol + documentBlock(id, content);
  const parsed = parseDocumentSource(body);
  expect(encodeDocumentSource(parsed)).toBe(body);
  const headings = documentHeadings(body);
  expect(headings.map(({level,text,start,id,markerStart,markerEnd}) => ({level,text,start,id,markerStart,markerEnd}))).toEqual(expected);
  expect(headings.map(h => h.text)).toEqual(["Visible code", "Tail"]);
});

it.each(["\n", "\r\n"])("keeps headings and chunk offsets after multiline code before math (%j)", eol => {
  const content = ["文😀 ``a", "$$ literal ` b``", "", "## Visible", "", "$$", "# hidden", "$$", "", "Tail"].join(eol);
  const body = documentSourceHeader + eol + eol + documentBlock(id, content);
  const parsed = parseDocumentSource(body);
  expect(encodeDocumentSource(parsed)).toBe(body);
  expect(documentHeadings(body)).toMatchObject([{ text: "Visible", start: content.indexOf("## Visible") }]);
  const formulas = parsed.blocks[0]!.markdownRanges!.filter(range => content.startsWith("$$", range.start));
  expect(formulas.map(range => content.slice(range.start, range.end).trim())).toContain(["$$", "# hidden", "$$"].join(eol));
  expect(formulas.every(range => range.start > content.indexOf("## Visible"))).toBe(true);
});
