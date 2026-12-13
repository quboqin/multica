// @vitest-environment node
import { modify, parseTree } from "jsonc-parser";
import { afterEach, expect, it, vi } from "vitest";
import { appendExcalidrawImage, documentSceneAttachmentIds, createExcalidrawSource, duplicateExcalidrawSource, excalidrawAttachmentIds, readExcalidrawSource, updateExcalidrawSource } from "./excalidraw";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "./source";

vi.mock("jsonc-parser", { spy: true });

const id = "00000000-0000-4000-8000-000000000001";
const attachmentId = "00000000-0000-4000-8000-000000000002";
const rectangle = { id: "rect", type: "rectangle" as const, x: 0, y: 0, width: 100, height: 100 };

afterEach(() => { performance.clearMarks(); performance.clearMeasures(); });

it.each([false, true])("settles an image using one source traversal (nested: %s)", (nested) => {
  const raw = createExcalidrawSource(id).replace('"schemaVersion":1', '"future":900719925474099312345,"schemaVersion":1');
  const sceneBody = documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", raw));
  const columnsId = "00000000-0000-4000-8000-000000000003";
  const columnId = "00000000-0000-4000-8000-000000000004";
  const body = (nested ? documentSourceHeader + "\n\n" + documentBlock(columnsId, documentFence("multica-columns", JSON.stringify({
    id: columnsId, schemaVersion: 1, columns: [{ id: columnId, body: sceneBody }],
  }))) : sceneBody) + documentBlock(attachmentId, "最新输入 😀\r\n\r\nKeep [reference][r]\r\n\r\n[r]: https://example.test");
  const element = { ...rectangle, id: "uploaded", type: "image" as const, fileId: "upload" };
  performance.mark("multica-document-diagnostics-enabled");
  const next = appendExcalidrawImage(body, id, element, attachmentId)!;
  expect(performance.getEntriesByName("multica-document:source-commonmark", "measure")).toHaveLength(nested ? 4 : 1);
  performance.clearMarks();
  const parsed = parseDocumentSource(next);
  const block = nested ? parsed.blocks[0]!.columns![0]!.source.blocks[0]! : parsed.blocks[0]!;
  expect(block.payload).toContain('"future":900719925474099312345');
  expect(readExcalidrawSource(block.payload!)).toMatchObject({ elements: [element], files: { upload: { attachmentId } } });
  expect(next.endsWith(documentBlock(attachmentId, "最新输入 😀\r\n\r\nKeep [reference][r]\r\n\r\n[r]: https://example.test"))).toBe(true);
  expect(appendExcalidrawImage(next, id, element, attachmentId)).toBeNull();
});

it.each(["deleted", "read-only", "different-kind", "replaced-by-uml", "duplicate-id"])("does not attach to an unavailable or ambiguous image target: %s", (state) => {
  let raw = createExcalidrawSource(id);
  if (state === "replaced-by-uml") raw = JSON.stringify({ schemaVersion: 1, id, kind: "uml", nodes: [], edges: [] });
  if (state === "read-only") raw = raw.replace('"schemaVersion":1', '"schemaVersion":2');
  const body = documentSourceHeader + "\n\n" + (state === "deleted" ? "" : documentBlock(id,
    documentFence(state === "different-kind" ? "multica-future" : "multica-diagram", raw))) +
    (state === "duplicate-id" ? documentBlock(id, "later typing") : "");
  const settle = () => appendExcalidrawImage(body, id, { ...rectangle, id: "image", type: "image", fileId: "upload" }, attachmentId);
  if (state === "duplicate-id") expect(settle).toThrow(/duplicate/);
  else expect(settle()).toBeNull();
});

