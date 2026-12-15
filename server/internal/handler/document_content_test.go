package handler

import (
	"context"
	"fmt"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

func readContent(t *testing.T, id string) documentContentResponse {
	t.Helper()
	var out documentContentResponse
	testutil.Call(t, testHandler.GetDocumentContent, withURLParam(newRequest("GET", "/api/documents/"+id+"/content", nil), "id", id)).Want(200).JSON(&out)
	return out
}

func commitContent(t *testing.T, id string, input documentCommitInput, status int) documentContentResponse {
	t.Helper()
	response := testutil.Call(t, testHandler.CommitDocumentContent, withURLParam(newRequest("POST", "/api/documents/"+id+"/content/commit", input), "id", id)).Want(status)
	var out documentContentResponse
	if status == 200 {
		response.JSON(&out)
	}
	return out
}

func contentInput(base documentContentResponse, body string) documentCommitInput {
	return documentCommitInput{MutationID: uuidToString(dbid.NewV7()), BaseVersion: base.Version, ExpectedDocumentRevision: base.DocumentRevision, Body: body, DocumentFormat: documentcontent.Format(body)}
}

func TestDocumentReplacementRequiresConfirmedVersion(t *testing.T) {
	doc := createTestDocument(t, "")
	base := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "first\n\nlast"), 200)
	input := contentInput(base, "replacement\n\nlast")
	input.RequireCurrentVersion = true
	remote := commitContent(t, doc.ID, contentInput(base, "first\n\nremote last"), 200)
	commitContent(t, doc.ID, input, 409)
	if current := readContent(t, doc.ID); current.Body != remote.Body || current.Version != remote.Version {
		t.Fatal("stale replacement changed the document")
	}
	confirmed := contentInput(remote, input.Body)
	confirmed.RequireCurrentVersion = true
	saved := commitContent(t, doc.ID, confirmed, 200)
	next := commitContent(t, doc.ID, contentInput(saved, "later"), 200)
	replay := commitContent(t, doc.ID, confirmed, 200)
	if replay.Version != saved.Version || readContent(t, doc.ID).Version != next.Version {
		t.Fatal("lost-response replay overwrote a later save")
	}
	confirmed.RequireCurrentVersion = false
	commitContent(t, doc.ID, confirmed, 409)
	current := readContent(t, doc.ID)
	testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+doc.ID, map[string]any{"title": "Title changed after confirmation"}), "id", doc.ID)).Want(200)
	titleOnly := readContent(t, doc.ID)
	if titleOnly.DocumentRevision != current.DocumentRevision || titleOnly.Version == current.Version {
		t.Fatal("title-only version fixture did not preserve the content revision")
	}
	stale := contentInput(current, "replace after title change")
	stale.RequireCurrentVersion = true
	commitContent(t, doc.ID, stale, 409)
}

func TestDocumentContentDiagramValidationAndMerge(t *testing.T) {
	doc := createTestDocument(t, "")
	id := uuidToString(dbid.NewV7())
	body := documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n" + documentcontent.Fence("multica-diagram",
		`{"schemaVersion":1,"id":"`+id+`","kind":"flowchart","nodes":[{"id":"n","type":"rectangle","label":"Start","position":{"x":0,"y":0},"width":180,"height":100}],"edges":[],"future":900719925474099312345}`)
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	commitContent(t, doc.ID, contentInput(saved, strings.Replace(body, `"width":180`, `"width":-1`, 1)), 422)
	if current := readContent(t, doc.ID); current.Body != body || current.Version != saved.Version {
		t.Fatal("invalid diagram changed saved source")
	}
	commitContent(t, doc.ID, contentInput(saved, strings.Replace(body, `"x":0`, `"x":42`, 1)), 200)
	merged := commitContent(t, doc.ID, contentInput(saved, strings.Replace(body, `"label":"Start"`, `"label":"开始"`, 1)), 200)
	if !strings.Contains(merged.Body, `"x":42`) || !strings.Contains(merged.Body, `"label":"开始"`) || !strings.Contains(merged.Body, "900719925474099312345") {
		t.Fatal("disjoint diagram edits or unknown bytes were lost")
	}
}

