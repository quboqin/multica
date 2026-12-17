package handler

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

func TestDocumentImageAnchorRequiresExistingImage(t *testing.T) {
	store := documentResourceStorage(t)
	for _, tc := range []struct {
		mime   string
		status int
	}{
		{"image/png", 404},
		{"text/plain", 400},
		{"image/png", 201},
	} {
		doc := createTestDocument(t, "")
		blockID := uuidToString(dbid.NewV7())
		attachmentID := documentResourceUpload(t, store, doc.ID, documentResourcePNG(t))
		dbfx.Exec(t, "UPDATE attachment SET content_type=$2 WHERE id=$1", attachmentID, tc.mime)
		body := documentcontent.Header + "\n\n<!-- multica:block " + blockID + " -->\n![review](/api/attachments/" + attachmentID + "/download)\n"
		saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
		if tc.status == 404 {
			dbfx.Exec(t, "DELETE FROM attachment WHERE id=$1", attachmentID)
			dbfx.Exec(t, "DELETE FROM document_version_resource WHERE attachment_id=$1", attachmentID)
		}
		anchor := documentcontent.Anchor{Kind: "image", BlockID: blockID, BaseVersion: saved.Version, Target: documentcontent.AnchorTarget{AttachmentID: attachmentID}}
		testutil.Call(t, testHandler.CreateComment, withURLParam(newRequest("POST", "/api/issues/"+doc.ID+"/comments", map[string]any{"content": "review", "document_anchor": anchor}), "id", doc.ID)).Want(tc.status)
		var count int
		dbfx.QueryRow(t, "SELECT count(*) FROM comment WHERE issue_id=$1", doc.ID).Scan(&count)
		want := 0
		if tc.status == 201 {
			want = 1
		}
		if count != want {
			t.Fatalf("image target left %d comments, want %d", count, want)
		}
	}
}

func TestDocumentAnchorPermissionChanges(t *testing.T) {
	doc := createTestDocument(t, "")
	member := newWorkspaceMember(t, "anchor-reader")
	id := uuidToString(dbid.NewV7())
	body := documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\nprivate quote\n"
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	start, end := 0, 13
	a := documentcontent.Anchor{Kind: "text", BlockID: id, BaseVersion: saved.Version, Quote: "private quote", Target: documentcontent.AnchorTarget{Start: &start, End: &end}}
	post := func(status int) {
		t.Helper()
		testutil.Call(t, testHandler.CreateComment, withURLParam(newRequestAs(member, "POST", "/api/issues/"+doc.ID+"/comments", map[string]any{"content": "review", "document_anchor": a}), "id", doc.ID)).Want(status)
	}
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": member, "role": "view"}}, 1, 200)
	post(403)
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": member, "role": "edit"}}, 2, 200)
	post(201)
	shareDocument(t, doc.ID, "private", "view", nil, nil, 3, 200)
	post(404)
	response := testutil.Call(t, testHandler.ListComments, withURLParam(newRequestAs(member, "GET", "/api/issues/"+doc.ID+"/comments", nil), "id", doc.ID)).Want(404)
	if strings.Contains(response.Body.String(), "private quote") {
		t.Fatal("revoked reader received private anchor text")
	}
	response = testutil.Call(t, testHandler.ListTimeline, withURLParam(newRequestAs(member, "GET", "/api/issues/"+doc.ID+"/timeline", nil), "id", doc.ID)).Want(404)
	if strings.Contains(response.Body.String(), "private quote") {
		t.Fatal("revoked reader received private anchor text in timeline")
	}
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM comment WHERE issue_id=$1", doc.ID).Scan(&count)
	if count != 1 {
		t.Fatalf("denied writes created comments: %d", count)
	}
}

