package handler

import (
	"context"
	"fmt"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

func TestDocumentResourceBackfillReadsSharedBytesOnce(t *testing.T) {
	store := documentResourceStorage(t)
	owner := createTestIssue(t, "Legacy resource owner", "todo", "none")
	id := documentResourceUpload(t, store, owner, strings.Repeat("x", 1024*1024))
	doc := createTestDocument(t, "")
	current := readContent(t, doc.ID)
	for index := range 12 {
		body := fmt.Sprintf("Revision %d [file](/api/attachments/%s/download)", index, id)
		current = commitContent(t, doc.ID, contentInput(current, body), 200)
	}
	dbfx.Exec(t, "DELETE FROM document_version_resource WHERE issue_id=$1", doc.ID)
	counting := &documentExportCountingStorage{Storage: store, reads: map[string]int{}}
	testHandler.Storage, testHandler.IssueService.DocumentStorage = counting, counting
	started := time.Now()
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+owner, nil), "id", owner)).Want(204)
	t.Logf("12 legacy versions / 1 MiB immutable resource backfilled in %s", time.Since(started))
	if got := counting.reads["document-resource/"+id]; got != 1 {
		t.Fatalf("backfill opened the same immutable resource %d times; want one validation per deletion transaction", got)
	}
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM document_version_resource WHERE issue_id=$1 AND attachment_id=$2", doc.ID, id).Scan(&count)
	if count != 12 {
		t.Fatalf("indexed %d versions, want all 12", count)
	}
	exportSnapshot(t, testUserID, doc.ID, current.Version, current.SourceHash, 200)
}

func TestDocumentResourceFileCardSnapshotAndCopy(t *testing.T) {
	store := documentResourceStorage(t)
	owner := createTestIssue(t, "File card owner", "todo", "none")
	id := documentResourceUpload(t, store, owner, "file card attachment bytes")
	doc := createTestDocument(t, "")
	body := `<div data-type="fileCard" data-href="/api/attachments/` + id + `/download" data-filename="notes.txt"></div>`
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+owner, nil), "id", owner)).Want(204)
	snapshot := exportSnapshot(t, testUserID, doc.ID, saved.Version, saved.SourceHash, 200)
	if len(snapshot.Resources) != 1 || len(snapshot.MissingResources) != 0 {
		t.Fatal("file card lost its fixed resource after owner deletion")
	}
	copy := copyDocument(t, testUserID, doc.ID, documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: saved.Version, Title: "File card copy", Body: body}, 201)
	if copy.Description == nil {
		t.Fatal("copy has no body")
	}
	ids, err := documentcontent.DocumentResourceIDs(*copy.Description)
	if err != nil || len(ids) != 1 || ids[0] == id || strings.Contains(*copy.Description, id) {
		t.Fatalf("file card not independently cloned: %v %v", ids, err)
	}
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+doc.ID, nil), "id", doc.ID)).Want(204)
	testutil.Call(t, testHandler.DownloadAttachment, withURLParam(newRequest("GET", "/api/attachments/"+ids[0]+"/download", nil), "id", ids[0])).Want(200)
}

func TestDocumentResourceConcurrentReferenceDeletion(t *testing.T) {
	for _, deleted := range []int{2, 3} {
		t.Run(fmt.Sprintf("delete-%d", deleted), func(t *testing.T) {
			store := documentResourceStorage(t)
			owner := createTestIssue(t, "Shared resource owner", "todo", "none")
			id := documentResourceUpload(t, store, owner, "shared immutable bytes")
			documents := []string{}
			for range 3 {
				doc := createTestDocument(t, "")
				commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "[file](/api/attachments/"+id+"/download)"), 200)
				documents = append(documents, doc.ID)
			}
			testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+owner, nil), "id", owner)).Want(204)
			start := make(chan struct{})
			responses := make([]*httptest.ResponseRecorder, deleted)
			for index := range responses {
				responses[index] = httptest.NewRecorder()
			}
			var group sync.WaitGroup
			for index := range deleted {
				request := withURLParam(newRequest("DELETE", "/api/issues/"+documents[index], nil), "id", documents[index])
				group.Add(1)
				go func() {
					defer group.Done()
					<-start
					testHandler.DeleteIssue(responses[index], request)
				}()
			}
			close(start)
			group.Wait()
			for _, response := range responses {
				if response.Code != 204 {
					t.Fatalf("concurrent delete: status %d: %s", response.Code, response.Body.String())
				}
			}
			if deleted == len(documents) {
				if reader, err := store.GetReader(t.Context(), "document-resource/"+id); err == nil {
					reader.Close()
					t.Fatal("concurrent final reference deletion leaked bytes")
				}
				return
			}
			reader, err := store.GetReader(t.Context(), "document-resource/"+id)
			if err != nil {
				t.Fatal("remaining document lost bytes", err)
			}
			reader.Close()
			current := readContent(t, documents[2])
			exportSnapshot(t, testUserID, documents[2], current.Version, current.SourceHash, 200)
			testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+documents[2], nil), "id", documents[2])).Want(204)
			if reader, err := store.GetReader(t.Context(), "document-resource/"+id); err == nil {
				reader.Close()
				t.Fatal("last document deletion leaked shared bytes")
			}
		})
	}
}

