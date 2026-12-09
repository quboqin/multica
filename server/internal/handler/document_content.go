package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/diagramanalysis"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/documentresource"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var errDocumentFormatRequired = errors.New("document source requires the content commit endpoint")

type documentContentResponse struct {
	Sheets                  map[string]documentcontent.SheetCalculation `json:"sheets"`
	Title                   string                                      `json:"title"`
	Body                    string                                      `json:"body"`
	DocumentRevision        int64                                       `json:"document_revision"`
	Version                 int64                                       `json:"version"`
	SourceHash              string                                      `json:"source_hash"`
	DocumentFormat          int                                         `json:"document_format"`
	SupportedFormatVersions []int                                       `json:"supported_format_versions"`
	Merged                  bool                                        `json:"merged"`
}

func contentResponse(title, body string, revision, version int64, merged bool) documentContentResponse {
	return documentContentResponse{Title: title, Body: body, DocumentRevision: revision, Version: version,
		SourceHash: documentcontent.Hash(body), DocumentFormat: documentcontent.Format(body), SupportedFormatVersions: []int{0, 1}, Merged: merged, Sheets: documentcontent.SheetCalculations(body)}
}

func (h *Handler) GetDocumentContent(w http.ResponseWriter, r *http.Request) {
	doc, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	if doc.Kind != "doc" {
		writeError(w, 400, "not a document")
		return
	}
	snapshot, err := h.Queries.GetDocumentContent(r.Context(), db.GetDocumentContentParams{WorkspaceID: doc.WorkspaceID, ID: doc.ID})
	if err != nil {
		writeError(w, 500, "failed to read document content")
		return
	}
	writeJSON(w, 200, contentResponse(snapshot.Title, snapshot.Body, snapshot.DocumentRevision, snapshot.Version, false))
}

type documentCommitInput struct {
	RequireCurrentVersion    bool     `json:"require_current_version,omitempty"`
	AttachmentIDs            []string `json:"attachment_ids,omitempty"`
	MutationID               string   `json:"mutation_id"`
	BaseVersion              int64    `json:"base_version"`
	ExpectedDocumentRevision int64    `json:"expected_document_revision"`
	Body                     string   `json:"body"`
	DocumentFormat           int      `json:"document_format"`
}

