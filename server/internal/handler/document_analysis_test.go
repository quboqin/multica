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

	"github.com/multica-ai/multica/server/internal/diagramanalysis"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/testutil/batchfixture"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

func mermaidCommitBody() string { return "```mermaid\nflowchart LR\nA-->B\n```" }

func mermaidReply(w http.ResponseWriter, body string, count int64, status string) {
	kind := "flowchart-v2"
	result := diagramanalysis.Result{Contract: diagramanalysis.Contract, Parser: diagramanalysis.MermaidParser, SourceHash: documentcontent.Hash(body), Kind: &kind, Status: status}
	if status == "counted" {
		result.Count = &count
		result.Categories = map[string]int64{"nodes": count, "edges": 0, "containers": 0, "notes": 0, "activations": 0, "destructions": 0, "branches": 0, "events": 0, "dataItems": 0, "series": 0}
	}
	_ = json.NewEncoder(w).Encode(result)
}

func useMermaidAnalyzer(t *testing.T, callback http.HandlerFunc) {
	t.Helper()
	server := httptest.NewServer(batchfixture.Service(callback))
	previous := testHandler.cfg.MermaidAnalysisURL
	previousService := testHandler.IssueService.MermaidAnalysisURL
	testHandler.cfg.MermaidAnalysisURL = server.URL
	testHandler.IssueService.MermaidAnalysisURL = server.URL
	t.Cleanup(func() {
		testHandler.cfg.MermaidAnalysisURL = previous
		testHandler.IssueService.MermaidAnalysisURL = previousService
		server.Close()
	})
}

func TestDocumentMermaidAuthorityAndReplay(t *testing.T) {
	var calls atomic.Int32
	count, status, httpStatus := int64(1000), "counted", 200
	useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		body, _ := io.ReadAll(r.Body)
		if httpStatus != 200 {
			w.WriteHeader(httpStatus)
			return
		}
		mermaidReply(w, string(body), count, status)
	})
	doc := createTestDocument(t, "")
	base := readContent(t, doc.ID)
	viewer := dbfx.User(t, "Mermaid viewer", t.Name()+"-viewer@test.local")
	dbfx.Member(t, testWorkspaceID, viewer, "member")
	shareDocument(t, doc.ID, "workspace", "view", nil, nil, 1, 200)
	testutil.Call(t, testHandler.CommitDocumentContent, withURLParam(newRequestAs(viewer, "POST", "/api/documents/"+doc.ID+"/content/commit", contentInput(base, mermaidCommitBody())), "id", doc.ID)).Want(403)
	if calls.Load() != 0 {
		t.Fatal("read-only request reached private analyzer")
	}
	for _, tc := range []struct {
		name, status     string
		count            int64
		httpStatus, want int
	}{
		{"over limit", "counted", 1001, 200, 413}, {"invalid", "invalid", 0, 200, 422}, {"unknown", "unsupported", 0, 200, 422},
		{"unavailable", "counted", 0, 503, 503}, {"deadline", "counted", 0, 504, 504},
	} {
		t.Run(tc.name, func(t *testing.T) {
			count, status, httpStatus = tc.count, tc.status, tc.httpStatus
			input := contentInput(base, mermaidCommitBody())
			commitContent(t, doc.ID, input, tc.want)
			current := readContent(t, doc.ID)
			if current.Body != base.Body || current.Version != base.Version || current.DocumentRevision != base.DocumentRevision {
				t.Fatal("rejected analysis mutated document")
			}
			var receipts int
			dbfx.QueryRow(t, "SELECT count(*) FROM document_operation WHERE issue_id=$1 AND mutation_id=$2", doc.ID, input.MutationID).Scan(&receipts)
			if receipts != 0 {
				t.Fatal("rejection created receipt")
			}
		})
	}
	count, status, httpStatus = 1000, "counted", 200
	input := contentInput(base, mermaidCommitBody())
	saved := commitContent(t, doc.ID, input, 200)
	httpStatus = 503
	before := calls.Load()
	if replay := commitContent(t, doc.ID, input, 200); replay.Version != saved.Version || calls.Load() != before {
		t.Fatal("successful receipt called unavailable parser or created new version")
	}
	input.Body += "\nchanged"
	commitContent(t, doc.ID, input, 409)
	if calls.Load() != before {
		t.Fatal("reused mutation reached parser")
	}
}

