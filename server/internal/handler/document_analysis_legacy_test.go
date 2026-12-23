package handler

import (
	"context"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/channelmedia"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestDocumentLegacyMermaidAuthority(t *testing.T) {
	doc := createTestDocument(t, "")
	base := readContent(t, doc.ID)
	count, status, httpStatus := int64(1000), "counted", 200
	calls := 0
	useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		body, _ := io.ReadAll(r.Body)
		if httpStatus != 200 {
			w.WriteHeader(httpStatus)
			return
		}
		mermaidReply(w, string(body), count, status)
	})
	input := map[string]any{"description": mermaidCommitBody(), "expected_document_revision": base.DocumentRevision}
	for _, tc := range []struct {
		status     string
		count      int64
		http, want int
	}{
		{"counted", 1001, 200, 413}, {"invalid", 0, 200, 422}, {"unsupported", 0, 200, 422},
		{"counted", 0, 503, 503}, {"counted", 0, 504, 504},
	} {
		count, status, httpStatus = tc.count, tc.status, tc.http
		testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+doc.ID, input), "id", doc.ID)).Want(tc.want)
		got := readContent(t, doc.ID)
		if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
			t.Fatal("rejected legacy update changed the saved version")
		}
	}
	count, status, httpStatus = 1000, "counted", 200
	testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+doc.ID, input), "id", doc.ID)).Want(200)
	if readContent(t, doc.ID).Body != mermaidCommitBody() || calls != 6 {
		t.Fatal("accepted source or analysis count changed")
	}
	// Metadata-only edits must not need a working parser for retained source.
	httpStatus = 503
	testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+doc.ID, map[string]any{"title": "Renamed"}), "id", doc.ID)).Want(200)
	if calls != 6 {
		t.Fatal("metadata edit analyzed untouched source")
	}
}

func TestDocumentLegacyMermaidRechecks(t *testing.T) {
	for _, change := range []string{"body", "title", "revoke", "downgrade", "delete"} {
		t.Run(change, func(t *testing.T) {
			doc := createTestDocument(t, "")
			base := readContent(t, doc.ID)
			user := newWorkspaceMember(t, "legacy-editor")
			shareDocument(t, doc.ID, "workspace", "edit", nil, nil, 1, 200)
			want, calls := 409, 0
			useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
				calls++
				body, _ := io.ReadAll(r.Body)
				tx, err := testHandler.TxStarter.Begin(context.Background())
				if err != nil {
					t.Error(err)
					w.WriteHeader(500)
					return
				}
				_, err = tx.Exec(context.Background(), "SELECT id FROM issue WHERE id=$1 FOR UPDATE NOWAIT", doc.ID)
				_ = tx.Rollback(context.Background())
				if err != nil {
					t.Error("analysis retained issue lock", err)
					w.WriteHeader(500)
					return
				}
				switch change {
				case "body":
					commitContent(t, doc.ID, contentInput(base, "remote body"), 200)
				case "title":
					testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+doc.ID, map[string]any{"title": "remote title"}), "id", doc.ID)).Want(200)
				case "revoke":
					shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
					want = 403
				case "downgrade":
					shareDocument(t, doc.ID, "workspace", "view", nil, nil, 2, 200)
					want = 403
				case "delete":
					testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+doc.ID, nil), "id", doc.ID)).Want(204)
					want = 404
				}
				mermaidReply(w, string(body), 3, "counted")
			})
			input := map[string]any{"description": mermaidCommitBody(), "expected_document_revision": base.DocumentRevision}
			response := testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequestAs(user, "PUT", "/api/issues/"+doc.ID, input), "id", doc.ID))
			response.Want(want)
			if calls != 1 {
				t.Fatal("analysis was not called exactly once")
			}
			if change != "delete" && readContent(t, doc.ID).Body == mermaidCommitBody() {
				t.Fatal("stale candidate was written")
			}
		})
	}
}

