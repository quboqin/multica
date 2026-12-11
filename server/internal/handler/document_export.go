package handler

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/documentresource"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type documentExportResource struct {
	storageKey   string
	AttachmentID string `json:"attachment_id"`
	Filename     string `json:"filename"`
	ContentType  string `json:"content_type"`
	SizeBytes    int64  `json:"size_bytes"`
	SHA256       string `json:"sha256"`
	DownloadURL  string `json:"download_url"`
}

func exportResource(row db.DocumentVersionResource) documentExportResource {
	return documentExportResource{storageKey: row.StorageKey, AttachmentID: uuidToString(row.AttachmentID), Filename: row.Filename,
		ContentType: row.ContentType, SizeBytes: row.SizeBytes, SHA256: row.ContentSha256, DownloadURL: util.AttachmentDownloadPath(uuidToString(row.AttachmentID))}
}

func (h *Handler) GetDocumentExportResource(w http.ResponseWriter, r *http.Request) {
	attachmentID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "attachmentId"), "attachment_id")
	if !ok {
		return
	}
	version, _ := strconv.ParseInt(r.URL.Query().Get("version"), 10, 64)
	doc, ok := h.loadIssueForUserAccess(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	if _, ok := h.fixedDocumentExportVersion(w, r, h.Queries, doc, version, r.URL.Query().Get("source_hash")); !ok {
		return
	}
	resources, err := h.Queries.ListDocumentVersionResources(r.Context(), db.ListDocumentVersionResourcesParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, Version: version})
	if err != nil {
		writeError(w, 500, "failed to read document resources")
		return
	}
	var resource *documentExportResource
	for _, row := range resources {
		if row.AttachmentID == attachmentID {
			value := exportResource(row)
			resource = &value
			break
		}
	}
	// Only an unindexed legacy version needs full preparation. A normal asset
	// download verifies its own bytes instead of re-reading every other asset.
	if resource == nil {
		snapshot, ok := h.prepareDocumentExport(w, r, version, r.URL.Query().Get("source_hash"))
		if !ok {
			return
		}
		for index := range snapshot.Resources {
			if snapshot.Resources[index].AttachmentID == uuidToString(attachmentID) {
				resource = &snapshot.Resources[index]
				break
			}
		}
	}
	if resource == nil {
		writeError(w, 404, "resource is not available in this version")
		return
	}
	if resource.SizeBytes > maxOfficePDFSize {
		writeError(w, 413, "resource is too large to export")
		return
	}
	att, ok := h.documentCopyAttachments(w, r, h.Queries, doc.WorkspaceID, doc.ID, []string{resource.AttachmentID})
	if !ok {
		return
	}
	if h.Storage == nil {
		writeError(w, 503, "document resource storage unavailable")
		return
	}
	if h.Storage.KeyFromURL(att[0].Url) != resource.storageKey {
		writeErrorCode(w, 422, "document_resource_unavailable", "resource storage key changed")
		return
	}
	reader, err := h.Storage.GetReader(r.Context(), resource.storageKey)
	if err != nil {
		writeError(w, 404, "resource bytes not found")
		return
	}
	defer reader.Close()
	data, err := io.ReadAll(io.LimitReader(reader, resource.SizeBytes+1))
	if err != nil || int64(len(data)) != resource.SizeBytes || fmt.Sprintf("%x", sha256.Sum256(data)) != resource.SHA256 {
		writeErrorCode(w, 422, "document_resource_unavailable", "resource bytes do not match the saved version")
		return
	}
	doc, ok = h.loadIssueForUserAccess(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	current, err := h.Queries.GetCurrentDocumentVersion(r.Context(), db.GetCurrentDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID})
	if err != nil {
		writeError(w, 500, "failed to read document version")
		return
	}
	if current.Version != version && h.requestDocumentPermission(r, h.Queries, doc) == "view" {
		writeError(w, 403, "version history requires edit access")
		return
	}
	if _, ok := h.documentCopyAttachments(w, r, h.Queries, doc.WorkspaceID, doc.ID, []string{resource.AttachmentID}); !ok {
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": resource.Filename}))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Length", fmt.Sprint(len(data)))
	_, _ = w.Write(data)
}

