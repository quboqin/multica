package handler

import (
	"net/http"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestPluginDocumentAuthorizationAndVersionedWrites(t *testing.T) {
	installation := installPluginForAction(t, []string{"issues:read", "issues:write", "comments:read", "comments:write"})
	doc := createTestDocument(t, "")
	viewer := newWorkspaceMember(t, "plugin-document-viewer")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	outsider := newWorkspaceMember(t, "plugin-document-outsider")
	params := map[string]string{"issue_ref": doc.ID}
	request := func(user, method string, body any) *http.Request {
		r := pluginActionRequest(method, "/v1/issues/"+doc.ID, installation, body, params)
		r.Header.Set("X-User-ID", user)
		return r
	}
	testutil.Call(t, testHandler.GetPluginIssue, request(outsider, "GET", nil)).Want(404)
	testutil.Call(t, testHandler.ListPluginComments, request(outsider, "GET", nil)).Want(404)
	testutil.Call(t, testHandler.GetPluginIssue, request(viewer, "GET", nil)).Want(200)
	testutil.Call(t, testHandler.CreatePluginComment, request(viewer, "POST", map[string]any{"content": "unauthorized"})).Want(403)
	before := readContent(t, doc.ID)
	testutil.Call(t, testHandler.PatchPluginIssue, request(testUserID, "PATCH", map[string]any{"title": "Unversioned title"})).Want(412)
	after := readContent(t, doc.ID)
	if before.Version != after.Version || before.SourceHash != after.SourceHash {
		t.Fatal("generic plugin write created a document version")
	}
	token, err := testHandler.PluginService.IssueInstallToken(t.Context(), parseUUID(installation))
	if err != nil {
		t.Fatal(err)
	}
	testutil.Call(t, testHandler.GetPluginIssue, pluginInstallTokenRequest("GET", "/v1/issues/"+doc.ID, token, nil, params)).Want(404)
	shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
	testutil.Call(t, testHandler.GetPluginIssue, request(viewer, "GET", nil)).Want(404)
}

func TestPluginDocumentTranslationTranscriptRequiresRequester(t *testing.T) {
	installation := installPluginForAction(t, []string{"issues:read", "tasks:read"})
	doc := createTestDocument(t, "")
	source := readContent(t, doc.ID)
	agent, _ := agentOnRuntimeOwnedBy(t, testUserID)
	task := translateSelection(t, testUserID, doc.ID, documentTranslationInput{AgentID: agent, SourceVersion: source.Version, Quote: "Original", Start: 0, End: 8, TargetLanguage: "zh"}, 201)
	viewer := newWorkspaceMember(t, "plugin-translation-viewer")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	request := func(user string) *http.Request {
		r := pluginActionRequest("GET", "/v1/tasks/"+task+"/messages", installation, nil, map[string]string{"task_id": task})
		r.Header.Set("X-User-ID", user)
		return r
	}
	testutil.Call(t, testHandler.ListPluginTaskMessages, request(testUserID)).Want(200)
	testutil.Call(t, testHandler.ListPluginTaskMessages, request(viewer)).Want(404)
	token, err := testHandler.PluginService.IssueInstallToken(t.Context(), parseUUID(installation))
	if err != nil {
		t.Fatal(err)
	}
	testutil.Call(t, testHandler.ListPluginTaskMessages, pluginInstallTokenRequest("GET", "/v1/tasks/"+task+"/messages", token, nil, map[string]string{"task_id": task})).Want(404)
}
