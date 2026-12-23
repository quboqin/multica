package handler

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/service"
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

func postDocumentGrantComment(t *testing.T, docID, agentID, parentID string, grants any) CommentResponse {
	t.Helper()
	body := map[string]any{"content": "[@Agent](mention://agent/" + agentID + ") review"}
	if parentID != "" {
		body["parent_id"] = parentID
	}
	if grants != nil {
		body["agent_grants"] = grants
	}
	var comment CommentResponse
	testutil.Call(t, testHandler.CreateComment, withURLParam(newRequest("POST", "/api/issues/"+docID+"/comments", body), "id", docID)).Want(201).JSON(&comment)
	return comment
}

func documentGrantInput(agentID, permission string) []map[string]string {
	return []map[string]string{{"agent_id": agentID, "permission": permission}}
}

func assertDocumentGrantOutcome(t *testing.T, comment CommentResponse, agentID string, want DispatchStatus) {
	t.Helper()
	for _, outcome := range comment.TriggerOutcomes {
		if outcome.TargetID == agentID {
			if outcome.Status != want {
				t.Fatalf("outcome = %+v, want %s", outcome, want)
			}
			return
		}
	}
	t.Fatalf("no outcome for %s: %+v", agentID, comment.TriggerOutcomes)
}

func TestDocumentQueuedGrantReplacedByLatestComment(t *testing.T) {
	for _, tc := range []struct {
		name, first, next string
		input             any
	}{
		{name: "downgrade", first: "edit", next: "view"},
		{name: "upgrade", first: "view", next: "edit"},
		{name: "omitted", first: "edit"},
		{name: "empty", first: "edit", input: []map[string]string{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			doc := createTestDocument(t, "")
			runner := newWorkspaceMember(t, "runner")
			agentID, caller := agentOnRuntimeOwnedBy(t, runner)
			caller.taskID = mentionWithGrants(t, doc, agentID, documentGrantInput(agentID, tc.first), 201)
			before, err := testHandler.Queries.GetAgentTask(ctx, parseUUID(caller.taskID))
			if err != nil {
				t.Fatal(err)
			}
			input := tc.input
			if tc.next != "" {
				input = documentGrantInput(agentID, tc.next)
			}
			comment := postDocumentGrantComment(t, doc.ID, agentID, uuidToString(before.TriggerCommentID), input)
			assertDocumentGrantOutcome(t, comment, agentID, DispatchCoalesced)
			after, err := testHandler.Queries.GetAgentTask(ctx, before.ID)
			if err != nil {
				t.Fatal(err)
			}
			if after.TriggerCommentID != parseUUID(comment.ID) || after.OriginatorUserID != parseUUID(testUserID) {
				t.Fatal("merge did not replace trigger and originator together")
			}
			old, err := testHandler.Queries.GetCommentAgentGrant(ctx, db.GetCommentAgentGrantParams{
				WorkspaceID: parseUUID(testWorkspaceID), CommentID: before.TriggerCommentID, AgentID: before.AgentID,
			})
			if err != nil || old.BindingState != "superseded" || old.BoundTaskID != before.ID {
				t.Fatalf("old intent: %+v, %v", old, err)
			}
			readStatus, writeStatus := 404, 404
			if tc.next != "" {
				readStatus, writeStatus = 200, 403
				if tc.next == "edit" {
					writeStatus = 201
				}
				grant, err := testHandler.Queries.GetDocumentRunGrant(ctx, db.GetDocumentRunGrantParams{
					WorkspaceID: parseUUID(testWorkspaceID), TaskID: before.ID, IssueID: parseUUID(doc.ID),
				})
				if err != nil || grant.SourceCommentID != parseUUID(comment.ID) || grant.Permission != tc.next {
					t.Fatalf("new grant: %+v, %v", grant, err)
				}
			}
			testutil.Call(t, testHandler.GetIssue, caller.as(withURLParam(newRequestAs(runner, "GET", "/api/issues/"+doc.ID, nil), "id", doc.ID))).Want(readStatus)
			testutil.Call(t, testHandler.CreateComment, caller.as(withURLParam(newRequestAs(runner, "POST", "/api/issues/"+doc.ID+"/comments", map[string]any{"content": "reply", "parent_id": comment.ID}), "id", doc.ID))).Want(writeStatus)
			// A generic reconciliation of the old comment cannot restore its grant
			// or move the authoritative trigger backwards.
			issue, _ := testHandler.Queries.GetIssue(ctx, parseUUID(doc.ID))
			agent, _ := testHandler.Queries.GetAgent(ctx, before.AgentID)
			result := testHandler.mergeCommentIntoPendingTask(ctx, issue, commentAgentTrigger{Agent: agent, Source: commentTriggerSourceMentionAgent}, before.TriggerCommentID, pgtype.Text{})
			if result != commentMergeError {
				t.Fatalf("old replay merged: %v", result)
			}
			replayed, _ := testHandler.Queries.GetAgentTask(ctx, before.ID)
			if replayed.TriggerCommentID != after.TriggerCommentID {
				t.Fatal("replay changed trigger")
			}
		})
	}
}

