package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/diagramanalysis"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/integrations/channel"
	"github.com/multica-ai/multica/server/internal/storage"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/testutil/batchfixture"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func mediaAnalysisReply(w http.ResponseWriter, body string, count int64, status string) {
	kind := "flowchart-v2"
	result := diagramanalysis.Result{Contract: diagramanalysis.Contract, Parser: diagramanalysis.MermaidParser, SourceHash: documentcontent.Hash(body), Kind: &kind, Status: status}
	if status == "counted" {
		result.Count = &count
		result.Categories = map[string]int64{"nodes": count, "edges": 0, "containers": 0, "notes": 0, "activations": 0, "destructions": 0, "branches": 0, "events": 0, "dataItems": 0, "series": 0}
	}
	_ = json.NewEncoder(w).Encode(result)
}

func TestDocumentMediaAnalysisAtomicity(t *testing.T) {
	pool := sessionPersistenceTestDB(t)
	f := seedSessionPersistenceFixture(t, pool)
	fx := testutil.New(pool, util.UUIDToString(f.workspaceID), util.UUIDToString(f.userID))
	t.Setenv("LOCAL_UPLOAD_DIR", t.TempDir())
	store := storage.NewLocalStorageFromEnv()
	for _, action := range []string{"append", "replace", "inline", "fenced replacement", "over", "invalid", "unavailable", "body", "title", "revoke", "delete", "intent"} {
		t.Run(action, func(t *testing.T) {
			ctx := context.Background()
			body := "```mermaid\nflowchart LR\nA-->B\n```"
			if action == "replace" {
				body += "\n[File]"
			}
			if action == "inline" {
				body = "```mermaid\nflowchart LR\nA[\"[File]\"]\n```"
			}
			if action == "fenced replacement" {
				body = "```mermaid\nflowchart LR\n[File]\n```"
			}
			doc := fx.Issue(t, "Media authority", testutil.Cols{"kind": "doc", "status": "draft", "description": body})
			for _, table := range []string{"document_version_resource", "document_version", "document_access", "attachment"} {
				fx.Cleanup(t, "DELETE FROM "+table+" WHERE issue_id=$1 AND workspace_id=$2", doc, f.workspaceID)
			}
			docID, err := util.ParseUUID(doc)
			if err != nil {
				t.Fatal(err)
			}
			current, err := db.New(pool).GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: docID, WorkspaceID: f.workspaceID})
			if err != nil {
				t.Fatal(err)
			}
			session := NewChatSession(db.New(pool), pool, channel.TypeFeishu, SessionTitles{}, store, "", "")
			msg, err := session.AppendUserMessage(ctx, AppendInput{SessionID: f.sessionID, Sender: f.userID, Body: "file", MediaPendingSeconds: 60})
			if err != nil {
				t.Fatal(err)
			}
			key := "analysis/" + doc
			data := []byte("file bytes")
			url, err := store.Upload(ctx, key, data, "text/plain", "file.txt")
			if err != nil {
				t.Fatal(err)
			}
			seedPendingMediaObject(t, pool, f, msg.MessageID, key, url, "pending")
			calls := 0
			var analyzed string
			analyzer := httptest.NewServer(batchfixture.Service(func(w http.ResponseWriter, r *http.Request) {
				calls++
				source, _ := io.ReadAll(r.Body)
				analyzed = string(source)
				if action == "fenced replacement" && (!strings.Contains(string(source), "/api/attachments/") || strings.Contains(string(source), "[File]")) {
					t.Error("analysis did not receive final replacement")
				}
				tx, err := pool.Begin(ctx)
				if err != nil {
					t.Error(err)
					w.WriteHeader(500)
					return
				}
				_, lockErr := tx.Exec(ctx, "SELECT id FROM issue WHERE id=$1 FOR UPDATE NOWAIT", docID)
				if lockErr == nil {
					_, lockErr = tx.Exec(ctx, "SELECT storage_key FROM channel_media_pending_object WHERE storage_key=$1 FOR UPDATE NOWAIT", key)
				}
				_ = tx.Rollback(ctx)
				if lockErr != nil {
					t.Error("analysis retained write locks", lockErr)
					w.WriteHeader(500)
					return
				}
				var attachments int
				fx.QueryRow(t, "SELECT count(*) FROM attachment WHERE issue_id=$1", doc).Scan(&attachments)
				if attachments != 0 {
					t.Error("preparation leaked attachment rows")
				}
				switch action {
				case "body":
					// Use an explicit transaction so the authorization belongs to this connection.
					tx, e := pool.Begin(ctx)
					if e != nil {
						t.Error(e)
						break
					}
					_, e = tx.Exec(ctx, "SELECT set_config('multica.document_media',$1,true)", doc)
					if e == nil {
						_, e = tx.Exec(ctx, "UPDATE issue SET description='remote',revision=revision+1 WHERE id=$1", doc)
					}
					if e == nil {
						e = tx.Commit(ctx)
					} else {
						_ = tx.Rollback(ctx)
					}
					err = e
				case "title":
					_, err = pool.Exec(ctx, "UPDATE issue SET title='remote',revision=revision+1 WHERE id=$1", doc)
				case "revoke":
					_, err = pool.Exec(ctx, "DELETE FROM member WHERE workspace_id=$1 AND user_id=$2", f.workspaceID, f.userID)
				case "delete":
					_, err = pool.Exec(ctx, "DELETE FROM issue WHERE id=$1", doc)
				case "intent":
					_, err = pool.Exec(ctx, "UPDATE channel_media_pending_object SET state='deleting' WHERE storage_key=$1", key)
				}
				if err != nil {
					t.Error(err)
					w.WriteHeader(500)
					return
				}
				if action == "unavailable" {
					w.WriteHeader(503)
					return
				}
				if action == "invalid" || action == "fenced replacement" {
					mediaAnalysisReply(w, string(source), 0, "invalid")
					return
				}
				count := int64(1000)
				if action == "over" {
					count = 1001
				}
				mediaAnalysisReply(w, string(source), count, "counted")
			}))
			defer analyzer.Close()
			session.mermaidAnalysisURL = analyzer.URL
			in := BindMediaInput{MessageID: msg.MessageID, SessionID: f.sessionID, WorkspaceID: f.workspaceID, Sender: f.userID, IssueID: docID, MediaRefs: []channel.MediaRef{{Type: channel.MsgTypeFile, StorageKey: key, StorageURL: url, Filename: "file.txt", MimeType: "text/plain", SizeBytes: int64(len(data))}}}
			if action == "replace" || action == "inline" || action == "fenced replacement" {
				in.Body = "/issue Title\n" + body
				in.IssueCommandText = "/issue Title"
				in.IssueDescriptionBase = pgtype.Text{String: body, Valid: true}
				in.MediaRefs[0].InlinePlaceholder = "[File]"
			}
			err = session.BindMediaRefs(ctx, in)
			success := action == "append" || action == "replace" || action == "inline"
			if success && err != nil {
				t.Fatal(err)
			}
			if !success && err == nil {
				t.Fatal("invalid/stale candidate committed")
			}
			if calls != 1 {
				t.Fatalf("analysis calls=%d", calls)
			}
			var attachments, intents int
			fx.QueryRow(t, "SELECT count(*) FROM attachment WHERE issue_id=$1", doc).Scan(&attachments)
			fx.QueryRow(t, "SELECT count(*) FROM channel_media_pending_object WHERE storage_key=$1", key).Scan(&intents)
			if success {
				if attachments != 1 || intents != 0 {
					t.Fatalf("attachments=%d intents=%d", attachments, intents)
				}
				got, e := db.New(pool).GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: docID, WorkspaceID: f.workspaceID})
				if e != nil {
					t.Fatal(e)
				}
				if !strings.Contains(got.Description.String, "/api/attachments/") || strings.Contains(got.Description.String, "[File]") {
					t.Fatal("final materialization lost source")
				}
				if action == "inline" && (!strings.Contains(analyzed, "/api/attachments/") || !strings.Contains(got.Description.String, analyzed)) {
					t.Fatal("analysis and committed attachment IDs differ")
				}
				var resources int
				fx.QueryRow(t, "SELECT count(*) FROM document_version_resource WHERE issue_id=$1", doc).Scan(&resources)
				expectedResources := 1
				if action == "inline" {
					expectedResources = 0
				} // A URL inside a source fence is not a resource reference.
				if resources != expectedResources {
					t.Fatal("incorrect atomic resource snapshot")
				}
			} else {
				if attachments != 0 || intents != 1 {
					t.Fatalf("rejection leaked writes: attachments=%d intents=%d", attachments, intents)
				}
				if action != "delete" && action != "body" && action != "title" {
					got, e := db.New(pool).GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: docID, WorkspaceID: f.workspaceID})
					if e != nil {
						t.Fatal(e)
					}
					if got.Description != current.Description || got.DocumentRevision != current.DocumentRevision || got.Revision != current.Revision {
						t.Fatal("rejected source changed document")
					}
				}
			}
			if action == "revoke" {
				fx.Exec(t, "INSERT INTO member(workspace_id,user_id,role) VALUES($1,$2,'owner')", f.workspaceID, f.userID)
			}
			if action == "over" {
				var capacity *documentcontent.DiagramCapacityError
				if !errors.As(err, &capacity) {
					t.Fatalf("wrong error %v", err)
				}
			}
		})
	}
}

