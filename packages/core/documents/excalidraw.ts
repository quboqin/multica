import { applyEdits, findNodeAtLocation, modify, parseTree } from "jsonc-parser";
import { z } from "zod";
import { documentBlocks, mapDocumentBlocks, parseDocumentSource } from "./source";

const elementSchema = z.object({
  id: z.string().min(1),
  type: z.enum(["rectangle", "diamond", "ellipse", "line", "arrow", "freedraw", "text", "image", "frame", "magicframe", "iframe", "embeddable"]),
  x: z.number().finite(), y: z.number().finite(),
  width: z.number().finite(), height: z.number().finite(),
  isDeleted: z.boolean().optional(),
  fileId: z.string().nullable().optional(),
}).passthrough();
const persistentAppFields = ["viewBackgroundColor", "gridModeEnabled", "gridSize", "gridStep"] as const;
const transientAppFields = ["zoom", "scrollX", "scrollY", "selectedElementIds", "selectedGroupIds", "collaborators", "cursorButton", "activeTool"];
const schema = z.object({
  schemaVersion: z.literal(1), id: z.string().uuid(), kind: z.literal("excalidraw"),
  elements: z.array(elementSchema),
  appState: z.object({
    viewBackgroundColor: z.string().optional(),
    gridModeEnabled: z.boolean().optional(),
    gridSize: z.number().positive().optional(),
    gridStep: z.number().positive().optional(),
  }).passthrough(),
  files: z.record(z.string(), z.object({ attachmentId: z.string().uuid() }).passthrough()),
});
export type ExcalidrawSource = z.infer<typeof schema>;
export type ExcalidrawSourceElement = z.infer<typeof elementSchema>;

export function readExcalidrawSource(raw: string): ExcalidrawSource {
  const scene = schema.parse(JSON.parse(raw));
  if (new Set(scene.elements.map((element) => element.id)).size !== scene.elements.length)
    throw new Error("Duplicate Excalidraw element identity");
  if (transientAppFields.some((field) => field in scene.appState))
    throw new Error("Transient Excalidraw state is not document source");
  if (Object.values(scene.files).some((file) => "dataURL" in file || "url" in file))
    throw new Error("Excalidraw files must reference attachments");
  if (scene.elements.some((element) => element.type === "image" && !element.isDeleted && (!element.fileId || !scene.files[element.fileId])))
    throw new Error("Excalidraw image has no attachment");
  return scene;
}

export function createExcalidrawSource(id: string = crypto.randomUUID()): string {
  return JSON.stringify({ schemaVersion: 1, id, kind: "excalidraw", elements: [], appState: { viewBackgroundColor: "#ffffff" }, files: {} });
}

function patch(raw: string, path: (string | number)[], value: unknown): string {
  return applyEdits(raw, modify(raw, path, value, {}));
}

function projectField(raw: string, path: (string | number)[], previous: unknown, value: unknown): string {
  if (JSON.stringify(previous) === JSON.stringify(value)) return raw;
  if (Array.isArray(previous) && Array.isArray(value)) {
    const tree = parseTree(raw)!;
    const array = findNodeAtLocation(tree, path)!;
    const items = value.map((item, index) => {
      const id = item && typeof item === "object" && !Array.isArray(item) ? item.id : undefined;
      const oldIndex = typeof id === "string" ? previous.findIndex((old) => old?.id === id) : index;
      const oldNode = oldIndex >= 0 ? findNodeAtLocation(tree, [...path, oldIndex]) : undefined;
      if (!oldNode) return JSON.stringify(item);
      return projectField(raw.slice(oldNode.offset, oldNode.offset + oldNode.length), [], previous[oldIndex], item);
    });
    return raw.slice(0, array.offset) + "[" + items.join(",") + "]" + raw.slice(array.offset + array.length);
  }
  if (previous && value && typeof previous === "object" && typeof value === "object" && !Array.isArray(previous) && !Array.isArray(value)) {
    for (const [key, field] of Object.entries(value)) raw = projectField(raw, [...path, key], Reflect.get(previous, key), field);
    return raw;
  }
  return patch(raw, path, value);
}

/** Gestures retain the source file map. Only explicit file edits replace it. */
export function updateExcalidrawSource(raw: string, elements: readonly ExcalidrawSourceElement[], appState: Record<string, unknown>, files?: ExcalidrawSource["files"]): string {
  return projectScene(raw, readExcalidrawSource(raw), elements, appState, files);
}

