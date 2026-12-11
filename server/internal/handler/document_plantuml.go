package handler

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image/png"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/documentcontent"
)

const maxPlantUMLImageBytes = 8 << 20

var plantUMLSlots = make(chan struct{}, 1)
var errPlantUMLSource = errors.New("invalid PlantUML source")
var errPlantUMLRenderer = errors.New("PlantUML renderer failed")
var errPlantUMLBusy = errors.New("PlantUML renderer busy")

func (h *Handler) RenderDocumentPlantUML(w http.ResponseWriter, r *http.Request) {
	doc, ok := h.loadIssueForUserAccess(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	if doc.Kind != "doc" {
		writeError(w, 400, "not a document")
		return
	}
	logger := documentRequestLogger(r, doc.WorkspaceID, doc.ID).With("diagram_kind", "plantuml")
	var input struct {
		Source string `json:"source"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, documentcontent.MaxSourceBytes*6+128)).Decode(&input); err != nil {
		writeError(w, 400, "invalid render request")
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
	if h.cfg.PlantUMLURL == "" {
		writeError(w, 503, "PlantUML is not configured")
		return
	}
	select {
	case plantUMLSlots <- struct{}{}:
		defer func() { <-plantUMLSlots }()
	default:
		logger.WarnContext(r.Context(), "document diagram render rejected", "error_category", "busy")
		w.Header().Set("Retry-After", "2")
		writeError(w, 503, "PlantUML is busy; try again")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	started := time.Now()
	image, err := renderPlantUML(ctx, h.cfg.PlantUMLURL, input.Source)
	if err != nil {
		if errors.Is(r.Context().Err(), context.Canceled) {
			logger.InfoContext(r.Context(), "document diagram render canceled", "error_category", "canceled", "duration", time.Since(started))
			return
		}
		status := http.StatusBadGateway
		category := "conversion_failed"
		if errors.Is(err, errPlantUMLSource) {
			status = http.StatusUnprocessableEntity
			category = "invalid_source"
		}
		if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) {
			status = http.StatusGatewayTimeout
			category = "timeout"
		}
		if errors.Is(err, errPlantUMLBusy) {
			status = http.StatusServiceUnavailable
			category = "busy"
			w.Header().Set("Retry-After", "2")
		}
		logger.WarnContext(r.Context(), "document diagram render failed", "status", status, "error_category", category, "duration", time.Since(started))
		writeError(w, status, "PlantUML preview failed; source is unchanged")
		return
	}
	logger.InfoContext(r.Context(), "document diagram rendered", "duration", time.Since(started))
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, struct {
		SourceHash string `json:"source_hash"`
		PNG        string `json:"png"`
	}{documentcontent.Hash(input.Source), base64.StdEncoding.EncodeToString(image)})
}

// Only the configured private SANDBOX service receives source. Never expose its
// proxy/metadata endpoints or forward user URLs, cookies, or authorization.
func renderPlantUML(ctx context.Context, serviceURL, source string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(serviceURL, "/")+"/png", strings.NewReader(source))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "text/plain; charset=utf-8")
	client := &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == 400 {
		return nil, errPlantUMLSource
	}
	if res.StatusCode == http.StatusGatewayTimeout {
		return nil, context.DeadlineExceeded
	}
	if res.StatusCode == http.StatusServiceUnavailable {
		return nil, errPlantUMLBusy
	}
	if res.StatusCode != 200 {
		return nil, errPlantUMLRenderer
	}
	image, err := io.ReadAll(io.LimitReader(res.Body, maxPlantUMLImageBytes+1))
	if err != nil {
		return nil, err
	}
	if len(image) > maxPlantUMLImageBytes {
		return nil, errPlantUMLRenderer
	}
	config, err := png.DecodeConfig(bytes.NewReader(image))
	if err != nil || config.Width <= 0 || config.Height <= 0 || int64(config.Width)*int64(config.Height) > 16_000_000 {
		return nil, errPlantUMLRenderer
	}
	return image, nil
}
