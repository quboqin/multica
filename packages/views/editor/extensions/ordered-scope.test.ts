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

it.each([...fixtures, ...tabFixtures, ...typedFixtures])("renders the ordered item scope with production extensions: $name", fixture => {
  editor = new Editor({ extensions: createEditorExtensions({ disableMentions: true }) });
  const parsed = editor.markdown!.parse(fixture.body);
  expect(nodes(parsed, "blockMath")).toHaveLength(fixture.math);
  expect(nodes(parsed, "codeBlock").map(node => node.attrs?.language)
    .filter(language => language === "mermaid" || language === "plantuml")).toEqual(fixture.languages);
});
