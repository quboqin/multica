-- name: UpsertCommentAgentGrant :exec
INSERT INTO comment_agent_grant(comment_id,agent_id,workspace_id,issue_id,permission,granted_by,binding_state)
VALUES($1,$2,$3,$4,$5,$6,'recorded')
ON CONFLICT (comment_id,agent_id) DO NOTHING;

-- name: GetCommentAgentGrant :one
SELECT * FROM comment_agent_grant WHERE comment_id=$1 AND agent_id=$2 AND workspace_id=$3;

-- name: LockCommentAgentGrant :one
SELECT * FROM comment_agent_grant WHERE comment_id=$1 AND agent_id=$2 AND workspace_id=$3 FOR UPDATE;

-- name: BindCommentAgentGrant :execrows
UPDATE comment_agent_grant SET binding_state='bound', bound_task_id=$4, bound_at=now()
WHERE comment_id=$1 AND agent_id=$2 AND workspace_id=$3
AND binding_state IN ('recorded','deferred') AND bound_task_id IS NULL;

-- name: SupersedeDocumentTaskIntents :exec
UPDATE comment_agent_grant SET binding_state='superseded', closure_reason='new_trigger'
WHERE workspace_id=$1 AND bound_task_id=$2 AND binding_state='bound';

-- name: DeferCommentAgentGrant :execrows
UPDATE comment_agent_grant
SET binding_state='deferred', deferred_from_task_id=$4, deferred_thread_id=$5, deferred_head_sha=$6
WHERE comment_id=$1 AND agent_id=$2 AND workspace_id=$3
AND binding_state='recorded' AND bound_task_id IS NULL;

-- name: CloseUnboundCommentAgentGrants :exec
UPDATE comment_agent_grant SET binding_state='closed', closure_reason='not_dispatched'
WHERE workspace_id=$1 AND comment_id=$2 AND binding_state='recorded' AND bound_task_id IS NULL;

-- name: CloseDeferredCommentAgentGrant :exec
UPDATE comment_agent_grant SET binding_state='closed', closure_reason='continuation_rejected'
WHERE workspace_id=$1 AND comment_id=$2 AND agent_id=$3 AND deferred_from_task_id=$4
AND binding_state='deferred' AND bound_task_id IS NULL;

-- name: GetDocumentRunGrant :one
SELECT * FROM document_run_grant WHERE workspace_id=$1 AND task_id=$2 AND issue_id=$3;

-- name: DeleteDocumentTaskGrant :exec
DELETE FROM document_run_grant WHERE workspace_id=$1 AND task_id=$2 AND issue_id=$3;

-- name: CreateDocumentRunGrant :exec
INSERT INTO document_run_grant(workspace_id,issue_id,task_id,agent_id,source_kind,source_comment_id,permission,granted_by)
VALUES($1,$2,$3,$4,$5,$6,$7,$8);

-- name: DeleteDocumentRunGrants :exec
DELETE FROM document_run_grant WHERE workspace_id=$1 AND issue_id=$2;