type documentExportSnapshot struct {
	workspaceID pgtype.UUID
	issueID     pgtype.UUID
	documentContentResponse
	Resources        []documentExportResource `json:"resources"`
	MissingResources []string                 `json:"missing_resources"`
}

// prepareDocumentExport rechecks current access to the fixed version and every
// live resource. Backfill is derived metadata; it never changes the saved body.
func (h *Handler) prepareDocumentExport(w http.ResponseWriter, r *http.Request, version int64, hash string) (documentExportSnapshot, bool) {
	empty := documentExportSnapshot{}
	doc, ok := h.loadIssueForUserAccess(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return empty, false
	}
	if doc.Kind != "doc" || version < 1 || len(hash) != 64 {
		writeError(w, 400, "a saved document version and source_hash are required")
		return empty, false
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, 500, "failed to prepare document export")
		return empty, false
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	doc, err = q.LockIssueForDescriptionUpdate(r.Context(), db.LockIssueForDescriptionUpdateParams{WorkspaceID: doc.WorkspaceID, ID: doc.ID})
	if err != nil || h.requestDocumentPermission(r, q, doc) == "" {
		writeError(w, 404, "document not found")
		return empty, false
	}
	snapshot, ok := h.fixedDocumentExportVersion(w, r, q, doc, version, hash)
	if !ok {
		return empty, false
	}
	ids, err := documentcontent.DocumentResourceIDs(snapshot.Body)
	if err != nil {
		writeErrorCode(w, 422, "invalid_document_source", err.Error())
		return empty, false
	}
	for _, id := range ids {
		_, err := q.GetAttachment(r.Context(), db.GetAttachmentParams{WorkspaceID: doc.WorkspaceID, ID: parseUUID(id)})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if _, ok := h.documentCopyAttachments(w, r, q, doc.WorkspaceID, doc.ID, []string{id}); !ok {
			return empty, false
		}
	}
	missing, err := documentresource.CaptureDocumentVersionResources(r.Context(), q, h.Storage, snapshot, true)
	if err != nil {
		writeErrorCode(w, 422, "document_resource_unavailable", "document resources could not be verified")
		return empty, false
	}
	resources, err := q.ListDocumentVersionResources(r.Context(), db.ListDocumentVersionResourcesParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, Version: version})
	if err != nil {
		writeError(w, 500, "failed to read document resources")
		return empty, false
	}
	out := documentExportSnapshot{workspaceID: doc.WorkspaceID, issueID: doc.ID, documentContentResponse: contentResponse(snapshot.Title, snapshot.Body, doc.DocumentRevision, snapshot.Version, false), Resources: []documentExportResource{}, MissingResources: missing}
	absent := map[string]bool{}
	for _, id := range missing {
		absent[id] = true
	}
	for _, resource := range resources {
		id := uuidToString(resource.AttachmentID)
		if !absent[id] {
			out.Resources = append(out.Resources, exportResource(resource))
		}
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, 500, "failed to prepare document resources")
		return empty, false
	}
	return out, true
}

func (h *Handler) fixedDocumentExportVersion(w http.ResponseWriter, r *http.Request, q *db.Queries, doc db.Issue, version int64, hash string) (db.DocumentVersion, bool) {
	if doc.Kind != "doc" || version < 1 || len(hash) != 64 {
		writeError(w, 400, "a saved document version and source_hash are required")
		return db.DocumentVersion{}, false
	}
	if h.requestDocumentPermission(r, q, doc) == "" {
		writeError(w, 404, "document not found")
		return db.DocumentVersion{}, false
	}
	current, err := q.GetCurrentDocumentVersion(r.Context(), db.GetCurrentDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID})
	if err != nil {
		writeError(w, 500, "failed to read document version")
		return db.DocumentVersion{}, false
	}
	if current.Version != version && h.requestDocumentPermission(r, q, doc) == "view" {
		writeError(w, 403, "version history requires edit access")
		return db.DocumentVersion{}, false
	}
	snapshot, err := q.GetDocumentVersion(r.Context(), db.GetDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, Version: version})
	if err != nil {
		writeError(w, 404, "version not found")
		return db.DocumentVersion{}, false
	}
	if documentcontent.Hash(snapshot.Body) != hash {
		writeErrorCode(w, 409, "document_conflict", "source_hash does not match saved version")
		return db.DocumentVersion{}, false
	}
	return snapshot, true
}

