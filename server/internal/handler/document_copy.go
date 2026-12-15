package handler

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/documentresource"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

type documentCopyInput struct {
	MutationID     string `json:"mutation_id"`
	SourceVersion  int64  `json:"source_version"`
	Title          string `json:"title"`
	Body           string `json:"body"`
	DocumentFormat int    `json:"document_format"`
}

func (h *Handler) CopyDocument(w http.ResponseWriter, r *http.Request) {
	if !checkDocumentEditor(w, r) {
		return
	}
	doc, ok := h.loadIssueForUserAccess(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	if doc.Kind != "doc" {
		writeError(w, 400, "not a document")
		return
	}
	var input documentCopyInput
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, documentcontent.MaxSourceBytes*6+4096)).Decode(&input); err != nil {
		writeError(w, 400, "invalid copy request")
		return
	}
	mutationID, ok := parseUUIDOrBadRequest(w, input.MutationID, "mutation_id")
	if !ok {
		return
	}
	if strings.TrimSpace(input.Title) == "" || input.SourceVersion < 1 {
		writeError(w, 400, "title and saved source version are required")
		return
	}
	if len(input.Body) > documentcontent.MaxSourceBytes {
		writeError(w, 413, "document source is too large")
		return
	}
	if (input.DocumentFormat != 0 && input.DocumentFormat != 1) || documentcontent.Format(input.Body) != input.DocumentFormat {
		writeErrorCode(w, 412, "unsupported_format", "unsupported document format")
		return
	}
	actorType, actorID := h.resolveActor(r, requestUserID(r), uuidToString(doc.WorkspaceID))
	requestBytes, _ := json.Marshal(input)
	receiptKey := db.GetDocumentOperationParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, ActorType: actorType, ActorID: parseUUID(actorID), MutationID: mutationID}
	requestHash := documentcontent.Hash(string(requestBytes))
	if h.respondDocumentCopyReceipt(w, r, h.Queries, receiptKey, requestHash) {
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
		writeDocumentSourceError(w, err)
		return
	}
	ids, err := documentcontent.DocumentResourceIDs(input.Body)
	if err != nil {
		writeDocumentSourceError(w, err)
		return
	}
	base, err := h.Queries.GetDocumentVersion(r.Context(), db.GetDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, Version: input.SourceVersion})
	if err != nil {
		writeError(w, 404, "source version not found")
		return
	}
	if documentcontent.Format(base.Body) != 0 && input.DocumentFormat != documentcontent.Format(base.Body) {
		writeErrorCode(w, 412, "document_format_required", "preserve the complete source format")
		return
	}
	attachments, ok := h.documentCopyAttachments(w, r, h.Queries, doc.WorkspaceID, doc.ID, ids)
	if !ok {
		return
	}
	clones, err := h.cloneDocumentUploads(r.Context(), doc.WorkspaceID, actorType, parseUUID(actorID), attachments)
	if err != nil {
		if errors.Is(err, errCopyResourceMismatch) {
			writeErrorCode(w, 422, "document_resource_unavailable", "resource bytes do not match the saved version")
			return
		}
		writeError(w, 502, "failed to copy document resources")
		return
	}
	defer h.cleanupDocumentCopyUploads(doc.WorkspaceID, clones)
	replacements := map[string]string{}
	cloneIDs := []pgtype.UUID{}
	for i, clone := range clones {
		replacements[uuidToString(attachments[i].ID)] = uuidToString(clone.ID)
		cloneIDs = append(cloneIDs, clone.ID)
	}
	body, err := documentcontent.RewriteDocumentResources(input.Body, replacements)
	if err != nil {
		writeError(w, 422, "failed to rewrite document resources")
		return
	}
	finalSource, err := documentcontent.Parse(body)
	if err != nil {
		writeDocumentSourceError(w, err)
		return
	}
	if !h.validateDocumentSourceDiagrams(w, r, doc, body, documentcontent.SourceDiagrams(finalSource)) {
		return
	}
	tx, err := h.beginWakeupWrite(r.Context())
	if err != nil {
		writeError(w, 500, "failed to begin document copy")
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	if len(cloneIDs) > 0 {
		locked, err := q.LockAttachmentsForIssueLink(r.Context(), db.LockAttachmentsForIssueLinkParams{WorkspaceID: doc.WorkspaceID, AttachmentIds: cloneIDs})
		if err != nil || len(locked) != len(cloneIDs) {
			writeError(w, 409, "copied uploads are no longer available")
			return
		}
	}
	if err := q.LockDocumentTree(r.Context(), uuidToString(doc.WorkspaceID)); err != nil {
		writeError(w, 500, "failed to lock document tree")
		return
	}
	doc, err = q.LockIssueForDescriptionUpdate(r.Context(), db.LockIssueForDescriptionUpdateParams{ID: doc.ID, WorkspaceID: doc.WorkspaceID})
	if err != nil || h.requestDocumentPermission(r, q, doc) == "" {
		writeError(w, 404, "document not found")
		return
	}
	if h.respondDocumentCopyReceipt(w, r, q, receiptKey, requestHash) {
		return
	}
	base, err = q.GetDocumentVersion(r.Context(), db.GetDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, Version: input.SourceVersion})
	if err != nil {
		writeError(w, 404, "source version not found")
		return
	}
	if documentcontent.Format(base.Body) != 0 && input.DocumentFormat != documentcontent.Format(base.Body) {
		writeErrorCode(w, 412, "document_format_required", "preserve the complete source format")
		return
	}
	currentAttachments, ok := h.documentCopyAttachments(w, r, q, doc.WorkspaceID, doc.ID, ids)
	if !ok {
		return
	}
	for i, att := range currentAttachments {
		if att.Url != attachments[i].Url || att.SizeBytes != attachments[i].SizeBytes || att.ContentType != attachments[i].ContentType || att.pinnedSHA256 != attachments[i].pinnedSHA256 {
			writeError(w, 409, "source resources changed")
			return
		}
	}
	if err := q.AuthorizeDocumentFormat(r.Context()); err != nil {
		writeError(w, 500, "failed to authorize document source")
		return
	}
	if err := q.SetDocumentAuditActor(r.Context(), db.SetDocumentAuditActorParams{ActorType: actorType, ActorID: actorID, Action: "create"}); err != nil {
		writeError(w, 500, "failed to record copy actor")
		return
	}
	owner, editor := h.createdResourceOwners(r, doc.WorkspaceID, requestUserID(r))
	result, err := h.IssueService.CreateDocumentInTransaction(r.Context(), tx, service.IssueCreateParams{
		Kind: "doc", WorkspaceID: doc.WorkspaceID, DocumentOwnerID: owner, Title: input.Title, Description: pgtype.Text{String: body, Valid: true},
		Status: "draft", Priority: "none", CreatorType: actorType, CreatorID: parseUUID(actorID), AllowDuplicate: true,
	})
	if err != nil {
		writeError(w, 500, "failed to create private copy")
		return
	}
	if editor.Valid {
		if err := q.AddDocumentCollaborator(r.Context(), db.AddDocumentCollaboratorParams{IssueID: result.Issue.ID, WorkspaceID: doc.WorkspaceID, UserID: editor, Role: "edit"}); err != nil {
			writeError(w, 500, "failed to preserve creator access")
			return
		}
	}
	if len(cloneIDs) > 0 {
		linked, err := q.LinkAttachmentsToIssue(r.Context(), db.LinkAttachmentsToIssueParams{WorkspaceID: doc.WorkspaceID, IssueID: result.Issue.ID, AttachmentIds: cloneIDs, BumpRevision: false})
		if err != nil || linked.LinkedCount != int64(len(cloneIDs)) {
			writeError(w, 409, "failed to bind copied resources")
			return
		}
	}
	snapshot, err := q.GetCurrentDocumentVersion(r.Context(), db.GetCurrentDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: result.Issue.ID})
	if err != nil {
		writeError(w, 500, "failed to read copied version")
		return
	}
	if err := q.CreateDocumentOperation(r.Context(), db.CreateDocumentOperationParams{
		ID: dbid.NewV7(), WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, MutationID: mutationID, ActorType: actorType, ActorID: parseUUID(actorID),
		Operation: "copy", RequestSha256: requestHash, ResultIssueID: result.Issue.ID, ResultVersion: snapshot.Version, ResultDocumentRevision: result.Issue.DocumentRevision,
	}); err != nil {
		writeError(w, 500, "failed to record document copy")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, 500, "failed to commit document copy")
		return
	}
	for i := range clones {
		clones[i].IssueID = result.Issue.ID
	}
	result.Attachments = clones
	prefix := h.getIssuePrefix(r.Context(), doc.WorkspaceID)
	h.IssueService.PublishDocumentCreated(result, service.IssueCreateOpts{ActorID: actorID, BroadcastPayload: func(issue db.Issue, attachments []db.Attachment, _ []db.IssueLabel) map[string]any {
		response := issueToResponse(issue, prefix)
		h.fillStatusCategory(r.Context(), issue.WorkspaceID, projectaccess.Hidden{}, &response)
		for _, attachment := range attachments {
			response.Attachments = append(response.Attachments, h.attachmentToResponse(attachment, attachmentURLModeFromRequest(r)))
		}
		return map[string]any{"issue": response}
	}})
	h.respondCopiedDocument(w, r, result.Issue, clones)
}

