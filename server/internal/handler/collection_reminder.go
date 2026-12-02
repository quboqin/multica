package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/fields"
	"github.com/multica-ai/multica/server/internal/inbox"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func canonicalCollectionReminder(raw, previous []byte) []byte {
	if len(raw) == 0 {
		return raw
	}
	var next, old fields.PropertyConfig
	if json.Unmarshal(raw, &next) != nil || next.DateReminder == nil {
		return raw
	}
	_ = json.Unmarshal(previous, &old)
	rule := next.DateReminder
	if old.DateReminder != nil && old.DateReminder.Key != "" && rule.DaysBefore == old.DateReminder.DaysBefore && rule.Time == old.DateReminder.Time && rule.Timezone == old.DateReminder.Timezone {
		rule.Key, rule.StartsAt = old.DateReminder.Key, old.DateReminder.StartsAt
	} else {
		rule.Key = uuid.NewString()
		rule.StartsAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	encoded, _ := json.Marshal(next)
	return encoded
}

// RunCollectionReminders catches up after downtime; receipts make fanout atomic
// and idempotent across server instances.
func (h *Handler) RunCollectionReminders(ctx context.Context) {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		sweepCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
		if err := h.deliverCollectionReminders(sweepCtx, time.Now().UTC()); err != nil && ctx.Err() == nil {
			slog.Error("collection reminder sweep", "error", err)
		}
		cancel()
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

type dueCollectionReminder struct {
	Workspace, Collection, Record, Field   pgtype.UUID
	Title, TableName, FieldName, Date, Key string
}

func (h *Handler) deliverCollectionReminders(ctx context.Context, now time.Time) error {
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	// Rules are canonical server config and cells are validated ISO calendar dates.
	// Lock the source rows until both the receipt and every inbox row commit.
	rows, err := tx.Query(ctx, `SELECT r.workspace_id,r.collection_id,r.id,f.id,r.title,c.name,f.name,r.fields->>f.id::text,f.config->'date_reminder'->>'key'
 FROM record r JOIN collection c ON c.id=r.collection_id AND c.workspace_id=r.workspace_id
 JOIN collection_field f ON f.collection_id=c.id AND f.workspace_id=c.workspace_id
 CROSS JOIN LATERAL (SELECT f.config->'date_reminder' AS rule) cfg
 CROSS JOIN LATERAL (SELECT (((r.fields->>f.id::text)::date - (rule->>'days_before')::int + (rule->>'time')::time) AT TIME ZONE (rule->>'timezone')) AS due) schedule
 WHERE r.deleted_at IS NULL AND c.archived_at IS NULL AND f.archived_at IS NULL AND f.type='date'
 AND jsonb_typeof(r.fields->f.id::text)='string' AND nullif(r.fields->>f.id::text,'') IS NOT NULL
 AND rule->>'key' IS NOT NULL AND schedule.due <= $1 AND schedule.due >= (rule->>'starts_at')::timestamptz
 AND NOT EXISTS (SELECT 1 FROM collection_reminder_delivery d WHERE d.workspace_id=r.workspace_id AND d.record_id=r.id AND d.field_id=f.id AND d.rule_key=rule->>'key' AND d.date_value=r.fields->>f.id::text)
 ORDER BY schedule.due,r.id,f.id LIMIT 200 FOR UPDATE OF r,f,c SKIP LOCKED`, now)
	if err != nil {
		return err
	}
	var due []dueCollectionReminder
	for rows.Next() {
		var item dueCollectionReminder
		if err = rows.Scan(&item.Workspace, &item.Collection, &item.Record, &item.Field, &item.Title, &item.TableName, &item.FieldName, &item.Date, &item.Key); err != nil {
			break
		}
		due = append(due, item)
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	if err != nil {
		return err
	}
	var pending inbox.Deferred
	for _, item := range due {
		result, err := tx.Exec(ctx, `INSERT INTO collection_reminder_delivery(workspace_id,collection_id,record_id,field_id,rule_key,date_value,delivered_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, item.Workspace, item.Collection, item.Record, item.Field, item.Key, item.Date, now)
		if err != nil {
			return err
		}
		if result.RowsAffected() == 0 {
			continue
		}
		recipients, err := tx.Query(ctx, `SELECT user_id FROM member WHERE workspace_id=$1 AND collection_can_read($2,user_id)`, item.Workspace, item.Collection)
		if err != nil {
			return err
		}
		var ids []pgtype.UUID
		for recipients.Next() {
			var id pgtype.UUID
			if err = recipients.Scan(&id); err != nil {
				break
			}
			ids = append(ids, id)
		}
		if err == nil {
			err = recipients.Err()
		}
		recipients.Close()
		if err != nil {
			return err
		}
		details, _ := json.Marshal(map[string]string{"collection_id": uuidToString(item.Collection), "record_id": uuidToString(item.Record), "field_id": uuidToString(item.Field), "collection_name": item.TableName, "field_name": item.FieldName, "date": item.Date})
		for _, id := range ids {
			_, _, err = inbox.Deliver(ctx, h.Queries.WithTx(tx), &pending, inbox.Notification{Params: db.CreateInboxItemParams{WorkspaceID: item.Workspace, RecipientType: "member", RecipientID: id, Type: "collection_date_reminder", Severity: "attention", Title: item.Title, Body: pgtype.Text{String: fmt.Sprintf("%s · %s: %s", item.TableName, item.FieldName, item.Date), Valid: true}, ActorType: pgtype.Text{String: "system", Valid: true}, Details: details}})
			if err != nil {
				return err
			}
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	pending.Flush(h.Bus)
	return nil
}
