package handler

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/fields"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// collectionSchemaForbidden is the stable code on a refused table structure
// change. The CLI branches on it to say who may make the change, which the
// generic 403 copy cannot: the caller can read the table but needs edit access.
const collectionSchemaForbidden = "collection_schema_forbidden"

// Editors may manage table fields; runtime credentials use their owner's access.
func (h *Handler) requireCollectionManager(w http.ResponseWriter, r *http.Request, collection db.Collection) (actorType, actorID string, ok bool) {
	permission := h.requestCollectionPermission(r, h.Queries, collection)
	if permission != "owner" && permission != "edit" {
		writeErrorCode(w, 403, collectionSchemaForbidden, "table structure requires edit access")
		return "", "", false
	}
	actorType, actorID = h.resolveActor(r, requestUserID(r), uuidToString(collection.WorkspaceID))
	return actorType, actorID, true
}

// collectionFieldConversion names the value rewrite a type change needs, or
// reports that the change is unsafe. Unsafe conversions require a new field.
func collectionFieldConversion(from, to string) (string, bool) {
	if from == to {
		return "", true
	}
	switch {
	case from == "select" && to == "multi_select", from == "actor" && to == "multi_actor":
		return "wrap", true
	case from == "multi_select" && to == "select", from == "multi_actor" && to == "actor":
		return "first", true
	case to == "text" && (from == "number" || from == "date" || from == "url" || from == fields.TypeEmail || from == "checkbox"):
		return "text", true
	case from == "text" && to == "url":
		return "", false
	}
	return "", false
}

func (h *Handler) UpdateCollection(w http.ResponseWriter, r *http.Request) {
	collection, ok := h.loadCollection(w, r)
	if !ok {
		return
	}
	actorType, actorID, ok := h.requireCollectionManager(w, r, collection)
	if !ok {
		return
	}
	var req struct {
		Name        *string `json:"name"`
		Icon        *string `json:"icon"`
		Description *string `json:"description"`
		TitleName   *string `json:"title_name"`
		Archived    *bool   `json:"archived"`
	}
	if !decodeCollectionBody(w, r, &req) {
		return
	}
	if req.Archived != nil && *req.Archived && !h.requireCollectionOwner(w, r, collection) {
		return
	}
	params := db.UpdateCollectionParams{WorkspaceID: collection.WorkspaceID, ID: collection.ID, Archive: req.Archived != nil && *req.Archived}
	if req.Icon != nil {
		params.Icon = pgtype.Text{String: *req.Icon, Valid: true}
	}
	if req.Description != nil {
		params.Description = pgtype.Text{String: *req.Description, Valid: true}
	}
	if !validateCollectionMetadata(w, params.Icon.String, params.Description.String) {
		return
	}
	if req.Name != nil {
		name := strings.TrimSpace(*req.Name)
		if len([]rune(name)) < 1 || len([]rune(name)) > 80 {
			writeError(w, 400, "name must be 1 to 80 characters")
			return
		}
		params.Name = pgtype.Text{String: name, Valid: true}
	}
	if req.TitleName != nil {
		// The title column is not a catalog field, so its label lives on the
		// table. Empty returns it to the client's localized default.
		title := strings.TrimSpace(*req.TitleName)
		if title != "" {
			validated, err := validateLabelName(*req.TitleName)
			if err != nil {
				writeError(w, 400, err.Error())
				return
			}
			title = validated
		}
		params.TitleName = pgtype.Text{String: title, Valid: true}
	}
	updated, err := h.Queries.UpdateCollection(r.Context(), params)
	if err != nil {
		writeError(w, 404, "collection not found")
		return
	}
	h.publish("collection:updated", uuidToString(collection.WorkspaceID), actorType, actorID, map[string]any{"collection_id": uuidToString(collection.ID)})
	writeJSON(w, 200, updated)
}