// A replay remains permission-checked and cannot recreate a deleted result.
func (h *Handler) respondDocumentCopyReceipt(w http.ResponseWriter, r *http.Request, q *db.Queries, key db.GetDocumentOperationParams, hash string) bool {
	receipt, err := q.GetDocumentOperation(r.Context(), key)
	if errors.Is(err, pgx.ErrNoRows) {
		return false
	}
	if err != nil {
		writeError(w, 500, "failed to read copy receipt")
		return true
	}
	if receipt.Operation != "copy" || receipt.RequestSha256 != hash {
		writeErrorCode(w, 409, "idempotency_mismatch", "mutation_id already identifies a different operation")
		return true
	}
	result, err := q.GetIssueInWorkspace(r.Context(), db.GetIssueInWorkspaceParams{WorkspaceID: key.WorkspaceID, ID: receipt.ResultIssueID})
	if err != nil || h.requestDocumentPermission(r, q, result) == "" {
		writeError(w, 404, "copy is no longer available")
		return true
	}
	attachments, err := q.ListAttachmentsByIssue(r.Context(), db.ListAttachmentsByIssueParams{WorkspaceID: key.WorkspaceID, IssueID: result.ID})
	if err != nil {
		writeError(w, 500, "failed to read copy resources")
		return true
	}
	h.respondCopiedDocument(w, r, result, attachments)
	return true
}

