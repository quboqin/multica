package handler

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func documentTokenRouter() http.Handler {
	r := chi.NewRouter()
	r.Use(middleware.Auth(testHandler.Queries, nil, nil, nil))
	r.Use(middleware.RequireWorkspaceMember(testHandler.Queries))
	r.Post("/api/issues", testHandler.CreateIssue)
	r.Get("/api/issues/{id}", testHandler.GetIssue)
	r.Put("/api/issues/{id}", testHandler.UpdateIssue)
	r.Post("/api/issues/{id}/comments", testHandler.CreateComment)
	r.Put("/api/documents/{id}/access", testHandler.UpdateDocumentAccess)
	r.Get("/api/documents/{id}/content", testHandler.GetDocumentContent)
	return r
}

func documentTaskToken(t *testing.T, taskID, runner string) string {
	t.Helper()
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='running', started_at=now() WHERE id=$1", taskID)
	task, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(taskID))
	if err != nil {
		t.Fatal(err)
	}
	token := "mat_document_" + taskID
	_, err = testHandler.Queries.CreateTaskToken(context.Background(), db.CreateTaskTokenParams{
		TokenHash: auth.HashToken(token), TaskID: task.ID, AgentID: task.AgentID,
		WorkspaceID: parseUUID(testWorkspaceID), UserID: parseUUID(runner),
		ExpiresAt: pgtype.Timestamptz{Time: time.Now().Add(time.Hour), Valid: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	dbfx.Cleanup(t, "DELETE FROM task_token WHERE task_id=$1", taskID)
	return token
}

func TestDocumentTaskTokenGrantorRevocation(t *testing.T) {
	doc := createTestDocument(t, "")
	runner := newWorkspaceMember(t, "token-runner")
	grantor := newWorkspaceMember(t, "grantor")
	agentID, _ := agentOnRuntimeOwnedBy(t, runner)
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": grantor, "role": "edit"}}, 1, 200)
	var comment CommentResponse
	testutil.Call(t, testHandler.CreateComment, withURLParam(newRequestAs(grantor, "POST", "/api/issues/"+doc.ID+"/comments", map[string]any{
		"content":      "[@Agent](mention://agent/" + agentID + ") review",
		"agent_grants": documentGrantInput(agentID, "edit"),
	}), "id", doc.ID)).Want(201).JSON(&comment)
	var taskID string
	dbfx.QueryRow(t, "SELECT id FROM agent_task_queue WHERE trigger_comment_id=$1", comment.ID).Scan(&taskID)
	dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE id=$1", taskID)
	token := documentTaskToken(t, taskID, runner)
	path := "/api/issues/" + doc.ID
	documentTokenRequest(t, token, "GET", path, nil).Want(200)
	documentTokenRequest(t, token, "PUT", path, map[string]any{"description": "allowed", "expected_document_revision": 1}).Want(200)
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": grantor, "role": "view"}}, 2, 200)
	documentTokenRequest(t, token, "GET", path, nil).Want(200)
	documentTokenRequest(t, token, "PUT", path, map[string]any{"description": "forbidden", "expected_document_revision": 2}).Want(403)
	shareDocument(t, doc.ID, "private", "view", nil, nil, 3, 200)
	documentTokenRequest(t, token, "GET", path, nil).Want(404)
	documentTokenRequest(t, token, "PUT", path, map[string]any{"description": "forbidden", "expected_document_revision": 2}).Want(404)
}

func TestDocumentTranslationTaskTokenIsReadOnly(t *testing.T) {
	doc := createTestDocument(t, "")
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "Selected text"), 200)
	agentID, _ := agentOnRuntimeOwnedBy(t, testUserID)
	id := translateSelection(t, testUserID, doc.ID, documentTranslationInput{
		AgentID: agentID, SourceVersion: saved.Version, Quote: "Selected", End: 8, TargetLanguage: "zh",
	}, 201)
	token := documentTaskToken(t, id, testUserID)
	documentTokenRequest(t, token, "GET", "/api/documents/"+doc.ID+"/content", nil).Want(200)
	// Even the document owner's runtime cannot use a translation token to write.
	documentTokenRequest(t, token, "PUT", "/api/issues/"+doc.ID, map[string]any{"description": "forbidden", "expected_document_revision": saved.Version}).Want(403)
	documentTokenRequest(t, token, "POST", "/api/issues/"+doc.ID+"/comments", map[string]any{"content": "forbidden"}).Want(403)
	if readContent(t, doc.ID).Body != saved.Body {
		t.Fatal("translation token changed content")
	}
}

