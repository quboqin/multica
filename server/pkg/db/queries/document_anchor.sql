-- name: CreateDocumentAnchor :exec
INSERT INTO document_comment_anchor (comment_id, workspace_id, issue_id, kind, block_id, base_version, target, quote, created_by)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9);

-- name: ListDocumentAnchors :many
SELECT * FROM document_comment_anchor WHERE workspace_id=$1 AND issue_id=$2 AND comment_id=ANY(sqlc.arg(comment_ids)::uuid[]);

-- name: DeleteDocumentAnchors :exec
DELETE FROM document_comment_anchor WHERE workspace_id=$1 AND issue_id=$2;

-- name: DeleteCommentAnchors :exec
DELETE FROM document_comment_anchor WHERE workspace_id=$1 AND issue_id=$2 AND comment_id=ANY(sqlc.arg(comment_ids)::uuid[]);
