-- name: GetCurrentDocumentVersion :one
SELECT * FROM document_version
WHERE workspace_id=$1 AND issue_id=$2 ORDER BY version DESC LIMIT 1;

-- name: GetDocumentContent :one
SELECT i.title, COALESCE(i.description,'')::text AS body, i.document_revision, v.version
FROM issue i JOIN LATERAL (
    SELECT version FROM document_version WHERE workspace_id=i.workspace_id AND issue_id=i.id
    ORDER BY version DESC LIMIT 1
) v ON true
WHERE i.workspace_id=$1 AND i.id=$2 AND i.kind='doc';

-- name: GetDocumentOperation :one
SELECT * FROM document_operation
WHERE workspace_id=$1 AND issue_id=$2 AND actor_type=$3 AND actor_id=$4 AND mutation_id=$5;

-- name: CreateDocumentOperation :exec
INSERT INTO document_operation(id,workspace_id,issue_id,mutation_id,actor_type,actor_id,operation,request_sha256,result_issue_id,result_version,result_document_revision,result_merged)
VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12);

-- name: AuthorizeDocumentFormat :exec
SELECT set_config('multica.document_format','1',true);

-- name: UpdateDocumentBody :one
UPDATE issue SET description=$3,revision=revision+1,updated_at=now()
WHERE workspace_id=$1 AND id=$2 AND kind='doc' RETURNING *;

-- name: DeleteDocumentOperations :exec
DELETE FROM document_operation WHERE workspace_id=$1 AND issue_id=$2;
