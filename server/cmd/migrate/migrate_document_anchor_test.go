package main

import (
	"context"
	"math/rand/v2"
	"slices"
	"testing"
	"time"
)

func TestDocumentAnchorMigrationsUpDownUp(t *testing.T) {
	base := openTestPool(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	schema := createScratchSchema(t, ctx, base, "document_anchor_")
	pool := openTestPoolWithSearchPath(t, schema)
	for _, direction := range []string{"up", "down", "up"} {
		versions := []string{"693_document_comment_anchor", "694_document_anchor_comment_index", "695_document_anchor_block_index"}
		if direction == "down" {
			slices.Reverse(versions)
		}
		if err := runMigrations(ctx, pool, runOptions{Direction: direction, Files: realMigrationFiles(t, versions, direction), SchemaMigrationsTable: schema + ".schema_migrations", AdvisoryLockKey: int64(rand.Uint64()&0x7fffffffffffffff) | 1, Hooks: hooksForDirection(direction), Conditions: conditionsForDirection(direction)}); err != nil {
			t.Fatal(err)
		}
		var exists bool
		if err := pool.QueryRow(ctx, "SELECT to_regclass($1) IS NOT NULL", schema+".document_comment_anchor").Scan(&exists); err != nil || exists != (direction == "up") {
			t.Fatalf("%s exists=%v: %v", direction, exists, err)
		}
		if direction == "up" {
			var count int
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND i.indisvalid AND c.relname=ANY($2::text[])`, schema, []string{"document_anchor_comment_uq", "document_anchor_block_idx"}).Scan(&count); err != nil || count != 2 {
				t.Fatalf("valid indexes=%d: %v", count, err)
			}
		}
	}
}