func TestDocumentMermaidRechecksAfterAnalysis(t *testing.T) {
	for _, change := range []string{"body", "title", "revoke", "downgrade", "same mutation", "delete"} {
		t.Run(change, func(t *testing.T) {
			doc := createTestDocument(t, "")
			base := readContent(t, doc.ID)
			user := dbfx.User(t, "Diagram editor", strings.ReplaceAll(t.Name(), "/", "-")+"@test.local")
			dbfx.Member(t, testWorkspaceID, user, "member")
			shareDocument(t, doc.ID, "workspace", "edit", nil, nil, 1, 200)
			input := contentInput(base, mermaidCommitBody())
			entered, release := make(chan struct{}), make(chan struct{})
			var calls atomic.Int32
			useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if calls.Add(1) == 1 {
					close(entered)
					<-release
				}
				mermaidReply(w, string(body), 3, "counted")
			})
			defer close(release)
			response := httptest.NewRecorder()
			done := make(chan struct{})
			request := withURLParam(newRequestAs(user, "POST", "/api/documents/"+doc.ID+"/content/commit", input), "id", doc.ID)
			go func() { defer close(done); testHandler.CommitDocumentContent(response, request) }()
			select {
			case <-entered:
			case <-time.After(3 * time.Second):
				t.Fatal("parser was not entered")
			}
			// NOWAIT proves no issue lock survives into external analysis.
			tx, err := testHandler.TxStarter.Begin(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			_, err = tx.Exec(context.Background(), "SELECT id FROM issue WHERE id=$1 FOR UPDATE NOWAIT", doc.ID)
			_ = tx.Rollback(context.Background())
			if err != nil {
				t.Fatalf("parser retained document lock: %v", err)
			}
			want := 409
			switch change {
			case "delete":
				testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/api/issues/"+doc.ID, nil), "id", doc.ID)).Want(204)
				want = 404
			case "body":
				commitContent(t, doc.ID, contentInput(base, "remote body"), 200)
			case "title":
				testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+doc.ID, map[string]any{"title": "concurrent title"}), "id", doc.ID)).Want(200)
			case "revoke":
				shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
				want = 404
			case "downgrade":
				shareDocument(t, doc.ID, "workspace", "view", nil, nil, 2, 200)
				want = 403
			case "same mutation":
				testutil.Call(t, testHandler.CommitDocumentContent, withURLParam(newRequestAs(user, "POST", "/api/documents/"+doc.ID+"/content/commit", input), "id", doc.ID)).Want(200)
				want = 200
			}
			release <- struct{}{}
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatal("commit did not finish")
			}
			if response.Code != want {
				t.Fatalf("status=%d want=%d body=%s", response.Code, want, response.Body.String())
			}
			if change == "delete" {
				return
			}
			current := readContent(t, doc.ID)
			if want != 200 && strings.Contains(current.Body, "flowchart") {
				t.Fatal("stale candidate committed")
			}
		})
	}
}

