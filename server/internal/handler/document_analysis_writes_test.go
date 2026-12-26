package handler

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

func analysisRestoreRequest(t *testing.T, user, id string, version int64) *http.Request {
	t.Helper()
	var revision int64
	dbfx.QueryRow(t, "SELECT revision FROM issue WHERE id=$1", id).Scan(&revision)
	r := withURLParam(newRequestAs(user, "POST", "/api/documents/"+id+"/versions/restore", map[string]any{"expected_revision": revision, "document_format": 1}), "id", id)
	chi.RouteContext(r.Context()).URLParams.Add("version", strconv.FormatInt(version, 10))
	return r
}

func TestDocumentMermaidCopyAndRestoreAuthority(t *testing.T) {
	var calls atomic.Int32
	count, status, responseStatus := int64(3), "counted", 200
	useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		body, _ := io.ReadAll(r.Body)
		if responseStatus != 200 {
			w.WriteHeader(responseStatus)
			return
		}
		mermaidReply(w, string(body), count, status)
	})
	doc := createTestDocument(t, "")
	historical := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), mermaidCommitBody()), 200)
	current := commitContent(t, doc.ID, contentInput(historical, "Current plain body"), 200)
	viewer := newWorkspaceMember(t, "mermaid-restore-viewer")
	shareDocument(t, doc.ID, "workspace", "view", nil, nil, 1, 200)
	beforeRejected := calls.Load()
	testutil.Call(t, testHandler.RestoreDocumentVersion, analysisRestoreRequest(t, viewer, doc.ID, historical.Version)).Want(403)
	copyDocument(t, testUserID, doc.ID, documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: historical.Version + 100, Title: "Missing base", Body: historical.Body}, 404)
	if calls.Load() != beforeRejected {
		t.Fatal("unauthorized or missing-version request reached analyzer")
	}
	for _, tc := range []struct {
		name, status   string
		count          int64
		response, want int
	}{
		{"capacity", "counted", 1001, 200, 413}, {"invalid", "invalid", 0, 200, 422},
		{"unsupported", "unsupported", 0, 200, 422}, {"unavailable", "counted", 0, 503, 503}, {"deadline", "counted", 0, 504, 504},
	} {
		t.Run(tc.name, func(t *testing.T) {
			count, status, responseStatus = tc.count, tc.status, tc.response
			input := documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: historical.Version, Title: "Rejected private copy", Body: historical.Body}
			copyDocument(t, testUserID, doc.ID, input, tc.want)
			testutil.Call(t, testHandler.RestoreDocumentVersion, analysisRestoreRequest(t, testUserID, doc.ID, historical.Version)).Want(tc.want)
			if got := readContent(t, doc.ID); got.Body != current.Body || got.Version != current.Version {
				t.Fatal("rejected write changed current document")
			}
			var receipts int
			dbfx.QueryRow(t, "SELECT count(*) FROM document_operation WHERE issue_id=$1 AND mutation_id=$2", doc.ID, input.MutationID).Scan(&receipts)
			if receipts != 0 {
				t.Fatal("rejected copy left a successful receipt")
			}
			request := withURLParam(newRequest("GET", "/versions", nil), "id", doc.ID)
			chi.RouteContext(request.Context()).URLParams.Add("version", strconv.FormatInt(historical.Version, 10))
			testutil.Call(t, testHandler.GetDocumentVersion, request).Want(200)
		})
	}
	count, status, responseStatus = 1000, "counted", 200
	input := documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: historical.Version, Title: "Accepted private copy", Body: historical.Body}
	copied := copyDocument(t, testUserID, doc.ID, input, 201)
	testutil.Call(t, testHandler.RestoreDocumentVersion, analysisRestoreRequest(t, testUserID, doc.ID, historical.Version)).Want(200)
	responseStatus = 503
	before := calls.Load()
	if replay := copyDocument(t, testUserID, doc.ID, input, 201); replay.ID != copied.ID || calls.Load() != before {
		t.Fatal("receipt replay invoked unavailable analyzer")
	}
	input.Body += "\nchanged"
	copyDocument(t, testUserID, doc.ID, input, 409)
	if calls.Load() != before {
		t.Fatal("mutation mismatch invoked analyzer")
	}
}

