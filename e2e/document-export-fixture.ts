import type { TestApiClient } from "./fixtures";
import {
  documentBlock,
  documentFence,
  documentSourceHeader,
} from "../packages/core/documents/source";

export async function createMixedExportFixture(api: TestApiClient) {
  const block = (
    kind: string,
    value: object | string,
    id = crypto.randomUUID(),
  ) =>
    documentBlock(
      id,
      documentFence(
        kind,
        typeof value === "string" ? value : JSON.stringify({ ...value, id }),
      ),
    );
  const source = (...blocks: string[]) =>
    documentSourceHeader + "\n\n" + blocks.join("\n");
  const doc = await api.createIssue("格式与五图 Export", {
    kind: "doc",
    description: "Initial",
  });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGP47+BAFcQwatCoQaMGjRo0atCoQQNvEAAugV3uHENqYgAAAABJRU5ErkJggg==",
    "base64",
  );
  const a = await api.uploadOfficeAttachment(doc.id, "same.png", png);
  const b = await api.uploadOfficeAttachment(doc.id, "same.png", png);
  const sheet = block("multica-sheet", {
    schemaVersion: 1,
    rows: ["r", "s"],
    columns: ["a", "b"],
    rowHeights: { r: 42 },
    columnWidths: { a: 10, b: 30 },
    cells: {
      "r:a": { type: "number", formula: "=2/10", styleId: "money" },
      "r:b": { type: "text", value: "确认值与宽列" },
      "s:a": { type: "date", value: "2026-12-08T00:00:00Z", styleId: "date" },
      "s:b": { type: "text", value: "第二行" },
    },
    styles: {
      money: {
        numberFormat: "0.0%",
        bold: true,
        italic: true,
        color: "112233",
        background: "FFEEDD",
        alignment: "right",
        borders: [
          { type: "top", style: 6, color: "FF0000" },
          { type: "bottom", style: 10, color: "008800" },
        ],
      },
      date: { numberFormat: "yyyy-mm-dd" },
    },
  });
  const diagram = (kind: string) =>
    block("multica-diagram", {
      schemaVersion: 1,
      kind,
      nodes: [
        {
          id: "a",
          type: kind === "uml" ? "class" : "rounded",
          label:
            kind === "uml"
              ? "Account 帐号 A very long class name keeps all characters"
              : "开始确认全部字段后继续 Please confirm all required input before continuing",
          position: { x: 0, y: 0 },
          width: 100,
          height: 70,
          ...(kind === "uml"
            ? { fields: ["+ name: string"], methods: ["+ save()"] }
            : {}),
        },
        {
          id: "b",
          type: kind === "uml" ? "class" : "rectangle",
          label: "Result 结果",
          position: { x: 260, y: 0 },
          width: 100,
          height: 70,
        },
      ],
      edges: [
        {
          id: "edge",
          source: "a",
          target: "b",
          label:
            "继续处理并保留全部参数 Continue processing without dropping any input",
          relation: kind === "uml" ? "inheritance" : "arrow",
        },
        ...(kind === "flowchart"
          ? [
              {
                id: "loop",
                source: "b",
                target: "b",
                label: "retry",
                relation: "arrow",
              },
            ]
          : []),
      ],
    });
  const scene = block("multica-diagram", {
    schemaVersion: 1,
    kind: "excalidraw",
    appState: { viewBackgroundColor: "#ffffff" },
    files: { image: { attachmentId: a.id } },
    elements: [
      {
        id: "label",
        type: "text",
        x: 0,
        y: 0,
        width: 240,
        height: 30,
        text: "白板 Canvas",
        originalText: "白板 Canvas",
        fontSize: 24,
        fontFamily: 1,
        textAlign: "left",
        verticalAlign: "top",
        lineHeight: 1.25,
        version: 1,
        versionNonce: 1,
        isDeleted: false,
        seed: 1,
        angle: 0,
        strokeColor: "#1b1b1f",
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 1,
        strokeStyle: "solid",
        roughness: 1,
        opacity: 100,
        groupIds: [],
        frameId: null,
        boundElements: null,
        link: null,
        locked: false,
      },
      {
        id: "image-element",
        type: "image",
        x: 0,
        y: 50,
        width: 96,
        height: 96,
        fileId: "image",
        status: "saved",
        scale: [1, 1],
        isDeleted: false,
        version: 1,
        seed: 2,
        angle: 0,
        opacity: 100,
      },
    ],
  });
  const nested = block("multica-columns", {
    schemaVersion: 1,
    columns: [
      { id: crypto.randomUUID(), body: source(sheet, diagram("flowchart")) },
      { id: crypto.randomUUID(), body: source(diagram("uml"), scene) },
    ],
  });
  const body = source(
    documentBlock(
      crypto.randomUUID(),
      "# 全部正文\n\n![one](/api/attachments/" +
        a.id +
        "/download)\n\n![two](/api/attachments/" +
        b.id +
        '/download)\n\n<table><tr><th colspan="2" rowspan="2">合并区域</th><td>A</td></tr><tr><td>B</td></tr></table>',
    ),
    block("multica-columns", {
      schemaVersion: 1,
      columns: [
        { id: crypto.randomUUID(), body: source(nested) },
        {
          id: crypto.randomUUID(),
          body: source(
            block("mermaid", "flowchart LR\nA[Start] --> B[End]"),
            block("plantuml", "@startuml\nAlice -> Bob: Hello 中文\n@enduml"),
          ),
        },
      ],
    }),
    documentBlock(crypto.randomUUID(), "## 最后一节\n\n终点 End"),
  );

  return { doc, body };
}
