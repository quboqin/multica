// @vitest-environment node
import { expect, it } from "vitest";
import { appendExcalidrawImage, documentSceneAttachmentIds, createExcalidrawSource, duplicateExcalidrawSource, excalidrawAttachmentIds, readExcalidrawSource, updateExcalidrawSource } from "./excalidraw";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "./source";

const id = "00000000-0000-4000-8000-000000000001";
const attachmentId = "00000000-0000-4000-8000-000000000002";
const rectangle = { id: "rect", type: "rectangle" as const, x: 0, y: 0, width: 100, height: 100 };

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
