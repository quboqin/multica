"use client";

import { useState } from "react";
import type { DraftBase } from "@multica/core/documents/drafts";
import { Button } from "@multica/ui/components/ui/button";
import { AlertDialog, AlertDialogTrigger, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from "@multica/ui/components/ui/alert-dialog";
import { useT } from "../i18n";

export function DocumentReplaceAction({ body, baseline, replace, available }: {
  available: boolean;
  body: string;
  baseline: DraftBase;
  replace: (body: string, base: DraftBase) => Promise<boolean>;
}) {
  const { t } = useT("issues");
  const [confirmation, setConfirmation] = useState<{ body: string; base: DraftBase } | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  return <AlertDialog open={!!confirmation} onOpenChange={(open) => {
    if (pending) return;
    setConfirmation(open ? { body, base: baseline } : null);
    setFailed(false);
  }}>
    <AlertDialogTrigger render={<Button size="sm" variant="outline" hidden={!available} />}>{t(($) => $.document_editing.replace)}</AlertDialogTrigger>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{t(($) => $.document_editing.replace)}</AlertDialogTitle>
        <AlertDialogDescription>{t(($) => $.document_editing.replace_consequence, { version: confirmation?.base.version })}</AlertDialogDescription>
      </AlertDialogHeader>
      {failed && <p role="alert">{t(($) => $.document_editing.replace_failed)}</p>}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={pending}>{t(($) => $.cortex_docs.cancel_sharing)}</AlertDialogCancel>
        <Button variant="destructive" disabled={pending || failed} aria-busy={pending} onClick={async () => {
          if (!confirmation) return;
          setPending(true);
          try {
            if (await replace(confirmation.body, confirmation.base)) setConfirmation(null);
            else setFailed(true);
          } catch { setFailed(true); }
          finally { setPending(false); }
        }}>{t(($) => $.document_editing.confirm_replace)}</Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
