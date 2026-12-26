CREATE TABLE IF NOT EXISTS document_comment_anchor (
    comment_id UUID NOT NULL,
    workspace_id UUID NOT NULL,
    issue_id UUID NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('text','image','diagram','cell')),
    block_id UUID NOT NULL,
    base_version BIGINT NOT NULL CHECK (base_version > 0),
    target JSONB NOT NULL CHECK (jsonb_typeof(target) = 'object' AND octet_length(target::text) <= 16384),
    quote TEXT NOT NULL DEFAULT '',
    revision BIGINT NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_by UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
