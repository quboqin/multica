package handler

import (
	"log/slog"
	"net/http"

	chimw "github.com/go-chi/chi/v5/middleware"
	"github.com/jackc/pgx/v5/pgtype"
)

func documentRequestLogger(r *http.Request, workspaceID, documentID pgtype.UUID) *slog.Logger {
	logger := slog.Default().With("workspace_id", uuidToString(workspaceID))
	if documentID.Valid {
		logger = logger.With("document_id", uuidToString(documentID))
	}
	if id := chimw.GetReqID(r.Context()); id != "" {
		logger = logger.With("request_id", id)
	}
	if id := requestTaskID(r); id != "" {
		logger = logger.With("task_id", id)
	}
	return logger
}