func TestDocumentAnchorCommentLifecycle(t *testing.T) {
	doc := createTestDocument(t, "")
	id := uuidToString(dbid.NewV7())
	body := documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n😀**quoted** text\n"
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	start, end := 2, 8
	a := documentcontent.Anchor{Kind: "text", BlockID: id, BaseVersion: saved.Version, Quote: "quoted", Target: documentcontent.AnchorTarget{Start: &start, End: &end}}
	var root CommentResponse
	testutil.Call(t, testHandler.CreateComment, withURLParam(newRequest("POST", "/api/issues/"+doc.ID+"/comments", map[string]any{"content": "review", "document_anchor": a}), "id", doc.ID)).Want(201).JSON(&root)
	entries, status := fetchTimeline(t, doc.ID)
	if status != 200 {
		t.Fatalf("timeline status=%d", status)
	}
	found := false
	for _, entry := range entries {
		if entry.ID == root.ID {
			found = entry.DocumentAnchor != nil && entry.DocumentAnchor.Location.Valid
		}
	}
	if !found {
		t.Fatal("timeline omitted root anchor")
	}
	if root.DocumentAnchor == nil || !root.DocumentAnchor.Location.Valid {
		t.Fatal("anchor missing from create")
	}
	var reply CommentResponse
	testutil.Call(t, testHandler.CreateComment, withURLParam(newRequest("POST", "/api/issues/"+doc.ID+"/comments", map[string]any{"content": "reply", "parent_id": root.ID}), "id", doc.ID)).Want(201).JSON(&reply)
	if reply.DocumentAnchor != nil || reply.ParentID == nil || *reply.ParentID != root.ID {
		t.Fatal("reply should inherit through root")
	}
	testutil.Call(t, testHandler.CreateComment, withURLParam(newRequest("POST", "/api/issues/"+doc.ID+"/comments", map[string]any{"content": "wrong", "parent_id": reply.ID, "document_anchor": a}), "id", doc.ID)).Want(400)
	list := func() CommentResponse {
		t.Helper()
		var comments []CommentResponse
		testutil.Call(t, testHandler.ListComments, withURLParam(newRequest("GET", "/api/issues/"+doc.ID+"/comments", nil), "id", doc.ID)).Want(200).JSON(&comments)
		for _, c := range comments {
			if c.ID == root.ID {
				return c
			}
		}
		t.Fatal("missing root")
		return CommentResponse{}
	}
	deleted := commitContent(t, doc.ID, contentInput(saved, documentcontent.Header+"\n"), 200)
	if c := list(); c.DocumentAnchor == nil || c.DocumentAnchor.Location.Valid || c.DocumentAnchor.Location.Reason != "block_deleted" {
		t.Fatalf("deleted target: %+v", c.DocumentAnchor)
	}
	commitContent(t, doc.ID, contentInput(deleted, body), 200)
	if !list().DocumentAnchor.Location.Valid {
		t.Fatal("same source identity did not recover anchor")
	}
	testutil.Call(t, testHandler.DeleteComment, withURLParam(newRequest("DELETE", "/api/comments/"+root.ID, nil), "commentId", root.ID)).Want(204)
	if list().DocumentAnchor == nil {
		t.Fatal("tombstone lost thread anchor")
	}
	testutil.Call(t, testHandler.DeleteComment, withURLParam(newRequest("DELETE", "/api/comments/"+reply.ID, nil), "commentId", reply.ID)).Want(204)
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM document_comment_anchor WHERE issue_id=$1", doc.ID).Scan(&count)
	if count != 0 {
		t.Fatal("pruned root leaked anchor")
	}
}

func TestDocumentAnchorFailureRollsBackTransactionA(t *testing.T) {
	doc := createTestDocument(t, "")
	agentID, _ := agentOnRuntimeOwnedBy(t, newWorkspaceMember(t, "anchor-runner"))
	id := uuidToString(dbid.NewV7())
	body := documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\nquote quote\n"
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	start, end := 0, 5
	attachmentID := unlinkedIssueAttachment(t, "")
	a := documentcontent.Anchor{Kind: "text", BlockID: id, BaseVersion: saved.Version, Quote: "quote", Target: documentcontent.AnchorTarget{Start: &start, End: &end}}
	for _, version := range []int64{saved.Version, saved.Version + 100} {
		a.BaseVersion = version
		testutil.Call(t, testHandler.CreateComment, withURLParam(newRequest("POST", "/api/issues/"+doc.ID+"/comments", map[string]any{"content": "[@Agent](mention://agent/" + agentID + ") must roll back", "agent_grants": documentGrantInput(agentID, "edit"), "attachment_ids": []string{attachmentID}, "document_anchor": a}), "id", doc.ID)).Want(409)
	}
	for _, table := range []string{"comment", "document_comment_anchor", "comment_agent_grant", "agent_task_queue"} {
		var count int
		dbfx.QueryRow(t, fmt.Sprintf("SELECT count(*) FROM %s WHERE issue_id=$1", table), doc.ID).Scan(&count)
		if count != 0 {
			t.Fatalf("invalid anchor left %s rows", table)
		}
	}
	var linked bool
	dbfx.QueryRow(t, "SELECT comment_id IS NOT NULL OR issue_id IS NOT NULL FROM attachment WHERE id=$1", attachmentID).Scan(&linked)
	if linked {
		t.Fatal("invalid anchor bound attachment")
	}
}