it("settles an uploaded image against the latest source and never resurrects a deleted target", () => {
  const raw = updateExcalidrawSource(createExcalidrawSource(id), [rectangle], {}, {});
  const body = documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", raw)) + documentBlock(attachmentId, "# Newer typing\n");
  const element = { ...rectangle, id: "image", type: "image" as const, fileId: "upload" };
  const next = appendExcalidrawImage(body, id, element, attachmentId)!;
  expect(next).toContain("# Newer typing");
  expect(readExcalidrawSource(parseDocumentSource(next).blocks[0]!.payload!).elements).toHaveLength(2);
  expect(documentSceneAttachmentIds(next)).toEqual([attachmentId]);
  expect(appendExcalidrawImage(next, id, element, attachmentId)).toBeNull();
  expect(appendExcalidrawImage(documentSourceHeader + "\n\n", id, element, attachmentId)).toBeNull();
});

it("saves scene changes while excluding viewport/selection and retaining unknown numeric bytes", () => {
  const raw = `{"schemaVersion":1,"id":"${id}","kind":"excalidraw","elements":[{"id":"rect","type":"rectangle","x":0,"y":0,"width":100,"height":100,"future":900719925474099312345}],"appState":{"future":900719925474099312345},"files":{},"future":900719925474099312345}`;
  const result = updateExcalidrawSource(raw, [{ ...rectangle, x: 40 }], { viewBackgroundColor: "#f00", zoom: { value: 2 }, scrollX: 40, selectedElementIds: { rect: true } }, {});
  expect(result.match(/900719925474099312345/g)).toHaveLength(3);
  expect(readExcalidrawSource(result)).toMatchObject({ elements: [{ x: 40 }], appState: { viewBackgroundColor: "#f00" } });
  expect(result).not.toMatch(/zoom|scrollX|selectedElementIds/);
});

it("reorders and removes elements by stable identity without rewriting retained unknown fields", () => {
  const first = updateExcalidrawSource(createExcalidrawSource(id), [rectangle, { ...rectangle, id: "second" }], {}, {});
  const reordered = updateExcalidrawSource(first, [{ ...rectangle, id: "second", y: 12 }, rectangle], {}, {});
  expect(readExcalidrawSource(reordered).elements.map((element) => element.id)).toEqual(["second", "rect"]);
  const removed = updateExcalidrawSource(reordered, [rectangle], {}, {});
  expect(readExcalidrawSource(removed).elements.map((element) => element.id)).toEqual(["rect"]);
});

it("copies scene, elements, groups, labels and binding identities while sharing attachment resources", () => {
  const raw = updateExcalidrawSource(createExcalidrawSource(id), [
    { ...rectangle, groupIds: ["group"], boundElements: [{ type: "text", id: "label" }, { type: "arrow", id: "edge" }] },
    { ...rectangle, id: "label", type: "text", groupIds: ["group"], containerId: "rect", text: "Label" },
    { ...rectangle, id: "edge", type: "arrow", startBinding: { elementId: "rect", focus: 0, gap: 1 }, endBinding: { elementId: "label", focus: 0, gap: 1 } },
    { ...rectangle, id: "picture", type: "image", fileId: "file" },
  ], {}, { file: { attachmentId } });
  const copy = readExcalidrawSource(duplicateExcalidrawSource(raw));
  expect(copy.id).not.toBe(id);
  const [rect, label, edge, picture] = copy.elements;
  expect(copy.elements.every((element) => !["rect", "label", "edge", "picture"].includes(element.id))).toBe(true);
  expect(label!.containerId).toBe(rect!.id);
  expect(rect!.groupIds).toEqual(label!.groupIds);
  expect(rect!.groupIds).not.toEqual(["group"]);
  expect(rect!.boundElements).toEqual([{ type: "text", id: label!.id }, { type: "arrow", id: edge!.id }]);
  expect(edge!.startBinding).toMatchObject({ elementId: rect!.id });
  expect(edge!.endBinding).toMatchObject({ elementId: label!.id });
  expect(picture!.fileId).toBe("file");
  expect(excalidrawAttachmentIds(raw)).toEqual([attachmentId]);
});

