package handler

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/storage"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

type documentResourceProbe struct {
	storage.Storage
	beforeRead func(context.Context, string) error
}

type documentGCStore struct {
	*storage.LocalStorage
	failKey string
}

func (s *documentGCStore) DeleteObject(ctx context.Context, key string) error {
	if key == s.failKey {
		return errors.New("injected storage outage")
	}
	return s.LocalStorage.DeleteObject(ctx, key)
}

func (s *documentResourceProbe) GetReader(ctx context.Context, key string) (io.ReadCloser, error) {
	if s.beforeRead != nil {
		if err := s.beforeRead(ctx, key); err != nil {
			return nil, err
		}
	}
	return s.Storage.GetReader(ctx, key)
}

func TestDocumentResourceLargeLegacyBackfill(t *testing.T) {
	store := documentResourceStorage(t)
	owner := createTestIssue(t, "Legacy resource inventory", "todo", "none")
	const documents, versions, assets = 20, 50, 8
	data := make([]byte, 1<<20)
	ids := make([]string, assets)
	body := ""
	for index := range ids {
		data[0] = byte(index)
		ids[index] = documentResourceUpload(t, store, owner, string(data))
		body += fmt.Sprintf("[file %d](/api/attachments/%s/download)\n\n", index, ids[index])
	}
	docIDs := make([]string, documents)
	for index := range docIDs {
		doc := createTestDocument(t, "")
		docIDs[index] = doc.ID
		// Seed pre-resource-index history without exercising the new capture path.
		dbfx.Exec(t, `INSERT INTO document_version(issue_id,workspace_id,version,title,body,actor_type,action)
		 SELECT $1,$2,n,'Legacy history',$3,'system','edit' FROM generate_series(2,$4::integer+1) n`, doc.ID, testWorkspaceID, body, versions)
	}
	counted := &documentExportCountingStorage{Storage: store, reads: map[string]int{}}
	testHandler.Storage, testHandler.IssueService.DocumentStorage = counted, counted
	started := time.Now()
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/issues/"+owner, nil), "id", owner)).Want(204)
	elapsed := time.Since(started)
	var count int
	dbfx.QueryRow(t, `SELECT count(*) FROM document_version_resource WHERE issue_id=ANY($1::uuid[])`, docIDs).Scan(&count)
	if count != documents*versions*assets {
		t.Fatalf("backfilled %d references, want %d", count, documents*versions*assets)
	}
	for _, id := range ids {
		if counted.reads["document-resource/"+id] != 1 {
			t.Fatalf("asset %s opened %d times", id, counted.reads["document-resource/"+id])
		}
	}
	t.Logf("legacy backfill: documents=%d versions=%d references=%d unique_bytes=%d opens=%d elapsed=%s versions_per_second=%.1f", documents, documents*versions, count, assets*len(data), len(counted.reads), elapsed, float64(documents*versions)/elapsed.Seconds())
}

func TestDocumentResourceInitialSnapshotLockMeasurement(t *testing.T) {
	store := documentResourceStorage(t)
	doc := createTestDocument(t, "")
	body := ""
	const assets = 8
	for index := range assets {
		id := documentResourceUpload(t, store, doc.ID, string(make([]byte, 1<<20)))
		body += fmt.Sprintf("[file %d](/api/attachments/%s/download)\n\n", index, id)
	}
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	dbfx.Exec(t, "DELETE FROM document_version_resource WHERE issue_id=$1", doc.ID)
	var firstRead time.Time
	reads := 0
	probe := &documentResourceProbe{Storage: store, beforeRead: func(ctx context.Context, _ string) error {
		reads++
		if reads != 1 {
			return nil
		}
		firstRead = time.Now()
		tx, err := testPool.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		_, err = tx.Exec(ctx, "SELECT id FROM issue WHERE id=$1 FOR UPDATE NOWAIT", doc.ID)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "55P03" {
			return fmt.Errorf("snapshot did not hold the expected document lock during byte validation: %v", err)
		}
		return nil
	}}
	testHandler.Storage = probe
	started := time.Now()
	snapshot := exportSnapshot(t, testUserID, doc.ID, saved.Version, saved.SourceHash, 200)
	finished := time.Now()
	if len(snapshot.Resources) != assets || len(snapshot.MissingResources) != 0 || reads != assets {
		t.Fatalf("snapshot resources=%d missing=%v opens=%d", len(snapshot.Resources), snapshot.MissingResources, reads)
	}
	tx, err := testPool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(t.Context())
	if _, err := tx.Exec(t.Context(), "SELECT id FROM issue WHERE id=$1 FOR UPDATE NOWAIT", doc.ID); err != nil {
		t.Fatal("snapshot leaked document lock", err)
	}
	t.Logf("initial snapshot: resources=%d bytes=%d opens=%d request=%s first_byte_validation_to_response=%s (lock present at first read; released before response)", assets, assets<<20, reads, finished.Sub(started), finished.Sub(firstRead))
}

