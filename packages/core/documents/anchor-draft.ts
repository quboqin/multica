import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { defaultStorage } from "../platform/storage";
import { DocumentAnchorSchema, type DocumentAnchor } from "./anchors";

export const anchorDraftKey = (actorId: string, workspaceId: string, documentId: string) => JSON.stringify([actorId, workspaceId, documentId]);
export const useDocumentAnchorDraft = create<{
  drafts: Record<string, DocumentAnchor>;
  set: (key: string, anchor: DocumentAnchor | undefined) => void;
  clearIfUnchanged: (key: string, anchor: DocumentAnchor) => void;
}>()(persist((set) => ({
  drafts: {},
  set: (key, anchor) => set((state) => {
    const drafts = { ...state.drafts };
    if (anchor) drafts[key] = anchor; else delete drafts[key];
    return { drafts };
  }),
  clearIfUnchanged: (key, anchor) => set((state) => {
    if (state.drafts[key] !== anchor) return state;
    const drafts = { ...state.drafts }; delete drafts[key]; return { drafts };
  }),
}), {
  name: "multica-document-anchor-drafts", storage: createJSONStorage(() => defaultStorage),
  partialize: (state) => ({ drafts: state.drafts }),
  merge: (persisted, current) => {
    const drafts: Record<string, DocumentAnchor> = {};
    if (persisted && typeof persisted === "object" && "drafts" in persisted && persisted.drafts && typeof persisted.drafts === "object") {
      for (const [key, value] of Object.entries(persisted.drafts)) {
        const parsed = DocumentAnchorSchema.safeParse(value);
        if (parsed.success) drafts[key] = parsed.data;
      }
    }
    return { ...current, drafts };
  },
}));