func TestDocumentMermaidAnalyzesFinalMerge(t *testing.T) {
	var seen []string
	count := int64(3)
	useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		seen = append(seen, string(body))
		mermaidReply(w, string(body), count, "counted")
	})
	doc := createTestDocument(t, "")
	graphID, textID := uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7())
	body := documentcontent.Header + "\n\n<!-- multica:block " + graphID + " -->\n" + mermaidCommitBody() + "\n\n<!-- multica:block " + textID + " -->\noriginal paragraph\n"
	base := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	remote := commitContent(t, doc.ID, contentInput(base, strings.Replace(body, "A-->B", "A-->C", 1)), 200)
	count = 1001
	commitContent(t, doc.ID, contentInput(base, strings.Replace(body, "original paragraph", "local paragraph", 1)), 413)
	if len(seen) != 3 || seen[2] != "flowchart LR\nA-->C\n" {
		t.Fatalf("analysis used submitted rather than merged diagram: %#v", seen)
	}
	if current := readContent(t, doc.ID); current.Body != remote.Body || current.Version != remote.Version {
		t.Fatal("rejected final merge changed saved version")
	}
}

func TestDocumentMermaidLimitIsPerFence(t *testing.T) {
	useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		count := int64(1000)
		if strings.Contains(string(body), "overflow") {
			count = 1001
		}
		mermaidReply(w, string(body), count, "counted")
	})
	doc := createTestDocument(t, "")
	body := mermaidCommitBody() + "\n\n" + mermaidCommitBody()
	base := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	response := testutil.Call(t, testHandler.CommitDocumentContent, withURLParam(newRequest("POST", "/api/documents/"+doc.ID+"/content/commit", contentInput(base, body+"\n\n```mermaid\nflowchart LR\noverflow\n```")), "id", doc.ID)).Want(413)
	if !strings.Contains(response.Body.String(), "source diagram 3") || !strings.Contains(response.Body.String(), "1001") {
		t.Fatal("capacity error omitted fence location or count")
	}
	if current := readContent(t, doc.ID); current.Body != base.Body || current.Version != base.Version {
		t.Fatal("later rejected fence partially committed")
	}
}

func TestDocumentMermaidPrivateCommit(t *testing.T) {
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
	input := contentInput(base, source.String()+"```\n")
	started := time.Now()
	saved := commitContent(t, doc.ID, input, 200)
	t.Logf("1000-element actual commit duration: %s (includes private parser)", time.Since(started))
	commitContent(t, doc.ID, contentInput(saved, source.String()+"extra\n```\n"), 413)
	commitContent(t, doc.ID, contentInput(saved, "```mermaid\nflowchart LR\nA[broken\n```"), 422)
	if current := readContent(t, doc.ID); current.Body != saved.Body || current.Version != saved.Version {
		t.Fatal("private rejection changed source")
	}
	testHandler.cfg.MermaidAnalysisURL = ""
	if replay := commitContent(t, doc.ID, input, 200); replay.Version != saved.Version {
		t.Fatal("receipt replay required private parser")
	}
}