it("rejects duplicate IDs, unknown element kinds, missing image resources, and binary/viewport source", () => {
  const blank = createExcalidrawSource(id);
  expect(() => updateExcalidrawSource(blank, [rectangle, rectangle], {}, {})).toThrow("Duplicate");
  expect(() => updateExcalidrawSource(blank, [{ ...rectangle, type: "image", fileId: "missing" }], {}, {})).toThrow("attachment");
  const scene = JSON.parse(blank);
  for (const change of [
    { elements: [{ ...rectangle, type: "future" }] },
    { appState: { zoom: { value: 2 } } },
    { files: { file: { attachmentId, dataURL: "data:image/png;base64,eA==" } } },
    { files: { file: { attachmentId: "blob:temporary" } } },
  ]) expect(() => readExcalidrawSource(JSON.stringify({ ...scene, ...change }))).toThrow();
  expect(readExcalidrawSource(blank).elements).toEqual([]);
});

it("retains unknown bytes inside edited binding objects", () => {
  const first = updateExcalidrawSource(createExcalidrawSource(id), [rectangle, { ...rectangle, id: "edge", type: "arrow", startBinding: { elementId: "rect", focus: 0, gap: 1, future: "NUMBER" } }], {}, {}).replace('"NUMBER"', "900719925474099312345");
  const scene = readExcalidrawSource(first);
  const result = updateExcalidrawSource(first, [rectangle, { ...scene.elements[1]!, startBinding: { elementId: "rect", focus: 0.5, gap: 1 } }], {}, {});
  expect(result).toContain("900719925474099312345");
  expect(readExcalidrawSource(result).elements[1]!.startBinding).toMatchObject({ focus: 0.5 });
});

it("preserves future binding fields when the engine reorders or edits bindings", () => {
  const raw = updateExcalidrawSource(createExcalidrawSource(id), [{ ...rectangle, boundElements: [{ id: "a", type: "text", future: "NUMBER" }, { id: "b", type: "arrow" }] }], {}, {}).replace('"NUMBER"', "900719925474099312345");
  const next = updateExcalidrawSource(raw, [{ ...rectangle, boundElements: [{ id: "b", type: "arrow" }, { id: "a", type: "arrow" }] }], {}, {});
  expect(next).toContain("900719925474099312345");
  expect(readExcalidrawSource(next).elements[0]!.boundElements).toEqual([{ id: "b", type: "arrow" }, { id: "a", type: "arrow", future: Number("900719925474099312345") }]);
});

it.each(["$$", "$&", "$'", "$\x60"])("preserves literal %s in whiteboard text during an image upload", literal => {
  const text = "中文 " + literal + " price";
  const label = { ...rectangle, type: "text" as const, text, originalText: text };
  const raw = updateExcalidrawSource(createExcalidrawSource(id), [label], {}, {});
  const body = documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", raw));
  const uploaded = { ...rectangle, id: "image", type: "image" as const, fileId: "photo" };
  const result = appendExcalidrawImage(body, id, uploaded, attachmentId)!;
  const settled = readExcalidrawSource(parseDocumentSource(result).blocks[0]!.payload!);
  expect(settled.elements).toEqual([label, uploaded]);
  expect(settled.files).toEqual({ photo: { attachmentId } });
});

it.each(["\n", "\r\n"])("adds a file to an indented multiline fence (%j)", newline => {
  const raw = JSON.stringify({ ...JSON.parse(createExcalidrawSource(id)), ext: "NUMBER" }, null, 2)
    .replace('"NUMBER"', "900719925474099312345");
  const fence = documentFence("multica-diagram", raw).replace("multica-diagram", "multica-diagram {meta}").trimEnd().replace(/^/gm, "  ");
  const body = (documentSourceHeader + "\n\n" + documentBlock(id, fence)).replaceAll("\n", newline);
  const uploaded = { ...rectangle, id: "image", type: "image" as const, fileId: "photo" };
  const result = appendExcalidrawImage(body, id, uploaded, attachmentId)!;
  expect(result).toContain("900719925474099312345");
  expect(result).toContain("  ```multica-diagram {meta}" + newline + "  {" + newline);
  expect(result.endsWith("  }" + newline + "  ```" + newline + newline)).toBe(true);
  const block = parseDocumentSource(result).blocks[0]!;
  expect(readExcalidrawSource(block.payload!)).toMatchObject({ elements: [uploaded], files: { photo: { attachmentId } } });
});