func (h *Handler) UpdateCollectionField(w http.ResponseWriter, r *http.Request) {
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
		Name     *string         `json:"name"`
		Type     *string         `json:"type"`
		Config   *PropertyConfig `json:"config"`
		Position *float64        `json:"position"`
		Archived *bool           `json:"archived"`
	}
	if !decodeCollectionBody(w, r, &req) {
		return
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, 500, "failed to begin field change")
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	if req.Config != nil {
		if err = q.LockCollectionFormulaGraph(r.Context(), collection.WorkspaceID); err != nil {
			writeError(w, 500, "failed to lock formula dependencies")
			return
		}
	}

	if _, err = q.LockCollection(r.Context(), db.LockCollectionParams{WorkspaceID: collection.WorkspaceID, ID: collection.ID}); err != nil {
		writeError(w, 404, "collection not found")
		return
	}
	existing, err := q.GetCollectionField(r.Context(), db.GetCollectionFieldParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: fieldID})
	if err != nil {
		writeError(w, 404, "field not found")
		return
	}
	params := db.UpdateCollectionFieldParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: fieldID, Archive: req.Archived != nil && *req.Archived}
	if req.Name != nil {
		name, err := validateLabelName(*req.Name)
		if err != nil {
			writeError(w, 400, err.Error())
			return
		}
		params.Name = pgtype.Text{String: name, Valid: true}
	}
	if req.Position != nil {
		params.Position = pgtype.Float8{Float64: *req.Position, Valid: true}
	}
	// A relation names its target once. Pointing it elsewhere would leave its
	// existing edges aimed at the wrong kind of thing.
	if existing.Type == fields.TypeRelation && req.Config != nil {
		writeError(w, 400, "a relation field's target cannot change; create a new field instead")
		return
	}
	targetType := existing.Type
	conversion := ""
	if req.Type != nil && *req.Type != existing.Type {
		if err = validateCollectionFieldType(*req.Type); err != nil {
			writeError(w, 400, err.Error())
			return
		}
		mode, safe := collectionFieldConversion(existing.Type, *req.Type)
		if !safe {
			writeError(w, 400, "changing "+existing.Type+" to "+*req.Type+" could lose values; create a new field instead")
			return
		}
		targetType, conversion = *req.Type, mode
		params.Type = pgtype.Text{String: targetType, Valid: true}
	}
	var nextConfig []byte
	switch {
	case req.Config != nil && targetType == fields.TypeFormula:
		catalog, loadErr := q.ListCollectionFields(r.Context(), db.ListCollectionFieldsParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID})
		if loadErr != nil {
			writeError(w, 500, "failed to read fields")
			return
		}
		nextConfig, err = newCollectionFormulaCatalog(h, r.Context(), q, collection, catalog, requestUserID(r), requestTaskID(r)).validate(uuidToString(collection.ID), uuidToString(fieldID), req.Config)
	case req.Config != nil:
		nextConfig, err = fields.ValidateConfig(targetType, req.Config, 50, validateLabelName, normalizeColor)
	case targetType != existing.Type:
		if propertyTypeHasOptions(targetType) {
			current := parsePropertyConfig(existing.Config)
			nextConfig, err = fields.ValidateConfig(targetType, &current, 50, validateLabelName, normalizeColor)
		} else {
			nextConfig = []byte(`{}`)
		}
	}
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if nextConfig != nil {
		nextConfig = canonicalCollectionReminder(nextConfig, existing.Config)
		params.Config = nextConfig
		if removed := removedOptionIDs(existing.Config, nextConfig); len(removed) > 0 {
			if _, err = q.StripCollectionFieldOptions(r.Context(), db.StripCollectionFieldOptionsParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, FieldID: uuidToString(fieldID), Removed: removed}); err != nil {
				writeError(w, 500, "failed to clear removed options")
				return
			}
		}
	}
	if conversion != "" {
		if _, err = q.ConvertCollectionFieldValues(r.Context(), db.ConvertCollectionFieldValuesParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, FieldID: uuidToString(fieldID), Mode: conversion}); err != nil {
			writeError(w, 400, "existing values cannot be converted")
			return
		}
	}
	field, err := q.UpdateCollectionField(r.Context(), params)
	if err != nil {
		if isUniqueViolation(err) {
			writeError(w, 409, "a field with that name already exists")
		} else {
			writeError(w, 404, "field not found")
		}
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		writeError(w, 500, "failed to commit field")
		return
	}
	h.publish("collection:updated", uuidToString(collection.WorkspaceID), actorType, actorID, map[string]any{"collection_id": uuidToString(collection.ID)})
	writeJSON(w, 200, collectionFieldResponse(field))
}

// DeleteCollectionRecord moves a record to the collection trash. Records have
// no workflow status: deleting is how a row leaves the table, and restore is
// available for 30 days.
func (h *Handler) DeleteCollectionRecord(w http.ResponseWriter, r *http.Request) {
	h.changeRecordTrash(w, r, true)
}

