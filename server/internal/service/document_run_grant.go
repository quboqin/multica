package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type documentDispatchKey struct{}

// This capability is issued only by the original comment handler or by the
// completion reconciliation of an exact, undelivered comment obligation.
type documentDispatch struct {
	commentID     pgtype.UUID
	predecessorID pgtype.UUID
}

func OriginalDocumentCommentDispatch(ctx context.Context, commentID pgtype.UUID) context.Context {
	return context.WithValue(ctx, documentDispatchKey{}, documentDispatch{commentID: commentID})
}

func DeferredDocumentCommentDispatch(ctx context.Context, predecessorID, commentID pgtype.UUID) context.Context {
	return context.WithValue(ctx, documentDispatchKey{}, documentDispatch{commentID: commentID, predecessorID: predecessorID})
}

var ErrDocumentGrantBinding = errors.New("document grant cannot bind to this dispatch")
var ErrDocumentGrantDenied = errors.New("document grant admission denied")

func documentTaskHead(task db.AgentTaskQueue) string {
	var metadata struct {
		HeadSHA string `json:"head_sha"`
	}
	_ = json.Unmarshal(task.Context, &metadata)
	return metadata.HeadSHA
}

func documentIntentMatchesDispatch(intent db.CommentAgentGrant, dispatch documentDispatch, task db.AgentTaskQueue) bool {
	if intent.BoundTaskID.Valid || dispatch.commentID != task.TriggerCommentID {
		return false
	}
	if !dispatch.predecessorID.Valid {
		return intent.BindingState == "recorded"
	}
	return intent.BindingState == "deferred" &&
		intent.DeferredFromTaskID == dispatch.predecessorID &&
		intent.DeferredThreadID == task.CommentThreadID &&
		intent.DeferredHeadSha == documentTaskHead(task)
}

// BindDocumentCommentGrant runs after the task write, in the SAME transaction.
// The caller holds the document owner row before the task row, and publishes
// queued/coalesced events only after commit. A failed bind rolls back attribution
// and the task write as well as the grant.
func BindDocumentCommentGrant(ctx context.Context, q *db.Queries, issue db.Issue, task db.AgentTaskQueue, merging bool) error {
	if issue.Kind != "doc" || !task.TriggerCommentID.Valid {
		return nil
	}
	intent, err := q.LockCommentAgentGrant(ctx, db.LockCommentAgentGrantParams{
		WorkspaceID: issue.WorkspaceID, CommentID: task.TriggerCommentID, AgentID: task.AgentID,
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	hasIntent := err == nil
	dispatch, explicit := ctx.Value(documentDispatchKey{}).(documentDispatch)
	explicit = explicit && dispatch.commentID == task.TriggerCommentID
	if hasIntent && (merging || explicit) && (intent.BindingState == "bound" || intent.BindingState == "superseded") {
		// Replaying C1 must not turn a task now answering C2 back into C1.
		return ErrDocumentGrantBinding
	}
	bind := explicit && hasIntent && documentIntentMatchesDispatch(intent, dispatch, task)
	if bind && dispatch.predecessorID.Valid {
		predecessor, err := q.GetAgentTask(ctx, dispatch.predecessorID)
		bind = err == nil && predecessor.IssueID == issue.ID &&
			predecessor.AgentID == task.AgentID && predecessor.CommentThreadID == task.CommentThreadID &&
			documentTaskHead(predecessor) == intent.DeferredHeadSha &&
			(predecessor.Status == "completed" || predecessor.Status == "failed" || predecessor.Status == "cancelled") &&
			!slices.Contains(predecessor.DeliveredCommentIds, task.TriggerCommentID)
	}
	if bind {
		if intent.IssueID != issue.ID || task.IssueID != issue.ID {
			return ErrDocumentGrantBinding
		}
		if !task.OriginatorUserID.Valid || intent.GrantedBy != task.OriginatorUserID || task.OriginatorSource.String == "owner_fallback" {
			return ErrAttributionFailClosed
		}
		if _, err := q.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
			WorkspaceID: issue.WorkspaceID, UserID: intent.GrantedBy,
		}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("%w: grantor membership", ErrDocumentGrantDenied)
			}
			return err
		}
		agent, err := q.GetAgentInWorkspace(ctx, db.GetAgentInWorkspaceParams{ID: task.AgentID, WorkspaceID: issue.WorkspaceID})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if err != nil || agent.ArchivedAt.Valid || agent.RuntimeID != task.RuntimeID {
			return fmt.Errorf("%w: agent unavailable", ErrDocumentGrantDenied)
		}
		invocable := agent.OwnerID == intent.GrantedBy
		if !invocable && agent.PermissionMode == "public_to" {
			targets, err := q.ListAgentInvocationTargets(ctx, agent.ID)
			if err != nil {
				return err
			}
			for _, target := range targets {
				if target.TargetType == "workspace" || (target.TargetType == "member" && target.TargetID == intent.GrantedBy) {
					invocable = true
				}
			}
		}
		if !invocable {
			return fmt.Errorf("%w: invocation not allowed", ErrDocumentGrantDenied)
		}
		permission, err := q.GetDocumentPermission(ctx, db.GetDocumentPermissionParams{
			WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, UserID: intent.GrantedBy,
		})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if err != nil || permission == "" || (intent.Permission == "edit" && permission != "edit" && permission != "owner") {
			return fmt.Errorf("%w: grantor permission", ErrDocumentGrantDenied)
		}
	}
	if err := q.SupersedeDocumentTaskIntents(ctx, db.SupersedeDocumentTaskIntentsParams{
		WorkspaceID: issue.WorkspaceID, BoundTaskID: task.ID,
	}); err != nil {
		return err
	}
	if err := q.DeleteDocumentTaskGrant(ctx, db.DeleteDocumentTaskGrantParams{
		WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, TaskID: task.ID,
	}); err != nil {
		return err
	}
	if !bind {
		return nil
	}
	if err := q.CreateDocumentRunGrant(ctx, db.CreateDocumentRunGrantParams{
		WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, TaskID: task.ID,
		AgentID: task.AgentID, SourceKind: "comment", SourceCommentID: task.TriggerCommentID,
		Permission: intent.Permission, GrantedBy: intent.GrantedBy,
	}); err != nil {
		return err
	}
	n, err := q.BindCommentAgentGrant(ctx, db.BindCommentAgentGrantParams{
		WorkspaceID: issue.WorkspaceID, CommentID: task.TriggerCommentID, AgentID: task.AgentID, BoundTaskID: task.ID,
	})
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrDocumentGrantBinding
	}
	return nil
}

