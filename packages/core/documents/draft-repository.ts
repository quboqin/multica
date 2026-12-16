import { z } from "zod";
import type { StorageAdapter } from "../types/storage";
import { recordDocumentDraft } from "./draft-presence";
import { DocumentCopyInputSchema } from "./schema";

const scopeSchema = z.object({ actorId: z.string().min(1), workspaceId: z.string().min(1), documentId: z.string().min(1) });
const baseSchema = z.object({ body: z.string(), version: z.number().int().positive(), documentRevision: z.number().int().positive() });
const operationSchema = z.object({
  generation: z.number().int().positive(),
  rejected: z.boolean().optional(),
  analysisRefused: z.literal(true).optional(),
  conflicted: z.literal(true).optional(),
  preflightPending: z.boolean().optional(),
  input: z.object({ mutation_id: z.string().uuid(), base_version: z.number().int().positive(), expected_document_revision: z.number().int().positive(), body: z.string(), document_format: z.number().int().nonnegative(), attachment_ids: z.array(z.string()).optional(), require_current_version: z.boolean().optional() }),
});
export const documentDraftSchema = z.object({
  scope: scopeSchema,
  id: z.string().uuid(),
  generation: z.number().int().positive(),
  body: z.string(),
  base: baseSchema,
  attachmentIds: z.array(z.string()),
  operation: operationSchema.nullable(),
  // A successful operation can still conflict with subsequent typing.
  acknowledgedConflict: baseSchema.optional(),
  // The snapshot explicitly reviewed for replacement is not the editing base.
  replacementConflict: baseSchema.optional(),
  copyOperation: z.object({ generation: z.number().int().positive(), input: DocumentCopyInputSchema, rejected: z.boolean().optional() }).optional(),
  updatedAt: z.number(),
});
export type DraftScope = z.infer<typeof scopeSchema>;
export type ContentDraft = z.infer<typeof documentDraftSchema>;
export type DraftBase = z.infer<typeof baseSchema>;

const prefix = (scope: DraftScope) => "document-draft:1:" + JSON.stringify([scope.actorId, scope.workspaceId, scope.documentId]) + ":";

/** Each session owns one key: concurrent windows never rewrite a shared draft index. */
export class DocumentDraftRepository {
  constructor(private storage: StorageAdapter) {}
  subscribe(scope: DraftScope, listener: () => void): () => void {
    return this.storage.subscribe?.((key) => {
      if (key === null || key.startsWith(prefix(scope))) listener();
    }) ?? (() => {});
  }
  save(draft: ContentDraft): void {
    documentDraftSchema.parse(draft);
    this.storage.setItem(prefix(draft.scope) + draft.id, JSON.stringify(draft));
    recordDocumentDraft(draft.id, draft.scope);
  }
  remove(scope: DraftScope, id: string): void {
    this.storage.removeItem(prefix(scope) + id);
    recordDocumentDraft(id, null);
  }
  read(scope: DraftScope, id: string): ContentDraft | null {
    const value = this.storage.getItem(prefix(scope) + id);
    if (value === null) return null;
    const draft = documentDraftSchema.parse(JSON.parse(value));
    if (prefix(draft.scope) !== prefix(scope) || draft.id !== id) throw new Error("Draft identity does not match its storage key");
    return draft;
  }
  list(scope: DraftScope): { drafts: ContentDraft[]; unreadable: number } {
    if (!this.storage.keys) throw new Error("Draft discovery is unavailable for this storage adapter");
    const matching = this.storage.keys().filter((key) => key.startsWith(prefix(scope)));
    const drafts: ContentDraft[] = [];
    let unreadable = 0;
    for (const key of matching) {
      try {
        const draft = this.read(scope, key.slice(prefix(scope).length));
        if (draft) drafts.push(draft);
      } catch { unreadable++; }
    }
    return { drafts: drafts.sort((a, b) => b.updatedAt - a.updatedAt), unreadable };
  }
}