it("preserves current files for gestures but honors explicit file removal and validates the result", () => {
  const image = { ...rectangle, type: "image" as const, fileId: "photo", isDeleted: false };
  const raw = updateExcalidrawSource(createExcalidrawSource(id), [image], {}, { photo: { attachmentId } });
  const deleted = updateExcalidrawSource(raw, [{ ...image, isDeleted: true }], {});
  expect(excalidrawAttachmentIds(deleted)).toEqual([]);
  expect(excalidrawAttachmentIds(updateExcalidrawSource(deleted, [image], {}))).toEqual([attachmentId]);
  expect(readExcalidrawSource(updateExcalidrawSource(deleted, [], {}, {})).files).toEqual({});
  expect(() => updateExcalidrawSource(raw, [image], {}, {})).toThrow(/attachment/);
});

it("checks attachments only on whiteboards and ignores unrelated native graphic payloads", () => {
  const other = crypto.randomUUID();
  const uml = JSON.stringify({ schemaVersion: 1, id: other, kind: "uml", nodes: [], edges: [] });
  const image = { ...rectangle, type: "image" as const, fileId: "photo" };
  const scene = updateExcalidrawSource(createExcalidrawSource(id), [image], {}, { photo: { attachmentId } });
  const body = documentSourceHeader + "\n\n" + documentBlock(other, documentFence("multica-diagram", uml))
    + documentBlock(id, documentFence("multica-diagram", scene));
  const parse = vi.spyOn(JSON, "parse");
  try {
    expect(documentSceneAttachmentIds(body)).toEqual([attachmentId]);
    expect(parse.mock.calls.filter(([text]) => text === uml)).toHaveLength(1);
    expect(parse.mock.calls.filter(([text]) => text === scene)).toHaveLength(2);
  } finally {
    parse.mockRestore();
  }
});

it.each(["\n", "\r\n"])("moves a pen stroke and a bound arrow from one source tree (%j)", newline => {
  const points = Array.from({ length: 256 }, (_, i) => [i, i * 2]);
  const stroke = { ...rectangle, id: "pen", type: "freedraw" as const, points, version: 1, versionNonce: 2, updated: 3 };
  const arrow = {
    ...rectangle, id: "arrow", type: "arrow" as const, points: [[0, 0], [5, 7]],
    startBinding: { elementId: "rect", focus: 0, gap: 1, extra: "NUMBER" },
  };
  const raw = JSON.stringify({
    ...JSON.parse(createExcalidrawSource(id)),
    elements: [stroke, arrow, { ...rectangle, boundElements: [{ id: "label", type: "text" }, { id: "arrow", type: "arrow", extra: "NUMBER" }] }],
    files: { photo: { attachmentId, extra: "NUMBER" } },
  }, null, 2).replaceAll('"NUMBER"', "900719925474099312345").replaceAll("\n", newline);
  const moved = { ...stroke, points: [...points, [256, 512]], width: 256, height: 512, version: 2, versionNonce: 9, updated: 10 };
  const bound = { ...arrow, points: [[0, 0], [3, 8]], startBinding: { elementId: "rect", focus: 0.125, gap: 0 } };
  const box = { ...rectangle, boundElements: [{ id: "arrow", type: "arrow" }, { id: "label", type: "text" }] };
  vi.mocked(parseTree).mockClear();
  vi.mocked(modify).mockClear();
  const result = updateExcalidrawSource(raw, [box, moved, bound], {});
  expect(result.match(/900719925474099312345/g)).toHaveLength(3);
  expect(result).toContain(raw.slice(raw.indexOf('"files"')));
  const scene = readExcalidrawSource(result);
  expect(scene.elements).toMatchObject([box, moved, bound]);
  expect(scene.elements[0]!.boundElements).toEqual([{ id: "arrow", type: "arrow", extra: Number("900719925474099312345") }, { id: "label", type: "text" }]);
  expect(vi.mocked(parseTree)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(modify)).not.toHaveBeenCalled();
});

