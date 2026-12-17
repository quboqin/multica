-- name: CreateTaskToken :one
INSERT INTO task_token (token_hash, task_id, agent_id, workspace_id, user_id, expires_at, id)
VALUES ($1, $2, $3, $4, $5, $6, COALESCE(sqlc.narg('id')::uuid, gen_random_uuid()))
RETURNING *;

-- name: GetTaskTokenByHash :one
SELECT tt.*, COALESCE(t.context->>'type' = 'document_translation', false)::boolean AS translation_read_only
FROM task_token tt JOIN agent_task_queue t ON t.id = tt.task_id
WHERE tt.token_hash = $1 AND tt.expires_at > now()
  AND t.status NOT IN ('completed', 'failed', 'cancelled');

-- name: DeleteTaskTokensByTask :exec
DELETE FROM task_token WHERE task_id = $1;

-- name: DeleteExpiredTaskTokens :exec
DELETE FROM task_token WHERE expires_at <= now();