/** Project engine changes onto source without rounding untouched future fields. */
function projectScene(raw: string, scene: ExcalidrawSource, elements: readonly ExcalidrawSourceElement[], appState: Record<string, unknown>, files?: ExcalidrawSource["files"]): string {
  const root = parseTree(raw)!;
  const original = new Map(scene.elements.map((element, index) => {
    const node = findNodeAtLocation(root, ["elements", index])!;
    return [element.id, { element, raw: raw.slice(node.offset, node.offset + node.length) }];
  }));
  const nextElements = elements.map((element) => {
    const previous = original.get(element.id);
    if (!previous) return JSON.stringify(element);
    let next = previous.raw;
    // Unknown fields omitted by the engine stay in the authoritative source.
    for (const [key, value] of Object.entries(element)) {
      next = projectField(next, [key], previous.element[key], value);
    }
    return next;
  });
  const array = findNodeAtLocation(root, ["elements"])!;
  let result = raw.slice(0, array.offset) + "[" + nextElements.join(",") + "]" + raw.slice(array.offset + array.length);
  for (const key of persistentAppFields) {
    if (key in appState && JSON.stringify(scene.appState[key]) !== JSON.stringify(appState[key])) result = patch(result, ["appState", key], appState[key]);
  }
  if (files !== undefined) {
    for (const id of Object.keys(scene.files)) {
      if (!(id in files)) result = patch(result, ["files", id], undefined);
    }
    for (const [id, reference] of Object.entries(files)) {
      for (const [key, value] of Object.entries(reference)) {
        result = projectField(result, ["files", id, key], scene.files[id]?.[key], value);
      }
    }
  }
  readExcalidrawSource(result);
  return result;
}

export function duplicateExcalidrawSource(raw: string, id: string = crypto.randomUUID()): string {
  const scene = readExcalidrawSource(raw);
  const identities = new Map<string, string>();
  const fresh = (original: string) => {
    let next = identities.get(original);
    if (!next) { next = crypto.randomUUID(); identities.set(original, next); }
    return next;
  };
  let result = patch(raw, ["id"], id);
  scene.elements.forEach((element, index) => {
    const path = ["elements", index];
    result = patch(result, [...path, "id"], fresh(element.id));
    for (const field of ["containerId", "frameId"])
      if (typeof element[field] === "string") result = patch(result, [...path, field], fresh(element[field]));
    if (Array.isArray(element.groupIds))
      result = patch(result, [...path, "groupIds"], element.groupIds.map((group) => typeof group === "string" ? fresh(group) : group));
    if (Array.isArray(element.boundElements)) element.boundElements.forEach((bound, boundIndex) => {
      if (bound && typeof bound.id === "string") result = patch(result, [...path, "boundElements", boundIndex, "id"], fresh(bound.id));
    });
    for (const field of ["startBinding", "endBinding"]) {
      const binding = element[field];
      if (binding && typeof binding === "object" && "elementId" in binding && typeof binding.elementId === "string") result = patch(result, [...path, field, "elementId"], fresh(binding.elementId));
    }
  });
  readExcalidrawSource(result);
  return result;
}

export function excalidrawAttachmentIds(raw: string): string[] {
  const scene = readExcalidrawSource(raw);
  return [...new Set(scene.elements.flatMap((element) => element.type === "image" && !element.isDeleted && element.fileId ? [scene.files[element.fileId]!.attachmentId] : []))];
}

export function documentSceneAttachmentIds(body: string): string[] {
  return [...new Set(documentBlocks(parseDocumentSource(body)).flatMap((block) => {
    if (block.kind !== "multica-diagram" || block.data?.kind !== "excalidraw" || block.readOnly || !block.payload) return [];
    try { return excalidrawAttachmentIds(block.payload); } catch { return []; }
  }))];
}

/** Settle against the latest draft, never a scene captured before an upload. */
export function appendExcalidrawImage(body: string, sceneId: string, element: ExcalidrawSourceElement, attachmentId: string): string | null {
  let appended = false;
  const updated = mapDocumentBlocks(body, (block) => {
    if (block.id !== sceneId || block.readOnly || block.kind !== "multica-diagram" || block.data?.kind !== "excalidraw" || !block.payload || !element.fileId) return block.raw;
    // CommonMark already confirmed one fenced JSON object. Skip its info line
    // and edit the original bytes, since the parsed value can lose indentation.
    const fence = block.content.trimStart();
    const infoEnd = block.raw.length - fence.length + fence.search(/[\r\n]/);
    const start = block.raw.indexOf("{", infoEnd);
    const end = block.raw.lastIndexOf("}") + 1;
    const payload = block.raw.slice(start, end);
    const scene = readExcalidrawSource(payload);
    if (scene.id !== sceneId || scene.elements.some((item) => item.id === element.id)) return block.raw;
    const raw = projectScene(payload, scene, [...scene.elements, element], scene.appState, { ...scene.files, [element.fileId]: { attachmentId } });
    appended = true;
    return block.raw.slice(0, start) + raw + block.raw.slice(end);
  });
  return appended ? updated : null;
}
