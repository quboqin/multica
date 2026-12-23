package main

import (
	"context"
	"math/rand/v2"
	"testing"
	"time"
)

func TestDocumentGrantUpgradeClosesHistoricalIntents(t *testing.T) {
	admin := openTestPool(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	schema := createScratchSchema(t, ctx, admin, "migrate_document_grant_")
	pool := openTestPoolWithSearchPath(t, schema)
	for _, statement := range []string{
		"CREATE TABLE issue(id UUID PRIMARY KEY)",
		"CREATE TABLE agent(id UUID PRIMARY KEY)",
		"CREATE TABLE comment(id UUID PRIMARY KEY)",
		"INSERT INTO issue VALUES(md5('doc')::uuid)",
		"INSERT INTO agent VALUES(md5('agent')::uuid)",
		"INSERT INTO comment VALUES(md5('comment')::uuid)",
	} {
		if _, err := pool.Exec(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	options := runOptions{
		Direction: "up", Files: realMigrationFiles(t, []string{"589_comment_agent_grant"}, "up"),
		SchemaMigrationsTable: schema + ".schema_migrations",
		AdvisoryLockKey:       int64(rand.Uint64()&0x7fffffffffffffff) | 1, Hooks: hooksForDirection("up"),
	}
	if err := runMigrations(ctx, pool, options); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO comment_agent_grant(comment_id,agent_id,workspace_id,issue_id,permission,granted_by)
		VALUES(md5('comment')::uuid,md5('agent')::uuid,md5('workspace')::uuid,md5('doc')::uuid,'edit',md5('human')::uuid)`); err != nil {
		t.Fatal(err)
	}
	versions := []string{"686_document_run_grant", "687_document_run_grant_task_index", "688_document_run_grant_document_index"}
	options.Files = realMigrationFiles(t, versions, "up")
	if err := runMigrations(ctx, pool, options); err != nil {
		t.Fatal(err)
	}
	for _, index := range []string{"document_run_grant_task_idx", "document_run_grant_document_idx"} {
		assertIndexValidity(t, pool, schema, index, true)
	}
	var closed bool
	if err := pool.QueryRow(ctx, `SELECT binding_state='closed' AND bound_task_id IS NULL
		AND permission='edit' AND granted_by=md5('human')::uuid FROM comment_agent_grant WHERE comment_id=md5('comment')::uuid`).Scan(&closed); err != nil || !closed {
		t.Fatalf("old audit gained authority: %t, %v", closed, err)
	}
	var grants int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM document_run_grant").Scan(&grants); err != nil || grants != 0 {
		t.Fatalf("upgrade backfilled grants: %d, %v", grants, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE comment_agent_grant SET binding_state='bound',bound_task_id=md5('task')::uuid`); err != nil {
		t.Fatal(err)
	}
	if err := runMigrations(ctx, pool, options); err != nil {
		t.Fatal(err)
	}
	var state string
	if err := pool.QueryRow(ctx, "SELECT binding_state FROM comment_agent_grant").Scan(&state); err != nil || state != "bound" {
		t.Fatalf("retry rewrote intent: %q, %v", state, err)
	}
	options.Direction, options.Hooks, options.Files = "down", hooksForDirection("down"), realMigrationFiles(t, []string{versions[2], versions[1], versions[0]}, "down")
	if err := runMigrations(ctx, pool, options); err != nil {
		t.Fatal(err)
	}
	var intents int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM comment_agent_grant").Scan(&intents); err != nil || intents != 0 {
		t.Fatalf("rollback left legacy authority: %d, %v", intents, err)
	}
	options.Direction, options.Hooks, options.Files = "up", hooksForDirection("up"), realMigrationFiles(t, versions, "up")
	if err := runMigrations(ctx, pool, options); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM document_run_grant").Scan(&grants); err != nil || grants != 0 {
		t.Fatalf("re-upgrade revived grants: %d, %v", grants, err)
	}
}