it("preserves unrelated fields when shortening a stroke and replacing file references in the same change", () => {
  const stroke = { ...rectangle, type: "freedraw" as const, points: [[0, 0], [1, 2], [3, 4]], lastCommittedPoint: [3, 4] };
  const raw = JSON.stringify({
    ...JSON.parse(createExcalidrawSource(id)),
    elements: [{ ...stroke, future: "NUMBER" }],
    files: { kept: { attachmentId, extra: { size: 1, future: "NUMBER" } }, removed: { attachmentId } },
  }, null, 2).replaceAll('"NUMBER"', "900719925474099312345");
  const shortened = { ...stroke, points: [[0, 0], [8, -2]], lastCommittedPoint: undefined, label: "$&" };
  const next = updateExcalidrawSource(raw, [shortened], { gridSize: 15 }, {
    kept: { attachmentId, extra: { size: 2 } }, added: { attachmentId: id },
  });
  expect(next.match(/900719925474099312345/g)).toHaveLength(2);
  const scene = readExcalidrawSource(next);
  expect(scene.elements[0]).toMatchObject({ points: shortened.points, label: "$&" });
  expect(scene.elements[0]).not.toHaveProperty("lastCommittedPoint");
  expect(scene.files).toEqual({
    kept: { attachmentId, extra: { size: 2, future: Number("900719925474099312345") } }, added: { attachmentId: id },
  });
  expect(scene.appState.gridSize).toBe(15);
});

it("renews a grouped scene from one tree without rewriting the original file map or future fields", () => {
  const raw = JSON.stringify({
    ...JSON.parse(createExcalidrawSource(id)),
    elements: [
      { ...rectangle, id: "frame", type: "frame" },
      { ...rectangle, frameId: "frame", groupIds: ["g1", "g2"], boundElements: [{ type: "arrow", id: "edge", extra: "NUMBER" }] },
      { ...rectangle, id: "edge", type: "arrow", startBinding: { elementId: "rect", focus: 0, extra: "NUMBER" }, groupIds: ["g1"] },
      { ...rectangle, id: "picture", type: "image", fileId: "photo", frameId: "frame" },
    ],
    files: { photo: { attachmentId, extra: "NUMBER" } },
  }, null, 2).replaceAll('"NUMBER"', "900719925474099312345").replaceAll("\n", "\r\n");
  vi.mocked(parseTree).mockClear();
  vi.mocked(modify).mockClear();
  const copy = duplicateExcalidrawSource(raw);
  expect(copy.match(/900719925474099312345/g)).toHaveLength(3);
  expect(copy).toContain(raw.slice(raw.indexOf('"files"')));
  const [frame, shape, edge, image] = readExcalidrawSource(copy).elements;
  expect(frame!.id).not.toBe("frame");
  expect(image).toMatchObject({ frameId: frame!.id, fileId: "photo" });
  expect(shape).toMatchObject({ frameId: frame!.id, boundElements: [{ id: edge!.id }] });
  expect(edge).toMatchObject({ startBinding: { elementId: shape!.id } });
  expect(shape!.groupIds).toEqual([...(edge!.groupIds as string[]), expect.any(String)]);
  expect(shape!.groupIds).not.toContain("g2");
  expect([vi.mocked(parseTree).mock.calls.length, vi.mocked(modify).mock.calls.length]).toEqual([1, 0]);
});