func (h *Handler) CommitDocumentContent(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	doc, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	if doc.Kind != "doc" {
		writeError(w, 400, "not a document")
		return
	}
	logger := documentRequestLogger(r, doc.WorkspaceID, doc.ID)
	var input documentCommitInput
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, documentcontent.MaxSourceBytes*6+4096)).Decode(&input); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(w, 413, "document source is too large")
		} else {
			writeError(w, 400, "invalid document commit")
		}
		return
	}
	mutationID, ok := parseUUIDOrBadRequest(w, input.MutationID, "mutation_id")
	if !ok {
		return
	}
	logger = logger.With("base_version", input.BaseVersion)
	if input.BaseVersion < 1 || input.ExpectedDocumentRevision < 1 {
		writeError(w, 400, "a saved base version and document revision are required")
		return
	}
	if len(input.Body) > documentcontent.MaxSourceBytes {
		writeError(w, 413, "document source is too large")
		return
	}
	if input.DocumentFormat != 0 && input.DocumentFormat != 1 {
		writeErrorCode(w, 412, "unsupported_format", "this document format is read-only")
		return
	}
	if documentcontent.Format(input.Body) != input.DocumentFormat {
		logger.WarnContext(r.Context(), "document commit rejected", "error_category", "invalid_source")
		writeErrorCode(w, 422, "invalid_document_source", "document format does not match the source")
		return
	}
	source, err := documentcontent.Parse(input.Body)
	if err == nil {
		err = documentcontent.ValidateSheets(source)
	}
	if err == nil {
		err = documentcontent.ValidateDiagrams(source)
	}
	if err != nil {
		logger.WarnContext(r.Context(), "document commit rejected", "error_category", "invalid_source")
		writeDocumentSourceError(w, err)
		return
	}
	requestBytes, _ := json.Marshal(input)
	requestHash := documentcontent.Hash(string(requestBytes))
	resourceIDs := append(append([]string{}, input.AttachmentIDs...), documentcontent.SceneAttachmentIDs(source)...)
	attachmentIDs, ok := parseUUIDSliceOrBadRequest(w, resourceIDs, "attachment_ids")
	if !ok {
		return
	}
	attachmentIDs, ok = h.visibleAttachmentIDs(w, r, doc.WorkspaceID, attachmentIDs)
	if !ok {
		return
	}
	for _, id := range documentcontent.SceneAttachmentIDs(source) {
		att, err := h.Queries.GetAttachment(r.Context(), db.GetAttachmentParams{ID: parseUUID(id), WorkspaceID: doc.WorkspaceID})
		if err != nil {
			writeError(w, 404, "attachment not found")
			return
		}
		if !h.requireAttachmentVisible(w, r, uuidToString(doc.WorkspaceID), att) || !h.checkDocumentAttachment(w, r, att) {
			return
		}
	}
	actorType, actorID := h.resolveActor(r, requestUserID(r), uuidToString(doc.WorkspaceID))
	tx, err := h.beginWakeupWrite(r.Context())
	if err != nil {
		writeError(w, 500, "failed to begin document commit")
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	if len(attachmentIDs) > 0 {
		if _, err := q.LockAttachmentsForIssueLink(r.Context(), db.LockAttachmentsForIssueLinkParams{WorkspaceID: doc.WorkspaceID, AttachmentIds: attachmentIDs}); err != nil {
			writeError(w, 500, "failed to lock document uploads")
			return
		}
	}
	doc, err = q.LockIssueForDescriptionUpdate(r.Context(), db.LockIssueForDescriptionUpdateParams{ID: doc.ID, WorkspaceID: doc.WorkspaceID})
	if err != nil {
		writeError(w, 404, "document not found")
		return
	}
	checkAccessAndReceipt := func() bool {
		permission := h.requestDocumentPermission(r, q, doc)
		if permission == "" {
			writeError(w, 404, "document not found")
			return true
		}
		if permission != "owner" && permission != "edit" {
			logger.WarnContext(r.Context(), "document commit rejected", "error_category", "permission_denied")
			writeError(w, 403, "document is read-only")
			return true
		}
		receipt, err := q.GetDocumentOperation(r.Context(), db.GetDocumentOperationParams{
			WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, ActorType: actorType, ActorID: parseUUID(actorID), MutationID: mutationID,
		})
		if err == nil {
			if receipt.Operation != "commit" || receipt.RequestSha256 != requestHash {
				logger.InfoContext(r.Context(), "document commit conflict", "conflict_kind", "mutation_reused")
				writeErrorCode(w, 409, "idempotency_mismatch", "mutation_id already identifies a different operation")
				return true
			}
			snapshot, err := q.GetDocumentVersion(r.Context(), db.GetDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, Version: receipt.ResultVersion})
			if err != nil {
				writeError(w, 500, "saved commit result is unavailable")
				return true
			}
			logger.InfoContext(r.Context(), "document commit replayed", "result_version", receipt.ResultVersion, "duration", time.Since(started))
			writeJSON(w, 200, contentResponse(snapshot.Title, snapshot.Body, receipt.ResultDocumentRevision, snapshot.Version, receipt.ResultMerged))
			return true
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			writeError(w, 500, "failed to read commit receipt")
			return true
		}
		return false
	}
	if checkAccessAndReceipt() {
		return
	}
	currentFormat := documentcontent.Format(doc.Description.String)
	if currentFormat != 0 && (currentFormat != 1 || input.DocumentFormat != 1) {
		writeErrorCode(w, 412, "document_format_required", "use a client that preserves this document source")
		return
	}
	current, err := q.GetCurrentDocumentVersion(r.Context(), db.GetCurrentDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID})
	if err != nil {
		writeError(w, 500, "failed to read current document version")
		return
	}
	base, err := q.GetDocumentVersion(r.Context(), db.GetDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, Version: input.BaseVersion})
	logger = logger.With("current_version", current.Version)
	if errors.Is(err, pgx.ErrNoRows) {
		logger.InfoContext(r.Context(), "document commit conflict", "conflict_kind", "base_unavailable")
		writeErrorCode(w, 409, "document_conflict", "the saved base version is unavailable")
		return
	}
	if err != nil {
		writeError(w, 500, "failed to read base version")
		return
	}
	// Explicit replacement is bound to the version the user confirmed. Even
	// disjoint edits or title-only versions must return to confirmation.
	if input.RequireCurrentVersion && (current.Version != input.BaseVersion || doc.DocumentRevision != input.ExpectedDocumentRevision) {
		logger.InfoContext(r.Context(), "document commit conflict", "conflict_kind", "confirmation_changed")
		writeJSON(w, 409, map[string]any{"error": "document changed after confirmation", "code": "document_conflict", "base_version": base.Version, "current_version": current.Version, "document_revision": doc.DocumentRevision})
		return
	}
	body, conflicts, err := documentcontent.Merge(base.Body, input.Body, current.Body)
	if err != nil {
		logger.WarnContext(r.Context(), "document commit rejected", "error_category", "invalid_source")
		writeDocumentSourceError(w, err)
		return
	}
	if len(conflicts) > 0 {
		logger.InfoContext(r.Context(), "document commit conflict", "conflict_kind", "overlap", "conflicts", len(conflicts))
		writeJSON(w, 409, map[string]any{"error": "document content conflicts", "code": "document_conflict", "base_version": base.Version, "current_version": current.Version, "document_revision": doc.DocumentRevision, "source_hash": documentcontent.Hash(current.Body), "conflicts": conflicts})
		return
	}
	merged := doc.DocumentRevision != input.ExpectedDocumentRevision || current.Body != base.Body
	mergedSource, err := documentcontent.Parse(body)
	if err == nil {
		err = documentcontent.ValidateSheets(mergedSource)
	}
	if err == nil {
		err = documentcontent.ValidateDiagrams(mergedSource)
	}
	if err != nil {
		logger.WarnContext(r.Context(), "document commit rejected", "error_category", "invalid_source")
		writeDocumentSourceError(w, err)
		return
	}
	if err := documentcontent.ValidateReplacement(current.Body, body); err != nil {
		logger.WarnContext(r.Context(), "document commit rejected", "error_category", "invalid_source")
		writeDocumentSourceError(w, err)
		return
	}
	diagrams := documentcontent.SourceDiagrams(mergedSource)
	hasMermaid := false
	for _, diagram := range diagrams {
		if diagram.Language == "mermaid" {
			hasMermaid = true
			break
		}
	}
	if hasMermaid {
		analyzedRevision, analyzedVersion, analyzedBody := doc.DocumentRevision, current.Version, current.Body
		// The first transaction only prepares a candidate. Never retain row or
		// upload locks while a private parser is doing bounded external work.
		if err := tx.Rollback(r.Context()); err != nil {
			writeError(w, 500, "failed to release document preparation")
			return
		}
		analysisStarted := time.Now()
		err := diagramanalysis.ValidateMermaid(r.Context(), h.cfg.MermaidAnalysisURL, diagrams)
		logger.InfoContext(r.Context(), "document diagram analysis completed", "duration", time.Since(analysisStarted), "success", err == nil)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, diagramanalysis.ErrTimeout) {
				writeErrorCode(w, 504, "diagram_analysis_timeout", "diagram analysis timed out; keep the local draft and retry")
			} else if errors.Is(err, diagramanalysis.ErrUnavailable) || errors.Is(err, diagramanalysis.ErrProtocol) || errors.Is(err, context.Canceled) {
				writeErrorCode(w, 503, "diagram_analysis_unavailable", "diagram analysis is unavailable; keep the local draft and retry")
			} else {
				writeDocumentSourceError(w, err)
			}
			return
		}
		tx, err = h.beginWakeupWrite(r.Context())
		if err != nil {
			writeError(w, 500, "failed to begin analyzed document commit")
			return
		}
		defer tx.Rollback(r.Context())
		q = h.Queries.WithTx(tx)
		if len(attachmentIDs) > 0 {
			if _, err := q.LockAttachmentsForIssueLink(r.Context(), db.LockAttachmentsForIssueLinkParams{WorkspaceID: doc.WorkspaceID, AttachmentIds: attachmentIDs}); err != nil {
				writeError(w, 500, "failed to lock document uploads")
				return
			}
		}
		doc, err = q.LockIssueForDescriptionUpdate(r.Context(), db.LockIssueForDescriptionUpdateParams{ID: doc.ID, WorkspaceID: doc.WorkspaceID})
		if err != nil {
			writeError(w, 404, "document not found")
			return
		}
		if checkAccessAndReceipt() {
			return
		}
		current, err = q.GetCurrentDocumentVersion(r.Context(), db.GetCurrentDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID})
		if err != nil {
			writeError(w, 500, "failed to recheck document version")
			return
		}
		if current.Version != analyzedVersion || doc.DocumentRevision != analyzedRevision || current.Body != analyzedBody {
			logger.InfoContext(r.Context(), "document commit conflict", "conflict_kind", "analysis_candidate_changed")
			writeJSON(w, 409, map[string]any{"error": "document changed during diagram analysis", "code": "document_conflict", "base_version": base.Version, "current_version": current.Version, "document_revision": doc.DocumentRevision})
			return
		}
	}
	changed := body != current.Body
	resourceIDs, err = documentcontent.DocumentResourceIDs(body)
	if err != nil {
		logger.WarnContext(r.Context(), "document commit rejected", "error_category", "invalid_source")
		writeDocumentSourceError(w, err)
		return
	}
	if _, ok := h.documentCopyAttachments(w, r, q, doc.WorkspaceID, doc.ID, resourceIDs); !ok {
		return
	}
	if changed {
		err = q.SetDocumentAuditActor(r.Context(), db.SetDocumentAuditActorParams{ActorType: actorType, ActorID: actorID, Action: "edit"})
		if err == nil {
			err = q.AuthorizeDocumentWrite(r.Context(), uuidToString(doc.ID)+":"+strconv.FormatInt(doc.DocumentRevision, 10))
		}
		if err == nil {
			err = q.AuthorizeDocumentFormat(r.Context())
		}
		if err == nil {
			doc, err = q.UpdateDocumentBody(r.Context(), db.UpdateDocumentBodyParams{WorkspaceID: doc.WorkspaceID, ID: doc.ID, Description: pgtype.Text{String: body, Valid: true}})
		}
		if err == nil {
			current, err = q.GetCurrentDocumentVersion(r.Context(), db.GetCurrentDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID})
		}
		if err != nil {
			writeError(w, 500, "failed to save document source")
			return
		}
	}
	attachmentsChanged := false
	if len(attachmentIDs) > 0 {
		linked, linkErr := q.LinkAttachmentsToIssue(r.Context(), db.LinkAttachmentsToIssueParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, AttachmentIds: attachmentIDs, BumpRevision: !changed})
		if linkErr != nil {
			writeError(w, 500, "failed to bind document uploads")
			return
		}
		attachmentsChanged = linked.LinkedCount > 0
		if attachmentsChanged {
			doc, err = q.GetIssueInWorkspace(r.Context(), db.GetIssueInWorkspaceParams{WorkspaceID: doc.WorkspaceID, ID: doc.ID})
			if err != nil {
				writeError(w, 500, "failed to read document after upload binding")
				return
			}
		}
	}
	if err := documentresource.CaptureDocumentResources(r.Context(), q, h.Storage, doc); err != nil {
		if errors.Is(err, documentresource.ErrPersistence) {
			writeError(w, 500, "failed to preserve document resources")
			return
		}
		writeErrorCode(w, 422, "document_resource_unavailable", "document resources could not be preserved")
		return
	}
	err = q.CreateDocumentOperation(r.Context(), db.CreateDocumentOperationParams{
		ID: dbid.NewV7(), WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, MutationID: mutationID, ActorType: actorType, ActorID: parseUUID(actorID),
		Operation: "commit", RequestSha256: requestHash, ResultIssueID: doc.ID, ResultVersion: current.Version, ResultDocumentRevision: doc.DocumentRevision, ResultMerged: merged,
	})
	if err == nil {
		err = tx.Commit(r.Context())
	}
	if err != nil {
		writeError(w, 500, "failed to commit document source")
		return
	}
	if changed || attachmentsChanged {
		h.publish(protocol.EventIssueUpdated, uuidToString(doc.WorkspaceID), actorType, actorID, map[string]any{"issue": issueToResponse(doc, h.getIssuePrefix(r.Context(), doc.WorkspaceID))})
	}
	logger.InfoContext(r.Context(), "document content committed", "result_version", current.Version, "merged", merged, "duration", time.Since(started))
	writeJSON(w, 200, contentResponse(current.Title, current.Body, doc.DocumentRevision, current.Version, merged))
}

func writeDocumentSourceError(w http.ResponseWriter, err error) {
	var capacity *documentcontent.DiagramCapacityError
	if errors.As(err, &capacity) {
		writeErrorCode(w, 413, "document_capacity_exceeded", err.Error())
		return
	}
	writeErrorCode(w, 422, "invalid_document_source", err.Error())
}
