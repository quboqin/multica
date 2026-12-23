"use client";

import { diagramElementCount, maxDiagramElements } from "@multica/core/documents/capacity";

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Excalidraw, MainMenu, CaptureUpdateAction, restoreElements, convertToExcalidrawElements, getDataURL, hashElementsVersion, exportToBlob } from "@excalidraw/excalidraw";
import type { AppState, BinaryFileData, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type { ExcalidrawElement, FileId } from "@excalidraw/excalidraw/element/types";
import "@excalidraw/excalidraw/index.css";
import { api } from "@multica/core/api";
import { resolvePublicFileUrl } from "@multica/core/workspace/avatar-url";
import { updateExcalidrawSource, type ExcalidrawSource } from "@multica/core/documents/excalidraw";
import { Button } from "@multica/ui/components/ui/button";
import { DocumentImageContext } from "./document-image-context";
import { DocumentRenderContext } from "./document-render-context";
import { useT } from "../i18n";
import { openExternal } from "../platform";
import { DocumentPrintImage } from "./document-print-image";

// Both applications package these assets. Excalidraw resolves fonts lazily.
if (typeof window !== "undefined") Reflect.set(window, "EXCALIDRAW_ASSET_PATH", new URL(window.location.protocol === "file:" ? "./excalidraw/" : "/excalidraw/", document.baseURI).href);

function persistentState(state: Partial<AppState>) {
  return { viewBackgroundColor: state.viewBackgroundColor ?? "#ffffff", gridModeEnabled: state.gridModeEnabled ?? false, gridSize: state.gridSize ?? 20, gridStep: state.gridStep ?? 5 };
}
function identity(elements: readonly ExcalidrawElement[], state: Partial<AppState>) {
  return JSON.stringify([hashElementsVersion(elements), persistentState(state)]);
}

export default function NativeExcalidrawCanvas({ raw, scene, onChange }: {
  raw: string;
  scene: ExcalidrawSource;
  onChange?: (raw: string) => void;
}) {
  const { t, i18n } = useT("issues");
  const restored = useMemo(() => restoreElements(scene.elements as ExcalidrawElement[], null), [scene]);
  const latest = useRef({ raw, onChange });
  latest.current = { raw, onChange };
  const emitted = useRef(raw);
  const previous = useRef(identity(restored, scene.appState));
  const [canvas, setCanvas] = useState<ExcalidrawImperativeAPI | null>(null);
  const root = useRef<HTMLElement>(null);
  const [error, setError] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadImage = useContext(DocumentImageContext);
  const documentContext = useContext(DocumentRenderContext);
  const images = useQuery({
    queryKey: ["documents", documentContext?.workspaceId, documentContext?.documentId, "scene-images", scene.files],
    enabled: !!documentContext && Object.keys(scene.files).length > 0,
    queryFn: async ({ signal }) => Promise.all(Object.entries(scene.files).map(async ([id, reference]): Promise<BinaryFileData> => {
      const attachment = await api.getAttachment(reference.attachmentId);
      const url = resolvePublicFileUrl(attachment.download_url);
      if (!url || !/^image\/(png|jpeg|gif|webp|svg\+xml)$/.test(attachment.content_type)) throw new Error("Image unavailable");
      // Proxy capabilities require a live upload. The authenticated download
      // also resolves files pinned by a document after the upload is gone.
      const path = attachment.download_url.split("?", 1)[0];
      const prefix = `/api/attachments/${attachment.id}`;
      let blob: Blob;
      if (path === prefix + "/signed-download" || path === prefix + "/download") {
        blob = await api.getAttachmentBlob(reference.attachmentId, signal);
      } else {
        const response = await fetch(url, { signal, credentials: "omit" });
        if (!response.ok) throw new Error("Image unavailable");
        blob = await response.blob();
      }
      return { id: id as FileId, dataURL: await getDataURL(blob), mimeType: attachment.content_type as BinaryFileData["mimeType"], created: 0 };
    })),
  });
  useEffect(() => {
    if (canvas && images.data) canvas.addFiles(images.data);
  }, [canvas, images.data]);
  const printImage = useCallback(async () => {
    if (Object.keys(scene.files).length && !images.data) throw new Error("Image unavailable");
    return exportToBlob({
      elements: restored,
      appState: { ...persistentState(scene.appState), exportBackground: true, exportWithDarkMode: false },
      files: Object.fromEntries((images.data ?? []).map(file => [file.id, file])),
      mimeType: "image/png", maxWidthOrHeight: 4096,
    });
  }, [scene.files, scene.appState, restored, images.data]);
  useEffect(() => {
    const node = root.current;
    if (!node || !canvas) return;
    const locate = (event: Event) => {
      const id: unknown = (event as CustomEvent).detail?.element_id;
      if (typeof id !== "string") return;
      const element = canvas.getSceneElements().find((item) => item.id === id && !item.isDeleted);
      if (!element) return;
      event.preventDefault();
      canvas.scrollToContent(element, { fitToContent: true, animate: false });
      canvas.updateScene({ appState: { selectedElementIds: { [id]: true } }, captureUpdate: CaptureUpdateAction.NEVER });
    };
    node.addEventListener("multica:locate-diagram-element", locate);
    return () => node.removeEventListener("multica:locate-diagram-element", locate);
  }, [canvas]);
  useEffect(() => {
    if (!canvas || raw === emitted.current) return;
    emitted.current = raw;
    previous.current = identity(restored, scene.appState);
    canvas.updateScene({ elements: restored, appState: { ...canvas.getAppState(), ...persistentState(scene.appState) }, captureUpdate: CaptureUpdateAction.NEVER });
  }, [canvas, raw, restored, scene.appState]);

  const addImage = async (file: File) => {
    if (!uploadImage || !canvas) return;
    setUploading(true); setError(false);
    try {
      const bitmap = await createImageBitmap(file);
      const width = Math.min(400, bitmap.width);
      const height = bitmap.height * width / bitmap.width;
      bitmap.close();
      const state = canvas.getAppState();
      const element = convertToExcalidrawElements([{ type: "image", fileId: crypto.randomUUID() as FileId, x: -state.scrollX + 40, y: -state.scrollY + 40, width, height, status: "saved" }])[0]!;
      if (element.type !== "image") throw new Error("Invalid image element");
      await uploadImage(scene.id, file, { ...element });
    } catch { setError(true); }
    finally { setUploading(false); }
  };

  return <section ref={root} data-native-excalidraw aria-label={t(($) => $.native_diagram.excalidraw)} className="my-3 rounded-md border p-2">
    <DocumentPrintImage create={printImage} label={t(($) => $.native_diagram.excalidraw)} />
    {onChange && uploadImage && <><input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void addImage(file); }} />
      <Button variant="outline" size="sm" disabled={uploading} aria-busy={uploading} onClick={() => fileInput.current?.click()}>{t(($) => $.native_diagram.add_image)}</Button></>}
      {onChange && diagramElementCount(scene) > maxDiagramElements && <p role="alert">{t(($) => $.native_diagram.capacity_exceeded)}</p>}
    {(error || images.error) && <p role="alert">{t(($) => $.native_diagram.image_failed)} <Button variant="ghost" size="sm" onClick={() => { setError(false); void images.refetch(); }}>{t(($) => $.native_diagram.render_retry)}</Button></p>}
    <div className="h-[560px] min-w-0" onDropCapture={(event) => { if (event.dataTransfer.files.length) { event.preventDefault(); event.stopPropagation(); setError(true); } }}>
      <Excalidraw excalidrawAPI={setCanvas} initialData={{ elements: restored, appState: persistentState(scene.appState), scrollToContent: true }} viewModeEnabled={!onChange} autoFocus={false}
        langCode={i18n.resolvedLanguage?.startsWith("zh") ? "zh-CN" : i18n.resolvedLanguage === "en" ? "en" : i18n.resolvedLanguage}
        validateEmbeddable={false} onLinkOpen={(element, event) => { event.preventDefault(); if (element.link && /^https?:\/\//i.test(element.link)) openExternal(element.link); }}
        onPaste={(data) => { if (data.files?.length || data.elements?.some((element) => element.type === "image")) { setError(true); return false; } return true; }}
        UIOptions={{ tools: { image: false }, canvasActions: { loadScene: false, export: false, saveAsImage: false, saveToActiveFile: false, toggleTheme: false } }}
        onChange={(elements, appState) => {
          const selected = elements.filter((element) => !element.isDeleted && appState.selectedElementIds[element.id]);
          const selectedId = selected.length === 1 ? selected[0]!.id : "";
          if (root.current && root.current.dataset.excalidrawSelected !== selectedId) {
            root.current.dataset.excalidrawSelected = selectedId;
            root.current.dispatchEvent(new CustomEvent("multica:diagram-selection", { bubbles: true }));
          }
          const nextIdentity = identity(elements, appState);
          if (!latest.current.onChange || nextIdentity === previous.current) return;
          try {
            const next = updateExcalidrawSource(latest.current.raw, elements.filter((element) => element.type !== "selection").map((element) => ({ ...element })), persistentState(appState));
            previous.current = nextIdentity; emitted.current = next;
            latest.current = { ...latest.current, raw: next };
            latest.current.onChange?.(next);
          } catch { setError(true); }
        }}><MainMenu><MainMenu.DefaultItems.ClearCanvas /><MainMenu.DefaultItems.ChangeCanvasBackground /></MainMenu></Excalidraw>
    </div>
  </section>;
}
