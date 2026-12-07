package handler

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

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
