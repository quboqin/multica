CREATE TABLE document_operation (
    id UUID NOT NULL,
    workspace_id UUID NOT NULL,
    issue_id UUID NOT NULL,
    mutation_id UUID NOT NULL,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('member','agent')),
    actor_id UUID NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('commit','copy')),
    request_sha256 TEXT NOT NULL CHECK (length(request_sha256)=64),
    result_issue_id UUID NOT NULL,
    result_version BIGINT NOT NULL CHECK (result_version>0),
    result_document_revision BIGINT NOT NULL CHECK (result_document_revision>0),
    result_merged BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
