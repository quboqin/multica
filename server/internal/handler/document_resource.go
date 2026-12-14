package handler

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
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

// Only a retained object has a checksum from an authorized document version.
type requestedAttachment struct {
	db.Attachment
	retainedSHA256 string
}

// Check the entire object before serving even a byte range. Use the same open
// handle for verification and delivery so a path replacement cannot swap files.
func (a requestedAttachment) verifyRetainedBytes(w http.ResponseWriter, r *http.Request, src io.ReadSeeker) bool {
	if a.retainedSHA256 == "" {
		return true
	}
	digest := sha256.New()
	n, err := io.Copy(digest, io.LimitReader(src, a.SizeBytes+1))
	if writeRequestCancellation(w, r, r.Context().Err()) {
		return false
	}
	if err != nil || n != a.SizeBytes || fmt.Sprintf("%x", digest.Sum(nil)) != a.retainedSHA256 {
		writeErrorCode(w, http.StatusUnprocessableEntity, "document_resource_unavailable", "resource bytes do not match the saved version")
		return false
	}
	if _, err := src.Seek(0, io.SeekStart); err != nil {
		writeError(w, http.StatusBadGateway, "failed to rewind attachment")
		return false
	}
	return true
}

// Called only after the live attachment lookup returned no rows. Existing
// uploads keep their original project/document permission boundary.
func (h *Handler) retainedAttachmentForRequest(r *http.Request, workspaceID, attachmentID pgtype.UUID) (requestedAttachment, error) {
	if h.Storage == nil || requestUserID(r) == "" {
		return requestedAttachment{}, pgx.ErrNoRows
	}
	resources, err := h.Queries.ListRetainedDocumentResourceOwners(r.Context(), attachmentID)
	if err != nil {
		return requestedAttachment{}, err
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
			return requestedAttachment{}, err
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
		return requestedAttachment{
			Attachment:     documentresource.SnapshotAttachment(resource, h.Storage),
			retainedSHA256: resource.ContentSha256,
		}, nil
	}
	return requestedAttachment{}, pgx.ErrNoRows
}
