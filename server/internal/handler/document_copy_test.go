package handler

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"sync"
	"testing"

	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/storage"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

func copyDocument(t *testing.T, user, id string, input documentCopyInput, status int) IssueResponse {
	t.Helper()
	response := testutil.Call(t, testHandler.CopyDocument, withURLParam(newRequestAs(user, "POST", "/api/documents/"+id+"/copies", input), "id", id)).Want(status)
	var result IssueResponse
	if status == 201 {
		response.JSON(&result)
	}
	return result
}

func TestDocumentCopyPrivateResourcesAndReplay(t *testing.T) {
	t.Setenv("LOCAL_UPLOAD_DIR", t.TempDir())
	store := storage.NewLocalStorageFromEnv()
	previous := testHandler.Storage
	testHandler.Storage = store
	t.Cleanup(func() { testHandler.Storage = previous })
	doc := createTestDocument(t, "")
	reader := newWorkspaceMember(t, "copy-reader")
	attachmentID := unlinkedIssueAttachment(t, doc.ID)
	original := "original image bytes"
	url, err := store.UploadStream(context.Background(), "source-image", strings.NewReader(original), int64(len(original)), "image/png", "sample.png")
	if err != nil {
		t.Fatal(err)
	}
	dbfx.Exec(t, "UPDATE attachment SET url=$2,filename='sample.png',content_type='image/png',size_bytes=$3 WHERE id=$1", attachmentID, url, len(original))
	block := uuidToString(dbid.NewV7())
	scene := uuidToString(dbid.NewV7())
	body := documentcontent.Header + "\n\n<!-- multica:block " + block + " -->\n![sample](/api/attachments/" + attachmentID + "/download)\n\n<!-- multica:block " + scene + " -->\n" +
		documentcontent.Fence("multica-diagram", `{"schemaVersion":1,"id":"`+scene+`","kind":"excalidraw","elements":[{"id":"image","type":"image","x":0,"y":0,"width":100,"height":100,"fileId":"file"}],"appState":{},"files":{"file":{"attachmentId":"`+attachmentID+`"}},"future":900719925474099312345}`)
	nested, _ := json.Marshal(body)
	columnsID, columnID := uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7())
	body = documentcontent.Header + "\n\n<!-- multica:block " + columnsID + " -->\n" + documentcontent.Fence("multica-columns", `{"schemaVersion":1,"id":"`+columnsID+`","columns":[{"id":"`+columnID+`","body":`+string(nested)+`}]}`)
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": reader, "role": "view"}}, 1, 200)
	input := documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: saved.Version, Title: "My private copy", Body: body, DocumentFormat: 1}
	copy := copyDocument(t, reader, doc.ID, input, 201)
	if copy.ID == doc.ID || copy.Kind != "doc" || copy.Status != "draft" || copy.Description == nil {
		t.Fatalf("invalid copy: %#v", copy)
	}
	copiedIDs, err := documentcontent.DocumentResourceIDs(*copy.Description)
	if err != nil || len(copiedIDs) != 1 || copiedIDs[0] == attachmentID {
		t.Fatalf("resources not cloned: %v %v", copiedIDs, err)
	}
	if !strings.Contains(*copy.Description, "900719925474099312345") {
		t.Fatal("unknown source bytes lost")
	}
	clone, err := testHandler.Queries.GetAttachment(context.Background(), db.GetAttachmentParams{WorkspaceID: parseUUID(testWorkspaceID), ID: parseUUID(copiedIDs[0])})
	if err != nil {
		t.Fatal(err)
	}
	if uuidToString(clone.IssueID) != copy.ID || clone.Url == url {
		t.Fatal("copy shares original resource")
	}
	store.Delete(context.Background(), store.KeyFromURL(url))
	data, err := store.GetReader(context.Background(), store.KeyFromURL(clone.Url))
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(data)
	data.Close()
	if string(got) != original {
		t.Fatal("independent copy bytes changed")
	}
	var owner, scope string
	dbfx.QueryRow(t, "SELECT owner_id::text,scope FROM document_access WHERE issue_id=$1", copy.ID).Scan(&owner, &scope)
	if owner != reader || scope != "private" {
		t.Fatalf("copy audience %s/%s", owner, scope)
	}
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM document_collaborator WHERE issue_id=$1", copy.ID).Scan(&count)
	if count != 0 {
		t.Fatal("copied sharing")
	}
	if replay := copyDocument(t, reader, doc.ID, input, 201); replay.ID != copy.ID {
		t.Fatal("replay created another copy")
	}
	changed := input
	changed.Body += "\nchanged"
	copyDocument(t, reader, doc.ID, changed, 409)
	testutil.Call(t, testHandler.GetDocumentContent, withURLParam(newRequest("GET", "/api/documents/"+copy.ID+"/content", nil), "id", copy.ID)).Want(404)
	shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
	copyDocument(t, reader, doc.ID, input, 404)
}

