import { type Edit, type Node, applyEdits, findNodeAtLocation, modify, parseTree } from "jsonc-parser";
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

function projectArray(raw: string, node: Node, previous: readonly unknown[], value: readonly unknown[]): string {
  // Bindings and elements follow their IDs through reorders. Stroke points are positional.
  const byId = new Map<string, number>();
  previous.forEach((item, index) => {
    if (item && typeof item === "object" && "id" in item && typeof item.id === "string" && !byId.has(item.id))
      byId.set(item.id, index);
  });
  const items = value.map((item, index) => {
    const oldIndex = item && typeof item === "object" && "id" in item && typeof item.id === "string" ? byId.get(item.id) : index;
    if (oldIndex === undefined || oldIndex >= previous.length) return JSON.stringify(item);
    const child = node.children![oldIndex]!;
    return projectField(raw, child, previous[oldIndex], item) ?? raw.slice(child.offset, child.offset + child.length);
  });
  return "[" + items.join(",") + "]";
}

// Offsets always refer to the input scene. Omitted fields keep their original bytes.
function projectField(raw: string, node: Node, previous: unknown, value: unknown): string | undefined {
  if (JSON.stringify(previous) === JSON.stringify(value)) return undefined;
  if (Array.isArray(previous) && Array.isArray(value)) return projectArray(raw, node, previous, value);
  if (previous && value && typeof previous === "object" && typeof value === "object" && !Array.isArray(previous) && !Array.isArray(value)) {
    const edits: Edit[] = [];
    const structural: [string, unknown][] = [];
    for (const [key, field] of Object.entries(value)) {
      const child = findNodeAtLocation(node, [key]);
      if (!child || field === undefined) {
        if (child || field !== undefined) structural.push([key, field]);
        continue;
      }
      const content = projectField(raw, child, Reflect.get(previous, key), field);
      if (content !== undefined) edits.push({ offset: child.offset - node.offset, length: child.length, content });
    }
    let result = applyEdits(raw.slice(node.offset, node.offset + node.length), edits);
    // Insertions and deletions also change commas; let jsonc-parser handle those locally.
    for (const [key, field] of structural) result = patch(result, [key], field);
    return result;
  }
  return JSON.stringify(value);
}

/** Gestures retain the source file map. Only explicit file edits replace it. */
export function updateExcalidrawSource(raw: string, elements: readonly ExcalidrawSourceElement[], appState: Record<string, unknown>, files?: ExcalidrawSource["files"]): string {
  return projectScene(raw, readExcalidrawSource(raw), elements, appState, files);
}

/** Project engine changes onto source without rounding untouched future fields. */
function projectScene(raw: string, scene: ExcalidrawSource, elements: readonly ExcalidrawSourceElement[], appState: Record<string, unknown>, files?: ExcalidrawSource["files"]): string {
  const root = parseTree(raw)!;
  const array = findNodeAtLocation(root, ["elements"])!;
  const edits: Edit[] = [{
    offset: array.offset, length: array.length,
    content: projectArray(raw, array, scene.elements, elements),
  }];
  if (files !== undefined) {
    for (const [id, reference] of Object.entries(files)) {
      const node = findNodeAtLocation(root, ["files", id]);
      if (!node) continue;
      const content = projectField(raw, node, scene.files[id], reference);
      if (content !== undefined) edits.push({ offset: node.offset, length: node.length, content });
    }
  }
  let result = applyEdits(raw, edits);
  for (const key of persistentAppFields) {
    if (key in appState && JSON.stringify(scene.appState[key]) !== JSON.stringify(appState[key])) result = patch(result, ["appState", key], appState[key]);
  }
  if (files !== undefined) {
    for (const id of Object.keys(scene.files)) {
      if (!(id in files)) result = patch(result, ["files", id], undefined);
    }
    for (const [id, reference] of Object.entries(files)) {
      if (Object.hasOwn(scene.files, id)) continue;
      for (const [key, value] of Object.entries(reference)) result = patch(result, ["files", id, key], value);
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
  const root = parseTree(raw)!;
  const edits: Edit[] = [];
  const replaceId = (path: (string | number)[], next: string) => {
    const node = findNodeAtLocation(root, path)!;
    edits.push({ offset: node.offset, length: node.length, content: JSON.stringify(next) });
  };
  replaceId(["id"], id);
  scene.elements.forEach((element, index) => {
    const path = ["elements", index];
    replaceId([...path, "id"], fresh(element.id));
    for (const field of ["containerId", "frameId"])
      if (typeof element[field] === "string") replaceId([...path, field], fresh(element[field]));
    if (Array.isArray(element.groupIds)) element.groupIds.forEach((group, groupIndex) => {
      if (typeof group === "string") replaceId([...path, "groupIds", groupIndex], fresh(group));
    });
    if (Array.isArray(element.boundElements)) element.boundElements.forEach((bound, boundIndex) => {
      if (bound && typeof bound.id === "string") replaceId([...path, "boundElements", boundIndex, "id"], fresh(bound.id));
    });
    for (const field of ["startBinding", "endBinding"]) {
      const binding = element[field];
      if (binding && typeof binding === "object" && "elementId" in binding && typeof binding.elementId === "string") replaceId([...path, field, "elementId"], fresh(binding.elementId));
    }
  });
  // Identity fields are disjoint. Copy intervening source once, in source order.
  const chunks: string[] = [];
  let cursor = 0;
  for (const edit of edits.sort((a, b) => a.offset - b.offset)) {
    chunks.push(raw.slice(cursor, edit.offset), edit.content);
    cursor = edit.offset + edit.length;
  }
  chunks.push(raw.slice(cursor));
  const result = chunks.join("");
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
