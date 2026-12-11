package handler

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/storage"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func documentResourcePNG(t *testing.T) string {
	t.Helper()
	data, err := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=")
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func documentResourceStorage(t *testing.T) *storage.LocalStorage {
	t.Helper()
	t.Setenv("LOCAL_UPLOAD_DIR", t.TempDir())
	store := storage.NewLocalStorageFromEnv()
	previous, previousDocument := testHandler.Storage, testHandler.IssueService.DocumentStorage
	testHandler.Storage, testHandler.IssueService.DocumentStorage = store, store
	t.Cleanup(func() { testHandler.Storage, testHandler.IssueService.DocumentStorage = previous, previousDocument })
	return store
}

func documentResourceUpload(t *testing.T, store storage.Storage, owner, bytes string) string {
	t.Helper()
	id := unlinkedIssueAttachment(t, owner)
	url, err := store.Upload(context.Background(), "document-resource/"+id, []byte(bytes), "image/png", "sample.png")
	if err != nil {
		t.Fatal(err)
	}
	dbfx.Exec(t, "UPDATE attachment SET url=$2,size_bytes=$3 WHERE id=$1", id, url, len(bytes))
	return id
}

func TestDocumentResourcesHistoryRetentionAndTeardown(t *testing.T) {
	store := documentResourceStorage(t)
	doc := createTestDocument(t, "")
	bytes := "fixed resource bytes"
	id := documentResourceUpload(t, store, doc.ID, bytes)
	body := "![resource](/api/attachments/" + id + "/download)"
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	var hash, key string
	dbfx.QueryRow(t, "SELECT content_sha256,storage_key FROM document_version_resource WHERE issue_id=$1 AND version=$2 AND attachment_id=$3", doc.ID, saved.Version, id).Scan(&hash, &key)
	if hash != fmt.Sprintf("%x", sha256.Sum256([]byte(bytes))) {
		t.Fatal("snapshot checksum does not describe file bytes")
	}
	commitContent(t, doc.ID, contentInput(saved, "Resource removed from latest body"), 200)
	testutil.Call(t, testHandler.DeleteAttachment, withURLParam(newRequest("DELETE", "/api/attachments/"+id, nil), "id", id)).Want(409)
	testHandler.deleteS3Object(context.Background(), store.ObjectURL(key))
	reader, err := store.GetReader(context.Background(), key)
	if err != nil {
		t.Fatal("history resource physically deleted", err)
	}
	reader.Close()
	var revision int64
	dbfx.QueryRow(t, "SELECT revision FROM issue WHERE id=$1", doc.ID).Scan(&revision)
	testutil.Call(t, testHandler.RestoreDocumentVersion, withURLParams(newRequest("POST", "/restore", map[string]any{"expected_revision": revision}), "id", doc.ID, "version", fmt.Sprint(saved.Version))).Want(200)
	if readContent(t, doc.ID).Body != body {
		t.Fatal("history resource source not restored")
	}
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+doc.ID, nil), "id", doc.ID)).Want(204)
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM document_version_resource WHERE issue_id=$1", doc.ID).Scan(&count)
	if count != 0 {
		t.Fatal("deleted document retained resource rows")
	}
	if reader, err := store.GetReader(context.Background(), key); err == nil {
		reader.Close()
		t.Fatal("unreferenced document file was not collected")
	}
}

func TestDocumentResourceCaptureFailureRollsBackSource(t *testing.T) {
	store := documentResourceStorage(t)
	doc := createTestDocument(t, "")
	id := documentResourceUpload(t, store, doc.ID, "bytes")
	base := readContent(t, doc.ID)
	name := "resource_fail_" + strings.ReplaceAll(id, "-", "")
	dbfx.Exec(t, fmt.Sprintf("CREATE FUNCTION %s() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.issue_id='%s' THEN RAISE EXCEPTION 'resource capture failure'; END IF; RETURN NEW; END $$", name, doc.ID))
	dbfx.Exec(t, fmt.Sprintf("CREATE TRIGGER %s BEFORE INSERT ON document_version_resource FOR EACH ROW EXECUTE FUNCTION %s()", name, name))
	t.Cleanup(func() {
		dbfx.Exec(t, "DROP TRIGGER IF EXISTS "+name+" ON document_version_resource")
		dbfx.Exec(t, "DROP FUNCTION IF EXISTS "+name+"()")
	})
	input := contentInput(base, "[resource](/api/attachments/"+id+"/download)")
	commitContent(t, doc.ID, input, 500)
	if got := readContent(t, doc.ID); got.Body != base.Body || got.Version != base.Version {
		t.Fatal("resource failure committed source or version")
	}
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM document_operation WHERE issue_id=$1 AND mutation_id=$2", doc.ID, input.MutationID).Scan(&count)
	if count != 0 {
		t.Fatal("resource failure recorded successful receipt")
	}
}
