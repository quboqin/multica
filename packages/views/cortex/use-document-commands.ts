"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { documentKeys } from "@multica/core/documents";
import { issueKeys } from "@multica/core/issues/queries";
import { useWorkspacePaths } from "@multica/core/paths";
import type { Issue } from "@multica/core/types";
import { useNavigation } from "../navigation";
import { useT } from "../i18n";
import type { DocumentIntent } from "./use-document-visit";

/**
 * Runs a document command (create / move / transition) and folds the returned
 * document into the detail cache without regressing to an older revision.
 */
export function useDocumentCommand(wsId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ run, current, verify }: {
      run: () => Promise<Issue>;
      current?: () => boolean;
      verify?: () => Promise<void>;
      reconcile?: DocumentIntent["reconcile"];
    }) => {
      if (verify) await verify();
      if (current && !current()) throw new DOMException("Document access changed", "AbortError");
      return run();
    },
    onSuccess: (doc, { current, reconcile }) => {
      if (current && !current()) {
        // The server committed this once. Let the verified observers reconcile
        // on re-enable or remount, without publishing the obsolete response.
        void queryClient.invalidateQueries({
          queryKey: issueKeys.detail(wsId, doc.id), exact: true, refetchType: "none",
        });
        void queryClient.invalidateQueries({
          queryKey: documentKeys.tree(wsId), exact: true, refetchType: "none",
        });
        reconcile?.(doc.id, doc.revision ?? 0);
        return;
      }
      queryClient.setQueryData<Issue>(issueKeys.detail(wsId, doc.id), (old) =>
        !old || (old.revision ?? 0) <= (doc.revision ?? 0) ? doc : old,
      );
      void queryClient.invalidateQueries({ queryKey: documentKeys.all(wsId) });
    },
  });
}

/** Creates an untitled page (optionally under `parent`) and opens it. */
export function useCreateDocument(wsId: string) {
  const command = useDocumentCommand(wsId);
  const navigation = useNavigation();
  const paths = useWorkspacePaths();
  const { t } = useT("issues");
  const create = async (options: {
    parent?: Pick<Issue, "id" | "project_id">;
    projectId?: string;
    verify?: () => Promise<void>;
    current?: () => boolean;
    reconcile?: DocumentIntent["reconcile"];
  }) => {
    const doc = await command.mutateAsync({
      current: options.current,
      verify: options.verify,
      reconcile: (id, revision) => options.reconcile?.(id, revision, options.parent?.id),
      run: () => api.createIssue({
        kind: "doc",
        title: t(($) => $.cortex_docs.untitled),
        parent_issue_id: options.parent?.id,
        project_id:
          options.parent?.project_id ?? (options.projectId || undefined),
      }),
    });
    if (!options.current || options.current()) navigation.push(paths.documentDetail(doc.id));
    return doc;
  };
  return { create, isPending: command.isPending, error: command.error };
}
