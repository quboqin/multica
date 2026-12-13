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
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/integrations/channel"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/storage"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// Observe the production adapter mapping without substituting a different
// deadline or moving analysis out of the Router's finalization path.
type observedDocumentMediaBinder struct {
	realSessionBinder
	err      error
	budget   time.Duration
	deadline bool
}

func (b *observedDocumentMediaBinder) BindMedia(ctx context.Context, p BindMediaParams) (BindMediaResult, error) {
	deadline, ok := ctx.Deadline()
	b.deadline, b.budget = ok, time.Until(deadline)
	result, err := b.session.BindMediaRefsWithResult(ctx, BindMediaInput{
		MessageID: p.MessageID, SessionID: p.SessionID, WorkspaceID: p.WorkspaceID,
		Sender: p.Sender, IssueID: p.IssueID, IssueDescriptionBase: p.IssueDescriptionBase,
		IssueCommandText: p.IssueCommandText, Body: p.Body, MediaRefs: p.MediaRefs,
	})
	b.err = err
	return result, err
}

func TestRouterDocumentPrivateAnalysisAtomicity(t *testing.T) {
	testRouterDocumentAnalysis(t, []int{1, 2}, false)
}

func TestRouterDocumentPrivateAnalysisRecovery(t *testing.T) {
	testRouterDocumentAnalysis(t, []int{2}, true)
}