func TestDocumentMermaidCopyAndRestoreRecheck(t *testing.T) {
	for _, operation := range []string{"copy", "restore"} {
		for _, change := range []string{"body", "title", "revoke", "downgrade", "delete", "same request"} {
			t.Run(operation+"/"+change, func(t *testing.T) {
				var block atomic.Bool
				entered, release := make(chan struct{}), make(chan struct{})
				defer close(release)
				useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
					body, _ := io.ReadAll(r.Body)
					if block.CompareAndSwap(true, false) {
						close(entered)
						<-release
					}
					mermaidReply(w, string(body), 3, "counted")
				})
				doc := createTestDocument(t, "")
				historical := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), mermaidCommitBody()), 200)
				current := commitContent(t, doc.ID, contentInput(historical, "Current body"), 200)
				user := newWorkspaceMember(t, strings.ReplaceAll(t.Name(), "/", "-"))
				shareDocument(t, doc.ID, "workspace", "edit", nil, nil, 1, 200)
				request := analysisRestoreRequest(t, user, doc.ID, historical.Version)
				retry := analysisRestoreRequest(t, user, doc.ID, historical.Version)
				handler := testHandler.RestoreDocumentVersion
				if operation == "copy" {
					input := documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: historical.Version, Title: "Fixed private draft", Body: historical.Body}
					request = withURLParam(newRequestAs(user, "POST", "/copies", input), "id", doc.ID)
					retry = withURLParam(newRequestAs(user, "POST", "/copies", input), "id", doc.ID)
					handler = testHandler.CopyDocument
				}
				block.Store(true)
				response := httptest.NewRecorder()
				done := make(chan struct{})
				go func() { defer close(done); handler(response, request) }()
				select {
				case <-entered:
				case <-time.After(3 * time.Second):
					t.Fatal("analysis not entered")
				}
				tx, err := testHandler.TxStarter.Begin(context.Background())
				if err != nil {
					t.Fatal(err)
				}
				_, err = tx.Exec(context.Background(), "SELECT id FROM issue WHERE id=$1 FOR UPDATE NOWAIT", doc.ID)
				_ = tx.Rollback(context.Background())
				if err != nil {
					t.Fatalf("analysis retained row lock: %v", err)
				}
				want := 409
				if operation == "copy" {
					want = 201
				}
				switch change {
				case "same request":
					status := 200
					if operation == "copy" {
						status = 201
					}
					testutil.Call(t, handler, retry).Want(status)
				case "body":
					commitContent(t, doc.ID, contentInput(current, "Concurrent body"), 200)
				case "title":
					testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/issues", map[string]any{"title": "Concurrent title"}), "id", doc.ID)).Want(200)
				case "revoke":
					shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
					want = 404
				case "downgrade":
					shareDocument(t, doc.ID, "workspace", "view", nil, nil, 2, 200)
					if operation == "restore" {
						want = 403
					}
				case "delete":
					testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/issues", nil), "id", doc.ID)).Want(204)
					want = 404
				}
				release <- struct{}{}
				select {
				case <-done:
				case <-time.After(3 * time.Second):
					t.Fatal("write did not finish")
				}
				if response.Code != want {
					t.Fatalf("status=%d want=%d body=%s", response.Code, want, response.Body.String())
				}
				if want == 201 {
					var copied IssueResponse
					if err := json.Unmarshal(response.Body.Bytes(), &copied); err != nil {
						t.Fatal(err)
					}
					if copied.Description == nil || *copied.Description != historical.Body {
						t.Fatal("copy replaced the fixed draft with concurrent source content")
					}
				}
			})
		}
	}
}