func (h *Handler) respondCopiedDocument(w http.ResponseWriter, r *http.Request, doc db.Issue, attachments []db.Attachment) {
	response := issueToResponse(doc, h.getIssuePrefix(r.Context(), doc.WorkspaceID))
	h.fillStatusCategory(r.Context(), doc.WorkspaceID, projectaccess.Hidden{}, &response)
	for _, att := range attachments {
		response.Attachments = append(response.Attachments, h.attachmentToResponse(att, attachmentURLModeFromRequest(r)))
	}
	writeJSON(w, 201, response)
}

func (h *Handler) documentCopyAttachments(w http.ResponseWriter, r *http.Request, q *db.Queries, workspaceID, sourceIssueID pgtype.UUID, ids []string) ([]requestedAttachment, bool) {
	result := make([]requestedAttachment, 0, len(ids))
	for _, id := range ids {
		att, err := h.documentAttachment(r.Context(), q, workspaceID, sourceIssueID, parseUUID(id))
		if err != nil {
			writeError(w, 404, "attachment not found")
			return nil, false
		}
		ownerID := att.IssueID
		visibleAttachment := att.Attachment
		if att.SourceContextID.Valid {
			source, err := q.GetIssueSourceContextByID(r.Context(), db.GetIssueSourceContextByIDParams{WorkspaceID: workspaceID, ID: att.SourceContextID})
			if err != nil || source.State != "attached" || !source.IssueID.Valid {
				writeError(w, 404, "attachment not found")
				return nil, false
			}
			ownerID = source.IssueID
			visibleAttachment.IssueID = ownerID
		}
		if !h.requireAttachmentVisible(w, r, uuidToString(workspaceID), visibleAttachment) {
			return nil, false
		}
		if att.CommentID.Valid {
			comment, err := q.GetCommentInWorkspace(r.Context(), db.GetCommentInWorkspaceParams{ID: att.CommentID, WorkspaceID: workspaceID})
			if err != nil {
				writeError(w, 404, "attachment not found")
				return nil, false
			}
			ownerID = comment.IssueID
		}
		if ownerID.Valid {
			owner, err := q.GetIssueInWorkspace(r.Context(), db.GetIssueInWorkspaceParams{WorkspaceID: workspaceID, ID: ownerID})
			if err != nil || (owner.Kind == "doc" && !h.canReadDocumentAttachment(r, q, owner, att)) {
				writeError(w, 404, "attachment not found")
				return nil, false
			}
		}
		// A live task file may already be pinned. Check its integrity without
		// deriving any permissions from the document that pinned it.
		if att.retainedVersion == 0 && h.Storage != nil {
			att.pinnedSHA256, err = documentresource.PinnedSHA256(r.Context(), q, att.Attachment, h.Storage.KeyFromURL(att.Url))
			if errors.Is(err, documentresource.ErrPersistence) {
				writeError(w, 500, "failed to read document resource metadata")
				return nil, false
			}
			if err != nil {
				writeErrorCode(w, 422, "document_resource_unavailable", "resource metadata does not match the saved version")
				return nil, false
			}
		}
		result = append(result, att)
	}
	return result, true
}