func TestDocumentResourceBackfillCacheStillValidatesLaterScene(t *testing.T) {
	store := documentResourceStorage(t)
	owner := createTestIssue(t, "Legacy scene owner", "todo", "none")
	bytes := documentResourcePNG(t)
	id := documentResourceUpload(t, store, owner, bytes)
	doc := createTestDocument(t, "")
	current := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "[file](/api/attachments/"+id+"/download)"), 200)
	scene := uuidToString(dbid.NewV7())
	body := documentcontent.Header + "\n\n<!-- multica:block " + scene + " -->\n" + documentcontent.Fence("multica-diagram",
		`{"schemaVersion":1,"id":"`+scene+`","kind":"excalidraw","elements":[{"id":"image","type":"image","x":0,"y":0,"width":100,"height":100,"fileId":"file"}],"appState":{},"files":{"file":{"attachmentId":"`+id+`"}}}`)
	commitContent(t, doc.ID, contentInput(current, body), 200)
	dbfx.Exec(t, "DELETE FROM document_version_resource WHERE issue_id=$1", doc.ID)
	if _, err := store.Upload(t.Context(), "document-resource/"+id, []byte(strings.Repeat("x", len(bytes))), "image/png", "sample.png"); err != nil {
		t.Fatal(err)
	}
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+owner, nil), "id", owner)).Want(500)
	var references, owners int
	dbfx.QueryRow(t, "SELECT count(*) FROM document_version_resource WHERE issue_id=$1", doc.ID).Scan(&references)
	dbfx.QueryRow(t, "SELECT count(*) FROM issue WHERE id=$1", owner).Scan(&owners)
	if references != 0 || owners != 1 {
		t.Fatalf("invalid later scene did not roll back deletion: references=%d owners=%d", references, owners)
	}
}

func TestDocumentResourceLegacySourceContextDeletion(t *testing.T) {
	store := documentResourceStorage(t)
	owner := createTestIssue(t, "Source context owner", "todo", "none")
	comment := dbfx.Comment(t, owner, "captured")
	sourceID := dbfx.Insert(t, "issue_source_context", testutil.Cols{
		"id": uuidToString(dbid.NewV7()), "workspace_id": testWorkspaceID, "issue_id": owner,
		"source_issue_id": owner, "anchor_comment_id": comment, "captured_by_user_id": testUserID,
		"snapshot_version": 1, "snapshot": "{}", "capture_digest": "fixture", "state": "attached", "attached_at": time.Now(),
	})
	id := documentResourceUpload(t, store, owner, "source context bytes")
	dbfx.Exec(t, "UPDATE attachment SET issue_id=NULL,source_context_id=$2 WHERE id=$1", id, sourceID)
	doc := createTestDocument(t, "")
	body := "[resource](/api/attachments/" + id + "/download)"
	before := readContent(t, doc.ID)
	dbfx.Exec(t, "UPDATE issue_source_context SET state='abandoned',issue_id=NULL,attached_at=NULL WHERE id=$1", sourceID)
	commitContent(t, doc.ID, contentInput(before, body), 404)
	dbfx.Exec(t, "UPDATE issue_source_context SET state='attached',issue_id=$2,attached_at=now() WHERE id=$1", sourceID, owner)
	saved := commitContent(t, doc.ID, contentInput(before, body), 200)
	dbfx.Exec(t, "DELETE FROM document_version_resource WHERE issue_id=$1", doc.ID)
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+owner, nil), "id", owner)).Want(204)
	snapshot := exportSnapshot(t, testUserID, doc.ID, saved.Version, saved.SourceHash, 200)
	if len(snapshot.Resources) != 1 || len(snapshot.MissingResources) != 0 {
		t.Fatal("source context deletion lost legacy resource")
	}
	testutil.Call(t, testHandler.DownloadAttachment, withURLParam(newRequest("GET", "/api/attachments/"+id+"/download", nil), "id", id)).Want(200)
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+doc.ID, nil), "id", doc.ID)).Want(204)
	if reader, err := store.GetReader(t.Context(), "document-resource/"+id); err == nil {
		reader.Close()
		t.Fatal("last reference retained object")
	}
}

