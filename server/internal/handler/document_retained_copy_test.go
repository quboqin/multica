package handler

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

func TestDocumentRetainedCopyAndRestore(t *testing.T) {
	store := documentResourceStorage(t)
	source := createTestIssue(t, "File source", "todo", "none")
	doc := createTestDocument(t, "")
	reader := newWorkspaceMember(t, "reader")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": reader, "role": "view"}}, 1, 200)
	ids := []string{unlinkedIssueAttachment(t, source), unlinkedIssueAttachment(t, source), unlinkedIssueAttachment(t, source)}
	// Resources are cloned in ID order. Fail after a valid file has been staged.
	slices.Sort(ids)
	common, old, current := ids[0], ids[1], ids[2]
	put := func(t *testing.T, id, data string) string {
		t.Helper()
		loc, err := store.Upload(t.Context(), "retained/"+id, []byte(data), "application/octet-stream", "同名.bin")
		if err != nil {
			t.Fatal(err)
		}
		return loc
	}
	for id, data := range map[string]string{common: "common", old: "before", current: "latest"} {
		dbfx.Exec(t, "UPDATE attachment SET url=$2,filename='同名.bin',content_type='application/octet-stream',size_bytes=$3 WHERE id=$1", id, put(t, id, data), len(data))
	}
	body := func(id string) string {
		return "[shared](/api/attachments/" + common + "/download)\n\n[file](/api/attachments/" + id + "/download)"
	}
	v2 := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body(old)), 200)
	v3 := commitContent(t, doc.ID, contentInput(v2, body(current)), 200)
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/delete", nil), "id", source)).Want(204)
	var live int
	dbfx.QueryRow(t, "SELECT count(*) FROM attachment WHERE workspace_id=$1 AND id IN ($2,$3,$4)", testWorkspaceID, common, old, current).Scan(&live)
	if live != 0 {
		t.Fatal("source attachments still live")
	}
	input := func(version documentContentResponse) documentCopyInput {
		return documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: version.Version, Title: "private copy", Body: version.Body}
	}
	copyAsReader := func(t *testing.T, in documentCopyInput) *testutil.Response {
		t.Helper()
		return testutil.Call(t, testHandler.CopyDocument, withURLParam(newRequestAs(reader, "POST", "/copy", in), "id", doc.ID))
	}
	checkBytes := func(t *testing.T, id string, version int64, expected string) {
		t.Helper()
		var key string
		dbfx.QueryRow(t, "SELECT storage_key FROM document_version_resource WHERE workspace_id=$1 AND issue_id=$2 AND version=$3 AND content_sha256=$4", testWorkspaceID, id, version, documentcontent.Hash(expected)).Scan(&key)
		got, err := os.ReadFile(store.GetFilePath(key))
		if err != nil || string(got) != expected {
			t.Fatal("stored bytes differ from the version")
		}
	}
	t.Run("viewer cannot copy a historical file", func(t *testing.T) {
		in := input(v2)
		copyAsReader(t, in).Want(404)
		in.SourceVersion = v3.Version
		copyAsReader(t, in).Want(404)
	})
	t.Run("copy", func(t *testing.T) {
		in := input(v3)
		for _, data := range []string{"before", "late", "latest!"} {
			put(t, current, data)
			res := copyAsReader(t, in).Want(422)
			if !strings.Contains(res.Text(), "document_resource_unavailable") {
				t.Fatal("expected a resource error")
			}
			var count int
			dbfx.QueryRow(t, "SELECT count(*) FROM document_operation WHERE issue_id=$1 AND mutation_id=$2", doc.ID, in.MutationID).Scan(&count)
			if count != 0 {
				t.Fatal("unexpected receipt")
			}
			dbfx.QueryRow(t, "SELECT count(*) FROM attachment WHERE workspace_id=$1 AND uploader_id=$2 AND issue_id IS NULL", testWorkspaceID, reader).Scan(&count)
			if count != 0 {
				t.Fatal("unbound attachment")
			}
			files, err := filepath.Glob(store.GetFilePath("workspaces/" + testWorkspaceID + "/document-copies/*"))
			if err != nil || len(files) != 0 {
				t.Fatal("abandoned files")
			}
		}
		put(t, current, "latest")
		copyID := copyDocument(t, reader, doc.ID, in, 201).ID
		checkBytes(t, copyID, 1, "latest")
		checkBytes(t, copyID, 1, "common")
		if copyDocument(t, reader, doc.ID, in, 201).ID != copyID {
			t.Fatal("duplicate copy")
		}
		if after := readContent(t, doc.ID); after.Version != v3.Version || after.Body != v3.Body || after.DocumentRevision != v3.DocumentRevision {
			t.Fatal("copy changed source")
		}
	})
	t.Run("new upload in draft", func(t *testing.T) {
		upload := unlinkedIssueAttachment(t, "")
		dbfx.Exec(t, "UPDATE attachment SET uploader_id=$2,url=$3,filename='同名.bin',content_type='application/octet-stream',size_bytes=6 WHERE id=$1", upload, reader, put(t, upload, "unsent"))
		in := input(v3)
		in.Body = body(upload)
		copyID := copyDocument(t, reader, doc.ID, in, 201).ID
		checkBytes(t, copyID, 1, "unsent")
		checkBytes(t, copyID, 1, "common")
	})
	t.Run("restore", func(t *testing.T) {
		var revision int64
		dbfx.QueryRow(t, "SELECT revision FROM issue WHERE id=$1", doc.ID).Scan(&revision)
		restore := func(user string) *testutil.Response {
			return testutil.Call(t, testHandler.RestoreDocumentVersion, withURLParams(newRequestAs(user, "POST", "/restore", map[string]any{"expected_revision": revision}), "id", doc.ID, "version", fmt.Sprint(v2.Version)))
		}
		restore(reader).Want(403)
		put(t, old, "latest")
		restore(testUserID).Want(422)
		if after := readContent(t, doc.ID); after.Version != v3.Version || after.DocumentRevision != v3.DocumentRevision || after.Body != v3.Body {
			t.Fatal("failed restore changed source")
		}
		put(t, old, "before")
		restore(testUserID).Want(200)
		if after := readContent(t, doc.ID); after.Version != v3.Version+1 || after.Body != v2.Body || after.DocumentRevision != v3.DocumentRevision+1 {
			t.Fatal("restore did not recover source")
		}
		checkBytes(t, doc.ID, v3.Version+1, "before")
		checkBytes(t, doc.ID, v3.Version, "latest")
		checkBytes(t, doc.ID, v2.Version, "before")
		copyAsReader(t, input(v3)).Want(404)
		shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
		copyAsReader(t, input(v2)).Want(404)
	})
}