func TestDocumentContentWhiteboardResources(t *testing.T) {
	store := documentResourceStorage(t)
	doc := createTestDocument(t, "")
	attachmentID := documentResourceUpload(t, store, "", documentResourcePNG(t))
	id := uuidToString(dbid.NewV7())
	body := documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n" + documentcontent.Fence("multica-diagram",
		`{"schemaVersion":1,"id":"`+id+`","kind":"excalidraw","elements":[{"id":"image","type":"image","x":0,"y":0,"width":100,"height":100,"fileId":"file"}],"appState":{},"files":{"file":{"attachmentId":"`+attachmentID+`"}}}`)
	base := readContent(t, doc.ID)
	commitContent(t, doc.ID, contentInput(base, strings.Replace(body, attachmentID, uuidToString(dbid.NewV7()), 1)), 404)
	if current := readContent(t, doc.ID); current.Version != base.Version {
		t.Fatal("missing resource changed source")
	}
	dbfx.Exec(t, "UPDATE attachment SET content_type='text/plain' WHERE id=$1", attachmentID)
	commitContent(t, doc.ID, contentInput(base, body), 422)
	dbfx.Exec(t, "UPDATE attachment SET content_type='image/png' WHERE id=$1", attachmentID)
	commitContent(t, doc.ID, contentInput(base, strings.Replace(body, `"attachmentId":`, `"mimeType":"image/jpeg","attachmentId":`, 1)), 422)
	saved := commitContent(t, doc.ID, contentInput(base, body), 200)
	var linked string
	dbfx.QueryRow(t, "SELECT issue_id::text FROM attachment WHERE id=$1", attachmentID).Scan(&linked)
	if linked != doc.ID || saved.Body != body {
		t.Fatal("scene resource was not bound with body")
	}
	commitContent(t, doc.ID, contentInput(saved, strings.Replace(body, `"appState":{}`, `"appState":{"scrollX":1}`, 1)), 422)
	if current := readContent(t, doc.ID); current.Body != body || current.Version != saved.Version {
		t.Fatal("invalid scene changed source")
	}
}

func TestDocumentContentCalculatesSavedSheetAndReplay(t *testing.T) {
	doc := createTestDocument(t, "")
	base := readContent(t, doc.ID)
	id := uuidToString(dbid.NewV7())
	body := documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n```multica-sheet\n" +
		`{"schemaVersion":1,"id":"` + id + `","rows":["r"],"columns":["a","b"],"cells":{"r:a":{"type":"number","value":2},"r:b":{"formula":"=A1+3"}}}` + "\n```\n"
	input := contentInput(base, body)
	saved := commitContent(t, doc.ID, input, 200)
	for _, snapshot := range []documentContentResponse{saved, readContent(t, doc.ID), commitContent(t, doc.ID, input, 200)} {
		if snapshot.Sheets[id].Cells["r:b"].Display != "5" || snapshot.SourceHash != documentcontent.Hash(body) || snapshot.Body != body || snapshot.Version != saved.Version {
			t.Fatalf("wrong saved calculation: %+v", snapshot)
		}
	}
	changed := strings.Replace(body, `"value":2`, `"value":4`, 1)
	next := commitContent(t, doc.ID, contentInput(saved, changed), 200)
	if next.Sheets[id].Cells["r:b"].Display != "7" || next.SourceHash == saved.SourceHash {
		t.Fatal("calculation was not bound to the new source")
	}
	var historical struct {
		Body       string                                      `json:"body"`
		SourceHash string                                      `json:"source_hash"`
		Sheets     map[string]documentcontent.SheetCalculation `json:"sheets"`
	}
	testutil.Call(t, testHandler.GetDocumentVersion, withURLParams(newRequest("GET", "/api/documents/"+doc.ID+"/versions/"+fmt.Sprint(saved.Version), nil), "id", doc.ID, "version", fmt.Sprint(saved.Version))).Want(200).JSON(&historical)
	if historical.Body != body || historical.SourceHash != saved.SourceHash || historical.Sheets[id].Cells["r:b"].Display != "5" {
		t.Fatal("history displayed current sheet values")
	}
	invalid := strings.Replace(changed, `"value":4`, `"value":null`, 1)
	commitContent(t, doc.ID, contentInput(next, invalid), 422)
	if current := readContent(t, doc.ID); current.Body != changed || current.Version != next.Version {
		t.Fatal("invalid sheet changed saved source")
	}
	issue, err := testHandler.Queries.GetIssue(context.Background(), parseUUID(doc.ID))
	if err != nil {
		t.Fatal(err)
	}
	testutil.Call(t, testHandler.RestoreDocumentVersion, withURLParams(newRequest("POST", "/api/documents/"+doc.ID+"/versions/restore", map[string]any{"expected_revision": issue.Revision, "document_format": 1}), "id", doc.ID, "version", fmt.Sprint(saved.Version))).Want(200)
	restored := readContent(t, doc.ID)
	if restored.Body != body || restored.Sheets[id].Cells["r:b"].Display != "5" || restored.SourceHash != saved.SourceHash {
		t.Fatal("restored sheet did not recalculate from its historical source")
	}
}

