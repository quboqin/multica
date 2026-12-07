-- name: ListDocumentVersionResources :many
SELECT * FROM document_version_resource
WHERE workspace_id=$1 AND issue_id=$2 AND version=$3 ORDER BY attachment_id;

-- name: CreateDocumentVersionResource :exec
INSERT INTO document_version_resource
(workspace_id, issue_id, version, attachment_id, storage_key, content_sha256, filename, content_type, size_bytes)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
ON CONFLICT (workspace_id, issue_id, version, attachment_id) DO NOTHING;

-- name: GetAttachmentForDocumentResource :one
SELECT * FROM attachment WHERE workspace_id=$1 AND id=$2 FOR SHARE;

-- name: FindDocumentResourceMetadata :one
SELECT * FROM document_version_resource WHERE workspace_id=$1 AND attachment_id=$2
ORDER BY created_at LIMIT 1;

-- name: DocumentResourceIsReferenced :one
SELECT EXISTS (SELECT 1 FROM document_version_resource WHERE workspace_id=$1 AND attachment_id=$2);

-- name: DocumentStorageKeyIsReferenced :one
SELECT EXISTS (SELECT 1 FROM document_version_resource WHERE storage_key=$1);

-- name: AttachmentURLIsReferenced :one
SELECT EXISTS (SELECT 1 FROM attachment WHERE url=$1);

-- name: ListDocumentResourceKeysByWorkspace :many
SELECT DISTINCT storage_key FROM document_version_resource WHERE workspace_id=$1;

-- name: ListDocumentVersionsForResource :many
SELECT * FROM document_version
WHERE workspace_id=$1 AND strpos(body, sqlc.arg(attachment_id_text)::text)>0
ORDER BY issue_id,version;

-- name: DeleteDocumentVersionResources :many
DELETE FROM document_version_resource WHERE workspace_id=$1 AND issue_id=$2
RETURNING storage_key;

-- name: ListDocumentVersionsForResourceBackfill :many
SELECT * FROM document_version WHERE workspace_id=$1 AND issue_id=$2 ORDER BY version;
