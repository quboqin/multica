-- Durable receipts survive inbox archival and prevent repeated fanout after restarts.
CREATE TABLE IF NOT EXISTS collection_reminder_delivery (
 workspace_id UUID NOT NULL,
 collection_id UUID NOT NULL,
 record_id UUID NOT NULL,
 field_id UUID NOT NULL,
 rule_key TEXT NOT NULL,
 date_value TEXT NOT NULL,
 delivered_at TIMESTAMPTZ NOT NULL
);
