CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_collection_reminder_delivery ON collection_reminder_delivery(workspace_id, record_id, field_id, rule_key, date_value);
