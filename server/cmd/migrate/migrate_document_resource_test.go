package main

import (
	"context"
	"math/rand/v2"
	"testing"
	"time"
)

func TestDocumentResourceMigrationBackupAndRoundTrip(t *testing.T) {
	admin := openTestPool(t)
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	schema := createScratchSchema(t, ctx, admin, "migrate_doc_resources_")
	pool := openTestPoolWithSearchPath(t, schema)
	versions := []string{"696_document_version_resource", "697_document_version_resource_identity", "698_document_version_resource_attachment"}
	options := runOptions{Direction: "up", Files: realMigrationFiles(t, versions, "up"), SchemaMigrationsTable: schema + ".schema_migrations", AdvisoryLockKey: int64(rand.Uint64()&0x7fffffffffffffff) | 1, Hooks: hooksForDirection("up")}
	if err := runMigrations(ctx, pool, options); err != nil {
		t.Fatal(err)
	}
	assertIndexValidity(t, pool, schema, "document_version_resource_identity", true)
	assertIndexValidity(t, pool, schema, "document_version_resource_attachment", true)
	if _, err := pool.Exec(ctx, `INSERT INTO document_version_resource(workspace_id,issue_id,version,attachment_id,storage_key,content_sha256,filename,content_type,size_bytes)
 VALUES(md5('ws')::uuid,md5('doc')::uuid,2,md5('att')::uuid,'immutable/file',repeat('a',64),'原图.png','image/png',17);
 CREATE TABLE resource_backup AS SELECT * FROM document_version_resource`); err != nil {
		t.Fatal(err)
	}
	options.Direction = "down"
	options.Files = realMigrationFiles(t, versions, "down")
	options.Hooks = hooksForDirection("down")
	if err := runMigrations(ctx, pool, options); err != nil {
		t.Fatal(err)
	}
	var absent bool
	if err := pool.QueryRow(ctx, "SELECT to_regclass($1) IS NULL", schema+".document_version_resource").Scan(&absent); err != nil || !absent {
		t.Fatalf("down left table: %v %v", absent, err)
	}
	options.Direction = "up"
	options.Files = realMigrationFiles(t, versions, "up")
	options.Hooks = hooksForDirection("up")
	if err := runMigrations(ctx, pool, options); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "INSERT INTO document_version_resource SELECT * FROM resource_backup"); err != nil {
		t.Fatal(err)
	}
	var preserved bool
	if err := pool.QueryRow(ctx, `SELECT version=2 AND storage_key='immutable/file' AND content_sha256=repeat('a',64) AND filename='原图.png' AND size_bytes=17 FROM document_version_resource`).Scan(&preserved); err != nil || !preserved {
		t.Fatalf("backup restore mismatch: %v %v", preserved, err)
	}
	if _, err := pool.Exec(ctx, "INSERT INTO document_version_resource SELECT * FROM resource_backup"); err == nil {
		t.Fatal("duplicate version resource accepted")
	}
	if _, err := pool.Exec(ctx, "UPDATE document_version_resource SET content_sha256='invalid'"); err == nil {
		t.Fatal("invalid checksum accepted")
	}
	assertIndexValidity(t, pool, schema, "document_version_resource_identity", true)
	assertIndexValidity(t, pool, schema, "document_version_resource_attachment", true)
}