func TestDocumentRootMathPrivateCommit(t *testing.T) {
	endpoint := os.Getenv("MULTICA_MERMAID_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private parser")
	}
	previous := testHandler.cfg.MermaidAnalysisURL
	testHandler.cfg.MermaidAnalysisURL = endpoint
	t.Cleanup(func() { testHandler.cfg.MermaidAnalysisURL = previous })
	for _, column := range []bool{false, true} {
		t.Run(strconv.FormatBool(column), func(t *testing.T) {
			wrap := func(body string) string {
				if !column {
					return body
				}
				id, childID, columnID := uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7())
				child := documentcontent.Header + "\n\n<!-- multica:block " + childID + " -->\n" + body
				payload, err := json.Marshal(map[string]any{"schemaVersion": 1, "id": id, "columns": []map[string]string{{"id": columnID, "body": child}}})
				if err != nil {
					t.Fatal(err)
				}
				return documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n```multica-columns\n" + string(payload) + "\n```\n"
			}
			literal := "```mermaid\nthis is not Mermaid\n```"
			formula := "$$\nx\n\n" + literal + "\n\nz\n$$\n\n"
			var graph strings.Builder
			graph.WriteString("```mermaid\nflowchart LR\n")
			for i := 0; i < 1000; i++ {
				graph.WriteString("n" + strconv.Itoa(i) + "\n")
			}
			for _, scenario := range []struct {
				name    string
				source  func(string) string
				invalid string
			}{
				{"formula", func(diagram string) string { return wrap(formula + diagram) }, wrap(literal)},
				{"inline-code", func(diagram string) string {
					return wrap(strings.ReplaceAll("`$$ literal $$`\n\n"+diagram+"\n$$\nx+y\n$$\n", "\n", "\r\n"))
				}, wrap("`$$ literal $$`\n\n" + literal + "\n\n$$\nx+y\n$$\n")},
			} {
				t.Run(scenario.name, func(t *testing.T) {
					doc := createTestDocument(t, "")
					base := readContent(t, doc.ID)
					body := scenario.source(graph.String() + "```\n")
					started := time.Now()
					saved := commitContent(t, doc.ID, contentInput(base, body), 200)
					t.Logf("1000 real elements committed in %s", time.Since(started))
					if saved.Body != body || saved.Version != base.Version+1 {
						t.Fatal("source or version changed")
					}
					for _, rejected := range []struct {
						body   string
						status int
					}{{scenario.source(graph.String() + "extra\n```\n"), 413}, {scenario.invalid, 422}} {
						commitContent(t, doc.ID, contentInput(saved, rejected.body), rejected.status)
						current := readContent(t, doc.ID)
						if current.Body != saved.Body || current.Version != saved.Version || current.DocumentRevision != saved.DocumentRevision {
							t.Fatalf("rejection %d changed the document", rejected.status)
						}
					}
				})
			}
		})
	}
}

func TestDocumentContainerMathPrivateCommit(t *testing.T) {
	endpoint := os.Getenv("MULTICA_MERMAID_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private parser")
	}
	previous := testHandler.cfg.MermaidAnalysisURL
	testHandler.cfg.MermaidAnalysisURL = endpoint
	t.Cleanup(func() { testHandler.cfg.MermaidAnalysisURL = previous })
	for _, container := range []string{"quote", "list", "quote-list"} {
		t.Run(container, func(t *testing.T) {
			wrap := func(body string) string {
				if container != "quote-list" {
					return body
				}
				id, childID, columnID := uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7())
				child := documentcontent.Header + "\n\n<!-- multica:block " + childID + " -->\n" + body
				payload, err := json.Marshal(map[string]any{"schemaVersion": 1, "id": id, "columns": []map[string]string{{"id": columnID, "body": child}}})
				if err != nil {
					t.Fatal(err)
				}
				return documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n```multica-columns\n" + string(payload) + "\n```\n"
			}
			doc := createTestDocument(t, "")
			base := readContent(t, doc.ID)
			literal := "```mermaid\nthis is not Mermaid\n```"
			formula := "$$\nx\n\n" + literal + "\n\nz\n$$"
			lines := strings.Split(formula, "\n")
			for i, line := range lines {
				if container == "quote" {
					lines[i] = "> " + line
				} else if i == 0 {
					lines[i] = "- " + line
				} else {
					lines[i] = "  " + line
				}
				if container == "quote-list" {
					lines[i] = "> " + lines[i]
				}
			}
			formula = strings.Join(lines, "\n") + "\n\n"
			var graph strings.Builder
			graph.WriteString("```mermaid\nflowchart LR\n")
			for i := 0; i < 1000; i++ {
				graph.WriteString("n" + strconv.Itoa(i) + "\n")
			}
			body := wrap(formula + graph.String() + "```\n")
			started := time.Now()
			saved := commitContent(t, doc.ID, contentInput(base, body), 200)
			t.Logf("formula plus 1000 real elements committed in %s", time.Since(started))
			if saved.Body != body || saved.Version != base.Version+1 {
				t.Fatal("formula source or version changed")
			}
			commitContent(t, doc.ID, contentInput(saved, wrap(formula+graph.String()+"extra\n```\n")), 413)
			commitContent(t, doc.ID, contentInput(saved, wrap(literal)), 422)
			current := readContent(t, doc.ID)
			if current.Body != saved.Body || current.Version != saved.Version || current.DocumentRevision != saved.DocumentRevision {
				t.Fatal("rejected outside diagram changed the document")
			}
		})
	}
}

