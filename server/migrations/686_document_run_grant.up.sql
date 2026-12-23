-- Existing comment grants are audit records, not permission for a future run.
ALTER TABLE comment_agent_grant
    ADD COLUMN binding_state TEXT NOT NULL DEFAULT 'closed',
    ADD COLUMN bound_task_id UUID,
    ADD COLUMN deferred_from_task_id UUID,
    ADD COLUMN deferred_thread_id UUID,
    ADD COLUMN deferred_head_sha TEXT NOT NULL DEFAULT '',
    ADD COLUMN bound_at TIMESTAMPTZ,
    ADD COLUMN closure_reason TEXT NOT NULL DEFAULT '',
    ADD CONSTRAINT comment_agent_grant_binding_state CHECK (
        binding_state IN ('recorded', 'deferred', 'bound', 'superseded', 'closed')
        AND (binding_state NOT IN ('bound', 'superseded') OR bound_task_id IS NOT NULL)
        AND (binding_state <> 'deferred' OR (
            deferred_from_task_id IS NOT NULL AND deferred_thread_id IS NOT NULL
            AND bound_task_id IS NULL
        ))
    );

CREATE TABLE document_run_grant (
    workspace_id UUID NOT NULL,
    issue_id UUID NOT NULL,
    task_id UUID NOT NULL,
    agent_id UUID NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('comment', 'translation')),
    source_comment_id UUID,
    permission TEXT NOT NULL CHECK (permission IN ('view', 'edit')),
    granted_by UUID NOT NULL,
    granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((source_kind = 'comment' AND source_comment_id IS NOT NULL)
        OR (source_kind = 'translation' AND source_comment_id IS NULL AND permission = 'view'))
);