func TestDocumentMermaidRejectedCopyRemovesClones(t *testing.T) {
	store := documentResourceStorage(t)
	doc := createTestDocument(t, "")
	reader := newWorkspaceMember(t, "mermaid-copy-clone-reader")
	attachmentID := documentResourceUpload(t, store, doc.ID, documentResourcePNG(t))
	base := readContent(t, doc.ID)
	shareDocument(t, doc.ID, "workspace", "view", nil, nil, 1, 200)
	var cloneURL string
	useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		dbfx.QueryRow(t, "SELECT url FROM attachment WHERE workspace_id=$1 AND uploader_id=$2 AND issue_id IS NULL", testWorkspaceID, reader).Scan(&cloneURL)
		mermaidReply(w, string(body), 1001, "counted")
	})
	input := documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: base.Version, Title: "Rejected resource copy", Body: "![image](/api/attachments/" + attachmentID + "/download)\n\n" + mermaidCommitBody()}
	copyDocument(t, reader, doc.ID, input, 413)
	if cloneURL == "" {
		t.Fatal("fixture never cloned a resource before analysis")
	}
	if resource, err := store.GetReader(context.Background(), store.KeyFromURL(cloneURL)); err == nil {
		resource.Close()
		t.Fatal("rejected copy retained cloned bytes")
	}
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM attachment WHERE workspace_id=$1 AND uploader_id=$2", testWorkspaceID, reader).Scan(&count)
	if count != 0 {
		t.Fatal("rejected copy retained cloned metadata")
	}
	dbfx.QueryRow(t, "SELECT count(*) FROM issue WHERE workspace_id=$1 AND creator_id=$2 AND kind='doc'", testWorkspaceID, reader).Scan(&count)
	if count != 0 {
		t.Fatal("rejected copy created a document")
	}
	original, err := testHandler.Queries.GetAttachment(context.Background(), db.GetAttachmentParams{WorkspaceID: parseUUID(testWorkspaceID), ID: parseUUID(attachmentID)})
	if err != nil {
		t.Fatal(err)
	}
	resource, err := store.GetReader(context.Background(), store.KeyFromURL(original.Url))
	if err != nil {
		t.Fatal("rejected copy removed source bytes", err)
	}
	resource.Close()
}

func TestDocumentMermaidPrivateCopyAndRestore(t *testing.T) {
	endpoint := os.Getenv("MULTICA_MERMAID_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private parser")
	}
	previous := testHandler.cfg.MermaidAnalysisURL
	testHandler.cfg.MermaidAnalysisURL = endpoint
	t.Cleanup(func() { testHandler.cfg.MermaidAnalysisURL = previous })
	doc := createTestDocument(t, "")
	var source strings.Builder
	source.WriteString("```mermaid\nflowchart LR\n")
	for i := 0; i < 1000; i++ {
		source.WriteString("n" + strconv.Itoa(i) + "\n")
	}
	base := readContent(t, doc.ID)
	input := documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: base.Version, Title: "Actual parser copy", Body: source.String() + "```\n"}
	started := time.Now()
	copied := copyDocument(t, testUserID, doc.ID, input, 201)
	t.Logf("1000-element actual copy including analysis: %s", time.Since(started))
	input.MutationID = uuidToString(dbid.NewV7())
	input.Body = source.String() + "extra\n```\n"
	copyDocument(t, testUserID, doc.ID, input, 413)
	commitContent(t, copied.ID, contentInput(readContent(t, copied.ID), "New plain body"), 200)
	started = time.Now()
	testutil.Call(t, testHandler.RestoreDocumentVersion, analysisRestoreRequest(t, testUserID, copied.ID, 1)).Want(200)
	t.Logf("1000-element actual restore including analysis: %s", time.Since(started))
	if got := readContent(t, copied.ID); got.Body != *copied.Description {
		t.Fatal("restoration changed analyzed source")
	}
	before := readContent(t, copied.ID)
	// A retained version may predate the write limit; reading it is still allowed.
	dbfx.Exec(t, "UPDATE document_version SET body=$2 WHERE issue_id=$1 AND version=1", copied.ID, input.Body)
	testutil.Call(t, testHandler.RestoreDocumentVersion, analysisRestoreRequest(t, testUserID, copied.ID, 1)).Want(413)
	if got := readContent(t, copied.ID); got.Version != before.Version || got.Body != before.Body {
		t.Fatal("over-limit historical restore changed current source")
	}
}