func TestDocumentResourceSurvivesSourceIssueDeletion(t *testing.T) {
	store := documentResourceStorage(t)
	owner := createTestIssue(t, "Source file owner", "todo", "none")
	id := documentResourceUpload(t, store, owner, "retained bytes")
	doc := createTestDocument(t, "")
	body := "[resource](/api/attachments/" + id + "/download)"
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+owner, nil), "id", owner)).Want(204)
	snapshot := exportSnapshot(t, testUserID, doc.ID, saved.Version, saved.SourceHash, 200)
	if len(snapshot.Resources) != 1 || len(snapshot.MissingResources) != 0 {
		t.Fatal("source issue deletion lost retained version resource")
	}
	request := withURLParam(newRequest("GET", "/api/attachments/"+id+"/download", nil), "id", id)
	testutil.Call(t, testHandler.DownloadAttachment, request).Want(200)
	commitContent(t, doc.ID, contentInput(saved, "removed from current"), 200)
	var revision int64
	dbfx.QueryRow(t, "SELECT revision FROM issue WHERE id=$1", doc.ID).Scan(&revision)
	testutil.Call(t, testHandler.RestoreDocumentVersion, withURLParams(newRequest("POST", "/restore", map[string]any{"expected_revision": revision}), "id", doc.ID, "version", fmt.Sprint(saved.Version))).Want(200)
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+doc.ID, nil), "id", doc.ID)).Want(204)
	if reader, err := store.GetReader(context.Background(), "document-resource/"+id); err == nil {
		reader.Close()
		t.Fatal("last document deletion did not collect retained object")
	}
}

func TestDocumentResourceLegacyCommentDeletionAndAccess(t *testing.T) {
	store := documentResourceStorage(t)
	owner := createTestIssue(t, "Legacy source", "todo", "none")
	comment := dbfx.Comment(t, owner, "file owner")
	id := documentResourceUpload(t, store, owner, "legacy bytes")
	dbfx.Exec(t, "UPDATE attachment SET comment_id=$2 WHERE id=$1", id, comment)
	doc := createTestDocument(t, "")
	body := "[resource](/api/attachments/" + id + "/download)"
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	dbfx.Exec(t, "DELETE FROM document_version_resource WHERE issue_id=$1", doc.ID)
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM document_version_resource WHERE issue_id=$1", doc.ID).Scan(&count)
	if count != 0 {
		t.Fatal("fixture was already backfilled")
	}
	testutil.Call(t, testHandler.DeleteComment, withURLParam(newRequest("DELETE", "/api/comments/"+comment, nil), "commentId", comment)).Want(204)
	viewer := newWorkspaceMember(t, "retained-viewer")
	outsider := newWorkspaceMember(t, "retained-outsider")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	request := func(user string) {
		testutil.Call(t, testHandler.DownloadAttachment, withURLParam(newRequestAs(user, "GET", "/api/attachments/"+id+"/download", nil), "id", id)).Want(200)
	}
	request(viewer)
	testutil.Call(t, testHandler.DownloadAttachment, withURLParam(newRequestAs(outsider, "GET", "/api/attachments/"+id+"/download", nil), "id", id)).Want(404)
	snapshot := exportSnapshot(t, viewer, doc.ID, saved.Version, saved.SourceHash, 200)
	if len(snapshot.Resources) != 1 || len(snapshot.MissingResources) != 0 {
		t.Fatal("legacy comment resource lost")
	}
	copy := copyDocument(t, viewer, doc.ID, documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: saved.Version, Title: "Retained copy", Body: body, DocumentFormat: 0}, 201)
	if copy.ID == "" {
		t.Fatal("copy missing")
	}
	commitContent(t, doc.ID, contentInput(saved, "resource removed"), 200)
	testutil.Call(t, testHandler.DownloadAttachment, withURLParam(newRequestAs(viewer, "GET", "/api/attachments/"+id+"/download", nil), "id", id)).Want(404)
	request(testUserID)
	shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
	testutil.Call(t, testHandler.DownloadAttachment, withURLParam(newRequestAs(viewer, "GET", "/api/attachments/"+id+"/download", nil), "id", id)).Want(404)
	unrelated := createTestDocument(t, "")
	commitContent(t, unrelated.ID, contentInput(readContent(t, unrelated.ID), body), 404)
}

