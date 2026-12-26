package main

import (
	"context"
	"errors"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestDocumentOperationBackupAndFormatGuard(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	schema := createScratchSchema(t, ctx, openTestPool(t), "doc_operation_")
	pool := openTestPoolWithSearchPath(t, schema)
	lock := int64(rand.Uint64()&0x7fffffffffffffff) | 1
	migrate := func(direction string, versions []string) {
		t.Helper()
		if err := runMigrations(ctx, pool, runOptions{
			Direction:             direction,
			Files:                 realMigrationFiles(t, versions, direction),
			SchemaMigrationsTable: schema + ".schema_migrations",
			AdvisoryLockKey:       lock,
			Hooks:                 hooksForDirection(direction),
			Conditions:            conditionsForDirection(direction),
		}); err != nil {
			t.Fatal(err)
		}
	}
	exec := func(query string) {
		t.Helper()
		if _, err := pool.Exec(ctx, query); err != nil {
			t.Fatal(err)
		}
	}
	check := func(query string) {
		t.Helper()
		var ok bool
		if err := pool.QueryRow(ctx, query).Scan(&ok); err != nil || !ok {
			t.Fatalf("check %q = %v, err %v", query, ok, err)
		}
	}

	exec(`CREATE TABLE issue (
		id uuid PRIMARY KEY, kind text, parent_issue_id uuid, description text,
		document_revision bigint, status text
	)`)
	migrate("up", []string{"573_document_tree_guard"})
	exec(`INSERT INTO issue VALUES (md5('doc')::uuid, 'doc', NULL, 'original', 1, 'open')`)
	versions := []string{
		"689_document_operations",
		"690_document_operation_mutation_index",
		"691_document_operation_id_index",
		"692_document_source_format_guard",
	}
	migrate("up", versions)

	// A revision-aware old writer can still update a plain document.
	exec(`SELECT set_config('multica.document_write', md5('doc')::uuid::text || ':1', true);
		UPDATE issue SET description = 'plain'`)
	check(`SELECT description = 'plain' AND document_revision = 2 FROM issue`)

	const source = `<!-- multica-document:1 -->

<!-- multica:block 0193b828-0001-7111-8111-000000000001 -->
# Preserved`
	exec(`SELECT set_config('multica.document_write', md5('doc')::uuid::text || ':2', true);
		SET LOCAL multica.document_format = '1';
		UPDATE issue SET description = $body$` + source + `$body$;
		INSERT INTO document_operation (
			id, workspace_id, issue_id, mutation_id, actor_type, actor_id, operation,
			request_sha256, result_issue_id, result_version, result_document_revision
		)
		SELECT md5(op)::uuid, md5('ws')::uuid, md5('doc')::uuid, md5(op || '-mutation')::uuid,
			'member', md5('member')::uuid, op, repeat('a',64), md5(result)::uuid, v, v
		FROM (VALUES ('commit','doc',3), ('copy','copy',1)) AS receipts(op,result,v)`)

	checkGuard := func() {
		t.Helper()
		_, err := pool.Exec(ctx, `SELECT set_config('multica.document_write', md5('doc')::uuid::text || ':3', true);
			UPDATE issue SET description = 'lost'`)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "40001" || !strings.HasPrefix(pgErr.Message, "document_format_required:") {
			t.Fatalf("legacy update: %v", err)
		}
		check(`SELECT description = $body$` + source + `$body$ AND document_revision = 3 FROM issue`)
	}
	checkGuard()

	// Stop writers before down. Reapplying DDL cannot recover the receipts.
	exec("CREATE TABLE receipt_backup AS TABLE document_operation")
	down := slices.Clone(versions)
	slices.Reverse(down)
	migrate("down", down)
	check("SELECT to_regclass('document_operation') IS NULL")
	migrate("up", versions)
	checkGuard()
	check("SELECT count(*)=0 FROM document_operation")
	exec("INSERT INTO document_operation TABLE receipt_backup")
	check(`SELECT count(*)=2 AND NOT EXISTS (TABLE receipt_backup EXCEPT ALL TABLE document_operation) FROM document_operation`)

	// Change only one key at a time so neither constraint can mask the other.
	checkDuplicate := func(index, query string) {
		t.Helper()
		assertIndexReadyAndValid(t, pool, schema, index, true)
		_, err := pool.Exec(ctx, query)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "23505" || pgErr.ConstraintName != index {
			t.Fatalf("expected duplicate on %s, got %v", index, err)
		}
	}
	checkDuplicate("document_operation_mutation_uq",
		`UPDATE document_operation SET mutation_id = md5('copy-mutation')::uuid WHERE operation = 'commit'`)
	checkDuplicate("document_operation_id_uq",
		`UPDATE document_operation SET id = md5('copy')::uuid WHERE operation = 'commit'`)

	exec(`SELECT set_config('multica.document_write', md5('doc')::uuid::text || ':3', true);
		SET LOCAL multica.document_format = '1';
		UPDATE issue SET description = replace(description, 'Preserved', 'Updated')`)
	check(`SELECT description = $body$` + strings.Replace(source, "Preserved", "Updated", 1) + `$body$
		AND document_revision = 4 FROM issue`)
}
