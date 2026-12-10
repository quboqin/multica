// @vitest-environment node
import { expect, it } from "vitest";
import { documentBlock, documentFence, documentSourceDiagrams, documentSourceHeader, parseDocumentSource } from "./source";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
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