func testRouterDocumentAnalysis(t *testing.T, cases []int, recovery bool) {
	t.Helper()
	endpoint := os.Getenv("MULTICA_MERMAID_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private parser")
	}
	pool := sessionPersistenceTestDB(t)
	f := seedSessionPersistenceFixture(t, pool)
	fx := testutil.New(pool, util.UUIDToString(f.workspaceID), util.UUIDToString(f.userID))
	t.Setenv("LOCAL_UPLOAD_DIR", t.TempDir())
	store := storage.NewLocalStorageFromEnv()
	queries := db.New(pool)

	for _, diagrams := range cases {
		t.Run(fmt.Sprint(diagrams), func(t *testing.T) {
			ctx := context.Background()
			body := strings.Repeat("```mermaid\nflowchart LR\nA-->B\n```\n", diagrams)
			doc := fx.Issue(t, "Router private analysis", testutil.Cols{"kind": "doc", "status": "draft", "description": body})
			for _, table := range []string{"document_version_resource", "document_version", "document_access", "attachment"} {
				fx.Cleanup(t, "DELETE FROM "+table+" WHERE issue_id=$1 AND workspace_id=$2", doc, f.workspaceID)
			}
			id, err := util.ParseUUID(doc)
			if err != nil {
				t.Fatal(err)
			}
			before, err := queries.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: id, WorkspaceID: f.workspaceID})
			if err != nil {
				t.Fatal(err)
			}
			var versionsBefore int
			fx.QueryRow(t, "SELECT count(*) FROM document_version WHERE issue_id=$1", doc).Scan(&versionsBefore)

			// This observer forwards the actual private response unchanged. No
			// source, token, or synthetic success response enters diagnostics.
			type analysisObservation struct{ status, count int }
			observed := make(chan analysisObservation, diagrams)
			transport := &http.Transport{Proxy: nil}
			defer transport.CloseIdleConnections()
			client := &http.Client{Transport: transport}
			proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				request, e := http.NewRequestWithContext(r.Context(), http.MethodPost, endpoint+"/analyze-batch", r.Body)
				if e != nil {
					t.Error(e)
					return
				}
				request.Header = r.Header.Clone()
				response, e := client.Do(request)
				if e != nil {
					observed <- analysisObservation{}
					return
				}
				defer response.Body.Close()
				metadata, e := io.ReadAll(io.LimitReader(response.Body, 4097))
				if e != nil {
					t.Error(e)
					return
				}
				var result struct {
					Count          *int64 `json:"maxCount"`
					ProcessedItems int
					Status         string
				}
				count := -1
				if json.Unmarshal(metadata, &result) == nil && result.Count != nil && result.ProcessedItems == diagrams && result.Status == "complete" {
					count = int(*result.Count)
				}
				observed <- analysisObservation{response.StatusCode, count}
				w.Header().Set("Content-Type", response.Header.Get("Content-Type"))
				w.WriteHeader(response.StatusCode)
				_, _ = w.Write(metadata)
			}))
			defer proxy.Close()
			session := NewChatSession(queries, pool, channel.TypeFeishu, SessionTitles{}, store, proxy.URL, "")
			msg, err := session.AppendUserMessage(ctx, AppendInput{SessionID: f.sessionID, Sender: f.userID, Body: "[File]", MediaPendingSeconds: 60})
			if err != nil {
				t.Fatal(err)
			}
			var pendingBefore pgtype.Timestamptz
			fx.QueryRow(t, "SELECT channel_media_pending_until FROM chat_message WHERE id=$1", msg.MessageID).Scan(&pendingBefore)
			key := "router-analysis/" + doc
			url, err := store.Upload(ctx, key, []byte("retained bytes"), "text/plain", "file.txt")
			if err != nil {
				t.Fatal(err)
			}
			seedPendingMediaObject(t, pool, f, msg.MessageID, key, url, "pending")
			ref := channel.MediaRef{Type: channel.MsgTypeFile, StorageKey: key, StorageURL: url, Filename: "file.txt", MimeType: "text/plain", SizeBytes: 14}
			binder := &observedDocumentMediaBinder{realSessionBinder: realSessionBinder{session: session}}
			issues := &fakeIssues{}
			tasks := &service.TaskService{Queries: queries, TxStarter: pool, Bus: events.New()}
			queued := 0
			var task db.AgentTaskQueue
			if recovery {
				tasks.Bus.Subscribe(protocol.EventTaskQueued, func(events.Event) { queued++ })
				task, err = tasks.EnqueueChatTask(ctx, db.ChatSession{ID: f.sessionID, AgentID: f.agentID}, f.userID, false)
				if err != nil {
					t.Fatal(err)
				}
				fx.Cleanup(t, "DELETE FROM agent_task_queue WHERE id=$1", task.ID)
				if task.Status != "deferred" || !task.FireAt.Valid || queued != 0 {
					t.Fatalf("pending media did not defer task: status=%s fire_at=%v queued=%d", task.Status, task.FireAt, queued)
				}
			}
			router := NewRouter(issues, tasks, queries, RouterConfig{Logger: discardLogger()})
			defer router.Drain(ctx)
			media := &fakeMedia{resolve: func(_ context.Context, m channel.InboundMessage) channel.InboundMessage {
				m.MediaRefs = []channel.MediaRef{ref}
				return m
			}}
			started := time.Now()
			router.resolveAndBindMedia(ResolverSet{Session: binder, Media: media}, ResolvedInstallation{WorkspaceID: f.workspaceID},
				ResolvedIdentity{UserID: f.userID}, msg.MessageID, channel.InboundMessage{Text: "[File]"}, f.sessionID,
				before, pgtype.Text{}, "", pgtype.UUID{}, true, time.Now().Add(DefaultMediaTimeout))
			elapsed := time.Since(started)
			if !binder.deadline || binder.budget <= 0 || binder.budget > mediaFinalizeTimeout {
				t.Fatalf("finalization budget=%s deadline=%v", binder.budget, binder.deadline)
			}
			if binder.err != nil && !errors.Is(binder.err, context.DeadlineExceeded) {
				t.Fatalf("unexpected binding failure: %v", binder.err)
			}
			if diagrams == 1 && binder.err != nil {
				t.Fatal("single-diagram success control failed", binder.err)
			}
			proxy.Close()
			close(observed)
			completed, cancelled := 0, 0
			for observation := range observed {
				if observation.status == http.StatusOK && observation.count == 3 {
					completed++
				} else if observation.status == 0 {
					cancelled++
				} else {
					t.Fatalf("unexpected private parser response: %+v", observation)
				}
			}
			got, err := queries.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: id, WorkspaceID: f.workspaceID})
			if err != nil {
				t.Fatal(err)
			}
			var attachments, versions, resources int
			fx.QueryRow(t, "SELECT count(*) FROM attachment WHERE issue_id=$1", doc).Scan(&attachments)
			fx.QueryRow(t, "SELECT count(*) FROM document_version WHERE issue_id=$1", doc).Scan(&versions)
			fx.QueryRow(t, "SELECT count(*) FROM document_version_resource WHERE issue_id=$1", doc).Scan(&resources)
			var pendingAfter pgtype.Timestamptz
			var messageBody string
			fx.QueryRow(t, "SELECT channel_media_pending_until,content FROM chat_message WHERE id=$1", msg.MessageID).Scan(&pendingAfter, &messageBody)
			state, hasIntent := pendingMediaObjectState(t, pool, key)
			if binder.err != nil {
				if completed == 1 || cancelled == 0 {
					t.Fatal("deadline did not cancel an actual private parser request")
				}
				if got.Description != before.Description || got.Revision != before.Revision || got.DocumentRevision != before.DocumentRevision || attachments != 0 || versions != versionsBefore || resources != 0 {
					t.Fatal("timed-out finalization leaked document, history, or attachment writes")
				}
				if !hasIntent || state != "pending" || !pendingBefore.Valid || pendingAfter != pendingBefore || messageBody != "[File]" || issues.attachmentsChanged.Load() != 0 {
					t.Fatal("timed-out finalization lost its durable fallback or published success")
				}
			} else {
				if completed != 1 || cancelled != 0 || attachments != 1 || resources != 1 || versions != versionsBefore+1 || hasIntent || pendingAfter.Valid || issues.attachmentsChanged.Load() != 1 || !strings.Contains(got.Description.String, "/api/attachments/") {
					t.Fatal("successful finalization was not atomic")
				}
			}
			bytes, err := os.ReadFile(store.GetFilePath(key))
			if err != nil || string(bytes) != "retained bytes" {
				t.Fatal("finalization deleted the durable uploaded bytes", err)
			}
			t.Logf("Router finalization diagrams=%d elapsed=%s completed=%d cancelled=%d deadline=%v attachments=%d versionDelta=%d resources=%d intent=%v fallbackPending=%v", diagrams, elapsed, completed, cancelled, errors.Is(binder.err, context.DeadlineExceeded), attachments, versions-versionsBefore, resources, hasIntent, pendingAfter.Valid)
			if !recovery {
				return
			}
			if binder.err != nil {
				if err := tasks.PromoteChannelChatTasksIfMediaReady(ctx, f.sessionID); err != nil {
					t.Fatal(err)
				}
				var taskStatus string
				var fireAt pgtype.Timestamptz
				fx.QueryRow(t, "SELECT status,fire_at FROM agent_task_queue WHERE id=$1", task.ID).Scan(&taskStatus, &fireAt)
				if taskStatus != "deferred" || fireAt != task.FireAt || queued != 0 {
					t.Fatal("analysis timeout prematurely promoted or rescheduled the task")
				}
				// Advance only this fixture's persisted media marker to exercise
				// the database-clock expiry gate without changing product budgets.
				fx.Exec(t, "UPDATE chat_message SET channel_media_pending_until=now()-interval '1 second' WHERE id=$1", msg.MessageID)
			}
			for range 2 {
				if err := tasks.PromoteChannelChatTasksIfMediaReady(ctx, f.sessionID); err != nil {
					t.Fatal(err)
				}
			}
			var taskStatus string
			var fireAt pgtype.Timestamptz
			fx.QueryRow(t, "SELECT status,fire_at FROM agent_task_queue WHERE id=$1", task.ID).Scan(&taskStatus, &fireAt)
			if taskStatus != "queued" || fireAt.Valid || queued != 1 {
				t.Fatalf("fallback promotion status=%s fire_at=%v queued=%d", taskStatus, fireAt, queued)
			}
			var inputOwner pgtype.UUID
			fx.QueryRow(t, "SELECT content,task_id FROM chat_message WHERE id=$1", msg.MessageID).Scan(&messageBody, &inputOwner)
			if inputOwner != task.ID || (binder.err != nil && messageBody != "[File]") {
				t.Fatal("fallback lost the task's sealed placeholder input")
			}
			if binder.err != nil {
				// Model a subsequent edit of this fixture, then deliver the same
				// uploaded ref late. This is not an automatic retry or a UI edit.
				repaired := "```mermaid\nflowchart LR\nA-->B\n```\n"
				tx, err := pool.Begin(ctx)
				if err != nil {
					t.Fatal(err)
				}
				defer tx.Rollback(ctx)
				if err := queries.WithTx(tx).AuthorizeDocumentWrite(ctx, fmt.Sprintf("%s:%d", doc, got.DocumentRevision)); err != nil {
					t.Fatal(err)
				}
				if _, err := tx.Exec(ctx, "UPDATE issue SET description=$2,revision=revision+1 WHERE id=$1", doc, repaired); err != nil {
					t.Fatal(err)
				}
				if err := tx.Commit(ctx); err != nil {
					t.Fatal(err)
				}
				fx.QueryRow(t, "SELECT count(*) FROM document_version WHERE issue_id=$1", doc).Scan(&versionsBefore)
				lateSession := NewChatSession(queries, pool, channel.TypeFeishu, SessionTitles{}, store, endpoint, "")
				lateCtx, cancel := context.WithTimeout(ctx, mediaFinalizeTimeout)
				_, err = lateSession.BindMediaRefsWithResult(lateCtx, BindMediaInput{MessageID: msg.MessageID, SessionID: f.sessionID,
					WorkspaceID: f.workspaceID, Sender: f.userID, IssueID: id, Body: "[File]", MediaRefs: []channel.MediaRef{ref}})
				cancel()
				if err != nil {
					t.Fatal("late binding after fixture repair", err)
				}
				got, err = queries.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: id, WorkspaceID: f.workspaceID})
				if err != nil {
					t.Fatal(err)
				}
			}
			// A successful intent claim replays with no parser configured; it
			// must not create another attachment, version, or queued task.
			replay := NewChatSession(queries, pool, channel.TypeFeishu, SessionTitles{}, store, "", "")
			if _, err := replay.BindMediaRefsWithResult(ctx, BindMediaInput{MessageID: msg.MessageID, SessionID: f.sessionID,
				WorkspaceID: f.workspaceID, Sender: f.userID, IssueID: id, Body: "[File]", MediaRefs: []channel.MediaRef{ref}}); err != nil {
				t.Fatal(err)
			}
			if err := tasks.PromoteChannelChatTasksIfMediaReady(ctx, f.sessionID); err != nil {
				t.Fatal(err)
			}
			fx.QueryRow(t, "SELECT count(*) FROM attachment WHERE issue_id=$1", doc).Scan(&attachments)
			fx.QueryRow(t, "SELECT count(*) FROM document_version WHERE issue_id=$1", doc).Scan(&versions)
			fx.QueryRow(t, "SELECT count(*) FROM document_version_resource WHERE issue_id=$1", doc).Scan(&resources)
			afterReplay, err := queries.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: id, WorkspaceID: f.workspaceID})
			if err != nil {
				t.Fatal(err)
			}
			_, hasIntent = pendingMediaObjectState(t, pool, key)
			if attachments != 1 || resources != 1 || versions != versionsBefore+1 || hasIntent || queued != 1 || afterReplay.Description != got.Description || afterReplay.DocumentRevision != got.DocumentRevision || afterReplay.Revision != got.Revision {
				t.Fatal("late binding or replay duplicated durable state")
			}
			if data, err := os.ReadFile(store.GetFilePath(key)); err != nil || string(data) != "retained bytes" {
				t.Fatal("recovery lost uploaded bytes", err)
			}
			t.Logf("Recovery deadline=%v queuedEvents=%d attachments=%d versionDelta=%d resources=%d intent=%v replayWithoutParser=true", binder.err != nil, queued, attachments, versions-versionsBefore, resources, hasIntent)
		})
	}
}