var errCopyResourceMismatch = errors.New("copied bytes do not match the saved version")

// Verify the exact stream used to create the copy, including non-seekable
// objects. An uploader can stop at the declared length without reading EOF.
func uploadDocumentCopy(ctx context.Context, uploader sourceContextStreamUploader, key string, src io.Reader, source requestedAttachment) (string, error) {
	if source.pinnedSHA256 == "" {
		return uploader.UploadStream(ctx, key, src, source.SizeBytes, source.ContentType, source.Filename)
	}
	digest := sha256.New()
	limited := &io.LimitedReader{R: src, N: source.SizeBytes}
	url, err := uploader.UploadStream(ctx, key, io.TeeReader(limited, digest), source.SizeBytes, source.ContentType, source.Filename)
	if err != nil {
		return "", err
	}
	if limited.N != 0 || fmt.Sprintf("%x", digest.Sum(nil)) != source.pinnedSHA256 {
		return "", errCopyResourceMismatch
	}
	if _, err := io.CopyN(io.Discard, src, 1); err != io.EOF {
		if err != nil {
			return "", err
		}
		return "", errCopyResourceMismatch
	}
	return url, nil
}

func (h *Handler) cloneDocumentUploads(ctx context.Context, workspaceID pgtype.UUID, actorType string, actorID pgtype.UUID, sources []requestedAttachment) ([]db.Attachment, error) {
	clones := []db.Attachment{}
	if len(sources) == 0 {
		return clones, nil
	}
	uploader, ok := h.Storage.(sourceContextStreamUploader)
	if !ok || h.Storage == nil {
		return nil, errors.New("streaming storage unavailable")
	}
	for _, source := range sources {
		id := dbid.NewV7()
		key := fmt.Sprintf("workspaces/%s/document-copies/%s%s", uuidToString(workspaceID), uuidToString(id), path.Ext(source.Filename))
		reader, err := h.Storage.GetReader(ctx, h.Storage.KeyFromURL(source.Url))
		if err != nil {
			h.cleanupDocumentCopyUploads(workspaceID, clones)
			return nil, err
		}
		url, uploadErr := uploadDocumentCopy(ctx, uploader, key, reader, source)
		closeErr := reader.Close()
		if uploadErr != nil || closeErr != nil {
			h.Storage.Delete(context.Background(), key)
			h.cleanupDocumentCopyUploads(workspaceID, clones)
			return nil, errors.Join(uploadErr, closeErr)
		}
		created, err := h.Queries.CreateAttachment(ctx, db.CreateAttachmentParams{ID: id, WorkspaceID: workspaceID, UploaderType: actorType, UploaderID: actorID, Filename: source.Filename, Url: url, ContentType: source.ContentType, SizeBytes: source.SizeBytes, Width: source.Width, Height: source.Height})
		if err != nil {
			h.Storage.Delete(context.Background(), key)
			h.cleanupDocumentCopyUploads(workspaceID, clones)
			return nil, err
		}
		clone := source.Attachment
		clone.ID = id
		clone.CreatedAt = created.CreatedAt
		clone.Url = url
		clone.IssueID = pgtype.UUID{}
		clone.CommentID = pgtype.UUID{}
		clone.SourceContextID = pgtype.UUID{}
		clone.ChatSessionID = pgtype.UUID{}
		clone.ChatMessageID = pgtype.UUID{}
		clone.TaskID = pgtype.UUID{}
		clone.UploaderType = actorType
		clone.UploaderID = actorID
		clones = append(clones, clone)
	}
	return clones, nil
}

func (h *Handler) cleanupDocumentCopyUploads(workspaceID pgtype.UUID, clones []db.Attachment) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for _, clone := range clones {
		url, err := h.Queries.DeleteUnboundDocumentCopyUpload(ctx, db.DeleteUnboundDocumentCopyUploadParams{WorkspaceID: workspaceID, ID: clone.ID})
		if err == nil && h.Storage != nil {
			h.Storage.Delete(ctx, h.Storage.KeyFromURL(url))
		}
	}
}
