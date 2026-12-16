"use client";
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuthStore } from "@multica/core/auth";
import { WebDocumentContext, WebDocumentSession, webDocumentSession } from "@multica/core/documents/session";
import { useCurrentWorkspace, useWorkspacePaths } from "@multica/core/paths";
import { useT } from "../i18n";
import { DocumentsPage } from "./documents-page";

export function WebDocumentsPage({ documentId }: { documentId: string }) {
  const actorId = useAuthStore(state => state.user?.id ?? "");
  const ws = useCurrentWorkspace();
  if (!actorId || !ws) return null;
  return <ActivePage key={JSON.stringify([ws.id,actorId,documentId])} actorId={actorId} workspaceId={ws.id} route={documentId} />;
}

// Electron shares a QueryClient between tabs. Only the mounted tab may
// retain its verified visits when navigating the document sidebar.
export function DesktopDocumentPage({ documentId, isOpen }: { documentId: string; isOpen: () => boolean }) {
  const actorId = useAuthStore(state => state.user?.id ?? "");
  const workspaceId = useCurrentWorkspace()?.id ?? "";
  const client = useQueryClient();
  const session = useMemo(() => new WebDocumentSession(client, actorId, workspaceId, isOpen),
    [client, actorId, workspaceId, isOpen]);
  if (!actorId || !workspaceId) return null;
  return <ActivePage key={JSON.stringify([workspaceId,actorId,documentId])}
    actorId={actorId} workspaceId={workspaceId} route={documentId} desktop={session} />;
}

