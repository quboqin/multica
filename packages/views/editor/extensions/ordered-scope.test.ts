import directFixtures from "../../../core/documents/testdata/direct-list-diagrams.json";
import quotedFixtures from "../../../core/documents/testdata/quoted-list-diagrams.json";
import { preprocessMarkdown } from "../utils/preprocess";
import inlineFixtures from "../../../core/documents/testdata/inline-code-diagrams.json";
import typedFixtures from "../../../core/documents/testdata/typed-list-diagrams.json";
import { afterEach, expect, it } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { createEditorExtensions } from "./index";
import tabFixtures from "../../../core/documents/testdata/ordered-tab-diagrams.json";
import fixtures from "../../../core/documents/testdata/ordered-scope-diagrams.json";

let editor: Editor | undefined;
afterEach(() => editor?.destroy());

function nodes(node: JSONContent, type: string): JSONContent[] {
  return [...(node.type === type ? [node] : []), ...(node.content ?? []).flatMap(child => nodes(child, type))];
}

it.each([...inlineFixtures, ...fixtures, ...tabFixtures, ...typedFixtures])("renders the diagram scope with production extensions: $name", fixture => {
  editor = new Editor({ extensions: createEditorExtensions({ disableMentions: true }) });
  const parsed = editor.markdown!.parse(fixture.body);
  expect(nodes(parsed, "blockMath")).toHaveLength(fixture.math);
  const diagrams = nodes(parsed, "codeBlock").filter(node => node.attrs?.language === "mermaid" || node.attrs?.language === "plantuml");
  expect(diagrams.map(node => node.attrs?.language)).toEqual(fixture.languages);
  if ("sources" in fixture) expect(diagrams.map(node => (node.content ?? []).map(child => child.text ?? "").join(""))).toEqual(fixture.sources);
});

it.each([...quotedFixtures, ...directFixtures])("reads the original source in a list item: $name", fixture => {
  editor = new Editor({ extensions: createEditorExtensions({ disableMentions: true }) });
  let body = fixture.body;
  for (let pass = 0; pass < 2; pass++) {
    editor.commands.setContent(preprocessMarkdown(body, { cdnDomain: "" }), { contentType: "markdown" });
    editor.state.doc.check();
    const doc = editor.getJSON();
    expect(nodes(doc, "blockMath")).toHaveLength(fixture.math);
    const diagrams = nodes(doc, "codeBlock").filter(node =>
      node.attrs?.language === "mermaid" || node.attrs?.language === "plantuml");
    expect(diagrams.map(node => node.attrs?.language)).toEqual(fixture.languages);
    expect(diagrams.map(node => node.content?.map(text => text.text).join(""))).toEqual(fixture.sources);
    body = editor.getMarkdown();
  }
});
