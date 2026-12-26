package engine

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/diagramanalysis"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

var errMediaAnalysisRequired = errors.New("document media candidate requires analysis")
var errMediaDocumentChanged = errors.New("document media candidate changed during analysis")
var errMediaDocumentAccess = errors.New("document media write access denied")

// One binding attempt owns these IDs and the exact candidate. Preparing writes
// are rolled back before analysis; the second transaction must reproduce them.
type documentMediaPlan struct {
	sender         pgtype.UUID
	ids            map[int]uuid.UUID
	claimed        []string
	current        db.Issue
	body           string
	diagrams       []documentcontent.SourceDiagram
	prepared       bool
	baseVersion    int64
	currentVersion int64
	resultVersion  int64
}

func (p *documentMediaPlan) checkClaims(keys []string) error {
	keys = slices.Clone(keys)
	slices.Sort(keys)
	if p.prepared && !slices.Equal(keys, p.claimed) {
		return errMediaDocumentChanged
	}
	p.claimed = keys
	return nil
}

func (p *documentMediaPlan) candidate(ctx context.Context, q *db.Queries, arg db.MaterializeIssueChannelMediaMarkdownParams) error {
	current, err := q.LockIssueForDescriptionUpdate(ctx, db.LockIssueForDescriptionUpdateParams{ID: arg.ID, WorkspaceID: arg.WorkspaceID})
	if err != nil {
		return err
	}
	if current.Kind != "doc" {
		if p.prepared {
			return errMediaDocumentChanged
		}
		return nil
	}
	if !p.prepared {
		p.current = current
	}
	permission, err := q.GetDocumentPermission(ctx, db.GetDocumentPermissionParams{IssueID: current.ID, WorkspaceID: current.WorkspaceID, UserID: p.sender})
	if err != nil || (permission != "owner" && permission != "edit") {
		return errMediaDocumentAccess
	}
	version, err := q.GetCurrentDocumentVersion(ctx, db.GetCurrentDocumentVersionParams{IssueID: current.ID, WorkspaceID: current.WorkspaceID})
	if err != nil {
		return err
	}
	p.currentVersion = version.Version
	if !p.prepared {
		p.baseVersion = version.Version
	}
	if p.prepared && p.baseVersion != version.Version {
		return errMediaDocumentChanged
	}
	if p.prepared && (current.Kind != p.current.Kind || current.Revision != p.current.Revision || current.DocumentRevision != p.current.DocumentRevision || current.Description != p.current.Description || current.Title != p.current.Title) {
		return errMediaDocumentChanged
	}
	body := current.Description.String
	switch {
	case arg.BaseDescription.Valid && body == arg.BaseDescription.String:
		body = arg.Description
	case body == "":
		body = arg.Markdown.String
	default:
		body += "\n\n" + arg.Markdown.String
	}
	if p.prepared {
		if body != p.body {
			return errMediaDocumentChanged
		}
		return nil
	}
	p.current, p.body = current, body
	source, err := documentcontent.Parse(body)
	if err != nil {
		return err
	}
	if err := documentcontent.ValidateDiagrams(source); err != nil {
		return err
	}
	diagrams := documentcontent.SourceDiagrams(source)
	for _, d := range diagrams {
		if d.Language == "mermaid" || d.Language == "plantuml" {
			p.current, p.body, p.diagrams, p.prepared = current, body, diagrams, true
			return errMediaAnalysisRequired
		}
	}
	return nil
}

func (p *documentMediaPlan) analyze(ctx context.Context, mermaidURL, plantUMLURL string) error {
	started := time.Now()
	err := diagramanalysis.ValidateCandidateSources(ctx, mermaidURL, plantUMLURL, []byte(p.body), p.diagrams)
	slog.InfoContext(ctx, "document diagram analysis completed", "workspace_id", uuid.UUID(p.current.WorkspaceID.Bytes).String(), "document_id", uuid.UUID(p.current.ID.Bytes).String(), "operation", "channel_media", "duration", time.Since(started), "success", err == nil)
	return err
}

// Only a committed write reports a result revision; analysis success alone is not a save.
func (p *documentMediaPlan) logResult(ctx context.Context, messageID pgtype.UUID, started time.Time, err error) {
	if p.current.Kind != "doc" {
		return
	}
	category := "success"
	var capacity *documentcontent.DiagramCapacityError
	var source *documentcontent.SourceError
	switch {
	case errors.Is(err, errMediaDocumentChanged):
		category = "conflict"
	case errors.Is(err, errMediaDocumentAccess):
		category = "permission"
	case errors.As(err, &capacity):
		category = "capacity"
	case errors.As(err, &source), errors.Is(err, diagramanalysis.ErrSource):
		category = "invalid_source"
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, diagramanalysis.ErrTimeout):
		category = "timeout"
	case errors.Is(err, context.Canceled):
		category = "cancelled"
	case errors.Is(err, diagramanalysis.ErrUnavailable), errors.Is(err, diagramanalysis.ErrProtocol):
		category = "analyzer_unavailable"
	case err != nil:
		category = "write_failed"
	}
	logger := slog.Default().With("workspace_id", uuid.UUID(p.current.WorkspaceID.Bytes).String(), "document_id", uuid.UUID(p.current.ID.Bytes).String(), "chat_message_id", uuid.UUID(messageID.Bytes).String(), "operation", "channel_media")
	if p.baseVersion > 0 {
		logger = logger.With("base_version", p.baseVersion)
	}
	if p.currentVersion > 0 {
		logger = logger.With("current_version", p.currentVersion)
	}
	if err == nil {
		logger = logger.With("result_version", p.resultVersion)
	}
	logger.InfoContext(ctx, "document media write completed", "duration", time.Since(started), "result", category)
}