func TestDocumentLegacyAnalyzesMergedMediaAndRechecksIt(t *testing.T) {
	for _, change := range []string{"merge enters fence", "attachment unlinked", "success"} {
		t.Run(change, func(t *testing.T) {
			store := documentResourceStorage(t)
			doc := createTestDocument(t, "")
			id := documentResourceUpload(t, store, doc.ID, documentResourcePNG(t))
			dbfx.Exec(t, "UPDATE attachment SET issue_id=$2,filename='first.png' WHERE id=$1", id, doc.ID)
			body := channelmedia.Append("base", channelmedia.Block(id, "first.png", false))
			base := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
			incoming, want := mermaidCommitBody(), 200
			if change == "merge enters fence" {
				incoming = "```mermaid\nflowchart LR\nA-->B\n"
				want = 422
			}
			if change == "attachment unlinked" {
				want = 409
			}
			calls := 0
			useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
				calls++
				bytes, _ := io.ReadAll(r.Body)
				if change == "merge enters fence" {
					if !strings.Contains(string(bytes), channelmedia.DownloadPath(id)) {
						t.Error("analyzed request instead of merged candidate")
					}
					mermaidReply(w, string(bytes), 0, "invalid")
					return
				}
				if change == "attachment unlinked" {
					dbfx.Exec(t, "UPDATE attachment SET issue_id=NULL WHERE id=$1", id)
				}
				mermaidReply(w, string(bytes), 3, "counted")
			})
			input := map[string]any{"description": incoming, "expected_document_revision": base.DocumentRevision}
			testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+doc.ID, input), "id", doc.ID)).Want(want)
			got := readContent(t, doc.ID)
			if calls != 1 {
				t.Fatalf("calls=%d", calls)
			}
			if want != 200 && (got.Body != base.Body || got.Version != base.Version) {
				t.Fatal("failed candidate changed source/version")
			}
			if want == 200 && (!strings.Contains(got.Body, incoming) || !strings.Contains(got.Body, channelmedia.DownloadPath(id))) {
				t.Fatal("saved source lost merged media")
			}
		})
	}
}

func TestDocumentLegacyPrivateMermaid(t *testing.T) {
	endpoint := os.Getenv("MULTICA_MERMAID_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private parser")
	}
	previous := testHandler.cfg.MermaidAnalysisURL
	testHandler.cfg.MermaidAnalysisURL = endpoint
	t.Cleanup(func() { testHandler.cfg.MermaidAnalysisURL = previous })
	doc := createTestDocument(t, "")
	base := readContent(t, doc.ID)
	var source strings.Builder
	source.WriteString("```mermaid\nflowchart LR\n")
	for i := 0; i < 1000; i++ {
		source.WriteString("n" + strconv.Itoa(i) + "\n")
	}
	body := source.String() + "```\n"
	input := map[string]any{"description": body, "expected_document_revision": base.DocumentRevision}
	started := time.Now()
	testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+doc.ID, input), "id", doc.ID)).Want(200)
	t.Logf("1000-element legacy write including analysis: %s", time.Since(started))
	saved := readContent(t, doc.ID)
	if saved.Body != body {
		t.Fatal("saved bytes differ from analyzed candidate")
	}
	input["description"] = source.String() + "extra\n```\n"
	input["expected_document_revision"] = saved.DocumentRevision
	testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+doc.ID, input), "id", doc.ID)).Want(413)
	got := readContent(t, doc.ID)
	if got.Body != body || got.Version != saved.Version {
		t.Fatal("rejected write changed document")
	}
}

func TestDocumentLegacyAnalysisScope(t *testing.T) {
	doc := createTestDocument(t, "")
	base := readContent(t, doc.ID)
	taskID := createTestIssue(t, t.Name(), "todo", "none")
	calls := 0
	useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(503)
	})
	testutil.Call(t, testHandler.BatchUpdateIssues, newRequest("POST", "/api/issues/batch-update", map[string]any{
		"issue_ids": []string{doc.ID}, "updates": map[string]any{"description": mermaidCommitBody()},
	})).Want(400)
	testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+taskID, map[string]any{
		"description": mermaidCommitBody(),
	}), "id", taskID)).Want(200)
	var saved string
	dbfx.QueryRow(t, "SELECT description FROM issue WHERE id=$1", taskID).Scan(&saved)
	if saved != mermaidCommitBody() || calls != 0 {
		t.Fatal("document validation changed ordinary task or batch contracts")
	}
	got := readContent(t, doc.ID)
	if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
		t.Fatal("batch wrote document body or version")
	}
}
