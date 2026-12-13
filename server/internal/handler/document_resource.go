package handler

import (
	"context"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/documentresource"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Writes may reuse a retained file only within the document that pinned it.
// Callers still check the attachment owner and document permissions.
func (h *Handler) documentAttachment(ctx context.Context, q *db.Queries, workspaceID, issueID, attachmentID pgtype.UUID) (db.Attachment, error) {
	att, err := q.GetAttachment(ctx, db.GetAttachmentParams{WorkspaceID: workspaceID, ID: attachmentID})
	if !errors.Is(err, pgx.ErrNoRows) || !issueID.Valid || h.Storage == nil {
		return att, err
	}
	retained, err := q.FindDocumentResourceInIssue(ctx, db.FindDocumentResourceInIssueParams{
		WorkspaceID: workspaceID, IssueID: issueID, AttachmentID: attachmentID,
	})
	if err != nil {
		return db.Attachment{}, err
	}
	return documentresource.SnapshotAttachment(retained, h.Storage), nil
}

// Called only after the live attachment lookup returned no rows. Existing
// uploads keep their original project/document permission boundary.
func (h *Handler) retainedAttachmentForRequest(r *http.Request, workspaceID, attachmentID pgtype.UUID) (db.Attachment, error) {
	if h.Storage == nil || requestUserID(r) == "" {
		return db.Attachment{}, pgx.ErrNoRows
	}
	resources, err := h.Queries.ListRetainedDocumentResourceOwners(r.Context(), attachmentID)
	if err != nil {
		return db.Attachment{}, err
	}
	for _, resource := range resources {
		if workspaceID.Valid && workspaceID != resource.WorkspaceID {
			continue
		}
		if _, err := h.getWorkspaceMember(r.Context(), requestUserID(r), uuidToString(resource.WorkspaceID)); err != nil {
			continue
		}
		doc, err := h.Queries.GetIssueInWorkspace(r.Context(), db.GetIssueInWorkspaceParams{WorkspaceID: resource.WorkspaceID, ID: resource.IssueID})
		if err != nil {
			continue
		}
		hidden, err := h.hiddenProjects(r, uuidToString(resource.WorkspaceID))
		if err != nil {
			return db.Attachment{}, err
		}
		if !hidden.CanSeeProject(doc.ProjectID) {
			continue
		}
		permission := h.requestDocumentPermission(r, h.Queries, doc)
		if permission == "" {
			continue
		}
		if permission == "view" {
			current, err := h.Queries.GetCurrentDocumentVersion(r.Context(), db.GetCurrentDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID})
			if err != nil || current.Version != resource.Version {
				continue
			}
		}
		return documentresource.SnapshotAttachment(resource, h.Storage), nil
	}
	return db.Attachment{}, pgx.ErrNoRows
}