// DeferDocumentCommentGrant does not grant the predecessor access. It records
// the one completion reconciliation allowed to consume this original intent.
// The caller has already locked the actual active task and registered its plan.
func DeferDocumentCommentGrant(ctx context.Context, q *db.Queries, issue db.Issue, task db.AgentTaskQueue, commentID pgtype.UUID) error {
	dispatch, ok := ctx.Value(documentDispatchKey{}).(documentDispatch)
	if issue.Kind != "doc" || !ok || dispatch.predecessorID.Valid || dispatch.commentID != commentID {
		return nil
	}
	_, err := q.DeferCommentAgentGrant(ctx, db.DeferCommentAgentGrantParams{
		WorkspaceID: issue.WorkspaceID, CommentID: commentID, AgentID: task.AgentID,
		DeferredFromTaskID: task.ID, DeferredThreadID: task.CommentThreadID, DeferredHeadSha: documentTaskHead(task),
	})
	return err
}

func (s *TaskService) createCommentTask(ctx context.Context, issue db.Issue, params db.CreateAgentTaskParams) (db.AgentTaskQueue, error) {
	if issue.Kind != "doc" || !params.TriggerCommentID.Valid {
		return s.Queries.CreateAgentTask(ctx, params)
	}
	tx, err := s.TxStarter.Begin(ctx)
	if err != nil {
		return db.AgentTaskQueue{}, err
	}
	defer tx.Rollback(ctx)
	q := s.Queries.WithTx(tx)
	if _, err := q.LockIssueForDescriptionUpdate(ctx, db.LockIssueForDescriptionUpdateParams{ID: issue.ID, WorkspaceID: issue.WorkspaceID}); err != nil {
		return db.AgentTaskQueue{}, err
	}
	task, err := q.CreateAgentTask(ctx, params)
	if err == nil {
		err = BindDocumentCommentGrant(ctx, q, issue, task, false)
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	return task, err
}