func TestDocumentResourceNewReferenceDuringOwnerDeletion(t *testing.T) {
	store := documentResourceStorage(t)
	owner := createTestIssue(t, "Concurrent resource owner", "todo", "none")
	id := documentResourceUpload(t, store, owner, "concurrent immutable bytes")
	doc := createTestDocument(t, "")
	base := readContent(t, doc.ID)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	probe := &documentResourceProbe{Storage: store, beforeRead: func(ctx context.Context, key string) error {
		if key == "document-resource/"+id {
			once.Do(func() {
				close(entered)
				select {
				case <-release:
				case <-ctx.Done():
				}
			})
		}
		return ctx.Err()
	}}
	testHandler.Storage, testHandler.IssueService.DocumentStorage = probe, probe
	writeResult, deleteResult := httptest.NewRecorder(), httptest.NewRecorder()
	writeRequest := withURLParam(newRequest("POST", "/commit", contentInput(base, "[file](/api/attachments/"+id+"/download)")).WithContext(ctx), "id", doc.ID)
	deleteRequest := withURLParam(newRequest("DELETE", "/issues/"+owner, nil).WithContext(ctx), "id", owner)
	writeDone, deleteDone := make(chan struct{}), make(chan struct{})
	go func() { defer close(writeDone); testHandler.CommitDocumentContent(writeResult, writeRequest) }()
	select {
	case <-entered:
	case <-writeDone:
		t.Fatalf("commit returned before capture: %d %s", writeResult.Code, writeResult.Body.String())
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	go func() { defer close(deleteDone); testHandler.DeleteIssue(deleteResult, deleteRequest) }()
	// Wait for the deleting transaction to own the source issue. The new
	// reference still holds the attachment SHARE lock and has not committed.
	for {
		tx, err := testPool.Begin(ctx)
		if err != nil {
			close(release)
			<-writeDone
			<-deleteDone
			t.Fatal(err)
		}
		_, err = tx.Exec(ctx, "SELECT id FROM issue WHERE id=$1 FOR SHARE NOWAIT", owner)
		tx.Rollback(ctx)
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "55P03" {
			break
		}
		select {
		case <-deleteDone:
			close(release)
			<-writeDone
			t.Fatalf("delete returned before the pending reference: %d %s", deleteResult.Code, deleteResult.Body.String())
		case <-ctx.Done():
			close(release)
			<-writeDone
			<-deleteDone
			t.Fatal(ctx.Err())
		case <-time.After(10 * time.Millisecond):
		}
	}
	close(release)
	<-writeDone
	<-deleteDone
	if writeResult.Code != 200 || deleteResult.Code != 204 {
		t.Fatalf("commit=%d %s delete=%d %s", writeResult.Code, writeResult.Body.String(), deleteResult.Code, deleteResult.Body.String())
	}
	current := readContent(t, doc.ID)
	snapshot := exportSnapshot(t, testUserID, doc.ID, current.Version, current.SourceHash, 200)
	if len(snapshot.Resources) != 1 || len(snapshot.MissingResources) != 0 {
		t.Fatal("new committed reference lost bytes")
	}
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/issues/"+doc.ID, nil), "id", doc.ID)).Want(204)
	if reader, err := store.GetReader(t.Context(), "document-resource/"+id); err == nil {
		reader.Close()
		t.Fatal("last reference leaked bytes")
	}
}

func TestDocumentResourceAbandonedCleanupRetainsHistory(t *testing.T) {
	store := documentResourceStorage(t)
	owner := createTestIssue(t, "Abandoned resources", "todo", "none")
	comment := dbfx.Comment(t, owner, "captured source")
	sourceID := dbfx.Insert(t, "issue_source_context", testutil.Cols{
		"id": uuidToString(dbid.NewV7()), "workspace_id": testWorkspaceID, "issue_id": owner,
		"source_issue_id": owner, "anchor_comment_id": comment, "captured_by_user_id": testUserID, "snapshot_version": 1,
		"snapshot": "{}", "capture_digest": "fixture", "state": "attached", "attached_at": time.Now(),
	})
	retained := documentResourceUpload(t, store, owner, "history bytes")
	disposable := documentResourceUpload(t, store, owner, "unreferenced bytes")
	dbfx.Exec(t, "UPDATE attachment SET issue_id=NULL,source_context_id=$2 WHERE id=ANY($1::uuid[])", []string{retained, disposable}, sourceID)
	doc := createTestDocument(t, "")
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "[file](/api/attachments/"+retained+"/download)"), 200)
	dbfx.Exec(t, "UPDATE issue_source_context SET state='abandoned',issue_id=NULL,attached_at=NULL WHERE id=$1", sourceID)
	gcStore := &documentGCStore{LocalStorage: store, failKey: "document-resource/" + disposable}
	svc := &service.TaskService{Queries: testHandler.Queries, TxStarter: testPool, SourceContextStorage: gcStore}
	if _, err := svc.CleanupAbandonedSourceContexts(t.Context(), 1000); err != nil {
		t.Fatal(err)
	}
	var pending int
	dbfx.QueryRow(t, "SELECT count(*) FROM issue_source_context WHERE id=$1", sourceID).Scan(&pending)
	if pending != 1 {
		t.Fatal("storage failure lost retryable abandoned context")
	}
	dbfx.QueryRow(t, "SELECT count(*) FROM attachment WHERE source_context_id=$1", sourceID).Scan(&pending)
	if pending != 2 {
		t.Fatal("storage failure lost attachment inventory")
	}
	gcStore.failKey = ""
	if _, err := svc.CleanupAbandonedSourceContexts(t.Context(), 1000); err != nil {
		t.Fatal(err)
	}
	var remaining int
	dbfx.QueryRow(t, "SELECT count(*) FROM issue_source_context WHERE id=$1", sourceID).Scan(&remaining)
	if remaining != 0 {
		t.Fatal("abandoned context was not removed")
	}
	dbfx.QueryRow(t, "SELECT count(*) FROM attachment WHERE source_context_id=$1", sourceID).Scan(&remaining)
	if remaining != 0 {
		t.Fatal("abandoned attachment inventory was not removed")
	}
	if reader, err := store.GetReader(t.Context(), "document-resource/"+disposable); err == nil {
		reader.Close()
		t.Fatal("unreferenced object survived GC")
	}
	snapshot := exportSnapshot(t, testUserID, doc.ID, saved.Version, saved.SourceHash, 200)
	if len(snapshot.Resources) != 1 || len(snapshot.MissingResources) != 0 {
		t.Fatal("GC lost retained history bytes")
	}
	key := "document-resource/" + retained
	dbfx.Exec(t, `INSERT INTO issue_source_context_object_intent(storage_key,workspace_id,source_context_id,attachment_id,object_url)
	 VALUES($1,$2,$3,$4,$5)`, key, testWorkspaceID, sourceID, retained, store.ObjectURL(key))
	dbfx.Exec(t, "UPDATE issue_source_context_object_intent SET created_at=now()-interval '2 hours' WHERE storage_key=$1", key)
	if _, err := svc.CleanupSourceContextObjectIntents(t.Context(), 1000); err != nil {
		t.Fatal(err)
	}
	dbfx.QueryRow(t, "SELECT count(*) FROM issue_source_context_object_intent WHERE storage_key=$1", key).Scan(&pending)
	if pending != 0 {
		t.Fatal("retained resource intent was not settled")
	}
	exportSnapshot(t, testUserID, doc.ID, saved.Version, saved.SourceHash, 200)
	testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/issues/"+doc.ID, nil), "id", doc.ID)).Want(204)
	if reader, err := store.GetReader(t.Context(), "document-resource/"+retained); err == nil {
		reader.Close()
		t.Fatal("final history deletion leaked GC-retained object")
	}
}