func TestDocumentContentBindsUploadsAtomically(t *testing.T) {
	doc := createTestDocument(t, "")
	attachmentID := unlinkedIssueAttachment(t, "")
	base := readContent(t, doc.ID)
	input := contentInput(base, "![image](https://example.test/shot.png)")
	input.AttachmentIDs = []string{attachmentID}
	name := "document_upload_failure_" + strings.ReplaceAll(attachmentID, "-", "")
	dbfx.Exec(t, fmt.Sprintf(`CREATE FUNCTION %s() RETURNS trigger LANGUAGE plpgsql AS $fn$
	BEGIN IF NEW.id = '%s' AND NEW.issue_id IS NOT NULL THEN RAISE EXCEPTION 'upload binding failure'; END IF; RETURN NEW; END $fn$`, name, attachmentID))
	dbfx.Exec(t, fmt.Sprintf("CREATE TRIGGER %s BEFORE UPDATE ON attachment FOR EACH ROW EXECUTE FUNCTION %s()", name, name))
	t.Cleanup(func() {
		dbfx.Exec(t, fmt.Sprintf("DROP TRIGGER IF EXISTS %s ON attachment", name))
		dbfx.Exec(t, fmt.Sprintf("DROP FUNCTION IF EXISTS %s()", name))
	})
	commitContent(t, doc.ID, input, 500)
	if current := readContent(t, doc.ID); current.Body != base.Body || current.Version != base.Version {
		t.Fatal("failed upload binding committed the body")
	}
	dbfx.Exec(t, fmt.Sprintf("DROP TRIGGER %s ON attachment", name))
	saved := commitContent(t, doc.ID, input, 200)
	var linked string
	dbfx.QueryRow(t, "SELECT issue_id::text FROM attachment WHERE id=$1", attachmentID).Scan(&linked)
	if linked != doc.ID {
		t.Fatal("upload was not attached to the saved document")
	}
	if replay := commitContent(t, doc.ID, input, 200); replay.Version != saved.Version {
		t.Fatal("upload replay created another version")
	}
}

func TestDocumentContentReceiptsAndLegacyProtection(t *testing.T) {
	doc := createTestDocument(t, "")
	body := documentcontent.Header + "\n\n<!-- multica:block " + uuidToString(dbid.NewV7()) + " -->\n# Preserved\n"
	input := contentInput(readContent(t, doc.ID), body)
	first := commitContent(t, doc.ID, input, 200)
	if first.Body != body || first.DocumentFormat != 1 || first.DocumentRevision != 2 || first.Version != 2 || first.SourceHash != documentcontent.Hash(body) {
		t.Fatalf("bad snapshot: %+v", first)
	}
	next := commitContent(t, doc.ID, contentInput(first, strings.Replace(body, "Preserved", "Next", 1)), 200)
	replay := commitContent(t, doc.ID, input, 200)
	if replay.Body != first.Body || replay.Version != first.Version || replay.DocumentRevision != first.DocumentRevision || replay.Merged != first.Merged {
		t.Fatal("receipt did not return original confirmation")
	}
	input.Body = strings.Replace(body, "Preserved", "Different", 1)
	commitContent(t, doc.ID, input, 409)
	if current := readContent(t, doc.ID); current.Version != next.Version || current.Body != next.Body {
		t.Fatal("replay changed current source")
	}
	testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+doc.ID, map[string]any{"description": "lossy old client", "expected_document_revision": next.DocumentRevision}), "id", doc.ID)).Want(412)
	tx, err := testPool.Begin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	q := testHandler.Queries.WithTx(tx)
	if err := q.AuthorizeDocumentWrite(context.Background(), fmt.Sprintf("%s:%d", doc.ID, next.DocumentRevision)); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(context.Background(), "UPDATE issue SET description='old backend loss' WHERE id=$1", doc.ID); err == nil {
		t.Fatal("database accepted an old format-unaware writer")
	}
	_ = tx.Rollback(context.Background())
	if readContent(t, doc.ID).Body != next.Body {
		t.Fatal("legacy write damaged source")
	}
	// A source-aware restore can deliberately return to a plain historical
	// snapshot and later restore the complete structured source again.
	for _, step := range []struct {
		version    int64
		capability bool
		status     int
	}{{1, false, 412}, {1, true, 200}, {2, false, 412}, {2, true, 200}} {
		issue, err := testHandler.Queries.GetIssue(context.Background(), parseUUID(doc.ID))
		if err != nil {
			t.Fatal(err)
		}
		input := map[string]any{"expected_revision": issue.Revision}
		if step.capability {
			input["document_format"] = 1
		}
		testutil.Call(t, testHandler.RestoreDocumentVersion, withURLParams(newRequest("POST", "/api/documents/"+doc.ID+"/versions/restore", input), "id", doc.ID, "version", fmt.Sprint(step.version))).Want(step.status)
	}
	if readContent(t, doc.ID).Body != body {
		t.Fatal("restore lost structured source")
	}
}

