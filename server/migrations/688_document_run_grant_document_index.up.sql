CREATE INDEX CONCURRENTLY IF NOT EXISTS document_run_grant_document_idx ON document_run_grant(workspace_id, issue_id, task_id);