func TestDocumentCopyConcurrentReceiptAndRollback(t *testing.T) {
	doc := createTestDocument(t, "")
	base := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "Original"), 200)
	input := documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: base.Version, Title: "Retained draft", Body: "Local draft", DocumentFormat: 0}
	var results [2]IssueResponse
	var group sync.WaitGroup
	for i := range results {
		group.Add(1)
		go func(i int) { defer group.Done(); results[i] = copyDocument(t, testUserID, doc.ID, input, 201) }(i)
	}
	group.Wait()
	if results[0].ID == "" || results[0].ID != results[1].ID {
		t.Fatal("concurrent mutation produced multiple copies")
	}
	if readContent(t, doc.ID).Body != "Original" {
		t.Fatal("copy changed source")
	}
	input.MutationID = uuidToString(dbid.NewV7())
	input.SourceVersion = base.Version + 100
	copyDocument(t, testUserID, doc.ID, input, 404)
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM document_operation WHERE issue_id=$1 AND mutation_id=$2", doc.ID, input.MutationID).Scan(&count)
	if count != 0 {
		t.Fatal("failed copy retained receipt")
	}
}

type documentCopyRevokingStorage struct {
	*storage.LocalStorage
	afterUpload func()
}

func (s *documentCopyRevokingStorage) UploadStream(ctx context.Context, key string, reader io.Reader, size int64, mime, filename string) (string, error) {
	url, err := s.LocalStorage.UploadStream(ctx, key, reader, size, mime, filename)
	if err == nil {
		s.afterUpload()
	}
	return url, err
}

func TestDocumentCopyRechecksPermissionAndCleansUnboundUploads(t *testing.T) {
	t.Setenv("LOCAL_UPLOAD_DIR", t.TempDir())
	store := storage.NewLocalStorageFromEnv()
	doc := createTestDocument(t, "")
	reader := newWorkspaceMember(t, "copy-revoked-reader")
	attachmentID := unlinkedIssueAttachment(t, doc.ID)
	url, err := store.UploadStream(context.Background(), "revoke-source", strings.NewReader("file"), 4, "text/plain", "source.txt")
	if err != nil {
		t.Fatal(err)
	}
	dbfx.Exec(t, "UPDATE attachment SET url=$2,size_bytes=4 WHERE id=$1", attachmentID, url)
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "!file[source](/api/attachments/"+attachmentID+"/download)"), 200)
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": reader, "role": "view"}}, 1, 200)
	previous := testHandler.Storage
	testHandler.Storage = &documentCopyRevokingStorage{store, func() { shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200) }}
	t.Cleanup(func() { testHandler.Storage = previous })
	input := documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: saved.Version, Title: "Revoked copy", Body: saved.Body, DocumentFormat: 0}
	copyDocument(t, reader, doc.ID, input, 404)
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM attachment WHERE workspace_id=$1 AND uploader_id=$2", testWorkspaceID, reader).Scan(&count)
	if count != 0 {
		t.Fatal("failed copy retained unbound uploads")
	}
	dbfx.QueryRow(t, "SELECT count(*) FROM document_operation WHERE issue_id=$1 AND mutation_id=$2", doc.ID, input.MutationID).Scan(&count)
	if count != 0 {
		t.Fatal("revoked copy retained a receipt")
	}
}
