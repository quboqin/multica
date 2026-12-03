package main

import (
	"context"
	"math/rand/v2"
	"testing"
	"time"
)

func TestCellReminderMigrationPreservesRulesAndValues(t *testing.T) {
	admin := openTestPool(t)
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	schema := createScratchSchema(t, ctx, admin, "migrate_cell_reminder_")
	pool := openTestPoolWithSearchPath(t, schema)
	_, err := pool.Exec(ctx, `CREATE TABLE record(id UUID, workspace_id UUID, collection_id UUID, fields JSONB, revision INT);
 CREATE TABLE collection_field(id UUID,workspace_id UUID,collection_id UUID,type TEXT,config JSONB);
 INSERT INTO collection_field VALUES(md5('field')::uuid,md5('ws')::uuid,md5('table')::uuid,'date','{"date_reminder":{"key":"keep","days_before":1,"time":"09:00","timezone":"UTC","starts_at":"2026-12-01T00:00:00Z"}}');
 INSERT INTO record VALUES(md5('row')::uuid,md5('ws')::uuid,md5('table')::uuid,jsonb_build_object(md5('field')::uuid::text,'2027-11-29'),7);
 INSERT INTO record VALUES(md5('empty')::uuid,md5('ws')::uuid,md5('table')::uuid,'{}',3);`)
	if err != nil {
		t.Fatal(err)
	}
	opts := runOptions{Direction: "up", Files: realMigrationFiles(t, []string{"684_record_cell_reminders", "685_move_date_reminders_to_cells"}, "up"), SchemaMigrationsTable: schema + ".schema_migrations", AdvisoryLockKey: int64(rand.Uint64()&0x7fffffffffffffff) | 1, Hooks: hooksForDirection("up")}
	if err = runMigrations(ctx, pool, opts); err != nil {
		t.Fatal(err)
	}
	var key, date string
	var revision int
	if err = pool.QueryRow(ctx, `SELECT reminders->md5('field')::uuid::text->>'key',fields->>md5('field')::uuid::text,revision FROM record WHERE id=md5('row')::uuid`).Scan(&key, &date, &revision); err != nil {
		t.Fatal(err)
	}
	if key != "keep" || date != "2027-11-29" || revision != 7 {
		t.Fatalf("migration changed rule identity or cell value: %q %q %d", key, date, revision)
	}
	var removed, empty bool
	if err = pool.QueryRow(ctx, `SELECT NOT(config ? 'date_reminder') FROM collection_field`).Scan(&removed); err != nil {
		t.Fatal(err)
	}
	if err = pool.QueryRow(ctx, `SELECT reminders='{}'::jsonb FROM record WHERE id=md5('empty')::uuid`).Scan(&empty); err != nil {
		t.Fatal(err)
	}
	if !removed || !empty {
		t.Fatalf("column rule retained or empty cell armed: removed=%v empty=%v", removed, empty)
	}
	_, err = pool.Exec(ctx, `INSERT INTO record(id,workspace_id,collection_id,fields,revision) VALUES(md5('new')::uuid,md5('ws')::uuid,md5('table')::uuid,jsonb_build_object(md5('field')::uuid::text,'2027-11-29'),1)`)
	if err != nil {
		t.Fatal(err)
	}
	if err = pool.QueryRow(ctx, `SELECT reminders='{}'::jsonb FROM record WHERE id=md5('new')::uuid`).Scan(&empty); err != nil {
		t.Fatal(err)
	}
	if !empty {
		t.Fatal("new record inherited the removed column rule")
	}
}