function ActivePage({actorId, workspaceId, route, desktop}: {
  actorId:string; workspaceId:string; route:string; desktop?: WebDocumentSession;
}) {
  const { t } = useT("issues");
  const paths = useWorkspacePaths();
  const prefix = paths.documents() + "/";
  const client = useQueryClient();
  const [session] = useState(() => desktop ?? webDocumentSession(client,actorId,workspaceId));
  const [id, setId] = useState(route);
  const [status,setStatus] = useState<"pending"|"ready"|"locked"|"unavailable"|"unverified">("pending");
  const [concealed, setConcealed] = useState(false);
  const verifying = useSyncExternalStore(session.subscribeGate, () => session.awaitingIdentity(id), () => false);
  const [notice,setNotice] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const priorFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (verifying) return;
    const target = priorFocus.current;
    priorFocus.current = null;
    // Hiding the editor during verification moves focus to the body. Keep
    // keyboard undo/delete working only in the same, reverified editor.
    if (target && root.current?.contains(target) && document.activeElement === document.body &&
        !document.hidden && !concealed && status === "ready" && session.canRead(id)) {
      target.focus({ preventScroll: true });
    }
  }, [verifying, id, session, concealed, status]);
  useLayoutEffect(() => {
    let sequence = 0;
    let disposed = false;
    let retry: number | undefined;
    let attempts = 0;
    const cancel = () => {
      window.clearTimeout(retry);
      sequence++;
    };
    const lock = (reason?: number) => {
      cancel();
      setStatus(reason === 403 || reason === 404 ? "unavailable" : "locked");
    };
    let rechecking = false;
    const verify = async () => {
      if (disposed) return;
      cancel();
      if (document.hidden) {
        session.interrupt();
        setConcealed(true);
        return;
      }
      const current = sequence;
      if (!navigator.onLine) {
        if (session.canOpen(id) && session.intact(id)) {
          setConcealed(false);
          setStatus("ready");
        }
        else setStatus(previous => previous === "pending" ? "unverified" : previous === "ready" ? "locked" : previous);
        return;
      }
      try {
        const result = await session.verify(id);
        session.require(result.epoch);
        if (sequence === current) {
          setConcealed(false);
          setStatus("ready");
        }
      } catch (error) {
        // A transport failure alone cannot reopen a hidden editor. A live
        // page without a denial keeps its local input and the query retry.
        if (sequence === current) {
          setStatus(previous => previous === "pending" ? "unverified" : previous);
          // The network can return before the access service. The editor
          // may already be unmounted and no second online event will fire.
          const code = (error as { status?: number } | null)?.status;
          const temporary = error instanceof TypeError || code === 408 || code === 429 ||
            (code !== undefined && code >= 500 && code < 600);
          if (temporary && session.awaitingIdentity(id) && attempts < 6) {
            const delay = Math.min(1000 * 2 ** attempts++, 8000);
            retry = window.setTimeout(() => {
              if (current === sequence && session.awaitingIdentity(id) && navigator.onLine &&
                  !document.hidden && session.canVerify(id)) void verify();
            }, delay);
          }
        }
      }
    };
    const unsubscribe = session.subscribe((reason, target) => {
      if (target && target !== id) return;
      lock(reason);
      if (!rechecking && (reason === 403 || reason === 404)) {
        rechecking = true;
        // Reverify after the failed query settles, never using the cached response.
        queueMicrotask(() => { void verify().finally(() => { rechecking = false; }); });
      }
    });
    const accessChanged = (event: Event) => {
      const target = (event as CustomEvent<string>).detail;
      session.forget(target);
      if (target !== id) return;
      lock();
      void verify();
    };
    const auth = typeof BroadcastChannel === "function" ? new BroadcastChannel("multica-document-invalidation") : null;
    if (auth) auth.onmessage = () => session.invalidate();
    const unwatch = useAuthStore.subscribe((state) => {
      if (state.user?.id !== actorId || state.status !== "authenticated") session.invalidate();
    });
    const back = () => {
      const target = location.pathname.split("/").at(-1);
      if (target && prefix + encodeURIComponent(target) === location.pathname && session.canOpen(target) && session.intact(target)) {
        setId(target);
        setNotice("");
      }
    };
    if (!desktop) window.addEventListener("popstate",back);
    window.addEventListener("multica:document-access",accessChanged);
    window.addEventListener("focus",verify);
    const disconnect = () => {
      cancel();
      attempts = 0;
      session.interrupt();
    };
    window.addEventListener("offline",disconnect);
    const reconnect = () => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && root.current?.contains(active)) priorFocus.current = active;
      session.beginReconnect(id);
      void verify();
    };
    window.addEventListener("online",reconnect, true);
    document.addEventListener("visibilitychange",verify);
    void verify();
    return () => {
      disposed = true;
      cancel();
      session.leavePage(id);
      auth?.close(); unwatch(); unsubscribe();
      window.removeEventListener("popstate",back);
      window.removeEventListener("multica:document-access",accessChanged);
      window.removeEventListener("focus",verify);
      window.removeEventListener("offline",disconnect);
      window.removeEventListener("online",reconnect, true);
      document.removeEventListener("visibilitychange",verify);
    };
  },[actorId,id,prefix,session,desktop]);

  function select(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const link = (event.target as Element).closest<HTMLAnchorElement>("a[data-document-link]");
    if (!link || link.target === "_blank") return;
    const target = link.dataset.documentLink;
    const safe = session.canLeave(id);
    if (safe && navigator.onLine) {
      // Offline navigation changes the local selection without remounting the
      // route. Returning to that route can reuse this component and its old id.
      if (!desktop && id !== route && target === route && link.origin === location.origin &&
          link.pathname === paths.documentDetail(route)) {
        event.preventDefault();
        event.stopPropagation();
        window.history.pushState(null, "", link.pathname);
        setNotice("");
        setStatus("pending");
        setId(route);
      }
      return;
    }
    // Let the desktop router own navigation within this tab.
    if (desktop && safe && session.intact(id) && target && session.canOpen(target) && session.intact(target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!safe || !session.intact(id)) { setNotice(t($ => $.document_editing.unsafe_local)); return; }
    if (!target || link.origin !== location.origin || link.pathname !== paths.documentDetail(target) ||
        !session.canOpen(id) || !session.canOpen(target) || !session.intact(target)) {
      setNotice(t($ => $.cortex_docs.document_unavailable)); return;
    }
    setNotice("");
    if (!desktop && target !== id) {
      window.history.pushState(null,"",link.pathname);
      setId(target);
    }
  }
  if (status === "unavailable") return <main role="alert">{t($ => $.cortex_docs.document_unavailable)}</main>;
  if (status === "unverified") return <main role="alert">{t($ => $.document_editing.verify_online)}</main>;
  if (status === "locked") return <main role="alert">{t($ => $.document_editing.editor_changed)}</main>;
  if (status === "pending") return <main role="status">{t($ => $.cortex_docs.loading)}</main>;
  return <WebDocumentContext.Provider value={session}>
    <div ref={root} inert={concealed} style={concealed ? { display: "none" } : undefined} className="flex min-h-0 min-w-0 flex-1 flex-col" onClickCapture={select}>
      {notice && <p role="alert" className="p-2 text-destructive">{notice}</p>}
      <DocumentsPage documentId={id} web verifying={verifying} />
    </div>
  </WebDocumentContext.Provider>;
}
