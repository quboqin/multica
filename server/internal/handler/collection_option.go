package handler

import (
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/fields"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// AddCollectionFieldOption appends under the same lock as field editing.
func (h *Handler) AddCollectionFieldOption(w http.ResponseWriter, r *http.Request) {
	collection, ok := h.loadCollection(w, r)
	if !ok {
		return
	}
	actorType, actorID, ok := h.requireCollectionManager(w, r, collection)
	if !ok {
		return
	}
	fieldID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "fieldID"), "field_id")
	if !ok {
		return
	}
	var req struct {
		Name string `json:"name"`
	}
	if !decodeCollectionBody(w, r, &req) {
		return
	}
	name, err := validateLabelName(req.Name)
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, 500, "failed to add option")
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	if _, err = q.LockCollection(r.Context(), db.LockCollectionParams{WorkspaceID: collection.WorkspaceID, ID: collection.ID}); err != nil {
		writeError(w, 404, "collection not found")
		return
	}
	field, err := q.GetCollectionField(r.Context(), db.GetCollectionFieldParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: fieldID})
	if err != nil {
		writeError(w, 404, "field not found")
		return
	}
	if !propertyTypeHasOptions(field.Type) {
		writeError(w, 400, "only select fields accept options")
		return
	}
	config := parsePropertyConfig(field.Config)
	for _, option := range config.Options {
		if strings.EqualFold(option.Name, name) {
			writeJSON(w, 200, collectionFieldResponse(field))
			return
		}
	}
	config.Options = append(config.Options, PropertyOption{Name: name, Color: "#6b7280"})
	encoded, err := fields.ValidateConfig(field.Type, &config, 50, validateLabelName, normalizeColor)
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	field, err = q.UpdateCollectionField(r.Context(), db.UpdateCollectionFieldParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: fieldID, Config: encoded})
	if err != nil {
		writeError(w, 500, "failed to save option")
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		writeError(w, 500, "failed to commit option")
		return
	}
	h.publish("collection:updated", uuidToString(collection.WorkspaceID), actorType, actorID, map[string]any{"collection_id": uuidToString(collection.ID)})
	writeJSON(w, 200, collectionFieldResponse(field))
}