func TestDocumentPrefixMathPrivateCommit(t *testing.T) {
	endpoint := os.Getenv("MULTICA_MERMAID_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private parser")
	}
	previous := testHandler.cfg.MermaidAnalysisURL
	testHandler.cfg.MermaidAnalysisURL = endpoint
	t.Cleanup(func() { testHandler.cfg.MermaidAnalysisURL = previous })
	for _, container := range []string{"root", "column"} {
		t.Run(container, func(t *testing.T) {
			wrap := func(body string) string {
				if container != "column" {
					return body
				}
				id, childID, columnID := uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7())
				child := documentcontent.Header + "\n\n<!-- multica:block " + childID + " -->\n" + body
				payload, err := json.Marshal(map[string]any{"schemaVersion": 1, "id": id, "columns": []map[string]string{{"id": columnID, "body": child}}})
				if err != nil {
					t.Fatal(err)
				}
				return documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n```multica-columns\n" + string(payload) + "\n```\n"
			}
			doc := createTestDocument(t, "")
			base := readContent(t, doc.ID)
			literal := "```mermaid\nthis is not Mermaid\n```"
			formula := "$$\nx\n\n" + literal + "\n\nz\n$$"
			formula = "中" + formula + "\n\n"
			var graph strings.Builder
			graph.WriteString("```mermaid\nflowchart LR\n")
			for i := 0; i < 1000; i++ {
				graph.WriteString("n" + strconv.Itoa(i) + "\n")
			}
			body := wrap(formula + graph.String() + "```\n")
			started := time.Now()
			saved := commitContent(t, doc.ID, contentInput(base, body), 200)
			t.Logf("formula plus 1000 real elements committed in %s", time.Since(started))
			if saved.Body != body || saved.Version != base.Version+1 {
				t.Fatal("formula source or version changed")
			}
			commitContent(t, doc.ID, contentInput(saved, wrap(formula+graph.String()+"extra\n```\n")), 413)
			commitContent(t, doc.ID, contentInput(saved, wrap(literal)), 422)
			current := readContent(t, doc.ID)
			if current.Body != saved.Body || current.Version != saved.Version || current.DocumentRevision != saved.DocumentRevision {
				t.Fatal("rejected outside diagram changed the document")
			}
		})
	}
}

func TestDocumentOrderedMathPrivateCommit(t *testing.T) {
	endpoint := os.Getenv("MULTICA_MERMAID_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private parser")
	}
	previous := testHandler.cfg.MermaidAnalysisURL
	testHandler.cfg.MermaidAnalysisURL = endpoint
	t.Cleanup(func() { testHandler.cfg.MermaidAnalysisURL = previous })
	for _, container := range []string{"root", "column", "root-underindent", "column-underindent"} {
		t.Run(container, func(t *testing.T) {
			wrap := func(body string) string {
				if !strings.HasPrefix(container, "column") {
					return body
				}
				id, childID, columnID := uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7())
				child := documentcontent.Header + "\n\n<!-- multica:block " + childID + " -->\n" + body
				payload, err := json.Marshal(map[string]any{"schemaVersion": 1, "id": id, "columns": []map[string]string{{"id": columnID, "body": child}}})
				if err != nil {
					t.Fatal(err)
				}
				return documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n```multica-columns\n" + string(payload) + "\n```\n"
			}
			doc := createTestDocument(t, "")
			base := readContent(t, doc.ID)
			literal := "```mermaid\nthis is not Mermaid\n```"
			formula := "$$\nx\n\n" + literal + "\n\nz\n$$"
			indent := "   "
			if strings.HasSuffix(container, "-underindent") {
				indent = " "
			}
			formula = "1. Before\n" + indent + strings.ReplaceAll(formula, "\n", "\n"+indent) + "\n\n"
			var graph strings.Builder
			graph.WriteString("```mermaid\nflowchart LR\n")
			for i := 0; i < 1000; i++ {
				graph.WriteString("n" + strconv.Itoa(i) + "\n")
			}
			body := wrap(formula + graph.String() + "```\n")
			started := time.Now()
			saved := commitContent(t, doc.ID, contentInput(base, body), 200)
			t.Logf("formula plus 1000 real elements committed in %s", time.Since(started))
			if saved.Body != body || saved.Version != base.Version+1 {
				t.Fatal("formula source or version changed")
			}
			commitContent(t, doc.ID, contentInput(saved, wrap(formula+graph.String()+"extra\n```\n")), 413)
			commitContent(t, doc.ID, contentInput(saved, wrap(literal)), 422)
			current := readContent(t, doc.ID)
			if current.Body != saved.Body || current.Version != saved.Version || current.DocumentRevision != saved.DocumentRevision {
				t.Fatal("rejected outside diagram changed the document")
			}
		})
	}
}

