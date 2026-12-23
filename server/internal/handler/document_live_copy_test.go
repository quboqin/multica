package handler

import (
	"os"
	"testing"

	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

func TestDocumentLiveCopyIntegrity(t *testing.T) {
	store := documentResourceStorage(t)
	task := createTestIssue(t, "Source", "todo", "none")
	doc := createTestDocument(t, "")
	viewer := newWorkspaceMember(t, "live-copy-reader")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	put := func(id, data string) string {
		t.Helper()
		loc, err := store.Upload(t.Context(), "live/"+id, []byte(data), "application/octet-stream", "同名.bin")
		if err != nil {
			t.Fatal(err)
		}
		return loc
	}
	attach := func(owner, uploader, data string) string {
		t.Helper()
		id := unlinkedIssueAttachment(t, owner)
		dbfx.Exec(t, "UPDATE attachment SET url=$2,filename='同名.bin',content_type='application/octet-stream',size_bytes=$3,uploader_id=$4 WHERE id=$1", id, put(id, data), len(data), uploader)
		return id
	}
	body := func(id string) string { return "[file](/api/attachments/" + id + "/download)" }
	old := attach(task, testUserID, "before")
	current := attach(task, testUserID, "latest")
	v2 := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body(old)), 200)
	v3 := commitContent(t, doc.ID, contentInput(v2, body(current)), 200)
	input := func(id string) documentCopyInput {
		return documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: v3.Version, Title: "Private copy", Body: body(id)}
	}
	checkFile := func(id string, version int64, want string) {
		t.Helper()
		var key, hash string
		dbfx.QueryRow(t, "SELECT storage_key,content_sha256 FROM document_version_resource WHERE workspace_id=$1 AND issue_id=$2 AND version=$3", testWorkspaceID, id, version).Scan(&key, &hash)
		b, err := os.ReadFile(store.GetFilePath(key))
		if err != nil || string(b) != want || hash != documentcontent.Hash(want) {
			t.Fatal("wrong file or digest")
		}
	}
	// Access to the original task is independent of access to document history.
	unused := attach(task, testUserID, "unused")
	upload := attach("", viewer, "upload")
	for id, data := range map[string]string{old: "before", unused: "unused", upload: "upload"} {
		clone := copyDocument(t, viewer, doc.ID, input(id), 201)
		checkFile(clone.ID, 1, data)
	}
	// A digest in the workspace does not grant access to another document.
	private := createTestDocument(t, "")
	shareDocument(t, private.ID, "private", "view", nil, nil, 1, 200)
	other := attach(private.ID, testUserID, "secret")
	commitContent(t, private.ID, contentInput(readContent(t, private.ID), body(other)), 200)
	copyDocument(t, viewer, doc.ID, input(other), 404)

	in := input(current)
	put(current, "before")
	copyDocument(t, viewer, doc.ID, in, 422)
	original := put(current, "latest")
	dbfx.Exec(t, "UPDATE attachment SET url=$2 WHERE id=$1", current, put("replacement", "latest"))
	copyDocument(t, viewer, doc.ID, in, 422)
	dbfx.Exec(t, "UPDATE attachment SET url=$2 WHERE id=$1", current, original)
	var receipts int
	dbfx.QueryRow(t, "SELECT count(*) FROM document_operation WHERE issue_id=$1 AND mutation_id=$2", doc.ID, in.MutationID).Scan(&receipts)
	if receipts != 0 {
		t.Fatal("receipt on failed copy")
	}
	clone := copyDocument(t, viewer, doc.ID, in, 201)
	checkFile(clone.ID, 1, "latest")
	if copyDocument(t, viewer, doc.ID, in, 201).ID != clone.ID {
		t.Fatal("duplicate copy")
	}
	checkFile(doc.ID, v2.Version, "before")
	checkFile(doc.ID, v3.Version, "latest")
	if after := readContent(t, doc.ID); after.Body != v3.Body || after.Version != v3.Version || after.DocumentRevision != v3.DocumentRevision {
		t.Fatal("copy changed source")
	}
}