func TestDocumentAnchorValidatesSavedBaseAndCurrentSource(t *testing.T) {
	doc := createTestDocument(t, "")
	id := uuidToString(dbid.NewV7())
	body := func(content string) string {
		return documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n" + content + "\n"
	}
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body("quote")), 200)
	current := commitContent(t, doc.ID, contentInput(saved, body("prefix quote")), 200)
	start, end := 0, 5
	a := documentcontent.Anchor{Kind: "text", BlockID: id, BaseVersion: saved.Version, Quote: "quote", Target: documentcontent.AnchorTarget{Start: &start, End: &end}}
	post := func(status int) {
		t.Helper()
		testutil.Call(t, testHandler.CreateComment, withURLParam(newRequest("POST", "/api/issues/"+doc.ID+"/comments", map[string]any{"content": "review", "document_anchor": a}), "id", doc.ID)).Want(status)
	}
	post(201)
	start = 1
	post(409)
	start = 0
	ambiguous := commitContent(t, doc.ID, contentInput(current, body("quote quote")), 200)
	post(409)
	restored := commitContent(t, doc.ID, contentInput(ambiguous, body("quote")), 200)
	post(201)
	start = 1
	post(409)
	start = 0
	commitContent(t, doc.ID, contentInput(restored, documentcontent.Header+"\n"), 200)
	post(409)
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM comment WHERE issue_id=$1", doc.ID).Scan(&count)
	if count != 2 {
		t.Fatalf("unexpected comment count after invalid selections: %d", count)
	}
}

func TestDocumentAnchorListAndTimelineResolveCurrentColumns(t *testing.T) {
	doc := createTestDocument(t, "")
	nextID := func() string { return uuidToString(dbid.NewV7()) }
	root, left, right, col1, col2 := nextID(), nextID(), nextID(), nextID(), nextID()
	block := func(id, content string) string {
		return documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n" + content + "\n"
	}
	body := func(first, second string) string {
		t.Helper()
		data, err := json.Marshal(map[string]any{"id": root, "schemaVersion": 1, "columns": []map[string]string{
			{"id": col1, "body": block(left, first)},
			{"id": col2, "body": block(right, second)},
		}})
		if err != nil {
			t.Fatal(err)
		}
		return block(root, documentcontent.Fence("multica-columns", string(data)))
	}
	original := body("😀**red** blue", "red")
	base := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), original), 200)
	path := "/api/issues/" + doc.ID + "/comments"
	post := func(id, quote string, start, end int) string {
		t.Helper()
		a := documentcontent.Anchor{Kind: "text", BlockID: id, BaseVersion: base.Version, Quote: quote, Target: documentcontent.AnchorTarget{Start: &start, End: &end}}
		var c CommentResponse
		testutil.Call(t, testHandler.CreateComment, withURLParam(newRequest("POST", path, map[string]any{"content": "review", "document_anchor": a}), "id", doc.ID)).Want(201).JSON(&c)
		return c.ID
	}
	a, b, c := post(left, "red", 2, 5), post(right, "red", 0, 3), post(left, "blue", 6, 10)
	check := func(want map[string]string) {
		t.Helper()
		var comments []CommentResponse
		testutil.Call(t, testHandler.ListComments, withURLParam(newRequest("GET", path, nil), "id", doc.ID)).Want(200).JSON(&comments)
		entries, status := fetchTimeline(t, doc.ID)
		if status != 200 {
			t.Fatalf("timeline status=%d", status)
		}
		list, timeline := map[string]*documentAnchorResponse{}, map[string]*documentAnchorResponse{}
		for _, item := range comments {
			list[item.ID] = item.DocumentAnchor
		}
		for _, item := range entries {
			if item.Type == "comment" {
				timeline[item.ID] = item.DocumentAnchor
			}
		}
		for route, items := range map[string]map[string]*documentAnchorResponse{"list": list, "timeline": timeline} {
			for id, expected := range want {
				anchor := items[id]
				if anchor == nil || anchor.BaseVersion != base.Version {
					t.Fatalf("%s comment %s missing its original anchor: %+v", route, id, anchor)
				}
				loc := anchor.Location
				got := loc.Reason
				if loc.Valid {
					if loc.Start == nil || loc.End == nil {
						t.Fatalf("%s comment %s missing offsets", route, id)
					}
					got = fmt.Sprintf("%d-%d", *loc.Start, *loc.End)
				}
				if got != expected {
					t.Errorf("%s comment %s: got %q, want %q", route, id, got, expected)
				}
			}
		}
	}
	initial := map[string]string{a: "2-5", b: "0-3", c: "6-10"}
	check(initial)
	changed := commitContent(t, doc.ID, contentInput(base, body("red red blue", "gone")), 200)
	check(map[string]string{a: "ambiguous_text", b: "text_changed", c: "8-12"})
	commitContent(t, doc.ID, contentInput(changed, original), 200)
	check(initial)
}
