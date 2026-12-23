CREATE TABLE document_version_resource (
    workspace_id UUID NOT NULL,
    issue_id UUID NOT NULL,
    version BIGINT NOT NULL CHECK (version > 0),
    attachment_id UUID NOT NULL,
    storage_key TEXT NOT NULL,
    content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