func TestDocumentContentConcurrentCommitsMergeAndConflict(t *testing.T) {
	doc := createTestDocument(t, "")
	block := func(id, body string) string { return "<!-- multica:block " + id + " -->\n" + body + "\n\n" }
	a, b := uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7())
	body := documentcontent.Header + "\n\n" + block(a, "alpha") + block(b, "beta")
	base := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	inputs := []documentCommitInput{
		contentInput(base, strings.Replace(body, "alpha", "ALPHA", 1)),
		contentInput(base, strings.Replace(body, "beta", "BETA", 1)),
	}
	responses := make([]*httptest.ResponseRecorder, 2)
	var group sync.WaitGroup
	for i, input := range inputs {
		group.Add(1)
		go func(i int, input documentCommitInput) {
			defer group.Done()
			responses[i] = httptest.NewRecorder()
			testHandler.CommitDocumentContent(responses[i], withURLParam(newRequest("POST", "/api/documents/"+doc.ID+"/content/commit", input), "id", doc.ID))
		}(i, input)
	}
	group.Wait()
	for _, response := range responses {
		if response.Code != 200 {
			t.Fatalf("concurrent save: %d %s", response.Code, response.Body.String())
		}
	}
	current := readContent(t, doc.ID)
	if !strings.Contains(current.Body, "ALPHA") || !strings.Contains(current.Body, "BETA") || current.Version != 4 {
		t.Fatalf("did not converge: %+v", current)
	}
	winner := commitContent(t, doc.ID, contentInput(current, strings.Replace(current.Body, "ALPHA", "winner", 1)), 200)
	loser := contentInput(current, strings.Replace(current.Body, "ALPHA", "private-draft-must-not-echo", 1))
	response := testutil.Call(t, testHandler.CommitDocumentContent, withURLParam(newRequest("POST", "/api/documents/"+doc.ID+"/content/commit", loser), "id", doc.ID)).Want(409)
	for _, secret := range []string{loser.Body, winner.Body, "private-draft-must-not-echo"} {
		if strings.Contains(response.Body.String(), secret) {
			t.Fatal("conflict echoed source instead of references")
		}
	}
	if readContent(t, doc.ID).Body != winner.Body {
		t.Fatal("conflicting save overwrote winner")
	}
}

func TestDocumentContentChecksCurrentAudienceAndSource(t *testing.T) {
	doc := createTestDocument(t, "")
	outsider := newWorkspaceMember(t, "outsider")
	testutil.Call(t, testHandler.GetDocumentContent, withURLParam(newRequestAs(outsider, "GET", "/api/documents/"+doc.ID+"/content", nil), "id", doc.ID)).Want(404)
	base := readContent(t, doc.ID)
	bad := contentInput(base, documentcontent.Header+"\n\nmissing stable marker")
	commitContent(t, doc.ID, bad, 422)
	bad = contentInput(base, "<!-- multica-document:27 -->\nfuture")
	commitContent(t, doc.ID, bad, 412)
	if current := readContent(t, doc.ID); current.Body != base.Body || current.Version != base.Version {
		t.Fatal("invalid save modified document")
	}
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": outsider, "role": "view"}}, 1, 200)
	testutil.Call(t, testHandler.GetDocumentContent, withURLParam(newRequestAs(outsider, "GET", "/api/documents/"+doc.ID+"/content", nil), "id", doc.ID)).Want(200)
	testutil.Call(t, testHandler.CommitDocumentContent, withURLParam(newRequestAs(outsider, "POST", "/api/documents/"+doc.ID+"/content/commit", contentInput(base, "forbidden")), "id", doc.ID)).Want(403)
}

func TestDocumentCapacityRejectsWithoutCreatingVersion(t *testing.T) {
	doc := createTestDocument(t, "")
	base := readContent(t, doc.ID)
	id := uuidToString(dbid.NewV7())
	nodes := make([]string, 1001)
	for i := range nodes {
		nodes[i] = fmt.Sprintf(`{"id":"n%d","type":"rectangle","label":"node","position":{"x":0,"y":0},"width":100,"height":60}`, i)
	}
	body := documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n" + documentcontent.Fence("multica-diagram", `{"schemaVersion":1,"id":"`+id+`","kind":"flowchart","nodes":[`+strings.Join(nodes, ",")+`],"edges":[]}`)
	commitContent(t, doc.ID, contentInput(base, body), 413)
	if current := readContent(t, doc.ID); current.Version != base.Version || current.Body != base.Body {
		t.Fatal("oversized commit changed document history")
	}
	input := contentInput(base, body)
	input.RequireCurrentVersion = true
	commitContent(t, doc.ID, input, 413)
	copyDocument(t, testUserID, doc.ID, documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: base.Version, Title: "Oversized copy", Body: body, DocumentFormat: 1}, 413)
}

