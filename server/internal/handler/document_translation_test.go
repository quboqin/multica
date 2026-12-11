package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestDocumentTranslationNestedReadOnlySelection(t *testing.T) {
	doc := createTestDocument(t, "")
	root, column, block := uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7())
	child := documentcontent.Header + "\n\n<!-- multica:block " + block + " -->\nBefore 😀 **你好** after\n"
	payload, _ := json.Marshal(map[string]any{"schemaVersion": 1, "id": root, "columns": []map[string]string{{"id": column, "body": child}}})
	body := documentcontent.Header + "\n\n<!-- multica:block " + root + " -->\n" + documentcontent.Fence("multica-columns", string(payload))
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	reader := newWorkspaceMember(t, "nested-reader")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": reader, "role": "view"}}, 1, 200)
	agentID, _ := agentOnRuntimeOwnedBy(t, testUserID)
	input := documentTranslationInput{AgentID: agentID, SourceVersion: saved.Version, BlockID: block, Quote: "你好", Start: 10, End: 12, TargetLanguage: "en"}
	id := translateSelection(t, reader, doc.ID, input, 201)
	task, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(id))
	if err != nil {
		t.Fatal(err)
	}
	context, valid := service.ReadDocumentTranslation(task)
	if !valid || context.Quote != "你好" || context.BlockID != block || strings.Contains(string(task.Context), "Before") {
		t.Fatal("nested selection included unselected source")
	}
	bad := input
	bad.BlockID = root
	translateSelection(t, reader, doc.ID, bad, 409)
	bad = input
	bad.Start--
	translateSelection(t, reader, doc.ID, bad, 409)
	if readContent(t, doc.ID).Body != saved.Body {
		t.Fatal("read-only translation changed source")
	}
}

func translateSelection(t *testing.T, user, id string, input documentTranslationInput, status int) string {
	t.Helper()
	var out struct {
		TaskID string `json:"task_id"`
	}
	response := testutil.Call(t, testHandler.CreateDocumentTranslation, withURLParam(newRequestAs(user, "POST", "/api/documents/"+id+"/translations", input), "id", id)).Want(status)
	if status == 201 {
		response.JSON(&out)
	}
	return out.TaskID
}
func translationRequest(user, doc, task string) *http.Request {
	return withURLParams(newRequestAs(user, "GET", "/api/documents/"+doc+"/translations/"+task, nil), "id", doc, "taskId", task)
}

func translationMessagesRequest(user, doc, task string) *http.Request {
	req := translationRequest(user, doc, task)
	return req.WithContext(middleware.SetMemberContext(req.Context(), testWorkspaceID, db.Member{}))
}

