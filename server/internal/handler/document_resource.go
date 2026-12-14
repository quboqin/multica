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
func (h *Handler) documentAttachment(ctx context.Context, q *db.Queries, workspaceID, issueID, attachmentID pgtype.UUID) (requestedAttachment, error) {
	att, err := q.GetAttachment(ctx, db.GetAttachmentParams{WorkspaceID: workspaceID, ID: attachmentID})
	if !errors.Is(err, pgx.ErrNoRows) || !issueID.Valid || h.Storage == nil {
		return requestedAttachment{Attachment: att}, err
	}
	retained, err := q.FindDocumentResourceInIssue(ctx, db.FindDocumentResourceInIssueParams{
		WorkspaceID: workspaceID, IssueID: issueID, AttachmentID: attachmentID,
	})
	if err != nil {
		return requestedAttachment{}, err
	}
	return h.retainedAttachment(retained), nil
}

// Keep the pinned version and digest together until access and bytes are checked.
type requestedAttachment struct {
	db.Attachment
	retainedSHA256  string
	retainedVersion int64
}

func (h *Handler) retainedAttachment(resource db.DocumentVersionResource) requestedAttachment {
	return requestedAttachment{
		Attachment:      documentresource.SnapshotAttachment(resource, h.Storage),
		retainedSHA256:  resource.ContentSha256,
		retainedVersion: resource.Version,
	}
}

// A viewer can use a retained attachment only while the current version
// references it. Live uploads keep their original permission boundary.
func (h *Handler) canReadDocumentAttachment(r *http.Request, q *db.Queries, doc db.Issue, att requestedAttachment) bool {
	permission := h.requestDocumentPermission(r, q, doc)
	if permission == "view" && att.retainedVersion != 0 {
		current, err := q.GetCurrentDocumentVersion(r.Context(), db.GetCurrentDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID})
		return err == nil && current.Version == att.retainedVersion
	}
	return permission != ""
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
		att := h.retainedAttachment(resource)
		if h.canReadDocumentAttachment(r, h.Queries, doc, att) {
			return att, nil
		}
	}
	return requestedAttachment{}, pgx.ErrNoRows
}
