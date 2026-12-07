CREATE INDEX CONCURRENTLY IF NOT EXISTS document_anchor_block_idx ON document_comment_anchor(workspace_id, issue_id, block_id);
