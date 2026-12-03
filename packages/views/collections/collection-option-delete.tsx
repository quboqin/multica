"use client";

import { useState } from "react";
import type { IssuePropertyOption } from "@multica/core/types";
import { Trash2 } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from "@multica/ui/components/ui/alert-dialog";
import { useT } from "../i18n";

export function CollectionOptionDelete({ option, onDelete }: {
  option: IssuePropertyOption;
  onDelete: (id: string) => Promise<unknown>;
}) {
  const { t } = useT("issues");
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <AlertDialog open={open} onOpenChange={(next) => {
      if (!pending) {
        setOpen(next);
        setError(null);
      }
    }}>
      <AlertDialogTrigger render={
        <Button type="button" variant="ghost" size="icon-sm"
          aria-label={t(($) => $.cortex_table.remove_option, { name: option.name })}
        />
      }>
        <Trash2 />
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t(($) => $.cortex_table.delete_option_title, { name: option.name })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t(($) => $.cortex_table.delete_option_description)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>
            {t(($) => $.cortex_table.cancel)}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            aria-busy={pending}
            onClick={async () => {
              setPending(true);
              setError(null);
              try {
                await onDelete(option.id);
                setOpen(false);
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : String(cause));
              } finally {
                setPending(false);
              }
            }}
          >
            {t(($) => $.cortex_table.delete_option_action)}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