func TestDocumentTypedListPrivateCommit(t *testing.T) {
	endpoint := os.Getenv("MULTICA_MERMAID_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private parser")
	}
	previous := testHandler.cfg.MermaidAnalysisURL
	testHandler.cfg.MermaidAnalysisURL = endpoint
	t.Cleanup(func() { testHandler.cfg.MermaidAnalysisURL = previous })
	for _, container := range []string{"root-alpha", "column-alpha", "root-roman", "column-roman", "root-formula", "column-formula"} {
		t.Run(container, func(t *testing.T) {
			wrap := func(body string) string {
				if !strings.HasPrefix(container, "column") {
					return body
				}
				id, childID, columnID := uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7())
				child := documentcontent.Header + "\n\n<!-- multica:block " + childID + " -->\n" + body
				payload, err := json.Marshal(map[string]any{"schemaVersion": 1, "id": id, "columns": []map[string]string{{"id": columnID, "body": child}}})
				if err != nil {
					t.Fatal(err)
				}
				return documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n```multica-columns\n" + string(payload) + "\n```\n"
			}
			doc := createTestDocument(t, "")
			base := readContent(t, doc.ID)
			literal := "```mermaid\nthis is not Mermaid\n```"
			marker := "a."
			if strings.HasSuffix(container, "-roman") {
				marker = "IV)"
			}
			formula := ""
			if strings.HasSuffix(container, "-formula") {
				marker = "mix."
				formula = "$$\nx\n\n" + literal + "\n\nz\n$$\n\n"
			}
			wrapList := func(content string) string {
				// The tab continuation contains the real graph, not an outside control.
				body := marker + " Before\n\n\t" + strings.ReplaceAll(content, "\n", "\n\t")
				if strings.HasPrefix(container, "column") {
					body = strings.ReplaceAll(body, "\n", "\r\n")
				}
				return wrap(body)
			}
			var graph strings.Builder
			graph.WriteString("```mermaid\nflowchart LR\n")
			for i := 0; i < 1000; i++ {
				graph.WriteString("n" + strconv.Itoa(i) + "\n")
			}
			body := wrapList(formula + graph.String() + "```\n")
			started := time.Now()
			saved := commitContent(t, doc.ID, contentInput(base, body), 200)
			t.Logf("formula plus 1000 real elements committed in %s", time.Since(started))
			if saved.Body != body || saved.Version != base.Version+1 {
				t.Fatal("formula source or version changed")
			}
			commitContent(t, doc.ID, contentInput(saved, wrapList(formula+graph.String()+"extra\n```\n")), 413)
			commitContent(t, doc.ID, contentInput(saved, wrapList(literal)), 422)
			current := readContent(t, doc.ID)
			if current.Body != saved.Body || current.Version != saved.Version || current.DocumentRevision != saved.DocumentRevision {
				t.Fatal("rejected outside diagram changed the document")
			}
		})
	}
}

