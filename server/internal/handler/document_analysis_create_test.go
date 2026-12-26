package handler

import (
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestDocumentCreateMermaidAuthority(t *testing.T) {
	prepareDocumentStatuses(t)
	count, status, response := int64(1000), "counted", 200
	calls := 0
	useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		body, _ := io.ReadAll(r.Body)
		if response != 200 {
			w.WriteHeader(response)
			return
		}
		mermaidReply(w, string(body), count, status)
	})
	for _, tc := range []struct {
		name, status   string
		count          int64
		response, want int
	}{
		{"valid", "counted", 1000, 200, 201}, {"capacity", "counted", 1001, 200, 413},
		{"invalid", "invalid", 0, 200, 422}, {"unavailable", "counted", 0, 503, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			count, status, response = tc.count, tc.status, tc.response
			title := t.Name()
			body := map[string]any{"kind": "doc", "title": title, "description": mermaidCommitBody(), "allow_duplicate": true}
			result := testutil.Call(t, testHandler.CreateIssue, newRequest("POST", "/api/issues", body)).Want(tc.want)
			if tc.want == 201 {
				var doc IssueResponse
				result.JSON(&doc)
				dbfx.Cleanup(t, "DELETE FROM document_access WHERE issue_id=$1", doc.ID)
				dbfx.Cleanup(t, "DELETE FROM document_version WHERE issue_id=$1", doc.ID)
				dbfx.Cleanup(t, "DELETE FROM issue WHERE id=$1", doc.ID)
			} else {
				var n int
				dbfx.QueryRow(t, "SELECT count(*) FROM issue WHERE workspace_id=$1 AND title=$2", testWorkspaceID, title).Scan(&n)
				if n != 0 {
					t.Fatal("rejected analysis created an issue")
				}
			}
		})
	}
	if calls != 4 {
		t.Fatalf("analysis calls=%d", calls)
	}
}

func TestDocumentCreateRechecksActorAfterAnalysis(t *testing.T) {
	prepareDocumentStatuses(t)
	user := newWorkspaceMember(t, "create-analysis-revoked")
	calls := 0
	useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		dbfx.Exec(t, "DELETE FROM member WHERE workspace_id=$1 AND user_id=$2", testWorkspaceID, user)
		body, _ := io.ReadAll(r.Body)
		mermaidReply(w, string(body), 3, "counted")
	})
	input := map[string]any{"kind": "doc", "title": t.Name(), "description": mermaidCommitBody()}
	testutil.Call(t, testHandler.CreateIssue, newRequestAs(user, "POST", "/api/issues", input)).Want(403)
	testutil.Call(t, testHandler.CreateIssue, newRequestAs(user, "POST", "/api/issues", input)).Want(403)
	if calls != 1 {
		t.Fatalf("unauthorized creation reached analysis: calls=%d", calls)
	}
	var n int
	dbfx.QueryRow(t, "SELECT count(*) FROM issue WHERE workspace_id=$1 AND title=$2", testWorkspaceID, t.Name()).Scan(&n)
	if n != 0 {
		t.Fatal("revoked actor created a document")
	}
}

func TestDocumentCreateRechecksParentAfterAnalysis(t *testing.T) {
	parent := createTestDocument(t, "")
	calls := 0
	useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		dbfx.Exec(t, "DELETE FROM issue WHERE id=$1", parent.ID)
		body, _ := io.ReadAll(r.Body)
		mermaidReply(w, string(body), 3, "counted")
	})
	input := map[string]any{"kind": "doc", "title": t.Name(), "parent_issue_id": parent.ID, "description": mermaidCommitBody()}
	testutil.Call(t, testHandler.CreateIssue, newRequest("POST", "/api/issues", input)).Want(400)
	if calls != 1 {
		t.Fatalf("owner could not reach analysis: calls=%d", calls)
	}
	var n int
	dbfx.QueryRow(t, "SELECT count(*) FROM issue WHERE workspace_id=$1 AND title=$2", testWorkspaceID, t.Name()).Scan(&n)
	if n != 0 {
		t.Fatal("creation used a deleted parent")
	}
}

