CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS document_anchor_comment_uq ON document_comment_anchor(workspace_id, issue_id, comment_id);