func TestDocumentMediaPrivateSources(t *testing.T) {
	for _, language := range []string{"mermaid", "plantuml"} {
		t.Run(language, func(t *testing.T) { testDocumentMediaPrivateSource(t, language) })
	}
}

func testDocumentMediaPrivateSource(t *testing.T, language string) {
	key := "MULTICA_MERMAID_TEST_URL"
	if language == "plantuml" {
		key = "MULTICA_PLANTUML_ANALYSIS_TEST_URL"
	}
	endpoint := os.Getenv(key)
	if endpoint == "" {
		t.Skip("requires explicitly supplied private parser")
	}
	pool := sessionPersistenceTestDB(t)
	f := seedSessionPersistenceFixture(t, pool)
	fx := testutil.New(pool, util.UUIDToString(f.workspaceID), util.UUIDToString(f.userID))
	t.Setenv("LOCAL_UPLOAD_DIR", t.TempDir())
	store := storage.NewLocalStorageFromEnv()
	mermaidURL, plantUMLURL := endpoint, ""
	if language == "plantuml" {
		mermaidURL, plantUMLURL = "", endpoint
	}
	session := NewChatSession(db.New(pool), pool, channel.TypeFeishu, SessionTitles{}, store, mermaidURL, plantUMLURL)
	for _, n := range []int{1000, 1001} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			var source strings.Builder
			if language == "plantuml" {
				source.WriteString("```plantuml\n@startuml\n" + strings.Repeat("A -> B\n", n-2) + "@enduml\n```\n")
			} else {
				source.WriteString("```mermaid\nflowchart LR\n")
				for i := 0; i < n; i++ {
					fmt.Fprintf(&source, "n%d\n", i)
				}
				source.WriteString("```\n")
			}
			doc := fx.Issue(t, "Private media", testutil.Cols{"kind": "doc", "status": "draft", "description": source.String()})
			for _, table := range []string{"document_version_resource", "document_version", "document_access", "attachment"} {
				fx.Cleanup(t, "DELETE FROM "+table+" WHERE issue_id=$1 AND workspace_id=$2", doc, f.workspaceID)
			}
			id, err := util.ParseUUID(doc)
			if err != nil {
				t.Fatal(err)
			}
			ctx := context.Background()
			msg, err := session.AppendUserMessage(ctx, AppendInput{SessionID: f.sessionID, Sender: f.userID, Body: "file", MediaPendingSeconds: 60})
			if err != nil {
				t.Fatal(err)
			}
			key := "private-analysis/" + doc
			url, err := store.Upload(ctx, key, []byte("data"), "text/plain", "file.txt")
			if err != nil {
				t.Fatal(err)
			}
			seedPendingMediaObject(t, pool, f, msg.MessageID, key, url, "pending")
			start := time.Now()
			in := BindMediaInput{MessageID: msg.MessageID, SessionID: f.sessionID, WorkspaceID: f.workspaceID, Sender: f.userID, IssueID: id, MediaRefs: []channel.MediaRef{{Type: channel.MsgTypeFile, StorageKey: key, StorageURL: url, Filename: "file.txt", MimeType: "text/plain", SizeBytes: 4}}}
			err = session.BindMediaRefs(ctx, in)
			t.Logf("complete bind: %s", time.Since(start))
			if n == 1000 && err != nil {
				t.Fatal(err)
			}
			var attachments, intents, resources int
			fx.QueryRow(t, "SELECT count(*) FROM attachment WHERE issue_id=$1", doc).Scan(&attachments)
			fx.QueryRow(t, "SELECT count(*) FROM channel_media_pending_object WHERE storage_key=$1", key).Scan(&intents)
			fx.QueryRow(t, "SELECT count(*) FROM document_version_resource WHERE issue_id=$1", doc).Scan(&resources)
			got, readErr := db.New(pool).GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: id, WorkspaceID: f.workspaceID})
			if readErr != nil {
				t.Fatal(readErr)
			}
			if n == 1000 {
				if attachments != 1 || intents != 0 || resources != 1 || !strings.Contains(got.Description.String, "/api/attachments/") {
					t.Fatalf("incomplete bind: attachments=%d intents=%d resources=%d", attachments, intents, resources)
				}
				replay := NewChatSession(db.New(pool), pool, channel.TypeFeishu, SessionTitles{}, store, "", "")
				if replayErr := replay.BindMediaRefs(ctx, in); replayErr != nil {
					t.Fatal("successful bind replay needs analyzer", replayErr)
				}
				after, readErr := db.New(pool).GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: id, WorkspaceID: f.workspaceID})
				if readErr != nil {
					t.Fatal(readErr)
				}
				if after.Description != got.Description || after.Revision != got.Revision || after.DocumentRevision != got.DocumentRevision {
					t.Fatal("intent replay duplicated the write")
				}
			} else if attachments != 0 || intents != 1 || resources != 0 || got.Description.String != source.String() {
				t.Fatal("rejected bind changed document/resources/intents")
			}
			if n == 1001 {
				var capacity *documentcontent.DiagramCapacityError
				if !errors.As(err, &capacity) {
					t.Fatalf("expected capacity: %v", err)
				}
			}
		})
	}
}
