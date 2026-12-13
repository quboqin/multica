package service

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/diagramanalysis"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

var ErrDocumentCreatorAccess = errors.New("document creator is no longer a workspace member")

type DocumentCreateAnalysisError struct{ Err error }

func (e *DocumentCreateAnalysisError) Error() string { return e.Err.Error() }
func (e *DocumentCreateAnalysisError) Unwrap() error { return e.Err }

func authorizeDocumentCreator(ctx context.Context, q *db.Queries, p IssueCreateParams, opts IssueCreateOpts) error {
	if !p.DocumentActorID.Valid {
		return ErrDocumentCreatorAccess
	}
	_, err := q.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{UserID: p.DocumentActorID, WorkspaceID: p.WorkspaceID})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrDocumentCreatorAccess
	}
	if err != nil {
		return err
	}
	if p.DocumentOwnerID.Valid && p.DocumentOwnerID != p.DocumentActorID {
		_, err := q.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{UserID: p.DocumentOwnerID, WorkspaceID: p.WorkspaceID})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrDocumentCreatorAccess
		}
		if err != nil {
			return err
		}
	}
	if p.ParentIssueID.Valid {
		parent, err := q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: p.ParentIssueID, WorkspaceID: p.WorkspaceID})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrParentIssueNotFound
		}
		if err != nil {
			return err
		}
		access, err := q.GetDocumentAccess(ctx, db.GetDocumentAccessParams{IssueID: parent.ID, WorkspaceID: p.WorkspaceID})
		owner := p.DocumentOwnerID
		if !owner.Valid && p.CreatorType == "member" {
			owner = p.CreatorID
		}
		if err != nil || parent.Kind != "doc" || !owner.Valid || access.OwnerID != owner {
			return ErrParentIssueNotFound
		}
		var permission string
		if opts.DocumentParentPermission != nil {
			permission = opts.DocumentParentPermission(ctx, q, parent)
		} else {
			permission, err = q.GetDocumentPermission(ctx, db.GetDocumentPermissionParams{IssueID: parent.ID, WorkspaceID: p.WorkspaceID, UserID: p.DocumentActorID})
			if err != nil {
				return err
			}
		}
		if permission != "edit" && permission != "owner" {
			return ErrParentIssueNotFound
		}
	}
	return nil
}

// Analyze the exact creation source before opening the write transaction.
// The actor is independent of ownership for documents created by an agent.
func (s *IssueService) prepareDocumentCreation(ctx context.Context, p *IssueCreateParams, opts IssueCreateOpts) error {
	if p.Kind != "doc" {
		return nil
	}
	source, err := documentcontent.Parse(p.Description.String)
	if err != nil {
		return &DocumentCreateAnalysisError{Err: err}
	}
	diagrams := documentcontent.SourceDiagrams(source)
	hasDiagrams := false
	for _, diagram := range diagrams {
		if diagram.Language == "mermaid" || diagram.Language == "plantuml" {
			hasDiagrams = true
			break
		}
	}
	if !hasDiagrams {
		return nil
	}
	if !p.DocumentActorID.Valid && p.CreatorType == "member" {
		p.DocumentActorID = p.CreatorID
	}
	if err := authorizeDocumentCreator(ctx, s.Queries, *p, opts); err != nil {
		return err
	}
	started := time.Now()
	err = diagramanalysis.ValidateCandidateSources(ctx, s.MermaidAnalysisURL, s.PlantUMLURL, []byte(p.Description.String), diagrams)
	logger := opts.DocumentAnalysisLogger
	if logger == nil {
		logger = slog.Default()
	}
	logger.InfoContext(ctx, "document diagram analysis completed", "workspace_id", util.UUIDToString(p.WorkspaceID), "operation", "create", "duration", time.Since(started), "success", err == nil)
	if err != nil {
		return &DocumentCreateAnalysisError{Err: err}
	}
	return nil
}
