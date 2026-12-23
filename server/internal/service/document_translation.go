package service

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/attribution"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const DocumentTranslationContextType = "document_translation"

// Translation input is an immutable selection, never a document snapshot.
type DocumentTranslationContext struct {
	Type           string `json:"type"`
	Quote          string `json:"quote"`
	TargetLanguage string `json:"target_language"`
	SourceVersion  int64  `json:"source_version"`
	BlockID        string `json:"block_id"`
}

func IsDocumentTranslation(task db.AgentTaskQueue) bool {
	var c struct {
		Type string `json:"type"`
	}
	return json.Unmarshal(task.Context, &c) == nil && c.Type == DocumentTranslationContextType
}

func ReadDocumentTranslation(task db.AgentTaskQueue) (DocumentTranslationContext, bool) {
	var c DocumentTranslationContext
	err := json.Unmarshal(task.Context, &c)
	return c, err == nil && c.Type == DocumentTranslationContextType && c.Quote != "" && c.TargetLanguage != ""
}

// The caller holds the document row and has validated current view and agent
// invocation. Task, input and grant commit together; notification is separate.
func (s *TaskService) CreateDocumentTranslationTx(ctx context.Context, q *db.Queries, doc db.Issue, agent db.Agent, requester pgtype.UUID, input DocumentTranslationContext) (db.AgentTaskQueue, error) {
	if err := s.guardRunProjectAccess(ctx, doc, agent, requester, requester); err != nil {
		return db.AgentTaskQueue{}, err
	}
	if agent.ArchivedAt.Valid || !agent.RuntimeID.Valid {
		return db.AgentTaskQueue{}, fmt.Errorf("agent unavailable")
	}
	attr := attribution.DirectHumanRun(requester, "issue", doc.ID)
	source, delegated, evidence, ref := attributionCreateParams(attr)
	task, err := q.CreateAgentTask(ctx, db.CreateAgentTaskParams{
		ID: dbid.NewV7(), AgentID: agent.ID, RuntimeID: agent.RuntimeID, IssueID: doc.ID,
		ForceFreshSession: pgtype.Bool{Bool: true, Valid: true}, OriginatorUserID: requester, AccountableUserID: requester,
		OriginatorSource: source, DelegatedFromTaskID: delegated, TriggerEvidenceKind: evidence, TriggerEvidenceRefID: ref,
	})
	if err != nil {
		return task, err
	}
	input.Type = DocumentTranslationContextType
	raw, err := json.Marshal(input)
	if err != nil {
		return task, err
	}
	task, err = q.InitializeDocumentTranslationTask(ctx, db.InitializeDocumentTranslationTaskParams{ID: task.ID, IssueID: doc.ID, Context: raw})
	if err != nil {
		return task, err
	}
	err = q.CreateDocumentRunGrant(ctx, db.CreateDocumentRunGrantParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, TaskID: task.ID, AgentID: agent.ID, SourceKind: "translation", Permission: "view", GrantedBy: requester})
	return task, err
}

func (s *TaskService) PublishDocumentTranslation(ctx context.Context, task db.AgentTaskQueue) {
	s.broadcastTaskEvent(ctx, protocol.EventTaskQueued, task)
	s.NotifyTaskEnqueued(ctx, task)
}
