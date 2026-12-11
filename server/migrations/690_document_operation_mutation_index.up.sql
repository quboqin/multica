CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS document_operation_mutation_uq ON document_operation(workspace_id,issue_id,actor_type,actor_id,mutation_id);