func TestDocumentFenceBodyPrivateCommit(t *testing.T) {
	endpoint := os.Getenv("MULTICA_MERMAID_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private parser")
	}
	previous := testHandler.cfg.MermaidAnalysisURL
	testHandler.cfg.MermaidAnalysisURL = endpoint
	t.Cleanup(func() { testHandler.cfg.MermaidAnalysisURL = previous })
	for _, container := range []string{"root-numeric", "column-numeric", "root-bullet", "column-bullet", "root-quote", "column-quote"} {
		t.Run(container, func(t *testing.T) {
			wrap := func(body string) string {
				if !strings.HasPrefix(container, "column") {
					return body
				}
				id, childID, columnID := uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7())
				child := documentcontent.Header + "\n\n<!-- multica:block " + childID + " -->\n" + body
				payload, err := json.Marshal(map[string]any{"schemaVersion": 1, "id": id, "columns": []map[string]string{{"id": columnID, "body": child}}})
				if err != nil {
					t.Fatal(err)
				}
				return documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n```multica-columns\n" + string(payload) + "\n```\n"
			}
			doc := createTestDocument(t, "")
			base := readContent(t, doc.ID)
			literal := "```mermaid\nthis is not Mermaid\n```"
			padding := " "
			prefix, continuation := "1. Before\n\n", "   "
			if strings.HasSuffix(container, "-bullet") {
				prefix, continuation, padding = "- Before\n\n  a. Before\n", "  \t", "  "
			} else if strings.HasSuffix(container, "-quote") {
				prefix, continuation, padding = "> a. Before\n", "> \t", ""
			}
			wrapList := func(content string) string {
				body := prefix + continuation + strings.ReplaceAll(content, "\n", "\n"+continuation)
				if strings.HasPrefix(container, "column") {
					body = strings.ReplaceAll(body, "\n", "\r\n")
				}
				return wrap(body)
			}
			var graph strings.Builder
			graph.WriteString("```mermaid\nflowchart LR\n")
			for i := 0; i < 1000; i++ {
				graph.WriteString("n" + strconv.Itoa(i) + "\n")
			}
			body := wrapList(graph.String() + "```")
			parsed, err := documentcontent.Parse(body)
			if err != nil {
				t.Fatal(err)
			}
			diagrams := documentcontent.SourceDiagrams(parsed)
			expected := padding + strings.ReplaceAll(strings.TrimSuffix(strings.TrimPrefix(graph.String(), "```mermaid\n"), "\n"), "\n", "\n"+padding) + "\n"
			if len(diagrams) != 1 || diagrams[0].Body != expected {
				t.Fatal("analysis source differs from the production editor code body")
			}
			started := time.Now()
			saved := commitContent(t, doc.ID, contentInput(base, body), 200)
			t.Logf("exact code body with 1000 real elements committed in %s", time.Since(started))
			if saved.Body != body || saved.Version != base.Version+1 {
				t.Fatal("formula source or version changed")
			}
			commitContent(t, doc.ID, contentInput(saved, wrapList(graph.String()+"extra\n```")), 413)
			commitContent(t, doc.ID, contentInput(saved, wrapList(literal)), 422)
			current := readContent(t, doc.ID)
			if current.Body != saved.Body || current.Version != saved.Version || current.DocumentRevision != saved.DocumentRevision {
				t.Fatal("rejected outside diagram changed the document")
			}
		})
	}
}