func (h *Handler) GetDocumentExportSnapshot(w http.ResponseWriter, r *http.Request) {
	version, _ := strconv.ParseInt(r.URL.Query().Get("version"), 10, 64)
	snapshot, ok := h.prepareDocumentExport(w, r, version, r.URL.Query().Get("source_hash"))
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, snapshot)
}

// Only bounded client-generated DOCX bytes are sent to the private PDF converter.
func (h *Handler) ExportDocument(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	r.Body = http.MaxBytesReader(w, r.Body, maxOfficePreviewSize+(1<<20))
	if err := r.ParseMultipartForm(maxOfficePreviewSize + (1 << 20)); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(w, 413, "document export is too large")
		} else {
			writeError(w, 400, "invalid document export")
		}
		return
	}
	defer r.MultipartForm.RemoveAll()
	if r.FormValue("format") != "pdf" {
		writeError(w, 400, "PDF conversion requires format=pdf")
		return
	}
	version, _ := strconv.ParseInt(r.FormValue("version"), 10, 64)
	snapshot, ok := h.prepareDocumentExport(w, r, version, r.FormValue("source_hash"))
	if !ok {
		return
	}
	logger := documentRequestLogger(r, snapshot.workspaceID, snapshot.issueID).With("version", version, "format", "pdf")
	if len(snapshot.MissingResources) > 0 {
		writeJSON(w, 422, map[string]any{"code": "document_resource_unavailable", "error": "document has missing resources", "missing_resources": snapshot.MissingResources})
		return
	}
	file, _, err := r.FormFile("file")
	if err != nil {
		writeError(w, 400, "DOCX file is required")
		return
	}
	defer file.Close()
	docx, err := io.ReadAll(io.LimitReader(file, maxOfficePreviewSize+1))
	if err != nil {
		writeError(w, 400, "failed to read DOCX")
		return
	}
	if len(docx) > maxOfficePreviewSize {
		writeError(w, 413, "DOCX is too large")
		return
	}
	if !validDocumentDOCX(docx) {
		writeError(w, 422, "invalid DOCX file")
		return
	}
	if h.cfg.OfficePreviewURL == "" {
		writeError(w, 503, "private PDF conversion is not configured")
		return
	}
	select {
	case officePreviewSlots <- struct{}{}:
		defer func() { <-officePreviewSlots }()
	default:
		logger.WarnContext(r.Context(), "document export conversion rejected", "error_category", "busy")
		w.Header().Set("Retry-After", "5")
		writeError(w, 503, "PDF converter is busy")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 65*time.Second)
	defer cancel()
	conversionStarted := time.Now()
	pdf, err := convertOfficePreview(ctx, h.cfg.OfficePreviewURL, ".docx", docx)
	conversionDuration := time.Since(conversionStarted)
	if err != nil {
		category := "conversion_failed"
		if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
			category = "timeout"
		} else if errors.Is(ctx.Err(), context.Canceled) {
			category = "canceled"
		}
		logger.WarnContext(r.Context(), "document export conversion failed", "error_category", category, "duration", time.Since(started), "conversion_duration", conversionDuration)
		writeError(w, 502, "PDF conversion failed")
		return
	}
	// A revoke during conversion must not deliver the already-produced document.
	checked, ok := h.prepareDocumentExport(w, r, version, snapshot.SourceHash)
	if !ok {
		return
	}
	if len(checked.MissingResources) > 0 {
		writeErrorCode(w, 422, "document_resource_unavailable", "document resources became unavailable")
		return
	}
	w.Header().Set("Content-Type", "application/pdf")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": snapshot.Title + ".pdf"}))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Length", fmt.Sprint(len(pdf)))
	_, _ = w.Write(pdf)
	logger.InfoContext(r.Context(), "document exported", "duration", time.Since(started), "conversion_duration", conversionDuration)
}

func validDocumentDOCX(data []byte) bool {
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return false
	}
	contentTypes, document := false, false
	for _, file := range archive.File {
		if file.Name == "[Content_Types].xml" {
			contentTypes = true
		}
		if file.Name == "word/document.xml" {
			document = true
		}
	}
	return contentTypes && document
}
