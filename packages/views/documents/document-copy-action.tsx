"use client";

import { useEffect, useRef, useState } from "react";
import type { Issue } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../i18n";

export function DocumentCopyAction({ available, pending, retrying, refused, needsRepair, storageFailed, copy, onCreated }: {
  available: boolean; pending: boolean; retrying: boolean; refused: boolean; needsRepair: boolean; storageFailed: boolean;
  copy: () => Promise<{ issue: Issue; cleared: boolean }>;
  onCreated?: (id: string) => void;
}) {
  const { t } = useT("issues");
  const mounted = useRef(false);
  const [failed, setFailed] = useState(false);
  const [retainedCopy, setRetainedCopy] = useState<string | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  function failureMessage() {
    if (storageFailed) {
      return refused ? t(($) => $.document_editing.copy_refused_unsafe) : t(($) => $.document_editing.copy_failed_unsafe);
    }
    return refused ? t(($) => $.document_editing.copy_refused) : t(($) => $.document_editing.copy_failed);
  }
  return <div className="space-y-2">
    {available && <Button size="sm" variant="outline" disabled={pending || needsRepair} aria-busy={pending} onClick={() => {
      setFailed(false);
      void copy().then(({ issue, cleared }) => {
        if (!mounted.current) return;
        if (cleared && onCreated) onCreated(issue.id);
        else setRetainedCopy(issue.id);
      }, () => { if (mounted.current) setFailed(true); });
    }}>{retrying ? t(($) => $.document_editing.retry_copy) : t(($) => $.document_editing.copy_private)}</Button>}
    {(failed || refused) && <p role="alert" className="text-caption text-destructive">{failureMessage()}</p>}
    {retainedCopy && <div className="flex flex-wrap items-center gap-2">
      <p role="status" className="text-caption">{t(($) => $.document_editing.copy_created)}</p>
      {onCreated && <Button size="sm" variant="outline" onClick={() => onCreated(retainedCopy)}>{t(($) => $.document_editing.open_copy)}</Button>}
    </div>}
  </div>;
}
