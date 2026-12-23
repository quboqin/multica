"use client";

import type { ComponentProps } from "react";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspaceId } from "@multica/core/hooks";
import { anchorDraftKey, useDocumentAnchorDraft } from "@multica/core/documents/anchor-draft";
import type { DocumentAnchor } from "@multica/core/documents/anchors";
import { Button } from "@multica/ui/components/ui/button";
import { CommentInput } from "../issues/components/comment-input";
import { useT } from "../i18n";

type Props = ComponentProps<typeof CommentInput>;
export function DocumentCommentInput({ onSubmit, ...props }: Omit<Props, "onSubmit"> & {
  onSubmit: (...args: [...Parameters<Props["onSubmit"]>, DocumentAnchor?]) => ReturnType<Props["onSubmit"]>;
}) {
  const { t } = useT("issues");
  const actorId = useAuthStore((state) => state.user?.id ?? "");
  const workspaceId = useWorkspaceId();
  const key = anchorDraftKey(actorId, workspaceId, props.issueId);
  const anchor = useDocumentAnchorDraft((state) => state.drafts[key]);
  return <div data-document-anchor-composer={props.issueId}>
    {anchor && <div className="flex items-center gap-2 rounded-md border p-2 text-caption" data-document-anchor-draft={anchor.kind}>
      <span className="min-w-0 flex-1 truncate">{t(($) => $.document_anchor[anchor.kind])}{anchor.quote ? ` · ${anchor.quote}` : ""}</span>
      <Button size="sm" variant="ghost" onClick={() => useDocumentAnchorDraft.getState().set(key, undefined)}>{t(($) => $.document_anchor.remove)}</Button>
    </div>}
    <CommentInput {...props} documentComment onSubmit={(content, attachments, suppress, steer, grants) => {
      if (!actorId || useAuthStore.getState().user?.id !== actorId) return Promise.resolve(false);
      return onSubmit(content, attachments, suppress, steer, grants, anchor).then((result) => {
        if (result && anchor) useDocumentAnchorDraft.getState().clearIfUnchanged(key, anchor);
        return result;
      });
    }} />
  </div>;
}