func TestDocumentTranslationSelectionGrantAndResult(t *testing.T) {
	doc := createTestDocument(t, "")
	base := readContent(t, doc.ID)
	saved := commitContent(t, doc.ID, contentInput(base, "你好 世界 secret unselected"), 200)
	agentID, _ := agentOnRuntimeOwnedBy(t, testUserID)
	input := documentTranslationInput{AgentID: agentID, SourceVersion: saved.Version, Quote: "你好", Start: 0, End: 2, TargetLanguage: "en"}
	bad := input
	bad.Quote = "not in the saved document"
	translateSelection(t, testUserID, doc.ID, bad, 409)
	id := translateSelection(t, testUserID, doc.ID, input, 201)
	task, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(id))
	if err != nil {
		t.Fatal(err)
	}
	if !service.IsDocumentTranslation(task) || strings.Contains(string(task.Context), "secret unselected") || task.WorkflowStep.Valid {
		t.Fatalf("unexpected translation context: %s", task.Context)
	}
	grant, err := testHandler.Queries.GetDocumentRunGrant(context.Background(), db.GetDocumentRunGrantParams{TaskID: task.ID, IssueID: parseUUID(doc.ID), WorkspaceID: parseUUID(testWorkspaceID)})
	if err != nil || grant.Permission != "view" || grant.GrantedBy != parseUUID(testUserID) {
		t.Fatalf("grant %+v %v", grant, err)
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='running',started_at=now() WHERE id=$1", id)
	result, _ := json.Marshal(protocol.TaskCompletedPayload{Output: "Hello"})
	_, _, err = testHandler.TaskService.CompleteTaskWithTransition(context.Background(), task.ID, result, "", "", "", false, "", "")
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	testutil.Call(t, testHandler.GetDocumentTranslation, translationRequest(testUserID, doc.ID, id)).Want(200).JSON(&out)
	if out["output"] != "Hello" || out["quote"] != "你好" {
		t.Fatalf("result %+v", out)
	}
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM comment WHERE issue_id=$1", doc.ID).Scan(&count)
	if count != 0 || readContent(t, doc.ID).Body != saved.Body {
		t.Fatal("translation changed document/comments")
	}
	task, _ = testHandler.Queries.GetAgentTask(context.Background(), task.ID)
	if taskToResponse(task, testWorkspaceID).Result != nil {
		t.Fatal("generic task projection leaked translation")
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET session_id='private-translation-session',work_dir='/private-translation' WHERE id=$1", id)
	if _, err := testHandler.Queries.GetLastTaskSession(context.Background(), db.GetLastTaskSessionParams{AgentID: task.AgentID, IssueID: task.IssueID}); err == nil {
		t.Fatal("ordinary execution can resume a private translation session")
	}
	if rerunSourceMatchesTaskScope(task, task) {
		t.Fatal("translation is eligible as an exact rerun source")
	}
	testutil.Call(t, testHandler.RerunIssue, withURLParam(newRequest("POST", "/api/issues/"+doc.ID+"/rerun", map[string]string{"task_id": id}), "id", doc.ID)).Want(400)
	reader := newWorkspaceMember(t, "translation-reader")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": reader, "role": "view"}}, 1, 200)
	testutil.Call(t, testHandler.GetDocumentTranslation, translationRequest(reader, doc.ID, id)).Want(404)
	testutil.Call(t, testHandler.ListTaskMessagesByUser, translationMessagesRequest(reader, doc.ID, id)).Want(404)
	testutil.Call(t, testHandler.ListTaskMessagesByUser, translationMessagesRequest(testUserID, doc.ID, id)).Want(200)
	cancel := translationRequest(reader, doc.ID, id)
	cancel.Method = "POST"
	testutil.Call(t, testHandler.CancelDocumentTranslation, cancel).Want(404)
	input.Quote = "世界"
	input.Start = 3
	input.End = 5
	id = translateSelection(t, reader, doc.ID, input, 201)
	cancel = translationRequest(reader, doc.ID, id)
	cancel.Method = "POST"
	testutil.Call(t, testHandler.CancelDocumentTranslation, cancel).Want(200)
	task, _ = testHandler.Queries.GetAgentTask(context.Background(), parseUUID(id))
	if task.Status != "cancelled" {
		t.Fatal("translation was not cancelled")
	}
	id = translateSelection(t, reader, doc.ID, input, 201)
	shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
	testutil.Call(t, testHandler.GetDocumentTranslation, translationRequest(reader, doc.ID, id)).Want(404)
	testutil.Call(t, testHandler.ListTaskMessagesByUser, translationMessagesRequest(reader, doc.ID, id)).Want(404)
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='dispatched',dispatched_at=now() WHERE id=$1", id)
	task, _ = testHandler.Queries.GetAgentTask(context.Background(), parseUUID(id))
	runtime, _ := testHandler.Queries.GetAgentRuntime(context.Background(), task.RuntimeID)
	request := newOwnerDaemonRequest("POST", "/claim", nil)
	request.Header.Set("X-Client-Capabilities", protocol.DaemonCapabilityDocumentTranslationV1)
	_, _, _, _, _, failure := testHandler.buildClaimedTaskResponse(request, &task, runtime, uuidToString(task.RuntimeID), testWorkspaceID)
	if failure == nil {
		t.Fatal("translation started after the requester lost access")
	}
}

func TestDocumentTranslationClaimFailureAndNoRetry(t *testing.T) {
	doc := createTestDocument(t, "")
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "Selected private rest"), 200)
	agentID, _ := agentOnRuntimeOwnedBy(t, testUserID)
	input := documentTranslationInput{AgentID: agentID, SourceVersion: saved.Version, Quote: "Selected", End: 8, TargetLanguage: "zh"}
	id := translateSelection(t, testUserID, doc.ID, input, 201)
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='dispatched',dispatched_at=now() WHERE id=$1", id)
	task, _ := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(id))
	runtime, _ := testHandler.Queries.GetAgentRuntime(context.Background(), task.RuntimeID)
	request := newOwnerDaemonRequest("POST", "/claim", nil)
	request.Header.Set("X-Client-Capabilities", protocol.DaemonCapabilityDocumentTranslationV1)
	response, _, _, _, _, failure := testHandler.buildClaimedTaskResponse(request, &task, runtime, uuidToString(task.RuntimeID), testWorkspaceID)
	if failure != nil {
		t.Fatalf("claim %+v", failure)
	}
	raw, _ := json.Marshal(response)
	if !strings.Contains(response.TranslationPrompt, "Selected") || strings.Contains(string(raw), "private rest") || response.PriorSessionID != "" || len(response.Repos) > 0 {
		t.Fatalf("claim exposed unrelated context or reused session: %s", raw)
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='running',started_at=now() WHERE id=$1", id)
	_, _, err := testHandler.TaskService.FailTaskWithTransition(context.Background(), task.ID, "translation failed", "", "", "", "provider_network", false, "", "")
	if err != nil {
		t.Fatal(err)
	}
	var comments, retries int
	dbfx.QueryRow(t, "SELECT count(*) FROM comment WHERE issue_id=$1", doc.ID).Scan(&comments)
	dbfx.QueryRow(t, "SELECT count(*) FROM agent_task_queue WHERE retry_of_task_id=$1", id).Scan(&retries)
	if comments != 0 || retries != 0 {
		t.Fatalf("failure created %d comments, %d retries", comments, retries)
	}
	id = translateSelection(t, testUserID, doc.ID, input, 201)
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='dispatched',dispatched_at=now() WHERE id=$1", id)
	task, _ = testHandler.Queries.GetAgentTask(context.Background(), parseUUID(id))
	request.Header.Del("X-Client-Capabilities")
	_, _, _, _, _, failure = testHandler.buildClaimedTaskResponse(request, &task, runtime, uuidToString(task.RuntimeID), testWorkspaceID)
	if failure == nil {
		t.Fatal("old runtime received a translation as an issue run")
	}
}