func TestDocumentTranslationTaskTokenLosesAccessWithReader(t *testing.T) {
	doc := createTestDocument(t, "")
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "Selected text"), 200)
	reader := newWorkspaceMember(t, "translation-reader")
	runner := newWorkspaceMember(t, "translation-runner")
	agentID, _ := agentOnRuntimeOwnedBy(t, runner)
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": reader, "role": "view"}}, 1, 200)
	input := documentTranslationInput{AgentID: agentID, SourceVersion: saved.Version, Quote: "Selected", End: 8, TargetLanguage: "zh"}
	id := translateSelection(t, reader, doc.ID, input, 201)
	token := documentTaskToken(t, id, runner)
	path := "/api/documents/" + doc.ID + "/content"
	documentTokenRequest(t, token, "GET", path, nil).Want(200)
	documentTokenRequest(t, token, "POST", "/api/issues/"+doc.ID+"/comments", map[string]any{"content": "forbidden"}).Want(403)

	// Recheck the original reader while the same task is still running.
	shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
	documentTokenRequest(t, token, "GET", path, nil).Want(404)
	testutil.Call(t, testHandler.GetDocumentTranslation, translationRequest(reader, doc.ID, id)).Want(404)
	translateSelection(t, reader, doc.ID, input, 404)
	if current := readContent(t, doc.ID); current.Body != saved.Body || current.Version != saved.Version {
		t.Fatal("translation or revocation changed the saved document")
	}
}

func documentTokenRequest(t *testing.T, token, method, path string, body any) *testutil.Response {
	t.Helper()
	req := newRequest(method, path, body)
	req.Header.Set("Authorization", "Bearer "+token)
	// Client-supplied identities must not replace the token's binding.
	req.Header.Set("X-User-ID", testUserID)
	req.Header.Set("X-Task-ID", testUserID)
	req.Header.Set("X-Agent-ID", testUserID)
	req.Header.Set("X-Actor-Source", "member")
	return testutil.Call(t, documentTokenRouter().ServeHTTP, req)
}

func TestDocumentTaskTokenTerminalAndStanding(t *testing.T) {
	for _, terminal := range []string{"completed", "failed", "cancelled"} {
		t.Run(terminal, func(t *testing.T) {
			doc := createTestDocument(t, "")
			runner := newWorkspaceMember(t, "token-runner")
			agentID, _ := agentOnRuntimeOwnedBy(t, runner)
			taskID := mentionWithGrants(t, doc, agentID, documentGrantInput(agentID, "edit"), 201)
			token := documentTaskToken(t, taskID, runner)
			path := "/api/issues/" + doc.ID
			documentTokenRequest(t, token, "GET", path, nil).Want(200)
			documentTokenRequest(t, token, "PUT", path, map[string]any{"description": "token edit", "expected_document_revision": 1}).Want(200)
			edited := readContent(t, doc.ID)
			if edited.Body != "token edit" {
				t.Fatal("temporary edit grant failed to update the document")
			}
			dbfx.Exec(t, "UPDATE agent_task_queue SET status=$2 WHERE id=$1", taskID, terminal)
			// A new run of the same agent must not inherit the prior comment's grant.
			live := mentionWithGrants(t, doc, agentID, nil, 201)
			if live == taskID {
				t.Fatal("a new comment reused the terminal task")
			}
			liveToken := documentTaskToken(t, live, runner)
			documentTokenRequest(t, liveToken, "GET", path, nil).Want(404)
			documentTokenRequest(t, liveToken, "GET", "/api/documents/"+doc.ID+"/content", nil).Want(404)
			documentTokenRequest(t, liveToken, "PUT", path, map[string]any{"description": "inherited", "expected_document_revision": 2}).Want(404)
			shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": runner, "role": "view"}}, 1, 200)
			// Leave the token row in place: authorization must not depend on
			// asynchronous token cleanup completing before the next request.
			documentTokenRequest(t, token, "GET", path, nil).Want(401)
			documentTokenRequest(t, token, "PUT", path, map[string]any{"description": "late edit", "expected_document_revision": 2}).Want(401)
			documentTokenRequest(t, liveToken, "GET", path, nil).Want(200)
			documentTokenRequest(t, liveToken, "PUT", path, map[string]any{"description": "forbidden", "expected_document_revision": 2}).Want(403)
			if got := readContent(t, doc.ID); got.Body != edited.Body || got.Version != edited.Version {
				t.Fatal("denied writes changed the document")
			}
		})
	}
}

