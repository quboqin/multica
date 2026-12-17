package handler

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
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

func TestDocumentResourceRetainedDownloadIntegrity(t *testing.T) {
	store := documentResourceStorage(t)
	source := createTestIssue(t, "File source", "todo", "none")
	id := documentResourceUpload(t, store, source, "original")
	officeID := documentResourceUpload(t, store, source, "document")
	dbfx.Exec(t, "UPDATE attachment SET filename='sample.txt',content_type='text/plain' WHERE id=$1", id)
	dbfx.Exec(t, "UPDATE attachment SET filename='sample.docx',content_type='application/octet-stream' WHERE id=$1", officeID)
	doc := createTestDocument(t, "")
	reader := newWorkspaceMember(t, "reader")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": reader, "role": "view"}}, 1, 200)
	commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "[resource](/api/attachments/"+id+"/download)\n\n[document](/api/attachments/"+officeID+"/download)"), 200)
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+source, nil), "id", source)).Want(204)

	replace := func(t *testing.T, id, data string) {
		t.Helper()
		if _, err := store.Upload(t.Context(), "document-resource/"+id, []byte(data), "application/octet-stream", ""); err != nil {
			t.Fatal(err)
		}
	}
	download := func(t *testing.T, user, span string) *testutil.Response {
		t.Helper()
		req := withURLParam(newRequestAs(user, "GET", "/file", nil), "id", id)
		if span != "" {
			req.Header.Set("Range", span)
		}
		return testutil.Call(t, testHandler.DownloadAttachment, req)
	}
	// A restored object can have the right length and even the right prefix.
	replace(t, id, "origXXXX")
	for _, tc := range []struct{ name, user, span string }{
		{"full", testUserID, ""},
		{"range", reader, "bytes=0-3"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			res := download(t, tc.user, tc.span).Want(422)
			if !strings.Contains(res.Text(), "document_resource_unavailable") || res.Header().Get("Content-Disposition") != "" || res.Header().Get("Content-Range") != "" {
				t.Fatal("expected a resource error before any download headers")
			}
		})
	}
	t.Run("text", func(t *testing.T) {
		req, _ := newPreviewRequest(t, id, testWorkspaceID)
		testutil.Call(t, testHandler.GetAttachmentContent, req).Want(422)
	})
	t.Run("office", func(t *testing.T) {
		replace(t, officeID, "swapped!")
		converter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			t.Error("mismatched bytes reached the converter")
			w.WriteHeader(400)
		}))
		defer converter.Close()
		previous := testHandler.cfg.OfficePreviewURL
		testHandler.cfg.OfficePreviewURL = converter.URL
		defer func() { testHandler.cfg.OfficePreviewURL = previous }()
		req, _ := newPreviewRequest(t, officeID, testWorkspaceID)
		testutil.Call(t, testHandler.GetAttachmentOfficePreview, req).Want(422)
	})
	replace(t, id, "original")
	req, _ := newPreviewRequest(t, id, testWorkspaceID)
	if testutil.Call(t, testHandler.GetAttachmentContent, req).Want(200).Text() != "original" {
		t.Fatal("restored text was not previewed correctly")
	}
	if download(t, reader, "bytes=1-3").Want(206).Text() != "rig" || download(t, testUserID, "").Want(200).Text() != "original" {
		t.Fatal("restored file was not served correctly")
	}
}