func (h *Handler) RestoreCollectionRecord(w http.ResponseWriter, r *http.Request) {
	h.changeRecordTrash(w, r, false)
}

func (h *Handler) changeRecordTrash(w http.ResponseWriter, r *http.Request, remove bool) {
	collection, ok := h.loadCollection(w, r)
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "recordID"), "record_id")
	if !ok {
		return
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, 500, "failed to change record")
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	if _, err = q.LockCollection(r.Context(), db.LockCollectionParams{WorkspaceID: collection.WorkspaceID, ID: collection.ID}); err != nil {
		writeError(w, 404, "collection not found")
		return
	}
	var record db.Record
	if remove {
		record, err = q.SoftDeleteCollectionRecord(r.Context(), db.SoftDeleteCollectionRecordParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: id})
		if err == nil {
			// Deleting a parent never deletes its children. Promote them to
			// roots atomically, including trashed children awaiting restoration.
			_, err = tx.Exec(r.Context(), "UPDATE record SET parent_id=NULL,revision=revision+1,updated_at=now() WHERE workspace_id=$1 AND collection_id=$2 AND parent_id=$3", collection.WorkspaceID, collection.ID, id)
		}
	} else {
		record, err = q.RestoreCollectionRecord(r.Context(), db.RestoreCollectionRecordParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: id})
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, 404, "record not found")
		} else {
			writeError(w, 500, "failed to change record")
		}
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		writeError(w, 500, "failed to commit record change")
		return
	}
	h.respondCollectionRecord(w, r, record, 200)
}

func (h *Handler) ListCollectionTrash(w http.ResponseWriter, r *http.Request) {
	collection, ok := h.loadCollection(w, r)
	if !ok {
		return
	}
	records, err := h.Queries.ListDeletedCollectionRecords(r.Context(), db.ListDeletedCollectionRecordsParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID})
	if err != nil {
		writeError(w, 500, "failed to list trash")
		return
	}
	count, err := h.Queries.CountDeletedCollectionRecords(r.Context(), db.CountDeletedCollectionRecordsParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID})
	if err != nil {
		writeError(w, 500, "failed to count trash")
		return
	}
	out := make([]map[string]any, 0, len(records))
	for _, record := range records {
		response := collectionRecordResponse(record)
		response["deleted_at"] = timestampToString(record.DeletedAt)
		out = append(out, response)
	}
	if _, err := h.attachFormulaValues(r.Context(), h.Queries, requestUserID(r), requestTaskID(r), collection.WorkspaceID, collection.ID, out); err != nil {
		writeError(w, 500, "failed to evaluate formulas")
		return
	}
	writeJSON(w, 200, map[string]any{"records": out, "total": count, "retention_days": 30})
}

// initialRecordFields validates the optional field values sent with a new
// record, such as the board column or calendar day it was created in.
func (h *Handler) initialRecordFields(w http.ResponseWriter, r *http.Request, collection db.Collection, raw map[string]json.RawMessage) ([]byte, bool) {
	values := map[string]json.RawMessage{}
	for key, value := range raw {
		fieldID, ok := parseUUIDOrBadRequest(w, key, "field_id")
		if !ok {
			return nil, false
		}
		definition, err := h.Queries.GetCollectionField(r.Context(), db.GetCollectionFieldParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: fieldID})
		if err != nil {
			writeError(w, 400, "field not found")
			return nil, false
		}
		if definition.Type == fields.TypeFormula {
			writeError(w, 400, "formula fields are read-only")
			return nil, false
		}
		if string(value) == "null" {
			continue
		}
		stored, err := fields.ValidateValue(fields.Definition{Type: definition.Type, Config: definition.Config}, value)
		if err != nil {
			writeError(w, 400, err.Error())
			return nil, false
		}
		if propertyTypeIsActor(definition.Type) {
			refs, err := actorRefsInValue(definition.Type, stored)
			if err != nil {
				writeError(w, 400, err.Error())
				return nil, false
			}
			if status, msg := h.resolveActorRefs(r, uuidToString(collection.WorkspaceID), refs); status != 0 {
				writeError(w, status, msg)
				return nil, false
			}
		}
		values[uuidToString(fieldID)] = stored
	}
	encoded, err := json.Marshal(values)
	if err != nil || len(encoded) > 65536 {
		writeError(w, 400, "field values exceed record limits")
		return nil, false
	}
	return encoded, true
}
