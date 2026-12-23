package handler

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/multica-ai/multica/server/internal/diagramanalysis"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Call only after authorization and outside any write transaction. Callers must
// recheck access and the exact candidate's concurrency guard before committing.
func (h *Handler) validateDocumentSourceDiagrams(w http.ResponseWriter, r *http.Request, doc db.Issue, body string, diagrams []documentcontent.SourceDiagram) bool {
	hasDiagrams := false
	for _, diagram := range diagrams {
		if diagram.Language == "mermaid" || diagram.Language == "plantuml" {
			hasDiagrams = true
			break
		}
	}
	if !hasDiagrams {
		return true
	}
	started := time.Now()
	err := diagramanalysis.ValidateCandidateSources(r.Context(), h.cfg.MermaidAnalysisURL, h.cfg.PlantUMLURL, []byte(body), diagrams)
	documentRequestLogger(r, doc.WorkspaceID, doc.ID).InfoContext(r.Context(), "document diagram analysis completed", "duration", time.Since(started), "success", err == nil)
	if err == nil {
		return true
	}
	writeDocumentAnalysisError(w, err)
	return false
}

func writeDocumentAnalysisError(w http.ResponseWriter, err error) {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, diagramanalysis.ErrTimeout) {
		writeErrorCode(w, 504, "diagram_analysis_timeout", "diagram analysis timed out; keep the local draft and retry")
	} else if errors.Is(err, diagramanalysis.ErrUnavailable) || errors.Is(err, diagramanalysis.ErrProtocol) || errors.Is(err, context.Canceled) {
		writeErrorCode(w, 503, "diagram_analysis_unavailable", "diagram analysis is unavailable; keep the local draft and retry")
	} else {
		writeDocumentSourceError(w, err)
	}
}