func TestDocumentTaskTokenRetryAndResourceBoundaries(t *testing.T) {
	doc := createTestDocument(t, "")
	child := createTestDocument(t, doc.ID)
	other := createTestDocument(t, "")
	runner := newWorkspaceMember(t, "token-runner")
	agentID, _ := agentOnRuntimeOwnedBy(t, runner)
	taskID := mentionWithGrants(t, doc, agentID, documentGrantInput(agentID, "edit"), 201)
	token := documentTaskToken(t, taskID, runner)
	documentTokenRequest(t, token, "GET", "/api/issues/"+doc.ID, nil).Want(200)
	for _, id := range []string{child.ID, other.ID} {
		documentTokenRequest(t, token, "GET", "/api/issues/"+id, nil).Want(404)
	}
	documentTokenRequest(t, token, "PUT", "/api/documents/"+doc.ID+"/access", map[string]any{"scope": "workspace", "expected_revision": 1}).Want(403)
	req := httptest.NewRequest("GET", "/api/issues/"+doc.ID, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Workspace-ID", testUserID)
	testutil.Call(t, documentTokenRouter().ServeHTTP, req).Want(403)
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='failed' WHERE id=$1", taskID)
	retry, err := testHandler.Queries.CreateRetryTask(context.Background(), db.CreateRetryTaskParams{
		ID: parseUUID(taskID), RuntimeMcpOverlay: []byte("{}"), RuntimeConnectedApps: []byte("[]"),
	})
	if err != nil {
		t.Fatal(err)
	}
	retryID := uuidToString(retry.ID)
	dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE id=$1", retryID)
	retryToken := documentTaskToken(t, retryID, runner)
	documentTokenRequest(t, retryToken, "GET", "/api/issues/"+doc.ID, nil).Want(404)
	documentTokenRequest(t, retryToken, "PUT", "/api/issues/"+doc.ID, map[string]any{"description": "forbidden", "expected_document_revision": 1}).Want(404)
	// Issuing a retry token does not revive the original token.
	documentTokenRequest(t, token, "GET", "/api/issues/"+doc.ID, nil).Want(401)
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", retryID)
	fresh := mentionWithGrants(t, doc, agentID, documentGrantInput(agentID, "view"), 201)
	if fresh == taskID || fresh == retryID {
		t.Fatal("explicit authorization reused a terminal task")
	}
	freshToken := documentTaskToken(t, fresh, runner)
	documentTokenRequest(t, freshToken, "GET", "/api/issues/"+doc.ID, nil).Want(200)
	documentTokenRequest(t, freshToken, "PUT", "/api/issues/"+doc.ID, map[string]any{"description": "forbidden", "expected_document_revision": 1}).Want(403)
	documentTokenRequest(t, freshToken, "GET", "/api/issues/"+doc.ID, nil).Want(200)
	documentTokenRequest(t, retryToken, "GET", "/api/issues/"+doc.ID, nil).Want(401)
}

func TestDocumentGrantMixedSquadKeepsPartialResult(t *testing.T) {
	doc := createTestDocument(t, "")
	runner := newWorkspaceMember(t, "mixed-runner")
	agentID, _ := agentOnRuntimeOwnedBy(t, runner)
	leader, _, _ := privateAgentTestFixture(t)
	squad := createCommentTriggerPreviewSquad(t, "Private document squad", leader)
	var comment CommentResponse
	testutil.Call(t, testHandler.CreateComment, withURLParam(newRequest("POST", "/api/issues/"+doc.ID+"/comments", map[string]any{
		"content":      "[@Allowed](mention://agent/" + agentID + ") [@Squad](mention://squad/" + squad + ") review",
		"agent_grants": documentGrantInput(agentID, "view"),
	}), "id", doc.ID)).Want(201).JSON(&comment)
	dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", doc.ID)
	assertDocumentGrantOutcome(t, comment, agentID, DispatchQueued)
	blocked := findCommentOutcome(t, comment.TriggerOutcomes, squad)
	if blocked.Status != DispatchBlocked || blocked.ReasonCode != ReasonInvocationNotAllowed {
		t.Fatalf("squad outcome %+v", blocked)
	}
	var taskID string
	dbfx.QueryRow(t, "SELECT id FROM agent_task_queue WHERE issue_id=$1 AND agent_id=$2", doc.ID, agentID).Scan(&taskID)
	token := documentTaskToken(t, taskID, runner)
	documentTokenRequest(t, token, "GET", "/api/issues/"+doc.ID, nil).Want(200)
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=$1 AND agent_id=$2", doc.ID, leader).Scan(&count)
	if count != 0 {
		t.Fatal("blocked squad was queued")
	}
	var comments []CommentResponse
	testutil.Call(t, testHandler.ListComments, withURLParam(newRequest("GET", "/api/issues/"+doc.ID+"/comments", nil), "id", doc.ID)).Want(200).JSON(&comments)
	for _, saved := range comments {
		if saved.ID == comment.ID {
			return
		}
	}
	t.Fatal("partial dispatch lost its saved comment")
}
