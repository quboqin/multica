CREATE UNIQUE INDEX CONCURRENTLY document_version_resource_identity ON document_version_resource (workspace_id, issue_id, version, attachment_id);