func TestDocumentTitleOnlySaveChecksSuppliedBodyRevision(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
	}{
		{"plain", "Current body"},
		{"structured", documentcontent.Header + "\n\n<!-- multica:block " + uuidToString(dbid.NewV7()) + " -->\nCurrent body"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doc := createTestDocument(t, "")
			base := readContent(t, doc.ID)
			current := commitContent(t, doc.ID, contentInput(base, tc.body), 200)
			saveTitle := func(revision int64, status int) {
				t.Helper()
				testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/api/issues/"+doc.ID, map[string]any{
					"title": "Renamed", "expected_document_revision": revision,
				}), "id", doc.ID)).Want(status)
			}
			saveTitle(base.DocumentRevision, 409)
			if got := readContent(t, doc.ID); got.Title != current.Title || got.Version != current.Version || got.Body != current.Body {
				t.Fatal("rejected rename changed the document")
			}
			saveTitle(current.DocumentRevision, 200)
			if got := readContent(t, doc.ID); got.Title != "Renamed" || got.Version != current.Version+1 || got.Body != current.Body || got.DocumentRevision != current.DocumentRevision {
				t.Fatal("rename must create one version without modifying the body revision")
			}
		})
	}
}

func TestDocumentExpectedEditor(t *testing.T) {
	doc := createTestDocument(t, "")
	other := newWorkspaceMember(t, "other-editor")
	viewer := newWorkspaceMember(t, "reader")
	outsider := newWorkspaceMember(t, "outsider")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{
		{"user_id": other, "role": "edit"}, {"user_id": viewer, "role": "view"},
	}, 1, 200)
	base := readContent(t, doc.ID)
	input := contentInput(base, "original account draft")
	commit := func(actual, expected string, status int) {
		t.Helper()
		req := withURLParam(newRequestAs(actual, "POST", "/api/documents/"+doc.ID+"/content/commit", input), "id", doc.ID)
		req.Header.Set("X-Document-Editor-ID", expected)
		res := testutil.Call(t, testHandler.CommitDocumentContent, req).Want(status)
		if status == 412 {
			var rejection struct{ Code string }
			res.JSON(&rejection)
			if rejection.Code != "document_editor_changed" {
				t.Fatalf("unexpected rejection: %q", rejection.Code)
			}
		}
	}
	commit(testUserID, other, 412)
	commit(viewer, other, 412)
	commit(viewer, viewer, 403)
	commit(outsider, outsider, 404)
	commit(other, "", 412)
	copyReq := withURLParam(newRequestAs(testUserID, "POST", "/copies", documentCopyInput{
		MutationID: input.MutationID, SourceVersion: base.Version, Title: "Private", Body: input.Body,
	}), "id", doc.ID)
	copyReq.Header.Set("X-Document-Editor-ID", other)
	testutil.Call(t, testHandler.CopyDocument, copyReq).Want(412)
	check := func(want int) {
		t.Helper()
		var receipts int
		dbfx.QueryRow(t, "SELECT count(*) FROM document_operation WHERE issue_id=$1", doc.ID).Scan(&receipts)
		if current := readContent(t, doc.ID); receipts != want || current.Version != base.Version+int64(want) || (want == 0 && current.Body != base.Body) || (want == 1 && current.Body != input.Body) {
			t.Fatalf("got %d receipts and version %d after %d valid writes", receipts, current.Version, want)
		}
	}
	check(0)
	commit(other, other, 200)
	commit(other, testUserID, 412) // A receipt cannot bypass the account check.
	commit(testUserID, other, 412)
	commit(other, other, 200)
	legacy := withURLParam(newRequestAs(other, "POST", "/commit", input), "id", doc.ID)
	testutil.Call(t, testHandler.CommitDocumentContent, legacy).Want(200)
	check(1)
	var author string
	dbfx.QueryRow(t, "SELECT actor_id FROM document_version WHERE issue_id=$1 ORDER BY version DESC LIMIT 1", doc.ID).Scan(&author)
	if author != other {
		t.Fatal("version attributed to another editor")
	}
}
