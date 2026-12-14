import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { webcrypto } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import {
  documentBlock,
  documentFence,
  documentSourceHeader,
} from "@multica/core/documents/source";
import type { DocumentExportSnapshot } from "@multica/core/documents/schema";
import { buildReading, collectAssets, sha256, type ExportAsset } from "./model";
import { createDOCX, createMarkdownZIP } from "./files";
import { readDiagram } from "@multica/core/documents/diagram";
import { nativeDiagramSVG } from "./graphics";

vi.stubGlobal("crypto", webcrypto);
afterAll(() => vi.unstubAllGlobals());
const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=",
  ),
  (c) => c.charCodeAt(0),
);
async function snapshot(body: string): Promise<DocumentExportSnapshot> {
  return {
    body,
    title: "Export 中文",
    source_hash: await sha256(new TextEncoder().encode(body)),
    version: 3,
    document_revision: 4,
    document_format: body.startsWith(documentSourceHeader) ? 1 : 0,
    supported_format_versions: [0, 1],
    merged: false,
    missing_resources: [],
    resources: [],
  };
}
const signal = () => new AbortController().signal;
describe("fixed document exports", () => {
  it.each(["a.", "IV)", "mix.", "AA)"])("retains the %s marker, nested list and returning quote in the ZIP", async marker => {
    const pad = " ".repeat(marker.length + 1);
    const body = [marker + " Item", "", pad + "1. Child", "", pad + "> **Parent**", "",
      pad + "    literal", "", "End"].join("\r\n");
    const reading = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
    const zip = await createMarkdownZIP(reading, signal());
    const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    expect(strFromU8(files["document.source.md"]!)).toBe(body);
    const tree = fromMarkdown(strFromU8(files["document.md"]!));
    const list = tree.children.find(node => node.type === "list");
    const item = list?.children[0];
    expect(item?.children.map(node => node.type)).toEqual(["paragraph", "list", "blockquote", "code"]);
    expect(item?.children[0]).toMatchObject({ children: [{ value: marker + " Item" }] });
    expect(item?.children[3]).toMatchObject({ value: "literal" });
  });

  for (const parent of ["1.", "10.", "a.", "IV)"]) {
    it.each(["a.", "IV)"])("retains " + parent + " with a nested %s and separate quotes", async child => {
      const pad = " ".repeat(parent.length + 1);
      const nested = pad + " ".repeat(child.length + 1);
      const body = [parent + " Item", "", pad + child + " Child", "", nested + "> Note",
        "", pad + "> Return", "", "End"].join("\r\n");
      const reading = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
      const item = reading.root.querySelector(":scope > ol > li");
      expect(item?.querySelector(":scope > ol > li > p")?.textContent).toBe(child + " Child");
      expect(item?.querySelector(":scope > ol > li > blockquote")?.textContent).toBe("Note");
      expect(item?.querySelector(":scope > blockquote")?.textContent).toBe("Return");
      const zip = await createMarkdownZIP(reading, signal());
      const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
      expect(strFromU8(files["document.source.md"]!)).toBe(body);
      const list = fromMarkdown(strFromU8(files["document.md"]!)).children.find(n => n.type === "list");
      const blocks = list?.children[0]?.children;
      expect(blocks?.map(n => n.type)).toEqual(["paragraph", "list", "blockquote"]);
      expect(blocks?.[1]).toMatchObject({ children: [{ children: [
        { type: "paragraph", children: [{ value: child + " Child" }] }, { type: "blockquote" },
      ] }] });
    });
  }

  for (const nl of ["\n", "\r\n"]) {
    for (const [child, leaf] of [["a.", "IV)"], ["IV)", "a."]] as const) {
      it("preserves the third level and quote ownership for " + child + " / " + leaf + JSON.stringify(nl), async () => {
        const indent = " ".repeat(4 + child.length + 1);
        const body = ["IV) Parent", "", "    " + child + " Child", "", indent + leaf + " Leaf", "",
          indent + " ".repeat(leaf.length + 1) + "> Leaf note", "", indent + "> Child note", "",
          "    > Parent note", "", "End"].join(nl);
        const { root } = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
        const item = root.querySelector("ol ol ol > li");
        expect(item?.firstElementChild?.textContent).toBe(leaf + " Leaf");
        expect([...root.querySelectorAll("blockquote")].map(b => [b.textContent, b.parentElement?.firstElementChild?.textContent]))
          .toEqual([["Leaf note", leaf + " Leaf"], ["Child note", child + " Child"], ["Parent note", "IV) Parent"]]);
      });
    }

    it("ends a child quote at a sibling but keeps ordinary lazy continuation text " + JSON.stringify(nl), async () => {
      const body = ["1. Parent", "", "   a. First", "", "      > Quoted", "      b. Inside", "   b. Second", "",
        "      > Another", "   c. Third", "", "   > Parent note", "", "End"].join(nl);
      const { root } = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
      expect([...root.querySelectorAll("ol ol > li")].map(li => li.textContent?.replace(/\s+/g, " ")))
        .toEqual(["a. FirstQuoted b. Inside", "b. SecondAnother", "c. Third"]);
      expect(root.querySelector("ol ol > li > blockquote")?.textContent).toContain("Quoted");
      expect(root.querySelector("ol > li > blockquote:last-child")?.textContent).toBe("Parent note");
    });
  }

  for (const parent of ["- Parent", "- [ ] Parent", "- [x] Parent"]) {
    for (const child of ["a.", "IV)"]) {
      it("keeps " + child + " under " + parent + " without moving its quotes", async () => {
        const indent = " ".repeat(child.length + 3);
        const body = [parent, "", "  " + child + " Child", "", indent + "> Child note", "",
          "  > Parent note", "", "End"].join("\r\n");
        const { root } = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
        expect(root.querySelector("ul > li > ol > li > p")?.textContent).toBe(child + " Child");
        expect(root.querySelector("ol > li > blockquote")?.textContent).toBe("Child note");
        expect(root.querySelector("ul > li > blockquote")?.textContent).toBe("Parent note");
        expect(root.querySelector("ul > li > p")?.textContent).toBe(parent.slice(2));
      });
    }
  }

  it("leaves task prose, indented examples, fenced code and display formulas literal", async () => {
    const body = ["- [x] Parent a. Same line", "  b. Still prose", "", "      IV) Example",
      "", "  ~~~text", "  a. Fenced", "  ~~~", "", "  $$", "", "  IV) Math", "", "  $$",
      "", "  a. Child", "", "     > Note", "  b. Next", "", "End"].join("\n");
    const { root } = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
    expect([...root.querySelectorAll("ol > li > p")].map(p => p.textContent)).toEqual(["a. Child", "b. Next"]);
    expect([...root.querySelectorAll("pre")].map(p => p.textContent)).toEqual(["IV) Example", "a. Fenced"]);
  });

  it("ends a Roman child's quote at the next Roman marker without a blank line", async () => {
    const body = ["1. Parent", "", "   IV. Child", "       > Note", "   V. Second", "   > Return"].join("\n");
    const { root } = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
    const items = root.querySelectorAll("ol ol > li");
    expect(items).toHaveLength(2);
    expect(items[0]?.querySelector("blockquote")?.textContent).toBe("Note");
    expect(items[1]?.textContent).toBe("V. Second");
    expect(root.querySelector(":scope > ol > li > blockquote")?.textContent).toBe("Return");
  });

  it("recognizes a peer after a leaf quote without splitting a multiline code span", async () => {
    const body = ["1. Parent", "", "   a. Child", "", "      a. Leaf", "", "         > See `example",
      "      b. Literal`", "      b. Peer", "", "End"].join("\n");
    const { root } = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
    const items = root.querySelectorAll("ol ol ol > li");
    expect(items).toHaveLength(2);
    expect(items[0]?.querySelector("blockquote code")?.textContent).toContain("b. Literal");
    expect(items[1]?.textContent).toBe("b. Peer");
  });

  it("excludes literal third-level markers in prose, complete formulas and code", async () => {
    const body = ["1. Parent", "", "   a. Child", "", "      Prose", "      IV) Continued", "",
      "      $$", "", "      a. Expression", "", "      $$", "", "      ~~~text", "      IV) Example", "      ~~~", "",
      "          IV) Indented", "", "      IV) Leaf", "", "End"].join("\n");
    const { root } = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
    expect([...root.querySelectorAll("ol ol ol > li")].map(li => li.textContent)).toEqual(["IV) Leaf"]);
    expect([...root.querySelectorAll("pre")].map(n => n.textContent)).toEqual(["IV) Example", "IV) Indented"]);
  });

  it("keeps a typed child without a quote and excludes literal examples in the same item", async () => {
    const body = ["IV) Item", "", "    a. Child", "", "    b. Sibling", "",
      "    ~~~text", "    a. Fenced", "    ~~~", "",
      "        b. Indented", "", "    $$", "", "    IV) Formula", "", "    $$",
      "", "    More text", "    a. Continuation", "", "End"].join("\n");
    const reading = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
    const children = reading.root.querySelectorAll("ol ol > li");
    expect([...children].map(n => n.textContent)).toEqual(["a. Child", "b. Sibling"]);
    expect([...reading.root.querySelectorAll("pre")].map(n => n.textContent)).toEqual(["a. Fenced", "b. Indented"]);
  });

  it("keeps consecutive lettered children together after a paragraph break", async () => {
    const body = "1. Item\n\n   a. First\n   b. Second\n\n   > Return";
    const reading = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
    const children = reading.root.querySelectorAll("ol ol > li");
    expect([...children].map(n => n.textContent)).toEqual(["a. First", "b. Second"]);
  });

  it("keeps a following typed sibling out of a lazy quote continuation", async () => {
    const body = "a. First\n   1. Subitem\n   > Quote\nb. Second\n   1. Nested\n   > Tail";
    const reading = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
    const items = reading.root.querySelectorAll(":scope > ol > li");
    expect([...items].map(item => item.querySelector("blockquote")?.textContent)).toEqual(["Quote", "Tail"]);
    expect(items[1]?.querySelector("ol")?.textContent).toBe("Nested");
  });

  it("numbers a nested DOCX item once and indents its quoted continuation", async () => {
    const body = "IV) Item\n\n    1. Child\n\n       > Inner\n\n    > Parent";
    const reading = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
    const docx = await createDOCX(reading, vi.fn());
    const files = unzipSync(new Uint8Array(await docx.arrayBuffer()));
    const xml = new DOMParser().parseFromString(strFromU8(files["word/document.xml"]!), "application/xml");
    const paragraphs = [...xml.getElementsByTagName("w:p")].slice(-4);
    expect(paragraphs.map(p => p.textContent)).toEqual(["IV) Item", "1. Child", "Inner", "Parent"]);
    const left = paragraphs.map(p => Number(p.getElementsByTagName("w:ind")[0]?.getAttribute("w:left") ?? 0));
    expect(left[1]).toBeGreaterThan(left[0]!);
    expect(left[2]).toBeGreaterThan(left[3]!);
  });

  it.each(["a.", "IV)"])("preserves code as the only continuation of %s in a ZIP", async label => {
    const pad = " ".repeat(label.length + 1);
    for (const lines of [["    1. sample", "    a. literal"], ["~~~", "1. sample", "a. literal", "~~~"]]) {
      const body = [label + " Item", "", ...lines.map(line => pad + line), "", "End"].join("\r\n");
      const reading = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
      const zip = await createMarkdownZIP(reading, signal());
      const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
      expect(strFromU8(files["document.source.md"]!)).toBe(body);
      const tree = fromMarkdown(strFromU8(files["document.md"]!));
      const item = tree.children.find(node => node.type === "list")?.children[0];
      expect(item?.children[0]).toMatchObject({ children: [{ value: label + " Item" }] });
      expect(item?.children[1]).toMatchObject({ type: "code", value: "1. sample\na. literal" });
    }
  });

  it("keeps the quote outside indented code under a padded Roman child", async () => {
    const body = [
      "- Parent", "", "  IV)    Child", "", "             a. literal", "             next", "",
      "         > Real", "", "End",
    ].join("\n");
    const reading = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
    const child = reading.root.querySelector("ul ol > li");
    expect(child?.querySelector("code")?.textContent).toBe("a. literal\nnext");
    expect(child?.querySelector("blockquote")?.textContent).toBe("Real");
  });

  it("counts a typed marker tab from the source column and preserves the ZIP source", async () => {
    const body = [
      "IV)\tTop", "", "        a. literal", "", "    > Top note", "", "Control", "",
      "- Parent", "", "  IV)\tChild", "", "            1. literal", "", "        > Child note", "", "End",
    ].join("\r\n");
    const reading = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
    const files = unzipSync(new Uint8Array(await (await createMarkdownZIP(reading, signal())).arrayBuffer()));
    expect(strFromU8(files["document.source.md"]!)).toBe(body);
    const lists = fromMarkdown(strFromU8(files["document.md"]!)).children.filter(node => node.type === "list");
    const nested = lists[1]?.children[0]?.children[1];
    expect(nested?.type).toBe("list");
    const items = [lists[0]?.children[0], nested?.type === "list" ? nested.children[0] : undefined];
    for (const [i, item] of items.entries()) {
      expect(item?.children[1]).toMatchObject({ type: "code", value: ["a. literal", "1. literal"][i] });
      expect(item?.children[2]).toMatchObject({ type: "blockquote" });
    }
  });

  it("keeps typed-looking examples inside code, math and prose literal", async () => {
    const example = "IV) Item\n\n    > Quote";
    const body = ["~~~text", example, "~~~", "", "$$", example, "$$", "", "Start", example, "", "End"].join("\n");
    const reading = await buildReading(await snapshot(body), new Map(), vi.fn(), signal());
    expect(reading.root.querySelector("ol, ul")).toBeNull();
    expect(reading.root.querySelector("code")?.textContent).toBe(example);
  });

  for (const nl of ["\n", "\r\n"]) {
    for (const lang of ["mermaid", "plantuml"]) {
      it.each(["plain", "column", "quote", "list"])(
        "keeps " + lang + " fence text inside a complete formula in %s " + JSON.stringify(nl),
        async (scope) => {
          const inner = ["$$", "x", "~~~" + lang, "literal <x> & y", "~~~", "$$"];
          const formula = inner.map((line, i) =>
            (scope === "quote" ? "> " : scope === "list" ? (i ? "  " : "- ") : "") + line,
          ).join(nl);
          const section = ["中文 https://example.org", "", formula, "", "~~~" + lang, "outside", "~~~"].join(nl);
          const structured = (id: string, content: string) =>
            [documentSourceHeader, "", documentBlock(id, content)].join(nl);
          const id = crypto.randomUUID();
          const body = scope === "column"
            ? structured(id, documentFence("multica-columns", JSON.stringify({
                schemaVersion: 1,
                id,
                columns: [{ id: crypto.randomUUID(), body: structured(crypto.randomUUID(), section) }],
              })))
            : section;
          const render = vi.fn(async () => new Blob([png], { type: "image/png" }));
          const reading = await buildReading(await snapshot(body), new Map(), render, signal());
          expect(render).toHaveBeenCalledTimes(1);
          expect(render).toHaveBeenCalledWith(lang, "outside", expect.any(Map));
          expect(reading.root.textContent).toContain("~~~" + lang);
          expect(reading.root.textContent).toContain("literal <x> & y");
          expect(reading.root.querySelector("x")).toBeNull();
          const zip = unzipSync(new Uint8Array(await (await createMarkdownZIP(reading, signal())).arrayBuffer()));
          expect(strFromU8(zip["document.source.md"]!)).toBe(body);
          expect(strFromU8(zip["document.md"]!)).toContain("literal <x> & y");
        },
      );
    }
  }
  it("passes both complete quoted sources to the renderer and keeps the parent quote separate", async () => {
    const body = [
      "- [x] Parent", "", "  a. \tChild", "",
      "        > ~~~mermaid", "        > flowchart LR", "        >   A-->B", "        > ~~~", "",
      "        > ~~~plantuml", "        > @startuml", "        >   A -> B", "        > @enduml", "        > ~~~",
      "", "  > Return", "", "End",
    ].join("\r\n");
    const render = vi.fn(async () => new Blob([png], { type: "image/png" }));
    const { root } = await buildReading(await snapshot(body), new Map(), render, signal());
    expect(render).toHaveBeenCalledTimes(2);
    expect(render).toHaveBeenNthCalledWith(1, "mermaid", "flowchart LR\n  A-->B", expect.any(Map));
    expect(render).toHaveBeenNthCalledWith(2, "plantuml", "@startuml\n  A -> B\n@enduml", expect.any(Map));
    expect(root.querySelectorAll("ul ol > li > blockquote img")).toHaveLength(2);
    expect(root.querySelector("ul > li > blockquote")?.textContent).toBe("Return");
    expect(root.querySelector("pre")).toBeNull();
  });

  for (const nl of ["\n", "\r\n"]) {
    it.each(["mermaid", "plantuml"])(
      "projects a quoted diagram under a wide typed marker (%s) " + JSON.stringify(nl),
      async language => {
        const lines = language === "mermaid" ? ["flowchart LR", "  A-->B"] : ["@startuml", "  A -> B", "@enduml"];
        const diagram = ["~~~" + language, ...lines, "~~~"].map(line => "       > " + line);
        const body = ["IV) Item", "", "    1. Subitem", "", ...diagram, "", "    > Parent", "", "***", "", "End"].join(nl);
        const render = vi.fn(async () => new Blob([png], { type: "image/png" }));
        const reading = await buildReading(await snapshot(body), new Map(), render, signal());
        expect(render).toHaveBeenCalledExactlyOnceWith(language, lines.join("\n"), expect.any(Map));
        expect(reading.root.querySelector("ol > li > ol > li > blockquote img")).not.toBeNull();
        expect(reading.root.querySelector("ol > li > blockquote:last-child")?.textContent).toBe("Parent");
        expect(reading.root.querySelector("pre")).toBeNull();
        expect(reading.root.innerHTML).toMatch(/Subitem.*diagram-1.png.*Parent.*<hr>.*End/s);
        expect(reading.root.querySelectorAll("hr")).toHaveLength(1);
      },
    );
    it.each(["a.", "IV)", "mix."])(
      "preserves equal diagrams around a formula in a %s list " + JSON.stringify(nl),
      async (marker) => {
        const code = ["\t~~~mermaid", "\tflowchart LR", "\tA-->B", "\t~~~"];
        const section = [
          "中文 https://example.org", "", marker + " First [link][ref]", ...code,
          marker + " Middle", " $$", " x", " ~~~plantuml", " formula-only", " ~~~", " $$",
          marker + " Last", ...code, "", "tail", "", "[ref]: https://example.org/list",
        ].join(nl);
        const id = crypto.randomUUID();
        const child = [documentSourceHeader, "", documentBlock(crypto.randomUUID(), section)].join(nl);
        const body = [documentSourceHeader, "", documentBlock(id, documentFence("multica-columns", JSON.stringify({
          schemaVersion: 1, id, columns: [{ id: crypto.randomUUID(), body: child }],
        })))].join(nl);
        const snap = await snapshot(body);
        const calls: string[][] = [];
        const reading = await buildReading(snap, new Map(), async (kind, source) => {
          calls.push([kind, source]);
          return new Blob([png], { type: "image/png" });
        }, signal());
        expect(calls).toEqual(Array(2).fill(["mermaid", "flowchart LR\nA-->B"]));
        expect(reading.root.querySelector('a[href="https://example.org/list"]')?.textContent).toBe("link");
        const zip = unzipSync(new Uint8Array(await (await createMarkdownZIP(reading, signal())).arrayBuffer()));
        expect(strFromU8(zip["document.source.md"]!)).toBe(body);
        expect(strFromU8(zip["document.md"]!)).toMatch(/First[\s\S]*diagram-1.png[\s\S]*Middle[\s\S]*formula-only[\s\S]*Last[\s\S]*diagram-2.png[\s\S]*tail/);
        const file = await createDOCX(reading, async () => ({
          blob: new Blob([png], { type: "image/png" }), width: 1, height: 1,
        }));
        const docx = unzipSync(new Uint8Array(await file.arrayBuffer()));
        expect(strFromU8(docx["word/document.xml"]!)).toMatch(/First[\s\S]*<w:drawing>[\s\S]*Middle[\s\S]*formula-only[\s\S]*Last[\s\S]*<w:drawing>[\s\S]*tail/);
      },
    );
    it.each([
      ["- [x] Parent\n\n  a.\tBefore", "        ", "    "],
      ["1. Before", "   ", " "],
      ["- Before\n\n  a. Before", "  \t", "  "],
      ["> - Before\n>\n>   IV) Before", ">   \t", " "],
    ])("retains projected PlantUML whitespace under %s " + JSON.stringify(nl), async (prefix, indent, spaces) => {
      const lines = ["@startuml", "X -> Y", "@enduml"];
      const body = [prefix, ...["~~~plantuml", ...lines, "~~~"].map(line => indent + line)].join("\n").replaceAll("\n", nl);
      const render = vi.fn(async () => new Blob([png], { type: "image/png" }));
      await buildReading(await snapshot(body), new Map(), render, signal());
      expect(render).toHaveBeenCalledExactlyOnceWith("plantuml", lines.map(line => spaces + line).join("\n"), expect.any(Map));
    });
  }
  it.each(["", " flowchart LR\n A-->B\n"])(
    "ends an open fence at the next typed item and keeps real dividers (%j)",
    async (content) => {
      const body = "a. First\n ~~~mermaid\n" + content + "b. Second\n\n***\n\nTail";
      const render = vi.fn(async () => new Blob([png], { type: "image/png" }));
      const reading = await buildReading(await snapshot(body), new Map(), render, signal());
      expect(render).toHaveBeenCalledExactlyOnceWith("mermaid", content ? "flowchart LR\nA-->B" : "", expect.any(Map));
      expect(reading.root.innerHTML).toMatch(/First.*diagram-1.png.*Second.*<hr>.*Tail/s);
      expect(reading.root.querySelectorAll("hr")).toHaveLength(1);
    },
  );
  it("keeps a real diagram after an unmatched math opener", async () => {
    const render = vi.fn(async () => new Blob([png], { type: "image/png" }));
    await buildReading(await snapshot("$$\nx\n~~~mermaid\nreal\n~~~"), new Map(), render, signal());
    expect(render).toHaveBeenCalledWith("mermaid", "real", expect.any(Map));
  });
  it("keeps all 10,000 confirmed cells once in readable Office column bands with repeated headers", async () => {
    const id = crypto.randomUUID();
    const rows = Array.from({ length: 100 }, (_, i) => "r" + i);
    const columns = Array.from({ length: 100 }, (_, i) => "c" + i);
    const cells = Object.fromEntries(
      rows.flatMap((row, r) =>
        columns.map((col, c) => [
          row + ":" + col,
          { value: `CELL_${r}_${c}_END` },
        ]),
      ),
    );
    const raw = JSON.stringify({
      schemaVersion: 1,
      id,
      rows,
      columns,
      cells,
      styles: {},
    });
    const snap = await snapshot(
      documentSourceHeader +
        "\n\n" +
        documentBlock(id, documentFence("multica-sheet", raw)),
    );
    snap.sheets = {
      [id]: {
        cells: Object.fromEntries(
          Object.entries(cells).map(([key, cell]) => [
            key,
            { display: cell.value },
          ]),
        ),
      },
    };
    const reading = await buildReading(snap, new Map(), vi.fn(), signal());
    expect(reading.root.querySelectorAll("td")).toHaveLength(10000);
    const office = unzipSync(
      new Uint8Array(await (await createDOCX(reading)).arrayBuffer()),
    );
    const xml = strFromU8(office["word/document.xml"]!);
    const values = xml.match(/CELL_\d+_\d+_END/g)!;
    expect(values).toHaveLength(10000);
    expect(new Set(values).size).toBe(10000);
    expect(xml.match(/<w:tblHeader\/>/g)).toHaveLength(25);
    expect(xml.match(/<w:pageBreakBefore\/>/g)).toHaveLength(24);
    expect(xml).toContain('w:w="1860"');
    expect(xml).toContain('w:w="480"');
    expect(reading.root.querySelectorAll("td")).toHaveLength(10000);
  }, 30000);
  it("keeps literal filenames inside quotes and lists without consuming surrounding lines", async () => {
    const id = crypto.randomUUID();
    const url = `/api/attachments/${id}/download`;
    const name = "预算(甲)__原名__.txt";
    const card = `!file[预算\\(甲\\)__原名__.txt](${url})`;
    const body = [
      "Intro", card, "**After**", "",
      "> Quote", "> " + card, "> Tail", "",
      "- Item", "  " + card, "  Tail", "",
      "~~~txt", card, "~~~", "", "    " + card, "",
      "prefix " + card + " inline",
    ].join("\r\n");
    const bytes = new TextEncoder().encode("file");
    const path = `assets/${id}.txt`;
    const asset = { path, bytes, mime: "text/plain", sha256: await sha256(bytes) };
    const reading = await buildReading(await snapshot(body), new Map([[id, asset]]), vi.fn(), signal());
    expect(reading.root.querySelector("blockquote a")?.textContent).toBe(name);
    expect(reading.root.querySelector("li a")?.textContent).toBe(name);
    expect(reading.root.querySelector("strong")?.textContent).toBe("After");
    expect(reading.root.textContent).toContain("prefix !file");
    const archive = unzipSync(new Uint8Array(await (await createMarkdownZIP(reading, signal())).arrayBuffer()));
    expect(strFromU8(archive["document.source.md"]!)).toBe(body);
    const md = strFromU8(archive["document.md"]!);
    expect(md.split("预算(甲)\\_\\_原名\\_\\_.txt")).toHaveLength(4);
    expect(fromMarkdown(md).children.filter(node => node.type === "code").map(node => node.value))
      .toEqual([card, card]);
  });

  it.each([
    "预算[甲](终)__归档__.txt",
    "~~原件~~ &copy; <draft>.txt",
    "新建 `code` &amp; **说明**.txt",
  ])("keeps the literal file card label %s in the offline Markdown", async (name) => {
    const id = crypto.randomUUID();
    const url = `/api/attachments/${id}/download`;
    const label = name.replace(/[[\]\\()]/g, "\\$&");
    const html = name.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
    const card = `!file[${label}](${url})`;
    const body = [
      card,
      `<div data-type="fileCard" data-href="${url}" data-filename="${html}"></div>`,
      card + "\r\n" + card,
      `[**ordinary**](${url})`,
    ].join("\r\n\r\n");
    const bytes = new TextEncoder().encode("portable file");
    const path = `assets/${id}.txt`;
    const asset = { path, bytes, mime: "text/plain", sha256: await sha256(bytes) };
    const reading = await buildReading(await snapshot(body), new Map([[id, asset]]), vi.fn(), signal());
    const archive = unzipSync(new Uint8Array(await (await createMarkdownZIP(reading, signal())).arrayBuffer()));
    expect(strFromU8(archive["document.source.md"]!)).toBe(body);
    const tree = fromMarkdown(strFromU8(archive["document.md"]!), {
      extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()],
    });
    const links = tree.children.filter(node => node.type === "paragraph");
    expect(links).toHaveLength(5);
    for (const paragraph of links.slice(0, 4)) {
      expect(paragraph.children).toMatchObject([
        { type: "link", url: path, children: [{ type: "text", value: name }] },
      ]);
    }
    expect(links[4]!.children).toMatchObject([{ type: "link", children: [{ type: "strong" }] }]);
  });
  it("exports Markdown and HTML file cards with portable bytes without converting code examples", async () => {
    const id = crypto.randomUUID();
    const url = `/api/attachments/${id}/download`;
    const body = `!file[report.txt](${url})\n\n<div data-type="fileCard" data-href="${url}" data-filename="report &amp; notes.txt"></div>\n\n\x60\x60\x60text\n!file[example](${url})\n\x60\x60\x60`;
    const bytes = new TextEncoder().encode("portable attachment bytes");
    const asset = {
      path: `assets/${id}.txt`,
      bytes,
      mime: "text/plain",
      sha256: await sha256(bytes),
    };
    const reading = await buildReading(
      await snapshot(body),
      new Map([[id, asset]]),
      vi.fn(),
      signal(),
    );
    const links = [...reading.root.querySelectorAll("a")];
    expect(
      links.map((link) => [link.getAttribute("href"), link.textContent]),
    ).toEqual([
      [asset.path, "report.txt"],
      [asset.path, "report & notes.txt"],
    ]);
    expect(reading.root.querySelector("pre")?.textContent).toBe(
      `!file[example](${url})`,
    );
    const archive = unzipSync(
      new Uint8Array(
        await (await createMarkdownZIP(reading, signal())).arrayBuffer(),
      ),
    );
    expect(Array.from(archive[asset.path]!)).toEqual(Array.from(bytes));
    expect(strFromU8(archive["document.md"]!)).toContain(
      `[report & notes.txt](<${asset.path}>)`,
    );
    expect(strFromU8(archive["document.source.md"]!)).toBe(body);
    await expect(createDOCX(reading)).rejects.toThrow("Markdown ZIP");
    await expect(
      buildReading(
        await snapshot(
          '<div data-type="fileCard" data-href="javascript:alert(1)" data-filename="bad"></div>',
        ),
        new Map(),
        vi.fn(),
        signal(),
      ),
    ).rejects.toThrow("javascript:");
  });
  it.each(["\n", "\r\n"])("reopens ZIP tasks, nested attachments and literal brackets with %j", async eol => {
    const id = crypto.randomUUID();
    const body = [
      "10. [X] Parent",
      "    - [ ] Child",
      "      !file[预算(甲)__原文__.txt](/api/attachments/" + id + "/download)",
      "      **After**",
      "11. \\[x\\] Literal",
      "",
      "> - [x] !file[inline.txt](/api/attachments/" + id + "/download)",
      "> - [ ] \\[x\\] Unchecked",
      "",
      '<ul><li data-gfm-task="true">[x] HTML text</li></ul>',
    ].join(eol);
    const file = { path: "assets/test.txt", bytes: new Uint8Array([65]), mime: "text/plain", sha256: "" };
    const reading = await buildReading(await snapshot(body), new Map([[id, file]]), vi.fn(), signal());
    const zip = unzipSync(new Uint8Array(await (await createMarkdownZIP(reading, signal())).arrayBuffer()));
    expect(strFromU8(zip["document.source.md"]!)).toBe(body);
    const md = strFromU8(zip["document.md"]!);
    const tree = fromMarkdown(md, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
    const tasks: [number, boolean | null][] = [];
    const links: [number, string, string][] = [];
    function visit(node: import("mdast").Nodes, depth: number) {
      if (node.type === "listItem") {
        depth++;
        tasks.push([depth, node.checked ?? null]);
      }
      if (node.type === "link" && node.children[0]?.type === "text")
        links.push([depth, node.url, node.children[0].value]);
      if ("children" in node) for (const child of node.children) visit(child, depth);
    }
    visit(tree, 0);
    expect(tasks).toEqual([[1, true], [2, false], [1, null], [1, true], [1, false], [1, null]]);
    expect(links).toEqual([[2, file.path, "预算(甲)__原文__.txt"], [1, file.path, "inline.txt"]]);
    expect(md).toContain("> - [x] !file[inline.txt]");
    expect(md).toContain("**After**");
    expect(md).toContain("- [ ] \\[x\\] Unchecked");
  });
  it("preserves GFM deleted text, checklist state and table alignment in reading and Office files", async () => {
    const reading = await buildReading(
      await snapshot(
        "~~Removed~~\n\n- [x] Done\n- [ ] Waiting\n\n| Left | Right |\n| :--- | ---: |\n| one | two |",
      ),
      new Map(),
      vi.fn(),
      signal(),
    );
    expect(reading.root.querySelector("del")?.textContent).toBe("Removed");
    expect(reading.root.querySelectorAll("li")[0]?.textContent).toContain(
      "[x] Done",
    );
    expect(reading.root.querySelectorAll("li")[1]?.textContent).toContain(
      "[ ] Waiting",
    );
    expect(reading.root.querySelectorAll("td")[1]?.style.textAlign).toBe(
      "right",
    );
    const office = unzipSync(
      new Uint8Array(await (await createDOCX(reading)).arrayBuffer()),
    );
    const xml = strFromU8(office["word/document.xml"]!);
    expect(xml).toContain("<w:strike/>");
    expect(xml).toContain("[x] Done");
    expect(xml).toContain("[ ] Waiting");
    expect(xml).toContain('w:val="right"');
    const archive = unzipSync(
      new Uint8Array(
        await (await createMarkdownZIP(reading, signal())).arrayBuffer(),
      ),
    );
    expect(strFromU8(archive["document.md"]!)).toContain("<del>Removed</del>");
  });
  it("places native relation labels between visible endpoints and gives self relations a visible curve", () => {
    const raw = {
      schemaVersion: 1,
      id: crypto.randomUUID(),
      kind: "flowchart",
      nodes: [
        {
          id: "a",
          type: "rectangle",
          label: "A",
          position: { x: 0, y: 0 },
          width: 180,
          height: 100,
        },
        {
          id: "b",
          type: "rectangle",
          label: "B",
          position: { x: 260, y: 0 },
          width: 180,
          height: 100,
        },
      ],
      edges: [
        {
          id: "line",
          source: "a",
          target: "b",
          label: "next",
          relation: "arrow",
        },
        {
          id: "loop",
          source: "b",
          target: "b",
          label: "retry",
          relation: "arrow",
        },
      ],
    };
    const svg = nativeDiagramSVG(
      readDiagram(JSON.stringify(raw)),
      (text) => text.length * 7,
    );
    expect(svg.svg).toContain('d="M180,50 L260,50"');
    expect(svg.svg).toContain('data-export-edge="line"');
    expect(svg.svg).toContain('d="M440,30 C510,30 510,70 440,70"');
    expect(svg.width).toBeGreaterThan(550);
  });
  it("keeps blank lines and CR, LF and CRLF in the print and export projection", () => {
    const label = "甲\r乙\r\n\nLast";
    const diagram = readDiagram(JSON.stringify({
      schemaVersion: 1, id: "d", kind: "flowchart",
      nodes: [{ id: "a", type: "rectangle", label, position: { x: 0, y: 0 }, width: 120, height: 80 }],
      edges: [{ id: "loop", source: "a", target: "a", label, relation: "arrow" }],
    }));
    const { svg } = nativeDiagramSVG(diagram, text => text.length * 7);
    const xml = new DOMParser().parseFromString(svg, "image/svg+xml");
    for (const [name, step] of [["node", 18], ["edge", 17]] as const) {
      const lines = [...xml.querySelectorAll(`[data-export-${name}] tspan`)];
      expect(lines.map(line => line.textContent)).toEqual(["甲", "乙", "", "Last"]);
      // An empty tspan has no glyph to which a relative dy could apply.
      const y = lines.map(line => Number(line.getAttribute("y")));
      expect(y[3]! - y[1]!).toBe(2 * step);
    }
    expect(diagram.edges[0]!.label).toBe(label);
  });
  it("keeps confirmed sheet formats, border patterns and relative dimensions in actual Office and ZIP bytes", async () => {
    const id = crypto.randomUUID();
    const raw = JSON.stringify({
      schemaVersion: 1,
      id,
      rows: ["r"],
      columns: ["a", "b"],
      rowHeights: { r: 42 },
      columnWidths: { a: 10, b: 30 },
      cells: {
        "r:a": { formula: "=2/10", styleId: "percent" },
        "r:b": { value: "中文长文字" },
      },
      styles: {
        percent: {
          numberFormat: "0.0%",
          bold: true,
          italic: true,
          color: "112233",
          background: "FFEEDD",
          alignment: "right",
          borders: [
            { type: "top", style: 6, color: "FF0000" },
            { type: "bottom", style: 10, color: "008800" },
            { type: "left", style: 0 },
          ],
        },
      },
    });
    const snap = await snapshot(
      documentSourceHeader +
        "\n\n" +
        documentBlock(id, documentFence("multica-sheet", raw)),
    );
    snap.sheets = {
      [id]: {
        cells: {
          "r:a": { display: "20.0%" },
          "r:b": { display: "中文长文字" },
        },
      },
    };
    const reading = await buildReading(snap, new Map(), vi.fn(), signal());
    const archive = unzipSync(
      new Uint8Array(
        await (await createMarkdownZIP(reading, signal())).arrayBuffer(),
      ),
    );
    const markdown = strFromU8(archive["document.md"]!);
    expect(markdown).toContain("height: 42pt");
    expect(markdown).toContain("width: 82px");
    expect(markdown).toContain("width: 222px");
    expect(markdown).toContain("double");
    expect(markdown).toContain("20.0%");
    const office = unzipSync(
      new Uint8Array(await (await createDOCX(reading)).arrayBuffer()),
    );
    const xml = strFromU8(office["word/document.xml"]!);
    expect(xml).toContain('w:hRule="atLeast"');
    expect(xml).toContain('w:val="840"');
    expect(xml).toContain('w:w="1230"');
    expect(xml).toContain('w:w="3330"');
    expect(xml).toContain('w:val="double"');
    expect(xml).toContain('w:val="dotDash"');
    expect(xml).toContain('w:val="nil"');
    expect(xml).toContain('w:color="008800"');
    expect(xml).toContain('w:fill="ffeedd"');
    expect(xml).toContain('w:val="right"');
    expect(xml).toContain("<w:i/>");
    expect(xml).toContain("20.0%");
    expect(xml).not.toContain("=2/10");
  });
  it("preserves HTML merged cells in reading markup and real DOCX vertical/horizontal merges", async () => {
    const reading = await buildReading(
      await snapshot(
        '<table><tr><th rowspan="2" colspan="2">Merged</th><td>A</td></tr><tr><td>B</td></tr></table>',
      ),
      new Map(),
      vi.fn(),
      signal(),
    );
    const archive = unzipSync(
      new Uint8Array(
        await (await createMarkdownZIP(reading, signal())).arrayBuffer(),
      ),
    );
    expect(strFromU8(archive["document.md"]!)).toContain('rowspan="2"');
    const office = unzipSync(
      new Uint8Array(await (await createDOCX(reading)).arrayBuffer()),
    );
    const xml = strFromU8(office["word/document.xml"]!);
    expect(xml).toContain('<w:gridSpan w:val="2"/>');
    expect(xml).toContain('<w:vMerge w:val="restart"/>');
    expect(xml).toContain('<w:vMerge w:val="continue"/>');
    expect(xml.match(/Merged/g)).toHaveLength(1);
    expect(xml).toContain(">B</w:t>");
    await expect(
      buildReading(
        await snapshot('<table><tr><td colspan="10001">bad</td></tr></table>'),
        new Map(),
        vi.fn(),
        signal(),
      ),
    ).rejects.toThrow("colspan");
  });
  it("rewrites a bare attachment URL to packaged bytes without linkifying code", async () => {
    const id = crypto.randomUUID();
    const url = "https://workspace.example/api/attachments/" + id + "/download";
    const source = await snapshot(url + "\n\n`" + url + "`");
    const assets = new Map<string, ExportAsset>([
      [
        id,
        {
          path: "assets/" + id + ".png",
          bytes: png,
          mime: "image/png",
          sha256: await sha256(png),
        },
      ],
    ]);
    const reading = await buildReading(source, assets, vi.fn(), signal());
    expect(reading.root.querySelectorAll("a")).toHaveLength(1);
    expect(reading.root.querySelector("a")?.getAttribute("href")).toBe(
      "assets/" + id + ".png",
    );
    expect(reading.root.querySelector("code")?.textContent).toBe(url);
  });
  it("packages two actual images and lossless source; DOCX embeds both with headings, lists and tables", async () => {
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    const body =
      "# Saved title\n\n**Bold** and *italic*\n\n1. First\n2. Second\n\n| A | B |\n| --- | --- |\n| 2 | 3 |\n\n![one](/api/attachments/" +
      ids[0] +
      "/download)\n\n<img src='/api/attachments/" +
      ids[1] +
      "/download' alt='two'>";
    const snap = await snapshot(body);
    snap.resources = ids.map((id) => ({
      attachment_id: id,
      filename: "same.png",
      content_type: "image/png",
      size_bytes: png.length,
      sha256: "",
      download_url: "/api/attachments/" + id + "/download",
    }));
    for (const r of snap.resources) r.sha256 = await sha256(png);
    const assets = await collectAssets(snap, async () => png, signal());
    const reading = await buildReading(snap, assets, vi.fn(), signal());
    const archive = unzipSync(
      new Uint8Array(
        await (await createMarkdownZIP(reading, signal())).arrayBuffer(),
      ),
    );
    expect(strFromU8(archive["document.source.md"]!)).toBe(body);
    const markdown = strFromU8(archive["document.md"]!);
    expect(markdown).not.toContain("/api/attachments/");
    expect(markdown).toContain("# Saved title");
    for (const id of ids) expect(archive["assets/" + id + ".png"]).toEqual(png);
    const docx = await createDOCX(reading, async () => ({
      blob: new Blob([png], { type: "image/png" }),
      width: 1,
      height: 1,
    }));
    const office = unzipSync(new Uint8Array(await docx.arrayBuffer()));
    expect(
      Object.keys(office).some(
        (key) => key.startsWith("word/media/") && key.endsWith(".png"),
      ),
    ).toBe(true);
    const xml = strFromU8(office["word/document.xml"]!);
    expect(xml).toContain("Export 中文");
    expect(xml).toContain("Saved title");
    expect(xml).toContain("<w:tbl>");
    expect(xml).toContain("<w:b/>");
    expect(xml.match(/<w:drawing>/g)).toHaveLength(2);
  });
  it("uses confirmed sheet values and traverses nested columns in reading order", async () => {
    const sheet = crypto.randomUUID(),
      columns = crypto.randomUUID(),
      col = crypto.randomUUID(),
      text = crypto.randomUUID();
    const sheetRaw = JSON.stringify({
      schemaVersion: 1,
      id: sheet,
      rows: ["r"],
      columns: ["c"],
      cells: { "r:c": { formula: "=2+3", styleId: "bold" } },
      styles: { bold: { bold: true, background: "FFEEDD" } },
    });
    const child =
      documentSourceHeader +
      "\n\n" +
      documentBlock(text, "## Inside") +
      documentBlock(sheet, documentFence("multica-sheet", sheetRaw));
    const body =
      documentSourceHeader +
      "\n\n" +
      documentBlock(
        columns,
        documentFence(
          "multica-columns",
          JSON.stringify({
            schemaVersion: 1,
            id: columns,
            columns: [{ id: col, body: child }],
          }),
        ),
      );
    const snap = await snapshot(body);
    snap.sheets = { [sheet]: { cells: { "r:c": { display: "5" } } } };
    const reading = await buildReading(snap, new Map(), vi.fn(), signal());
    expect(reading.root.querySelector("td")?.textContent).toBe("5");
    expect(reading.root.querySelector("td")?.style.fontWeight).toBe("bold");
    snap.sheets = undefined;
    await expect(
      buildReading(snap, new Map(), vi.fn(), signal()),
    ).rejects.toThrow(sheet);
  });
  it("rejects missing/tampered bytes, external images and unknown blocks instead of reporting partial success", async () => {
    const id = crypto.randomUUID(),
      snap = await snapshot("![external](https://example.invalid/a.png)");
    const render = vi.fn();
    await expect(
      buildReading(snap, new Map(), render, signal()),
    ).rejects.toThrow("example.invalid");
    snap.resources = [
      {
        attachment_id: id,
        filename: "a.png",
        content_type: "image/png",
        size_bytes: png.length,
        sha256: "0".repeat(64),
        download_url: "/api/attachments/" + id + "/download",
      },
    ];
    await expect(
      collectAssets(snap, async () => png, signal()),
    ).rejects.toThrow(id);
    const body =
      documentSourceHeader +
      "\n\n" +
      documentBlock(
        id,
        documentFence("multica-future", '{"n":9007199254740993}'),
      );
    await expect(
      buildReading(await snapshot(body), new Map(), render, signal()),
    ).rejects.toThrow(id);
    const bad = await snapshot(
      "<script>fetch('https://example.invalid')</script>",
    );
    await expect(
      buildReading(bad, new Map(), render, signal()),
    ).rejects.toThrow("script");
  });
  it("renders each graphic from fixed source and keeps generated bytes in the ZIP", async () => {
    const id = crypto.randomUUID(),
      raw = JSON.stringify({
        schemaVersion: 1,
        id,
        kind: "uml",
        nodes: [],
        edges: [],
      });
    const snap = await snapshot(
      documentSourceHeader +
        "\n\n" +
        documentBlock(id, documentFence("multica-diagram", raw)),
    );
    const render = vi.fn(async () => new Blob([png], { type: "image/png" }));
    const reading = await buildReading(
      snap,
      new Map<string, ExportAsset>(),
      render,
      signal(),
    );
    expect(render).toHaveBeenCalledWith("uml", raw, reading.assets);
    expect(reading.assets.get("diagram-1")?.bytes).toEqual(png);
    const svg = nativeDiagramSVG(
      readDiagram(JSON.stringify({
        schemaVersion: 1,
        id,
        kind: "uml",
        nodes: [
          {
            id: "a",
            type: "class",
            label: "<Account>",
            position: { x: 0, y: 0 },
            width: 180,
            height: 100,
            fields: ["+ name"],
            methods: ["+ save()"],
          },
        ],
        edges: [],
      })),
      (text) => text.length * 7,
    );
    expect(svg.svg).toContain("&lt;Account&gt;");
    expect(svg.svg).toContain("+ save()");
  });
});