func TestDocumentResourceWorkspaceCleanup(t *testing.T) {
	store := documentResourceStorage(t)
	neighbor := createTestDocument(t, "")
	neighborAsset := documentResourceUpload(t, store, neighbor.ID, "neighbor document bytes")
	neighborSaved := commitContent(t, neighbor.ID, contentInput(readContent(t, neighbor.ID), "[file](/api/attachments/"+neighborAsset+"/download)"), 200)
	wsID := dbfx.Insert(t, "workspace", testutil.Cols{"name": "Resource teardown", "slug": "resource-teardown-" + uuidToString(dbid.NewV7())})
	dbfx.Insert(t, "member", testutil.Cols{"workspace_id": wsID, "user_id": testUserID, "role": "owner"})
	docID := dbfx.Issue(t, "Historical resources", testutil.Cols{"workspace_id": wsID, "kind": "doc"})
	id := documentResourceUpload(t, store, "", "workspace history bytes")
	dbfx.Exec(t, "UPDATE attachment SET workspace_id=$2,issue_id=$3 WHERE id=$1", id, wsID, docID)
	read := withURLParam(newRequest("GET", "/content", nil), "id", docID)
	read.Header.Set("X-Workspace-ID", wsID)
	var base documentContentResponse
	testutil.Call(t, testHandler.GetDocumentContent, read).Want(200).JSON(&base)
	write := withURLParam(newRequest("POST", "/commit", contentInput(base, "[file](/api/attachments/"+id+"/download)")), "id", docID)
	write.Header.Set("X-Workspace-ID", wsID)
	testutil.Call(t, testHandler.CommitDocumentContent, write).Want(200)
	// Only the version inventory remains; teardown must collect it too.
	dbfx.Exec(t, "DELETE FROM attachment WHERE id=$1", id)
	req := withURLParam(newRequest("DELETE", "/api/workspaces/"+wsID, nil), "id", wsID)
	testutil.Call(t, testHandler.DeleteWorkspace, req).Want(204)
	for _, table := range []string{"workspace", "issue", "document_version", "document_version_resource"} {
		var count int
		column := "workspace_id"
		if table == "workspace" {
			column = "id"
		}
		dbfx.QueryRow(t, "SELECT count(*) FROM "+table+" WHERE "+column+"=$1", wsID).Scan(&count)
		if count != 0 {
			t.Fatalf("workspace teardown retained %s rows: %d", table, count)
		}
	}
	if reader, err := store.GetReader(t.Context(), "document-resource/"+id); err == nil {
		reader.Close()
		t.Fatal("workspace historical bytes leaked")
	}
	snapshot := exportSnapshot(t, testUserID, neighbor.ID, neighborSaved.Version, neighborSaved.SourceHash, 200)
	if len(snapshot.Resources) != 1 || len(snapshot.MissingResources) != 0 {
		t.Fatal("workspace teardown touched neighbor resources")
	}
}

