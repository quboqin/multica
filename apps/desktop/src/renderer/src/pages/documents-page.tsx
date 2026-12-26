import { useCallback } from "react";
import { useParams } from "react-router-dom";
import { DesktopDocumentPage, DocumentsPage as SharedDocumentsPage } from "@multica/views/documents";
import { useActiveTabIdentity, useTabStore } from "@/stores/tab-store";

export function DocumentsPage() {
  const { id } = useParams();
  const { slug, tabId } = useActiveTabIdentity();
  // A background tab can still finish saving. A closed one cannot.
  const isOpen = useCallback(() => !!slug && !!tabId &&
    !!useTabStore.getState().byWorkspace[slug]?.tabs.some(tab => tab.id === tabId), [slug, tabId]);
  return id ? <DesktopDocumentPage key={tabId} documentId={id} isOpen={isOpen} /> : <SharedDocumentsPage />;
}
