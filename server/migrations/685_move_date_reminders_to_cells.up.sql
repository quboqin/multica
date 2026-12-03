-- Keep the rule identity so previously delivered dates are not sent again.
UPDATE record r SET reminders=COALESCE((
 SELECT jsonb_object_agg(f.id::text,f.config->'date_reminder') FROM collection_field f
 WHERE f.workspace_id=r.workspace_id AND f.collection_id=r.collection_id AND f.type='date'
 AND f.config->'date_reminder'->>'key' IS NOT NULL
 AND jsonb_typeof(r.fields->f.id::text)='string' AND nullif(r.fields->>f.id::text,'') IS NOT NULL
),'{}'::jsonb)||r.reminders
WHERE EXISTS(SELECT 1 FROM collection_field f WHERE f.workspace_id=r.workspace_id AND f.collection_id=r.collection_id AND f.config ? 'date_reminder');
UPDATE collection_field SET config=config-'date_reminder' WHERE config ? 'date_reminder';