func TestDocumentResourceLiveSourcePermissionStillRequired(t *testing.T) {
	store := documentResourceStorage(t)
	owner := createTestDocument(t, "")
	id := documentResourceUpload(t, store, owner.ID, "private source")
	doc := createTestDocument(t, "")
	body := "[resource](/api/attachments/" + id + "/download)"
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	viewer := newWorkspaceMember(t, "source-revoked-viewer")
	shareDocument(t, owner.ID, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	exportSnapshot(t, viewer, doc.ID, saved.Version, documentcontent.Hash(body), 200)
	shareDocument(t, owner.ID, "private", "view", nil, nil, 2, 200)
	exportSnapshot(t, viewer, doc.ID, saved.Version, saved.SourceHash, 404)
}

func TestDocumentResourceRetainedWhiteboardCommit(t *testing.T) {
	store := documentResourceStorage(t)
	owner := createTestIssue(t, "Image upload", "todo", "none")
	id := documentResourceUpload(t, store, owner, documentResourcePNG(t))
	doc := createTestDocument(t, "")
	scene := uuidToString(dbid.NewV7())
	body := documentcontent.Header + "\n\n<!-- multica:block " + scene + " -->\n" + documentcontent.Fence("multica-diagram",
		`{"schemaVersion":1,"id":"`+scene+`","kind":"excalidraw","elements":[{"id":"image","type":"image","x":0,"y":0,"width":100,"height":100,"fileId":"file"}],"appState":{},"files":{"file":{"attachmentId":"`+id+`"}}}`)
	original := contentInput(readContent(t, doc.ID), body)
	saved := commitContent(t, doc.ID, original, 200)
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+owner, nil), "id", owner)).Want(204)

	unrelated := createTestDocument(t, "")
	commitContent(t, unrelated.ID, contentInput(readContent(t, unrelated.ID), body), 404)
	move := contentInput(saved, strings.Replace(body, `"x":0`, `"x":80`, 1))
	move.AttachmentIDs = []string{id}
	viewer := newWorkspaceMember(t, "retained-board-viewer")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	path := "/api/documents/" + doc.ID + "/content/commit"
	testutil.Call(t, testHandler.CommitDocumentContent, withURLParam(newRequestAs(viewer, "POST", path, move), "id", doc.ID)).Want(403)
	shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
	testutil.Call(t, testHandler.CommitDocumentContent, withURLParam(newRequestAs(viewer, "POST", path, move), "id", doc.ID)).Want(404)
	moved := commitContent(t, doc.ID, move, 200)
	if moved.Body != move.Body || moved.Version != saved.Version+1 || moved.DocumentRevision != saved.DocumentRevision+1 {
		t.Fatal("moving a retained image did not persist the expected version")
	}
	if replay := commitContent(t, doc.ID, original, 200); replay.Version != saved.Version || replay.Body != saved.Body {
		t.Fatal("replaying the original receipt changed the saved result")
	}
	stale := contentInput(saved, body)
	stale.RequireCurrentVersion = true
	commitContent(t, doc.ID, stale, 409)
	current := readContent(t, doc.ID)
	if current.Body != moved.Body || current.Version != moved.Version || current.DocumentRevision != moved.DocumentRevision {
		t.Fatal("receipt replay or stale write changed the moved image")
	}
}
