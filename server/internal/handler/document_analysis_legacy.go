package handler

import (
	"context"
	"errors"
	"log/slog"
	"time"

	chimw "github.com/go-chi/chi/v5/middleware"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/diagramanalysis"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

var errDocumentAnalysisRequired = errors.New("document candidate requires external analysis")
var errDocumentAnalysisMissing = errors.New("document deleted during analysis")

type documentAnalysisError struct{ err error }

func (e *documentAnalysisError) Error() string { return e.err.Error() }
func (e *documentAnalysisError) Unwrap() error { return e.err }

// A candidate is local to one request. The preparing transaction rolls back
// before external analysis; the write transaction recomputes and compares it.
type documentUpdateAnalysis struct {
	current  db.Issue
	body     pgtype.Text
	diagrams []documentcontent.SourceDiagram
	ready    bool
}

func (a *documentUpdateAnalysis) candidate(current db.Issue, body pgtype.Text) error {
	if a.ready {
		if current.Kind != a.current.Kind || current.Revision != a.current.Revision ||
			current.DocumentRevision != a.current.DocumentRevision || current.Description != a.current.Description ||
			current.Title != a.current.Title || body != a.body {
			return errDocumentConflict
		}
		return nil
	}
	if current.Kind != "doc" || !body.Valid {
		return nil
	}
	source, err := documentcontent.Parse(body.String)
	if err != nil {
		return &documentAnalysisError{err: err}
	}
	diagrams := documentcontent.SourceDiagrams(source)
	for _, diagram := range diagrams {
		if diagram.Language == "mermaid" || diagram.Language == "plantuml" {
			a.current, a.body, a.diagrams, a.ready = current, body, diagrams, true
			return errDocumentAnalysisRequired
		}
	}
	return nil
}

func (h *Handler) analyzeLegacyDocument(ctx context.Context, a *documentUpdateAnalysis) error {
	started := time.Now()
	err := diagramanalysis.ValidateCandidateSources(ctx, h.cfg.MermaidAnalysisURL, h.cfg.PlantUMLURL, []byte(a.body.String), a.diagrams)
	logger := slog.Default().With("workspace_id", uuidToString(a.current.WorkspaceID), "document_id", uuidToString(a.current.ID), "operation", "legacy_update")
	if id := chimw.GetReqID(ctx); id != "" {
		logger = logger.With("request_id", id)
	}
	if actor, ok := ctx.Value(documentActorKey{}).(documentActor); ok && actor.TaskID != "" {
		logger = logger.With("task_id", actor.TaskID)
	}
	logger.InfoContext(ctx, "document diagram analysis completed", "duration", time.Since(started), "success", err == nil)
	if err != nil {
		return &documentAnalysisError{err: err}
	}
	return nil
}
