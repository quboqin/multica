CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS document_run_grant_task_idx ON document_run_grant(workspace_id, task_id, issue_id);
