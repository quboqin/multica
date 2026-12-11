import { z } from "zod";

export const DocumentTranslationStartSchema = z.object({
  task_id: z.string().uuid(),
  status: z.enum(["queued", "dispatched", "running", "completed", "failed", "cancelled", "deferred", "unknown"]).catch("unknown"),
});
export const DocumentTranslationSchema = DocumentTranslationStartSchema.extend({
  quote: z.string(), target_language: z.string(), output: z.string().catch("").default(""),
});
export type DocumentTranslation = z.infer<typeof DocumentTranslationSchema>;
export type DocumentTranslationStart = z.infer<typeof DocumentTranslationStartSchema>;
export interface DocumentTranslationInput {
  agent_id: string; source_version: number; block_id: string;
  start: number; end: number; quote: string; target_language: string;
}

const sheetCalculationsSchema = z.record(z.string(), z.object({
  cells: z.record(z.string(), z.object({ display: z.string(), error: z.string().optional() })),
  error: z.string().optional(),
})).optional().catch(undefined);

export const DocumentRoleSchema = z.enum(["view", "edit"]);
export const DocumentAccessSchema = z.object({
  owner_id: z.string(),
  scope: z.enum(["private", "project", "workspace"]),
  scope_role: DocumentRoleSchema.catch("view").default("view"),
  project_id: z.string().nullable().default(null),
  revision: z.number(),
  can_edit: z.boolean().catch(false).default(false),
  can_manage: z.boolean().catch(false).default(false),
  collaborators: z
    .array(z.object({ user_id: z.string(), role: DocumentRoleSchema }))
    .default([]),
});
export type DocumentAccess = z.infer<typeof DocumentAccessSchema>;
export type DocumentSharingInput = Pick<
  DocumentAccess,
  "scope" | "scope_role" | "project_id" | "collaborators"
> & { expected_revision: number };
export const DocumentVersionSchema = z.object({
  version: z.number(),
  title: z.string(),
  actor_type: z.string(),
  actor_id: z.string().nullable(),
  action: z.string(),
  restored_from: z.number().nullable(),
  created_at: z.string(),
});
export const DocumentSnapshotSchema = DocumentVersionSchema.extend({
  body: z.string(),
  source_hash: z.string().regex(/^[0-9a-f]{64}$/).optional().catch(undefined),
  sheets: sheetCalculationsSchema,
});
export const DocumentVersionsSchema = z.object({
  versions: z.array(DocumentVersionSchema),
  next_cursor: z.number().nullable().default(null),
});
export type DocumentVersion = z.infer<typeof DocumentVersionSchema>;

export type DocumentSnapshot = z.infer<typeof DocumentSnapshotSchema>;
export type DocumentVersions = z.infer<typeof DocumentVersionsSchema>;

export const DocumentContentSchema = z.object({
  sheets: sheetCalculationsSchema,
  title: z.string(),
  body: z.string(),
  document_revision: z.number().int().positive(),
  version: z.number().int().positive(),
  source_hash: z.string().regex(/^[0-9a-f]{64}$/),
  document_format: z.number().int().catch(-1).default(0),
  supported_format_versions: z.array(z.number().int().nonnegative()).catch([]).default([]),
  merged: z.boolean().catch(false).default(false),
});
export type DocumentContent = z.infer<typeof DocumentContentSchema>;
export const DocumentExportSnapshotSchema = DocumentContentSchema.extend({
  resources: z.array(z.object({
    attachment_id: z.string().uuid(), filename: z.string(), content_type: z.string(),
    size_bytes: z.number().int().nonnegative(), sha256: z.string().regex(/^[0-9a-f]{64}$/),
    download_url: z.string().regex(/^\/api\/attachments\/[0-9a-f-]+\/download$/),
  })),
  missing_resources: z.array(z.string().uuid()),
});
export type DocumentExportSnapshot = z.infer<typeof DocumentExportSnapshotSchema>;
export const DocumentCopyInputSchema = z.object({
  mutation_id: z.string().uuid(), source_version: z.number().int().positive(),
  title: z.string().min(1), body: z.string(), document_format: z.number().int().nonnegative(),
});
export type DocumentCopyInput = z.infer<typeof DocumentCopyInputSchema>;
export interface DocumentCommitInput {
  require_current_version?: boolean;
  attachment_ids?: string[];
  mutation_id: string;
  base_version: number;
  expected_document_revision: number;
  body: string;
  document_format: number;
}

export const PlantUMLPreviewSchema = z.object({
  source_hash: z.string().regex(/^[0-9a-f]{64}$/),
  png: z.string().min(1).max(12_000_000).regex(/^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/),
});

const elementCount = z.number().int().min(0).max(1000);
export const PlantUMLAnalysisSchema = z.object({
  contract: z.literal("diagram-elements-v1"),
  parser: z.string().min(1),
  sourceHash: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.literal("counted"),
  kind: z.string().min(1),
  count: elementCount,
  categories: z.object({
    nodes: elementCount, edges: elementCount, containers: elementCount, notes: elementCount,
    activations: elementCount, destructions: elementCount, branches: elementCount,
    events: elementCount, dataItems: elementCount, series: elementCount,
  }),
}).refine((value) => Object.values(value.categories).reduce((sum, count) => sum + count, 0) === value.count);
export type PlantUMLAnalysis = z.infer<typeof PlantUMLAnalysisSchema>;
