package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/diagramanalysis"
	"github.com/multica-ai/multica/server/internal/documentcontent"
)

// Analysis is advisory for a retained draft, including a reader's private copy.
// Every write still independently validates its final candidate and access.
func (h *Handler) AnalyzeDocumentPlantUML(w http.ResponseWriter, r *http.Request) {
	doc, ok := h.loadIssueForUserAccess(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	if doc.Kind != "doc" {
		writeError(w, 400, "not a document")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	var input struct {
		Source string `json:"source"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, documentcontent.MaxSourceBytes*6+128)).Decode(&input); err != nil {
		writeError(w, 400, "invalid analysis request")
		return
	}
	if len(input.Source) > documentcontent.MaxSourceBytes {
		writeError(w, 413, "source is too large")
		return
	}
	if strings.TrimSpace(input.Source) == "" {
		writeError(w, 422, "source is empty")
		return
	}
	started := time.Now()
	result, err := diagramanalysis.AnalyzePlantUML(r.Context(), h.cfg.PlantUMLURL, []byte(input.Source))
	category := "counted"
	if err != nil {
		category = "unavailable"
		if errors.Is(err, context.Canceled) {
			category = "canceled"
		}
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, diagramanalysis.ErrTimeout) {
			category = "timeout"
		}
		if errors.Is(err, diagramanalysis.ErrProtocol) {
			category = "protocol"
		}
	}
	if err == nil && result.Status != "counted" {
		category = result.Status
		err = errors.New("PlantUML semantic analysis could not determine the diagram elements")
	}
	if err == nil && *result.Count > documentcontent.MaxDiagramElements {
		category = "capacity"
		err = fmt.Errorf("PlantUML diagram has %d elements; limit is %d", *result.Count, documentcontent.MaxDiagramElements)
	}
	documentRequestLogger(r, doc.WorkspaceID, doc.ID).InfoContext(r.Context(), "document diagram preflight completed", "diagram_kind", "plantuml", "duration", time.Since(started), "success", err == nil, "category", category)
	if err != nil {
		if category == "capacity" {
			writeErrorCode(w, 413, "document_capacity_exceeded", err.Error())
			return
		}
		writeDocumentAnalysisError(w, err)
		return
	}
	writeJSON(w, 200, result)
}
