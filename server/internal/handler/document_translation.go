package handler

import (
	"encoding/json"
	"net/http"
	"unicode/utf16"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"golang.org/x/text/language"
)

type documentTranslationInput struct {
	AgentID        string `json:"agent_id"`
	SourceVersion  int64  `json:"source_version"`
	BlockID        string `json:"block_id"`
	Start          int    `json:"start"`
	End            int    `json:"end"`
	Quote          string `json:"quote"`
	TargetLanguage string `json:"target_language"`
}

func validTranslationSelection(body string, input documentTranslationInput) bool {
	source, err := documentcontent.Parse(body)
	if err != nil {
		return false
	}
	text := ""
	if source.Format == 0 && input.BlockID == "" {
		text = documentcontent.AnchorText(body)
	}
	for _, block := range source.AllBlocks() {
		if block.ID == input.BlockID && block.Kind == "markdown" {
			text = documentcontent.AnchorText(block.Content)
		}
	}
	units := utf16.Encode([]rune(text))
	return input.Start >= 0 && input.End > input.Start && input.End <= len(units) && string(utf16.Decode(units[input.Start:input.End])) == input.Quote
}

func (h *Handler) CreateDocumentTranslation(w http.ResponseWriter, r *http.Request) {
	if isMachineCredentialActor(r) {
		writeError(w, 403, "only a person can request translation")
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
	var input documentTranslationInput
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 32768)).Decode(&input) != nil {
		writeError(w, 400, "invalid translation request")
		return
	}
	agentID, ok := parseUUIDOrBadRequest(w, input.AgentID, "agent_id")
	if !ok {
		return
	}
	target, languageErr := language.Parse(input.TargetLanguage)
	if input.SourceVersion < 1 || len(input.Quote) == 0 || len(input.Quote) > 4096 || languageErr != nil || target == language.Und {
		writeError(w, 400, "invalid selection or target language")
		return
	}
	input.TargetLanguage = target.String()
	tx, err := h.beginWakeupWrite(r.Context())
	if err != nil {
		writeError(w, 500, "failed to begin translation")
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	doc, err = q.LockIssueForDescriptionUpdate(r.Context(), db.LockIssueForDescriptionUpdateParams{ID: doc.ID, WorkspaceID: doc.WorkspaceID})
	if err != nil || h.requestDocumentPermission(r, q, doc) == "" {
		writeError(w, 404, "document not found")
		return
	}
	version, err := q.GetDocumentVersion(r.Context(), db.GetDocumentVersionParams{WorkspaceID: doc.WorkspaceID, IssueID: doc.ID, Version: input.SourceVersion})
	if err != nil || !validTranslationSelection(version.Body, input) {
		writeErrorCode(w, 409, "selection_changed", "select text from a saved version")
		return
	}
	agent, err := q.GetAgentInWorkspace(r.Context(), db.GetAgentInWorkspaceParams{ID: agentID, WorkspaceID: doc.WorkspaceID})
	if err != nil || !h.canInvokeAgent(r.Context(), agent, "member", requestUserID(r), requestUserID(r), uuidToString(doc.WorkspaceID)) {
		writeError(w, 403, "agent invocation denied")
		return
	}
	task, err := h.TaskService.CreateDocumentTranslationTx(r.Context(), q, doc, agent, parseUUID(requestUserID(r)), service.DocumentTranslationContext{Quote: input.Quote, TargetLanguage: input.TargetLanguage, SourceVersion: input.SourceVersion, BlockID: input.BlockID})
	if err != nil {
		writeError(w, 409, "translation could not be queued")
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		writeError(w, 500, "translation commit failed")
		return
	}
	h.TaskService.PublishDocumentTranslation(r.Context(), task)
	writeJSON(w, 201, map[string]any{"task_id": uuidToString(task.ID), "status": task.Status})
}

func (h *Handler) GetDocumentTranslation(w http.ResponseWriter, r *http.Request) {
	doc, ok := h.loadIssueForUserAccess(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	taskID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "taskId"), "task_id")
	if !ok {
		return
	}
	task, err := h.Queries.GetAgentTask(r.Context(), taskID)
	input, valid := service.ReadDocumentTranslation(task)
	if err != nil || !valid || task.IssueID != doc.ID || uuidToString(task.OriginatorUserID) != requestUserID(r) || isMachineCredentialActor(r) {
		writeError(w, 404, "translation not found")
		return
	}
	output := ""
	if task.Status == "completed" {
		var result protocol.TaskCompletedPayload
		if json.Unmarshal(task.Result, &result) == nil {
			output = result.Output
		}
	}
	writeJSON(w, 200, map[string]any{"task_id": uuidToString(task.ID), "status": task.Status, "quote": input.Quote, "target_language": input.TargetLanguage, "output": output})
}

func (h *Handler) CancelDocumentTranslation(w http.ResponseWriter, r *http.Request) {
	doc, ok := h.loadIssueForUserAccess(w, r, chi.URLParam(r, "id"), false)
	if !ok {
		return
	}
	taskID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "taskId"), "task_id")
	if !ok {
		return
	}
	task, err := h.Queries.GetAgentTask(r.Context(), taskID)
	if err != nil || !service.IsDocumentTranslation(task) || task.IssueID != doc.ID || uuidToString(task.OriginatorUserID) != requestUserID(r) || isMachineCredentialActor(r) {
		writeError(w, 404, "translation not found")
		return
	}
	cancelled, err := h.TaskService.CancelTaskWithReason(r.Context(), taskID, "Translation cancelled by requester.", "user_cancelled")
	if err != nil {
		writeError(w, 409, "translation cannot be cancelled")
		return
	}
	writeJSON(w, 200, map[string]string{"task_id": uuidToString(taskID), "status": cancelled.Status})
}
