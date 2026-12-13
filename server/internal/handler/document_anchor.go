package handler

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type documentAnchorResponse struct {
	documentcontent.Anchor
	Revision int64                          `json:"revision"`
	Location documentcontent.AnchorLocation `json:"location"`
}

// The caller holds the issue lock in transaction A. No task is admitted until
// both this write and the surrounding comment/attachment/grant-intent commit.
func (h *Handler) saveDocumentAnchor(w http.ResponseWriter, r *http.Request, q *db.Queries, c db.Comment, a documentcontent.Anchor) bool {
	base, err := q.GetDocumentVersion(r.Context(), db.GetDocumentVersionParams{WorkspaceID: c.WorkspaceID, IssueID: c.IssueID, Version: a.BaseVersion})
	if errors.Is(err, pgx.ErrNoRows) {
		writeErrorCode(w, 409, "document_anchor_invalid", "anchor base version is unavailable")
		return false
	}
	if err != nil {
		writeError(w, 500, "failed to read anchor base")
		return false
	}
	source, err := documentcontent.Parse(base.Body)
	location := documentcontent.ResolveAnchor(source, a)
	if err != nil || !location.Valid || (a.Kind == "text" && (*location.Start != *a.Target.Start || *location.End != *a.Target.End)) {
		writeErrorCode(w, 409, "document_anchor_invalid", "anchor does not uniquely identify the base content")
		return false
	}
	current, err := q.GetCurrentDocumentVersion(r.Context(), db.GetCurrentDocumentVersionParams{WorkspaceID: c.WorkspaceID, IssueID: c.IssueID})
	if err != nil {
		writeError(w, 500, "failed to read anchor target")
		return false
	}
	// The base check already established a unique location for these exact bytes.
	if current.Body != base.Body {
		source, err = documentcontent.Parse(current.Body)
		if err != nil || !documentcontent.ResolveAnchor(source, a).Valid {
			writeErrorCode(w, 409, "document_anchor_invalid", "anchor target changed; select it again")
			return false
		}
	}
	blockID, ok := parseUUIDOrBadRequest(w, a.BlockID, "document_anchor.block_id")
	if !ok {
		return false
	}
	if a.Kind == "image" {
		attachmentID, ok := parseUUIDOrBadRequest(w, a.Target.AttachmentID, "document_anchor.target.attachment_id")
		if !ok {
			return false
		}
		attachments, ok := h.documentCopyAttachments(w, r, q, c.WorkspaceID, c.IssueID, []string{uuidToString(attachmentID)})
		if !ok {
			return false
		}
		if !strings.HasPrefix(attachments[0].ContentType, "image/") {
			writeErrorCode(w, 400, "invalid_document_anchor", "image anchor requires an image attachment")
			return false
		}
	}
	target, _ := json.Marshal(a.Target)
	err = q.CreateDocumentAnchor(r.Context(), db.CreateDocumentAnchorParams{CommentID: c.ID, WorkspaceID: c.WorkspaceID, IssueID: c.IssueID, Kind: a.Kind, BlockID: blockID, BaseVersion: a.BaseVersion, Target: target, Quote: a.Quote, CreatedBy: c.AuthorID})
	if err != nil {
		writeError(w, 500, "failed to save document anchor")
		return false
	}
	return true
}

func (h *Handler) addDocumentAnchors(w http.ResponseWriter, r *http.Request, workspaceID, issueID pgtype.UUID, responses []CommentResponse) bool {
	ids := make([]pgtype.UUID, 0, len(responses))
	for _, resp := range responses {
		if resp.ParentID == nil {
			ids = append(ids, parseUUID(resp.ID))
		}
	}
	if len(ids) == 0 {
		return true
	}
	anchors, err := h.Queries.ListDocumentAnchors(r.Context(), db.ListDocumentAnchorsParams{WorkspaceID: workspaceID, IssueID: issueID, CommentIds: ids})
	if err != nil {
		writeError(w, 500, "failed to read document anchors")
		return false
	}
	if len(anchors) == 0 {
		return true
	}
	current, err := h.Queries.GetCurrentDocumentVersion(r.Context(), db.GetCurrentDocumentVersionParams{WorkspaceID: workspaceID, IssueID: issueID})
	if err != nil {
		writeError(w, 500, "failed to read document anchor content")
		return false
	}
	source, err := documentcontent.Parse(current.Body)
	if err != nil {
		writeError(w, 500, "failed to parse document anchor content")
		return false
	}
	targets := make([]documentcontent.Anchor, len(anchors))
	for i, row := range anchors {
		a := documentcontent.Anchor{Kind: row.Kind, BlockID: uuidToString(row.BlockID), BaseVersion: row.BaseVersion, Quote: row.Quote}
		if err = json.Unmarshal(row.Target, &a.Target); err != nil {
			writeError(w, 500, "failed to parse document anchor")
			return false
		}
		targets[i] = a
	}
	locations := documentcontent.ResolveAnchors(source, targets)
	byID := make(map[string]*documentAnchorResponse, len(anchors))
	for i, row := range anchors {
		byID[uuidToString(row.CommentID)] = &documentAnchorResponse{Anchor: targets[i], Revision: row.Revision, Location: locations[i]}
	}
	for i := range responses {
		responses[i].DocumentAnchor = byID[responses[i].ID]
	}
	return true
}

func (h *Handler) addDocumentAnchor(w http.ResponseWriter, r *http.Request, c db.Comment, resp *CommentResponse) bool {
	responses := []CommentResponse{*resp}
	if !h.addDocumentAnchors(w, r, c.WorkspaceID, c.IssueID, responses) {
		return false
	}
	*resp = responses[0]
	return true
}
