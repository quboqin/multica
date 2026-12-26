-- Roll back application code only to a version that never consults comment
-- grants for effective access. Remove old intents before dropping their state.
DELETE FROM comment_agent_grant;
DROP TABLE IF EXISTS document_run_grant;
ALTER TABLE comment_agent_grant
    DROP CONSTRAINT IF EXISTS comment_agent_grant_binding_state,
    DROP COLUMN IF EXISTS binding_state,
    DROP COLUMN IF EXISTS bound_task_id,
    DROP COLUMN IF EXISTS deferred_from_task_id,
    DROP COLUMN IF EXISTS deferred_thread_id,
    DROP COLUMN IF EXISTS deferred_head_sha,
    DROP COLUMN IF EXISTS bound_at,
    DROP COLUMN IF EXISTS closure_reason;
