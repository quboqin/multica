"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { useAuthStore } from "@multica/core/auth";
import { Button } from "@multica/ui/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
} from "@multica/ui/components/ui/dialog";
import { downloadBlob } from "../editor/utils/mermaid-export";
import { useT } from "../i18n";
import type { ExportFormat } from "./export/run";

export function DocumentExport({
  documentId,
  workspaceId,
  canRead,
}: {
  documentId: string;
  workspaceId: string;
  canRead: (id: string) => boolean;
}) {
  const { t } = useT("issues");
  const actor = useAuthStore((s) => s.user?.id);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setBusy(false);
    setFailed(false);
    setProblems([]);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [actor, workspaceId, documentId]);
  const start = (format: ExportFormat) => {
    if (active.current || !actor || !canRead(documentId)) return;
    const controller = new AbortController();
    active.current = controller;
    const current = () =>
      active.current === controller &&
      !controller.signal.aborted &&
      useAuthStore.getState().user?.id === actor &&
      canRead(documentId);
    setBusy(true);
    setFailed(false);
    setProblems([]);
    void import("./export/run")
      .then(({ exportSavedDocument }) => {
        if (!current()) return;
        return exportSavedDocument(documentId, workspaceId, format, controller.signal);
      })
      .then(
        (result) => {
          if (!result || !current()) return;
          downloadBlob(result.blob, result.filename);
          setOpen(false);
        },
        (error: unknown) => {
          if (!current()) return;
          setFailed(true);
          if (
            error instanceof Error &&
            "problems" in error &&
            Array.isArray(error.problems)
          )
            setProblems(
              error.problems
                .filter((p): p is string => typeof p === "string")
                .slice(0, 20),
            );
        },
      )
      .finally(() => {
        if (active.current === controller) {
          active.current = null;
          setBusy(false);
        }
      });
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (!value) {
          active.current?.abort();
          active.current = null;
          setBusy(false);
        }
      }}
    >
      <DialogTrigger render={<Button variant="ghost" size="sm" />}>
        {t(($) => $.document_export.title)}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(($) => $.document_export.title)}</DialogTitle>
          <DialogDescription>
            {t(($) => $.document_export.saved_version)}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => start("docx")}
          >
            DOCX
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => start("pdf")}
          >
            PDF
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => start("zip")}
          >
            {t(($) => $.document_export.markdown_zip)}
          </Button>
        </div>
        {busy && (
          <div
            role="status"
            className="flex items-center justify-between gap-2"
            aria-busy="true"
          >
            <span>{t(($) => $.document_export.pending)}</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                active.current?.abort();
                active.current = null;
                setBusy(false);
              }}
            >
              {t(($) => $.document_export.cancel)}
            </Button>
          </div>
        )}
        {failed && (
          <div role="alert">
            <p>{t(($) => $.document_export.failed)}</p>
            {problems.length > 0 && (
              <ul className="mt-2 max-h-40 overflow-auto break-all text-muted-foreground">
                {problems.map((p, index) => (
                  <li key={index}>{p}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