func TestDocumentResourceBackfillRacesFinalDocumentDeletion(t *testing.T) {
	for _, ownerKind := range []string{"issue", "comment"} {
		t.Run(ownerKind, func(t *testing.T) {
			store := documentResourceStorage(t)
			owner := createTestIssue(t, "Concurrent legacy owner", "todo", "none")
			id := documentResourceUpload(t, store, owner, "legacy concurrent bytes")
			comment := ""
			if ownerKind == "comment" {
				comment = dbfx.Comment(t, owner, "resource owner")
				dbfx.Exec(t, "UPDATE attachment SET comment_id=$2 WHERE id=$1", id, comment)
			}
			doc := createTestDocument(t, "")
			commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "[file](/api/attachments/"+id+"/download)"), 200)
			dbfx.Exec(t, "DELETE FROM document_version_resource WHERE issue_id=$1", doc.ID)
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
			var once sync.Once
			probe := &documentResourceProbe{Storage: store, beforeRead: func(ctx context.Context, key string) error {
				if key == "document-resource/"+id {
					once.Do(func() {
						close(entered)
						select {
						case <-release:
						case <-ctx.Done():
						}
					})
				}
				return ctx.Err()
			}}
			testHandler.Storage = probe
			response := httptest.NewRecorder()
			request := withURLParam(newRequest("DELETE", "/issues/"+owner, nil).WithContext(ctx), "id", owner)
			deleteOwner := testHandler.DeleteIssue
			if ownerKind == "comment" {
				request = withURLParam(newRequest("DELETE", "/comments/"+comment, nil).WithContext(ctx), "commentId", comment)
				deleteOwner = testHandler.DeleteComment
			}
			go func() { defer close(done); deleteOwner(response, request) }()
			select {
			case <-entered:
			case <-done:
				t.Fatalf("owner returned before backfill: %d %s", response.Code, response.Body.String())
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			deleted := httptest.NewRecorder()
			deleteDone := make(chan struct{})
			go func() {
				defer close(deleteDone)
				testHandler.DeleteIssue(deleted, withURLParam(newRequest("DELETE", "/issues/"+doc.ID, nil).WithContext(ctx), "id", doc.ID))
			}()
			// Give the second transaction time to reach the contested document. It
			// may finish or wait for backfill, but both completed deletes must collect.
			select {
			case <-deleteDone:
			case <-time.After(100 * time.Millisecond):
			}
			close(release)
			<-done
			<-deleteDone
			if response.Code != 204 || deleted.Code != 204 {
				t.Fatalf("owner=%d %s document=%d %s", response.Code, response.Body.String(), deleted.Code, deleted.Body.String())
			}
			var refs int
			dbfx.QueryRow(t, "SELECT count(*) FROM document_version_resource WHERE issue_id=$1", doc.ID).Scan(&refs)
			if refs != 0 {
				t.Fatalf("backfill resurrected %d references after final document deletion", refs)
			}
			if reader, err := store.GetReader(t.Context(), "document-resource/"+id); err == nil {
				reader.Close()
				t.Fatal("final deletion leaked orphaned bytes")
			}
		})
	}
}
