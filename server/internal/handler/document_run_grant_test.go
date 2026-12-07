package handler

import (
	"context"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestDocumentRetryDoesNotInheritSingleRunGrant(t *testing.T) {
	doc := createTestDocument(t, "")
	runner := newWorkspaceMember(t, "retry-runner")
	agentID, agent := agentOnRuntimeOwnedBy(t, runner)
	agent.taskID = mentionWithGrants(t, doc, agentID, []map[string]string{
		{"agent_id": agentID, "permission": "edit"},
	}, 201)
	read := func(caller agentCaller) *testutil.Response {
		t.Helper()
		return testutil.Call(t, testHandler.GetIssue, caller.as(withURLParam(
			newRequestAs(runner, "GET", "/api/issues/"+doc.ID, nil), "id", doc.ID,
		)))
	}
	read(agent).Want(200)
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='failed' WHERE id=$1", agent.taskID)
	read(agent).Want(404)
	retry, err := testHandler.Queries.CreateRetryTask(context.Background(), db.CreateRetryTaskParams{
		ID: parseUUID(agent.taskID), RuntimeMcpOverlay: []byte("{}"), RuntimeConnectedApps: []byte("[]"),
	})
	if err != nil {
		t.Fatalf("create retry using production query: %v", err)
	}
	dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE id=$1", uuidToString(retry.ID))
	if retry.ID == parseUUID(agent.taskID) {
		t.Fatal("retry must be a distinct task")
	}
	agent.taskID = uuidToString(retry.ID)
	read(agent).Want(404)
}