func TestDocumentMixedPrivateBatch(t *testing.T) {
	m, p := os.Getenv("MULTICA_MERMAID_BATCH_TEST_URL"), os.Getenv("MULTICA_PLANTUML_BATCH_TEST_URL")
	if m == "" || p == "" {
		t.Skip("requires both private runtimes")
	}
	oldM, oldP := testHandler.cfg.MermaidAnalysisURL, testHandler.cfg.PlantUMLURL
	testHandler.cfg.MermaidAnalysisURL, testHandler.cfg.PlantUMLURL = m, p
	t.Cleanup(func() { testHandler.cfg.MermaidAnalysisURL, testHandler.cfg.PlantUMLURL = oldM, oldP })
	doc := createTestDocument(t, "")
	base := readContent(t, doc.ID)
	body := mermaidCommitBody() + "\n\n" + plantUMLBody(1000) + "\n\n" + mermaidCommitBody() + "\n\n" + plantUMLBody(3)
	input := contentInput(base, body)
	started := time.Now()
	saved := commitContent(t, doc.ID, input, 200)
	t.Logf("mixed 4-fence commit: %v", time.Since(started))
	if saved.Body != body || saved.Version != base.Version+1 || saved.DocumentRevision != base.DocumentRevision+1 {
		t.Fatal("incorrect commit")
	}
	if replay := commitContent(t, doc.ID, input, 200); replay.Version != saved.Version || replay.DocumentRevision != saved.DocumentRevision {
		t.Fatal("duplicate receipt")
	}
	bad := "~~~mermaid\ninvalid\n~~~"
	for _, tc := range []struct {
		body   string
		status int
	}{
		{bad + "\n\n" + plantUMLBody(1001), 422},
		{plantUMLBody(1001) + "\n\n" + bad, 413},
	} {
		in := contentInput(saved, tc.body)
		commitContent(t, doc.ID, in, tc.status)
		current := readContent(t, doc.ID)
		if current.Body != saved.Body || current.Version != saved.Version || current.DocumentRevision != saved.DocumentRevision {
			t.Fatal("partial mixed commit")
		}
		var receipts int
		dbfx.QueryRow(t, "SELECT count(*) FROM document_operation WHERE issue_id=$1 AND mutation_id=$2", doc.ID, in.MutationID).Scan(&receipts)
		if receipts != 0 {
			t.Fatal("mixed failure created receipt")
		}
	}
}

func TestDocumentBatchCancelledCommit(t *testing.T) {
	doc := createTestDocument(t, "")
	base := readContent(t, doc.ID)
	input := contentInput(base, mermaidCommitBody()+"\n\n"+plantUMLBody(3))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var entered, aborted atomic.Int32
	wait := func(w http.ResponseWriter, r *http.Request) {
		if entered.Add(1) == 2 {
			cancel()
		}
		select {
		case <-r.Context().Done():
			aborted.Add(1)
		case <-time.After(6 * time.Second):
			t.Error("analyzer did not receive cancellation")
		}
		w.WriteHeader(503)
	}
	useMermaidAnalyzer(t, wait)
	usePlantUMLAnalyzer(t, wait)
	req := withURLParam(newRequest("POST", "/commit", input), "id", doc.ID)
	child, stop := context.WithCancel(req.Context())
	defer stop()
	done := context.AfterFunc(ctx, stop)
	defer done()
	testutil.Call(t, testHandler.CommitDocumentContent, req.WithContext(child)).Want(503)
	if ctx.Err() != context.Canceled || entered.Load() != 2 {
		t.Fatal("both subsets must start before cancellation")
	}
	deadline := time.Now().Add(time.Second)
	for aborted.Load() != 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if aborted.Load() != 2 {
		t.Fatal("cancellation did not propagate to both requests")
	}
	current := readContent(t, doc.ID)
	if current.Body != base.Body || current.Version != base.Version || current.DocumentRevision != base.DocumentRevision {
		t.Fatal("cancelled commit mutated document")
	}
	for _, table := range []string{"document_operation", "document_version_resource"} {
		var n int
		dbfx.QueryRow(t, "SELECT count(*) FROM "+table+" WHERE issue_id=$1", doc.ID).Scan(&n)
		if n != 0 {
			t.Fatalf("cancelled commit wrote to %s", table)
		}
	}
}