func TestDocumentCreateUsesCurrentTaskGrant(t *testing.T) {
	parent := createTestDocument(t, "")
	runner := newWorkspaceMember(t, "create-token-runner")
	agentID, _ := agentOnRuntimeOwnedBy(t, runner)
	taskID := mentionWithGrants(t, parent, agentID, documentGrantInput(agentID, "edit"), 201)
	token := documentTaskToken(t, taskID, runner)
	calls, revoke := 0, false
	useMermaidAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		if revoke {
			dbfx.Exec(t, "DELETE FROM document_run_grant WHERE task_id=$1", taskID)
		}
		body, _ := io.ReadAll(r.Body)
		mermaidReply(w, string(body), 3, "counted")
	})
	input := map[string]any{"kind": "doc", "title": t.Name(), "parent_issue_id": parent.ID, "description": mermaidCommitBody()}
	var child IssueResponse
	documentTokenRequest(t, token, "POST", "/api/issues", input).Want(201).JSON(&child)
	dbfx.Cleanup(t, "DELETE FROM document_collaborator WHERE issue_id=$1", child.ID)
	dbfx.Cleanup(t, "DELETE FROM document_access WHERE issue_id=$1", child.ID)
	dbfx.Cleanup(t, "DELETE FROM document_version WHERE issue_id=$1", child.ID)
	dbfx.Cleanup(t, "DELETE FROM issue WHERE id=$1", child.ID)
	var owner string
	dbfx.QueryRow(t, "SELECT owner_id FROM document_access WHERE issue_id=$1", child.ID).Scan(&owner)
	if owner != testUserID {
		t.Fatal("creation changed the originating member's ownership")
	}
	revoke = true
	input["title"] = t.Name() + " revoked"
	documentTokenRequest(t, token, "POST", "/api/issues", input).Want(400)
	documentTokenRequest(t, token, "POST", "/api/issues", input).Want(400)
	if calls != 2 {
		t.Fatalf("revoked task reached analysis again: calls=%d", calls)
	}
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM issue WHERE workspace_id=$1 AND title=$2", testWorkspaceID, input["title"]).Scan(&count)
	if count != 0 {
		t.Fatal("revoked task created a child")
	}
}

func TestDocumentCreatePrivateMermaid(t *testing.T) {
	endpoint := os.Getenv("MULTICA_MERMAID_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private parser")
	}
	previous := testHandler.IssueService.MermaidAnalysisURL
	testHandler.IssueService.MermaidAnalysisURL = endpoint
	t.Cleanup(func() { testHandler.IssueService.MermaidAnalysisURL = previous })
	prepareDocumentStatuses(t)
	var source strings.Builder
	source.WriteString("```mermaid\nflowchart LR\n")
	for i := 0; i < 1000; i++ {
		source.WriteString("n" + strconv.Itoa(i) + "\n")
	}
	input := map[string]any{"kind": "doc", "title": t.Name(), "description": source.String() + "```\n"}
	started := time.Now()
	var doc IssueResponse
	testutil.Call(t, testHandler.CreateIssue, newRequest("POST", "/api/issues", input)).Want(201).JSON(&doc)
	t.Logf("1000-element actual creation including analysis: %s", time.Since(started))
	dbfx.Cleanup(t, "DELETE FROM document_access WHERE issue_id=$1", doc.ID)
	dbfx.Cleanup(t, "DELETE FROM document_version WHERE issue_id=$1", doc.ID)
	dbfx.Cleanup(t, "DELETE FROM issue WHERE id=$1", doc.ID)
	if readContent(t, doc.ID).Body != input["description"] {
		t.Fatal("creation changed the analyzed bytes")
	}
	input["title"] = t.Name() + " over limit"
	input["description"] = source.String() + "extra\n```\n"
	testutil.Call(t, testHandler.CreateIssue, newRequest("POST", "/api/issues", input)).Want(413)
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM issue WHERE workspace_id=$1 AND title=$2", testWorkspaceID, input["title"]).Scan(&count)
	if count != 0 {
		t.Fatal("over-limit creation left a document")
	}
}