// Faults are restricted to this test's document and agent, so parallel packages
// continue using the same database without observing the injected failure.
func failDocumentGrantWrite(t *testing.T, table, docID, agentID string) {
	t.Helper()
	name := "test_grant_" + strings.ReplaceAll(docID, "-", "")
	dbfx.Exec(t, fmt.Sprintf(`CREATE FUNCTION %s() RETURNS trigger LANGUAGE plpgsql AS $fn$
	BEGIN IF NEW.issue_id='%s'::uuid AND NEW.agent_id='%s'::uuid THEN
	RAISE EXCEPTION 'injected grant write failure'; END IF; RETURN NEW; END $fn$`, name, docID, agentID))
	dbfx.Exec(t, fmt.Sprintf("CREATE TRIGGER %s BEFORE INSERT ON %s FOR EACH ROW EXECUTE FUNCTION %s()", name, table, name))
	t.Cleanup(func() {
		dbfx.Exec(t, fmt.Sprintf("DROP TRIGGER IF EXISTS %s ON %s", name, table))
		dbfx.Exec(t, fmt.Sprintf("DROP FUNCTION IF EXISTS %s()", name))
	})
}

func TestDocumentGrantIntentFailureRollsBackComment(t *testing.T) {
	doc := createTestDocument(t, "")
	agentID, _ := agentOnRuntimeOwnedBy(t, newWorkspaceMember(t, "runner"))
	failDocumentGrantWrite(t, "comment_agent_grant", doc.ID, agentID)
	testutil.Call(t, testHandler.CreateComment, withURLParam(newRequest("POST", "/api/issues/"+doc.ID+"/comments", map[string]any{
		"content":      "[@Agent](mention://agent/" + agentID + ") review",
		"agent_grants": documentGrantInput(agentID, "edit"),
	}), "id", doc.ID)).Want(500)
	var comments, tasks int
	dbfx.QueryRow(t, "SELECT count(*) FROM comment WHERE issue_id=$1", doc.ID).Scan(&comments)
	dbfx.QueryRow(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=$1", doc.ID).Scan(&tasks)
	if comments != 0 || tasks != 0 {
		t.Fatalf("A leaked comment/task: %d/%d", comments, tasks)
	}
}

func TestDocumentGrantFailureKeepsOtherTarget(t *testing.T) {
	doc := createTestDocument(t, "")
	runner := newWorkspaceMember(t, "runner")
	good, _ := agentOnRuntimeOwnedBy(t, runner)
	dbfx.Exec(t, "UPDATE agent SET name=name || ' good' WHERE id=$1", good)
	bad, _ := agentOnRuntimeOwnedBy(t, runner)
	failDocumentGrantWrite(t, "document_run_grant", doc.ID, bad)
	var comment CommentResponse
	testutil.Call(t, testHandler.CreateComment, withURLParam(newRequest("POST", "/api/issues/"+doc.ID+"/comments", map[string]any{
		"content":      "[@Good](mention://agent/" + good + ") [@Bad](mention://agent/" + bad + ") review",
		"agent_grants": []map[string]string{{"agent_id": good, "permission": "view"}, {"agent_id": bad, "permission": "edit"}},
	}), "id", doc.ID)).Want(201).JSON(&comment)
	dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", doc.ID)
	assertDocumentGrantOutcome(t, comment, good, DispatchQueued)
	assertDocumentGrantOutcome(t, comment, bad, DispatchBlocked)
	var badTasks, goodGrants int
	dbfx.QueryRow(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=$1 AND agent_id=$2", doc.ID, bad).Scan(&badTasks)
	dbfx.QueryRow(t, "SELECT count(*) FROM document_run_grant WHERE issue_id=$1 AND agent_id=$2", doc.ID, good).Scan(&goodGrants)
	if badTasks != 0 || goodGrants != 1 {
		t.Fatalf("target B not isolated: %d/%d", badTasks, goodGrants)
	}
	var state string
	dbfx.QueryRow(t, "SELECT binding_state FROM comment_agent_grant WHERE comment_id=$1 AND agent_id=$2", comment.ID, bad).Scan(&state)
	if state != "closed" {
		t.Fatalf("failed intent = %s", state)
	}
}

func TestDocumentGrantMergeFailureKeepsOldTaskAndGrant(t *testing.T) {
	ctx := context.Background()
	doc := createTestDocument(t, "")
	agentID, _ := agentOnRuntimeOwnedBy(t, newWorkspaceMember(t, "runner"))
	taskID := mentionWithGrants(t, doc, agentID, documentGrantInput(agentID, "edit"), 201)
	before, _ := testHandler.Queries.GetAgentTask(ctx, parseUUID(taskID))
	failDocumentGrantWrite(t, "document_run_grant", doc.ID, agentID)
	comment := postDocumentGrantComment(t, doc.ID, agentID, uuidToString(before.TriggerCommentID), documentGrantInput(agentID, "view"))
	assertDocumentGrantOutcome(t, comment, agentID, DispatchBlocked)
	after, _ := testHandler.Queries.GetAgentTask(ctx, before.ID)
	if after.TriggerCommentID != before.TriggerCommentID || after.OriginatorUserID != before.OriginatorUserID || string(after.RuntimeMcpOverlay) != string(before.RuntimeMcpOverlay) {
		t.Fatal("failed B changed task snapshot")
	}
	grant, err := testHandler.Queries.GetDocumentRunGrant(ctx, db.GetDocumentRunGrantParams{WorkspaceID: parseUUID(testWorkspaceID), IssueID: parseUUID(doc.ID), TaskID: before.ID})
	if err != nil || grant.Permission != "edit" || grant.SourceCommentID != before.TriggerCommentID {
		t.Fatalf("old grant lost: %+v, %v", grant, err)
	}
}

func TestDocumentDeferredGrantBindsOnlyOriginalContinuation(t *testing.T) {
	ctx := context.Background()
	doc := createTestDocument(t, "")
	runner := newWorkspaceMember(t, "runner")
	agentID, _ := agentOnRuntimeOwnedBy(t, runner)
	taskID := mentionWithGrants(t, doc, agentID, documentGrantInput(agentID, "edit"), 201)
	original, _ := testHandler.Queries.GetAgentTask(ctx, parseUUID(taskID))
	claimed, err := testHandler.Queries.ClaimAgentTask(ctx, db.ClaimAgentTaskParams{
		AgentID: original.AgentID, RuntimeID: original.RuntimeID, PrepareLeaseSecs: 60, RuntimeStaleSecs: 120,
	})
	if err != nil {
		t.Fatal(err)
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET delivered_comment_ids=ARRAY[$2::uuid] WHERE id=$1", taskID, uuidToString(original.TriggerCommentID))
	comment := postDocumentGrantComment(t, doc.ID, agentID, uuidToString(original.TriggerCommentID), documentGrantInput(agentID, "view"))
	assertDocumentGrantOutcome(t, comment, agentID, DispatchDeferred)
	intent, err := testHandler.Queries.GetCommentAgentGrant(ctx, db.GetCommentAgentGrantParams{WorkspaceID: parseUUID(testWorkspaceID), CommentID: parseUUID(comment.ID), AgentID: original.AgentID})
	if err != nil || intent.BindingState != "deferred" || intent.DeferredFromTaskID != original.ID {
		t.Fatalf("deferral: %+v, %v", intent, err)
	}
	stillClaimed, _ := testHandler.Queries.GetAgentTask(ctx, claimed.ID)
	if stillClaimed.TriggerCommentID != original.TriggerCommentID {
		t.Fatal("claim winner changed trigger")
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed',completed_at=now() WHERE id=$1", taskID)
	completed, _ := testHandler.Queries.GetAgentTask(ctx, original.ID)
	testHandler.reconcileCommentsOnCompletion(ctx, &completed)
	dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", doc.ID)
	var successor string
	dbfx.QueryRow(t, "SELECT bound_task_id FROM comment_agent_grant WHERE comment_id=$1 AND agent_id=$2", comment.ID, agentID).Scan(&successor)
	if successor == "" || successor == taskID {
		t.Fatal("original obligation did not bind a successor")
	}
	grant, err := testHandler.Queries.GetDocumentRunGrant(ctx, db.GetDocumentRunGrantParams{WorkspaceID: parseUUID(testWorkspaceID), IssueID: parseUUID(doc.ID), TaskID: parseUUID(successor)})
	if err != nil || grant.Permission != "view" {
		t.Fatalf("continuation grant: %+v, %v", grant, err)
	}
	issue, _ := testHandler.Queries.GetIssue(ctx, parseUUID(doc.ID))
	agent, _ := testHandler.Queries.GetAgent(ctx, original.AgentID)
	replayCtx := service.DeferredDocumentCommentDispatch(ctx, original.ID, parseUUID(comment.ID))
	if result := testHandler.mergeCommentIntoPendingTask(replayCtx, issue, commentAgentTrigger{Agent: agent, Source: commentTriggerSourceMentionAgent}, parseUUID(comment.ID), pgtype.Text{}); result != commentMergeError {
		t.Fatalf("consumed continuation replayed: %v", result)
	}
}

func TestDocumentDeferredGrantRechecksCurrentAuthority(t *testing.T) {
	for _, revoke := range []string{"document", "invocation"} {
		t.Run(revoke, func(t *testing.T) {
			ctx := context.Background()
			doc := createTestDocument(t, "")
			grantor := newWorkspaceMember(t, "deferred-grantor")
			runner := newWorkspaceMember(t, "deferred-runner")
			agentID, _ := agentOnRuntimeOwnedBy(t, runner)
			shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": grantor, "role": "edit"}}, 1, 200)
			taskID := mentionWithGrants(t, doc, agentID, documentGrantInput(agentID, "view"), 201)
			original, _ := testHandler.Queries.GetAgentTask(ctx, parseUUID(taskID))
			_, err := testHandler.Queries.ClaimAgentTask(ctx, db.ClaimAgentTaskParams{
				AgentID: original.AgentID, RuntimeID: original.RuntimeID, PrepareLeaseSecs: 60, RuntimeStaleSecs: 120,
			})
			if err != nil {
				t.Fatal(err)
			}
			dbfx.Exec(t, "UPDATE agent_task_queue SET delivered_comment_ids=ARRAY[$2::uuid] WHERE id=$1", taskID, uuidToString(original.TriggerCommentID))
			var comment CommentResponse
			testutil.Call(t, testHandler.CreateComment, withURLParam(newRequestAs(grantor, "POST", "/api/issues/"+doc.ID+"/comments", map[string]any{
				"content":   "[@Agent](mention://agent/" + agentID + ") deferred review",
				"parent_id": uuidToString(original.TriggerCommentID), "agent_grants": documentGrantInput(agentID, "edit"),
			}), "id", doc.ID)).Want(201).JSON(&comment)
			assertDocumentGrantOutcome(t, comment, agentID, DispatchDeferred)
			if revoke == "document" {
				shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
			} else {
				dbfx.Exec(t, "DELETE FROM agent_invocation_target WHERE agent_id=$1", agentID)
			}
			dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed',completed_at=now() WHERE id=$1", taskID)
			completed, _ := testHandler.Queries.GetAgentTask(ctx, original.ID)
			testHandler.reconcileCommentsOnCompletion(ctx, &completed)
			dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", doc.ID)
			var grants, tasks int
			dbfx.QueryRow(t, "SELECT count(*) FROM document_run_grant WHERE issue_id=$1 AND source_comment_id=$2", doc.ID, comment.ID).Scan(&grants)
			dbfx.QueryRow(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=$1 AND trigger_comment_id=$2", doc.ID, comment.ID).Scan(&tasks)
			wantTasks := 0
			if revoke == "document" {
				// Existing reconciliation may still queue the comment after the
				// rejected intent is closed, but it must not restore document access.
				wantTasks = 1
			}
			if grants != 0 || tasks != wantTasks {
				t.Fatalf("revoked deferred authority grants/tasks: %d/%d, want 0/%d", grants, tasks, wantTasks)
			}
			if tasks == 1 {
				var successor string
				dbfx.QueryRow(t, "SELECT id FROM agent_task_queue WHERE issue_id=$1 AND trigger_comment_id=$2", doc.ID, comment.ID).Scan(&successor)
				token := documentTaskToken(t, successor, runner)
				documentTokenRequest(t, token, "GET", "/api/issues/"+doc.ID, nil).Want(404)
			}
			intent, err := testHandler.Queries.GetCommentAgentGrant(ctx, db.GetCommentAgentGrantParams{
				WorkspaceID: parseUUID(testWorkspaceID), CommentID: parseUUID(comment.ID), AgentID: original.AgentID,
			})
			if err != nil || intent.BoundTaskID.Valid {
				t.Fatalf("revoked intent was consumed: %+v %v", intent, err)
			}
		})
	}
}

func TestDocumentGrantMergeAndClaimSerialize(t *testing.T) {
	for _, claimFirst := range []bool{false, true} {
		t.Run(fmt.Sprintf("claimFirst=%t", claimFirst), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			doc := createTestDocument(t, "")
			agentID, _ := agentOnRuntimeOwnedBy(t, newWorkspaceMember(t, "runner"))
			taskID := mentionWithGrants(t, doc, agentID, documentGrantInput(agentID, "edit"), 201)
			original, err := testHandler.Queries.GetAgentTask(ctx, parseUUID(taskID))
			if err != nil {
				t.Fatal(err)
			}
			commentID := dbfx.Comment(t, doc.ID, "new view grant", testutil.Cols{"parent_id": uuidToString(original.TriggerCommentID)})
			err = testHandler.Queries.UpsertCommentAgentGrant(ctx, db.UpsertCommentAgentGrantParams{
				WorkspaceID: parseUUID(testWorkspaceID), IssueID: parseUUID(doc.ID), CommentID: parseUUID(commentID),
				AgentID: original.AgentID, Permission: "view", GrantedBy: parseUUID(testUserID),
			})
			if err != nil {
				t.Fatal(err)
			}
			issue, err := testHandler.Queries.GetIssue(ctx, parseUUID(doc.ID))
			if err != nil {
				t.Fatal(err)
			}
			params := db.MergeCommentIntoPendingTaskParams{
				IssueID: issue.ID, AgentID: original.AgentID, NewTriggerCommentID: parseUUID(commentID),
				NewOriginatorUserID: original.OriginatorUserID, NewAccountableUserID: original.AccountableUserID,
				NewOriginatorSource: original.OriginatorSource, NewTriggerEvidenceKind: original.TriggerEvidenceKind,
				NewTriggerEvidenceRefID: parseUUID(commentID), NewRuntimeMcpOverlay: original.RuntimeMcpOverlay,
				NewRuntimeConnectedApps: original.RuntimeConnectedApps,
			}
			claimParams := db.ClaimAgentTaskParams{AgentID: original.AgentID, RuntimeID: original.RuntimeID, PrepareLeaseSecs: 60, RuntimeStaleSecs: 120}
			claimTx, err := testPool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer claimTx.Rollback(context.Background())
			claimQ := testHandler.Queries.WithTx(claimTx)
			mergeConn, err := testPool.Acquire(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer mergeConn.Release()
			mergeTx, err := mergeConn.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer mergeTx.Rollback(context.Background())
			mergeQ := testHandler.Queries.WithTx(mergeTx)
			if !claimFirst {
				merged, err := mergeQ.MergeCommentIntoPendingTask(ctx, params)
				if err != nil {
					t.Fatal(err)
				}
				dispatchCtx := service.OriginalDocumentCommentDispatch(ctx, parseUUID(commentID))
				if err := service.BindDocumentCommentGrant(dispatchCtx, mergeQ, issue, merged, true); err != nil {
					t.Fatal(err)
				}
				// SKIP LOCKED must not hand out a half-committed merge.
				if _, err := claimQ.ClaimAgentTask(ctx, claimParams); !errors.Is(err, pgx.ErrNoRows) {
					t.Fatalf("claim during B: %v", err)
				}
				if err := mergeTx.Commit(ctx); err != nil {
					t.Fatal(err)
				}
				claimed, err := claimQ.ClaimAgentTask(ctx, claimParams)
				if err != nil || claimed.TriggerCommentID != parseUUID(commentID) {
					t.Fatalf("claim missed new snapshot: %v", err)
				}
				grant, err := claimQ.GetDocumentRunGrant(ctx, db.GetDocumentRunGrantParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, TaskID: original.ID})
				if err != nil || grant.SourceCommentID != claimed.TriggerCommentID || grant.Permission != "view" {
					t.Fatalf("claim/grant mismatch: %+v, %v", grant, err)
				}
				if err := claimTx.Commit(ctx); err != nil {
					t.Fatal(err)
				}
			} else {
				if _, err := claimQ.ClaimAgentTask(ctx, claimParams); err != nil {
					t.Fatal(err)
				}
				// Start the production UPDATE while the claim owns the task row.
				// Wait for PostgreSQL's lock graph, not a guessed scheduling delay.
				done := make(chan error, 1)
				go func() { _, err := mergeQ.MergeCommentIntoPendingTask(ctx, params); done <- err }()
				defer func() {
					_ = claimTx.Rollback(context.Background())
					select {
					case <-done:
					case <-ctx.Done():
					}
				}()
				for {
					var waiting bool
					err := testPool.QueryRow(ctx, "SELECT cardinality(pg_blocking_pids($1)) > 0", int(mergeConn.Conn().PgConn().PID())).Scan(&waiting)
					if err != nil {
						t.Fatal(err)
					}
					if waiting {
						break
					}
				}
				if err := claimTx.Commit(ctx); err != nil {
					t.Fatal(err)
				}
				err := <-done
				// Put the collected result back for the cleanup's receive.
				done <- err
				if !errors.Is(err, pgx.ErrNoRows) {
					t.Fatalf("merge changed a claimed task: %v", err)
				}
				if err := mergeTx.Commit(ctx); err != nil {
					t.Fatal(err)
				}
				after, err := testHandler.Queries.GetAgentTask(ctx, original.ID)
				if err != nil || after.TriggerCommentID != original.TriggerCommentID || after.Status != "dispatched" {
					t.Fatal("claim snapshot changed")
				}
				grant, err := testHandler.Queries.GetDocumentRunGrant(ctx, db.GetDocumentRunGrantParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, TaskID: original.ID})
				if err != nil || grant.SourceCommentID != original.TriggerCommentID || grant.Permission != "edit" {
					t.Fatal("claim grant changed")
				}
			}
		})
	}
}

func TestDocumentGrantRecordedIntentIsNotAReplayCapability(t *testing.T) {
	for _, mode := range []string{"matching", "generic", "wrong-predecessor", "wrong-thread", "wrong-head", "other-agent", "other-document", "other-workspace", "other-target", "already-delivered"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			doc := createTestDocument(t, "")
			runner := newWorkspaceMember(t, "runner")
			agentID, caller := agentOnRuntimeOwnedBy(t, runner)
			var otherAgent, otherRuntime string
			if mode == "other-agent" || mode == "other-target" {
				otherRuntime = dbfx.Runtime(t, t.Name()+" other runtime", testutil.Cols{"owner_id": runner, "visibility": "public"})
				otherAgent = dbfx.Agent(t, t.Name()+" other agent", otherRuntime, testutil.Cols{"visibility": "workspace", "permission_mode": "public_to"})
				dbfx.Exec(t, "INSERT INTO agent_invocation_target (agent_id,target_type,target_id) VALUES ($1,'workspace',$2)", otherAgent, testWorkspaceID)
			}
			root := dbfx.Comment(t, doc.ID, "original thread")
			commentID := dbfx.Comment(t, doc.ID, "explicit grant", testutil.Cols{"parent_id": root})
			issue, _ := testHandler.Queries.GetIssue(ctx, parseUUID(doc.ID))
			err := testHandler.Queries.UpsertCommentAgentGrant(ctx, db.UpsertCommentAgentGrantParams{
				WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, CommentID: parseUUID(commentID),
				AgentID: parseUUID(agentID), Permission: "edit", GrantedBy: parseUUID(testUserID),
			})
			if err != nil {
				t.Fatal(err)
			}
			if mode != "generic" {
				agent, _ := testHandler.Queries.GetAgent(ctx, parseUUID(agentID))
				predecessorAgent, predecessorDocument, predecessorRuntime := agentID, doc.ID, uuidToString(agent.RuntimeID)
				if mode == "other-agent" {
					predecessorAgent, predecessorRuntime = otherAgent, otherRuntime
				}
				if mode == "other-document" {
					predecessorDocument = createTestDocument(t, "").ID
				}
				if mode == "other-workspace" {
					workspace := dbfx.Workspace(t, "Foreign deferred task", "foreign-deferred-"+doc.ID)
					predecessorDocument = dbfx.Issue(t, "Foreign document", testutil.Cols{"workspace_id": workspace, "kind": "doc"})
					predecessorRuntime = dbfx.Runtime(t, "Foreign runtime", testutil.Cols{"workspace_id": workspace})
					predecessorAgent = dbfx.Agent(t, "Foreign agent", predecessorRuntime, testutil.Cols{"workspace_id": workspace})
				}
				predecessor := dbfx.Task(t, predecessorAgent, testutil.Cols{"issue_id": predecessorDocument, "runtime_id": predecessorRuntime, "status": "completed", "trigger_comment_id": root, "comment_thread_id": root})
				if mode == "already-delivered" {
					dbfx.Exec(t, "UPDATE agent_task_queue SET delivered_comment_ids=ARRAY[$2::uuid] WHERE id=$1", predecessor, commentID)
				}
				thread, head := root, ""
				if mode == "wrong-thread" {
					thread = commentID
				}
				if mode == "wrong-head" {
					head = "old-head"
				}
				dbfx.Exec(t, "UPDATE comment_agent_grant SET binding_state='deferred',deferred_from_task_id=$3,deferred_thread_id=$4,deferred_head_sha=$5 WHERE comment_id=$1 AND agent_id=$2", commentID, agentID, predecessor, thread, head)
				predecessorID := parseUUID(predecessor)
				if mode == "wrong-predecessor" {
					predecessorID = parseUUID(root)
				}
				ctx = service.DeferredDocumentCommentDispatch(ctx, predecessorID, parseUUID(commentID))
			}
			targetAgent := agentID
			if mode == "other-target" {
				targetAgent = otherAgent
				caller = agentCaller{agentID: otherAgent}.onRuntimeOf(runner)
			}
			task, err := testHandler.TaskService.EnqueueTaskForMention(ctx, issue, parseUUID(targetAgent), parseUUID(commentID), service.OriginNamed)
			if err != nil {
				t.Fatal(err)
			}
			dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE id=$1", uuidToString(task.ID))
			caller.taskID = uuidToString(task.ID)
			want := 404
			if mode == "matching" {
				want = 200
			}
			testutil.Call(t, testHandler.GetIssue, caller.as(withURLParam(newRequestAs(runner, "GET", "/api/issues/"+doc.ID, nil), "id", doc.ID))).Want(want)
			token := documentTaskToken(t, caller.taskID, runner)
			documentTokenRequest(t, token, "GET", "/api/documents/"+doc.ID+"/content", nil).Want(want)
			intent, err := testHandler.Queries.GetCommentAgentGrant(ctx, db.GetCommentAgentGrantParams{WorkspaceID: issue.WorkspaceID, CommentID: parseUUID(commentID), AgentID: parseUUID(agentID)})
			if err != nil {
				t.Fatal(err)
			}
			if mode == "matching" {
				if intent.BoundTaskID != task.ID || intent.BindingState != "bound" {
					t.Fatalf("matching continuation did not bind: %+v", intent)
				}
			} else if intent.BoundTaskID.Valid {
				t.Fatalf("unauthorized replay bound intent: %+v", intent)
			}
		})
	}
}

func TestDocumentGrantTerminalAndStandingPermissions(t *testing.T) {
	for _, terminal := range []string{"completed", "failed", "cancelled"} {
		t.Run(terminal, func(t *testing.T) {
			doc := createTestDocument(t, "")
			runner := newWorkspaceMember(t, "runner")
			agentID, caller := agentOnRuntimeOwnedBy(t, runner)
			caller.taskID = mentionWithGrants(t, doc, agentID, documentGrantInput(agentID, "edit"), 201)
			dbfx.Exec(t, "UPDATE agent_task_queue SET status=$2 WHERE id=$1", caller.taskID, terminal)
			testutil.Call(t, testHandler.GetIssue, caller.as(withURLParam(newRequestAs(runner, "GET", "/api/issues/"+doc.ID, nil), "id", doc.ID))).Want(404)
			shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": runner, "role": "view"}}, 1, 200)
			// A different live task still has standing view. Revoking temporary
			// permission never deletes the document's collaborators.
			caller.taskID = mentionWithGrants(t, doc, agentID, nil, 201)
			testutil.Call(t, testHandler.GetIssue, caller.as(withURLParam(newRequestAs(runner, "GET", "/api/issues/"+doc.ID, nil), "id", doc.ID))).Want(200)
			testutil.Call(t, testHandler.CreateComment, caller.as(withURLParam(newRequestAs(runner, "POST", "/api/issues/"+doc.ID+"/comments", map[string]any{"content": "forbidden"}), "id", doc.ID))).Want(403)
		})
	}
}

func TestDocumentQueuedGrantUsesNewHumanAndCurrentPermission(t *testing.T) {
	ctx := context.Background()
	doc := createTestDocument(t, "")
	runner := newWorkspaceMember(t, "runner")
	other := newWorkspaceMember(t, "other")
	agentID, caller := agentOnRuntimeOwnedBy(t, runner)
	caller.taskID = mentionWithGrants(t, doc, agentID, documentGrantInput(agentID, "edit"), 201)
	before, _ := testHandler.Queries.GetAgentTask(ctx, parseUUID(caller.taskID))
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": other, "role": "edit"}}, 1, 200)
	var comment CommentResponse
	testutil.Call(t, testHandler.CreateComment, withURLParam(newRequestAs(other, "POST", "/api/issues/"+doc.ID+"/comments", map[string]any{
		"content": "[@Agent](mention://agent/" + agentID + ") new instruction", "parent_id": uuidToString(before.TriggerCommentID),
		"agent_grants": documentGrantInput(agentID, "edit"),
	}), "id", doc.ID)).Want(201).JSON(&comment)
	assertDocumentGrantOutcome(t, comment, agentID, DispatchCoalesced)
	after, err := testHandler.Queries.GetAgentTask(ctx, before.ID)
	if err != nil || after.OriginatorUserID != parseUUID(other) || after.AccountableUserID != parseUUID(other) || after.TriggerEvidenceRefID != parseUUID(comment.ID) {
		t.Fatalf("new human attribution not committed: %v", err)
	}
	grant, err := testHandler.Queries.GetDocumentRunGrant(ctx, db.GetDocumentRunGrantParams{WorkspaceID: parseUUID(testWorkspaceID), IssueID: parseUUID(doc.ID), TaskID: before.ID})
	if err != nil || grant.GrantedBy != parseUUID(other) || grant.SourceCommentID != after.TriggerCommentID {
		t.Fatalf("grant belongs to old human: %+v, %v", grant, err)
	}
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": other, "role": "view"}}, 2, 200)
	testutil.Call(t, testHandler.GetIssue, caller.as(withURLParam(newRequestAs(runner, "GET", "/api/issues/"+doc.ID, nil), "id", doc.ID))).Want(200)
	testutil.Call(t, testHandler.CreateComment, caller.as(withURLParam(newRequestAs(runner, "POST", "/api/issues/"+doc.ID+"/comments", map[string]any{"content": "forbidden", "parent_id": comment.ID}), "id", doc.ID))).Want(403)
	shareDocument(t, doc.ID, "private", "view", nil, nil, 3, 200)
	testutil.Call(t, testHandler.GetIssue, caller.as(withURLParam(newRequestAs(runner, "GET", "/api/issues/"+doc.ID, nil), "id", doc.ID))).Want(404)
}
