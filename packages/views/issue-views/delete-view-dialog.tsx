"use client";

import { toast } from "sonner";
import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@multica/ui/components/ui/alert-dialog";
import type { IssueView } from "@multica/core/api/schemas";
import { useT } from "../i18n";

/** Deletes the view only — never the issues it lists. */
export function DeleteViewDialog({
  view,
  onOpenChange,
  onConfirm,
}: {
  view: IssueView | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: (view: IssueView) => Promise<void>;
}) {
  const { t } = useT("issues");
  const [pending, setPending] = useState(false);
  return (
    <AlertDialog open={!!view} onOpenChange={(open) => !open && !pending && onOpenChange(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t(($) => $.views.delete_title)}</AlertDialogTitle>
          <AlertDialogDescription className="break-words">
            {view?.visibility === "workspace"
              ? t(($) => $.views.delete_description_shared, { name: view.name })
              : t(($) => $.views.delete_description, { name: view?.name ?? "" })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>{t(($) => $.views.cancel)}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            aria-busy={pending}
            onClick={() => {
              const target = view;
              if (!target || pending) return;
              setPending(true);
              void onConfirm(target).then(
                () => { onOpenChange(false); toast.success(t(($) => $.views.toast_deleted)); },
                () => toast.error(t(($) => $.views.toast_delete_failed)),
              ).finally(() => setPending(false));
            }}
          >
            {t(($) => $.views.delete)}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
