// @vitest-environment node
import directFixtures from "./testdata/direct-list-diagrams.json";
import quotedListDiagrams from "./testdata/quoted-list-diagrams.json";
import inlineFixtures from "./testdata/inline-code-diagrams.json";
import typedListDiagrams from "./testdata/typed-list-diagrams.json";
import orderedTabDiagrams from "./testdata/ordered-tab-diagrams.json";
import orderedScopeDiagrams from "./testdata/ordered-scope-diagrams.json";
import orderedMathDiagrams from "./testdata/ordered-math-diagrams.json";
import prefixMathDiagrams from "./testdata/prefix-math-diagrams.json";
import containerMathDiagrams from "./testdata/container-math-diagrams.json";
import mathDiagrams from "./testdata/math-diagrams.json";
import { expect, it, vi } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { markdownDiagramFences, documentBlock, documentFence, documentSourceDiagrams, documentSourceHeader, parseDocumentSource } from "./source";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
vi.mock("mdast-util-from-markdown", { spy: true });

it.each(["\n", "\r\n"])("reuses actual parsed fences for the unchanged candidate with %j newlines", newline => {
  const content = "前文 😀\n\n" + documentFence("mermaid", "flowchart LR\nA-->B")
    + "\n> ~~~plantuml\n> @startuml\n> Alice -> Bob: 中文\n> @enduml\n> ~~~\n\n"
    + documentFence("mermaid", "flowchart LR\nA-->B");
  const body = (documentSourceHeader + "\n\n" + documentBlock(id(1), content)).replaceAll("\n", newline);
  vi.mocked(fromMarkdown).mockClear();
  const parsed = parseDocumentSource(body);
  expect(documentSourceDiagrams(parsed)).toEqual([
    { blockId: id(1), language: "mermaid", source: "flowchart LR\nA-->B" },
    { blockId: id(1), language: "plantuml", source: "@startuml\nAlice -> Bob: 中文\n@enduml" },
    { blockId: id(1), language: "mermaid", source: "flowchart LR\nA-->B" },
  ].map(diagram => ({ ...diagram, source: diagram.source.replaceAll("\n", newline) })));
  expect(fromMarkdown).toHaveBeenCalledTimes(1);
  // An edited candidate must never reuse the preceding source's derived fences.
  parsed.blocks[0]!.content = documentFence("plantuml", "@startuml\nNew -> Target\n@enduml");
  expect(documentSourceDiagrams(parsed)).toEqual([
    { blockId: id(1), language: "plantuml", source: "@startuml\nNew -> Target\n@enduml" },
  ]);
  expect(fromMarkdown).toHaveBeenCalledTimes(2);
});
it("visits actual legacy fences in order and excludes HTML, inline and fenced examples", () => {
  const body = 'Inline `plantuml A->B`\n\n```mermaid\nflowchart LR\nA-->B\n```\n\n> ```plantuml\n> @startuml\n> A->B\n> @enduml\n> ```\n\n<div>\n```mermaid\nnot code\n```\n</div>\n\n````text\n```plantuml\nexample\n```\n````';
  expect(documentSourceDiagrams(parseDocumentSource(body))).toEqual([
    { blockId: "", language: "mermaid", source: "flowchart LR\nA-->B" },
    { blockId: "", language: "plantuml", source: "@startuml\nA->B\n@enduml" },
  ]);
});
it("checks mixed Markdown and nested typed columns without executing opaque future payloads", () => {
  const child = documentSourceHeader + "\n\n" + documentBlock(id(3), documentFence("plantuml", "@startuml\nA->B\n@enduml"));
  const opaque = documentBlock(id(4), documentFence("multica-future", JSON.stringify({ id: id(4), schemaVersion: 1, body: child })));
  const body = documentSourceHeader + "\n\n" + documentBlock(id(1), "Text\n\n" + documentFence("mermaid", "flowchart LR\nA-->B"))
    + documentBlock(id(2), documentFence("multica-columns", JSON.stringify({ id: id(2), schemaVersion: 1, columns: [{ id: id(5), body: child }] }))) + opaque;
  expect(documentSourceDiagrams(parseDocumentSource(body))).toEqual([
    { blockId: id(1), language: "mermaid", source: "flowchart LR\nA-->B" },
    { blockId: id(3), language: "plantuml", source: "@startuml\nA->B\n@enduml" },
  ]);
});

it.each([...inlineFixtures, ...mathDiagrams, ...containerMathDiagrams, ...prefixMathDiagrams, ...orderedMathDiagrams, ...orderedScopeDiagrams, ...typedListDiagrams, ...orderedTabDiagrams])("extracts rendered root formula fences: $name", fixture => {
  const child = documentSourceHeader + "\n\n" + documentBlock(id(10), fixture.body);
  const columns = documentSourceHeader + "\n\n" + documentBlock(id(11), documentFence("multica-columns", JSON.stringify({ id: id(11), schemaVersion: 1, columns: [{ id: id(12), body: child }] })));
  for (const body of [fixture.body, child, columns]) {
    const parsed = parseDocumentSource(body);
    const diagrams = documentSourceDiagrams(parsed);
    expect(diagrams.map(diagram => diagram.language)).toEqual(fixture.languages);
    if ("sources" in fixture) expect(diagrams.map(diagram => diagram.source.replaceAll("\r\n", "\n"))).toEqual(fixture.sources);
    expect(parsed.preamble + parsed.blocks.map(block => block.raw).join("")).toBe(body);
  }
});

it.each(quotedListDiagrams)("retains physical fence locations and literal boundaries: $name", fixture => {
  const fences = markdownDiagramFences(fixture.body);
  expect(fences).toEqual(fixture.sources.map((source, i) => {
    const startLine = fixture.body.split("\n").findIndex(line => line.includes("~~~" + fixture.languages[i])) + 1;
    return { language: fixture.languages[i], source, startLine, endLine: startLine + source.split("\n").length + 1 };
  }));
});

it.each(directFixtures)("keeps direct diagram source and physical bounds: $name", fixture => {
  const { body, languages, sources, startLine, endLine } = fixture;
  expect(markdownDiagramFences(body)).toEqual(sources.map((source, i) => ({
    language: languages[i], source, startLine, endLine,
  })));
});
