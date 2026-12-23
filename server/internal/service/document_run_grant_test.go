package service

import (
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestDocumentIntentDispatchScope(t *testing.T) {
	id := func(n byte) pgtype.UUID { return pgtype.UUID{Bytes: [16]byte{n}, Valid: true} }
	task := db.AgentTaskQueue{ID: id(1), TriggerCommentID: id(2), CommentThreadID: id(3), Context: []byte(`{"head_sha":"reviewed"}`)}
	for _, state := range []string{"recorded", "deferred", "bound", "superseded", "closed"} {
		t.Run(state, func(t *testing.T) {
			intent := db.CommentAgentGrant{BindingState: state, DeferredFromTaskID: id(4), DeferredThreadID: task.CommentThreadID, DeferredHeadSha: "reviewed"}
			if state == "bound" || state == "superseded" {
				intent.BoundTaskID = id(5)
			}
			for _, tc := range []struct {
				name     string
				dispatch documentDispatch
				task     db.AgentTaskQueue
				want     bool
			}{
				{"original", documentDispatch{commentID: task.TriggerCommentID}, task, state == "recorded"},
				{"continuation", documentDispatch{commentID: task.TriggerCommentID, predecessorID: id(4)}, task, state == "deferred"},
				{"generic_retry", documentDispatch{}, task, false},
				{"wrong_comment", documentDispatch{commentID: id(9), predecessorID: id(4)}, task, false},
				{"wrong_predecessor", documentDispatch{commentID: task.TriggerCommentID, predecessorID: id(9)}, task, false},
			} {
				t.Run(tc.name, func(t *testing.T) {
					if got := documentIntentMatchesDispatch(intent, tc.dispatch, tc.task); got != tc.want {
						t.Fatalf("eligible=%t, want %t", got, tc.want)
					}
				})
			}
		})
	}
	intent := db.CommentAgentGrant{BindingState: "deferred", DeferredFromTaskID: id(4), DeferredThreadID: task.CommentThreadID, DeferredHeadSha: "reviewed"}
	dispatch := documentDispatch{commentID: task.TriggerCommentID, predecessorID: id(4)}
	for _, changed := range []db.AgentTaskQueue{
		{ID: task.ID, TriggerCommentID: task.TriggerCommentID, CommentThreadID: id(9), Context: task.Context},
		{ID: task.ID, TriggerCommentID: task.TriggerCommentID, CommentThreadID: task.CommentThreadID, Context: []byte(`{"head_sha":"new"}`)},
	} {
		if documentIntentMatchesDispatch(intent, dispatch, changed) {
			t.Fatal("changed thread/head reused authorization")
		}
	}
	intent.BoundTaskID = id(5)
	if documentIntentMatchesDispatch(intent, dispatch, task) {
		t.Fatal("bound task id must never be reassigned")
	}
}
