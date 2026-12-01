package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/fields"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type reverseRelationInput struct {
	Name string `json:"name"`
}

// A pair is created atomically: neither table can be left with half a relation.
func (h *Handler) createReciprocalCollectionFields(w http.ResponseWriter, r *http.Request, source db.Collection, name, fieldType string, config *PropertyConfig, reverse reverseRelationInput, actorType, actorID string) {
	if fieldType != fields.TypeRelation {
		writeError(w, 400, "reverse_relation requires a record relation")
		return
	}
	relation, err := fields.ValidateRelationConfig(config)
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if relation.ToType != fields.RelationToRecord {
		writeError(w, 400, "only table relations support a reverse field")
		return
	}
	reverseName, err := validateLabelName(reverse.Name)
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	targetID := parseUUID(relation.CollectionID)
	target, err := h.Queries.GetCollection(r.Context(), db.GetCollectionParams{WorkspaceID: source.WorkspaceID, ID: targetID})
	if err != nil || h.requestCollectionPermission(r, h.Queries, target) == "" {
		writeError(w, 404, "linked collection not found")
		return
	}
	if _, _, ok := h.requireCollectionManager(w, r, target); !ok {
		return
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, 500, "failed to begin relation creation")
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	ids := []string{uuidToString(source.ID)}
	if target.ID != source.ID {
		ids = append(ids, relation.CollectionID)
	}
	sort.Strings(ids)
	catalogs := map[string][]db.CollectionField{}
	for _, id := range ids {
		if _, err := q.LockCollection(r.Context(), db.LockCollectionParams{WorkspaceID: source.WorkspaceID, ID: parseUUID(id)}); err != nil {
			writeError(w, 404, "collection not found")
			return
		}
		catalog, err := q.ListCollectionFields(r.Context(), db.ListCollectionFieldsParams{WorkspaceID: source.WorkspaceID, CollectionID: parseUUID(id)})
		if err != nil {
			writeError(w, 500, "failed to read fields")
			return
		}
		slots := 1
		if source.ID == target.ID {
			slots = 2
		}
		if len(catalog)+slots > 50 {
			writeError(w, 400, "both collections must have room for the relation fields (50 fields maximum)")
			return
		}
		catalogs[id] = catalog
	}
	raw, _ := json.Marshal(PropertyConfig{Relation: &relation})
	forward, err := q.CreateCollectionField(r.Context(), db.CreateCollectionFieldParams{WorkspaceID: source.WorkspaceID, CollectionID: source.ID, Name: name, Type: fields.TypeRelation, Config: raw, Position: float64(len(catalogs[uuidToString(source.ID)]))})
	if err != nil {
		writeError(w, 409, "field name already exists or field is invalid")
		return
	}
	backward := fields.RelationConfig{ToType: fields.RelationToRecord, CollectionID: uuidToString(source.ID), ReciprocalFieldID: uuidToString(forward.ID)}
	raw, _ = json.Marshal(PropertyConfig{Relation: &backward})
	position := len(catalogs[relation.CollectionID])
	if source.ID == target.ID {
		position++
	}
	other, err := q.CreateCollectionField(r.Context(), db.CreateCollectionFieldParams{WorkspaceID: source.WorkspaceID, CollectionID: target.ID, Name: reverseName, Type: fields.TypeRelation, Config: raw, Position: float64(position)})
	if err != nil {
		writeError(w, 409, "reverse field name already exists or field is invalid")
		return
	}
	relation.ReciprocalFieldID = uuidToString(other.ID)
	raw, _ = json.Marshal(PropertyConfig{Relation: &relation})
	forward, err = q.UpdateCollectionField(r.Context(), db.UpdateCollectionFieldParams{WorkspaceID: source.WorkspaceID, CollectionID: source.ID, ID: forward.ID, Config: raw})
	if err != nil {
		writeError(w, 500, "failed to pair relation fields")
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		writeError(w, 500, "failed to commit relation fields")
		return
	}
	for _, id := range ids {
		h.publish("collection:updated", uuidToString(source.WorkspaceID), actorType, actorID, map[string]any{"collection_id": id})
	}
	writeJSON(w, 201, collectionFieldResponse(forward))
}

// Paired cells store ordinary outgoing edges on both sides. Existing filters,
// formulas and readers therefore see the same values from either table.
func (h *Handler) changeRecordRelation(w http.ResponseWriter, r *http.Request, collection db.Collection, recordID pgtype.UUID, definition db.CollectionField, relation fields.RelationConfig, toID pgtype.UUID, add bool) {
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, 500, "failed to begin link change")
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	ids := []pgtype.UUID{recordID}
	paired := relation.ReciprocalFieldID != ""
	var reverse db.CollectionField
	if paired {
		targetID := parseUUID(relation.CollectionID)
		reverse, err = q.GetCollectionRelationField(r.Context(), db.GetCollectionRelationFieldParams{WorkspaceID: collection.WorkspaceID, CollectionID: targetID, ID: parseUUID(relation.ReciprocalFieldID)})
		other, valid := fields.ParseRelationConfig(reverse.Config)
		if err != nil || !valid || reverse.Type != fields.TypeRelation || other.ToType != fields.RelationToRecord || other.CollectionID != uuidToString(collection.ID) || other.ReciprocalFieldID != uuidToString(definition.ID) {
			writeError(w, 409, "the paired relation field is unavailable")
			return
		}
		ids = append(ids, toID)
	}
	records, err := q.LockRecordLinkEndpoints(r.Context(), db.LockRecordLinkEndpointsParams{WorkspaceID: collection.WorkspaceID, RecordIds: ids})
	if err != nil {
		writeError(w, 500, "failed to lock link records")
		return
	}
	var source, target db.Record
	for _, record := range records {
		if record.ID == recordID {
			source = record
		} else if record.ID == toID {
			target = record
		}
	}
	if !source.ID.Valid || source.CollectionID != collection.ID || source.DeletedAt.Valid {
		writeError(w, 404, "record not found")
		return
	}
	if paired && add && (!target.ID.Valid || target.CollectionID != reverse.CollectionID || target.DeletedAt.Valid) {
		writeError(w, 400, "record not found in the linked collection")
		return
	}
	edges := []db.CreateRecordLinkParams{{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, FromRecordID: recordID, FromFieldID: definition.ID, ToType: relation.ToType, ToID: toID}}
	if paired {
		edges = append(edges, db.CreateRecordLinkParams{WorkspaceID: collection.WorkspaceID, CollectionID: reverse.CollectionID, FromRecordID: toID, FromFieldID: reverse.ID, ToType: fields.RelationToRecord, ToID: recordID})
	}
	changed := false
	for _, edge := range edges {
		existing, readErr := q.GetRecordLinkEdge(r.Context(), db.GetRecordLinkEdgeParams{WorkspaceID: edge.WorkspaceID, FromRecordID: edge.FromRecordID, FromFieldID: edge.FromFieldID, ToType: edge.ToType, ToID: edge.ToID})
		if readErr != nil && !errors.Is(readErr, pgx.ErrNoRows) {
			writeError(w, 500, "failed to read links")
			return
		}
		if add && errors.Is(readErr, pgx.ErrNoRows) {
			count, err := q.CountRecordFieldLinks(r.Context(), db.CountRecordFieldLinksParams{WorkspaceID: edge.WorkspaceID, FromRecordID: edge.FromRecordID, FromFieldID: edge.FromFieldID})
			if err != nil {
				writeError(w, 500, "failed to count links")
				return
			}
			if count >= maxRecordLinksPerField {
				writeError(w, 400, fmt.Sprintf("each side of a relation holds at most %d links", maxRecordLinksPerField))
				return
			}
			if _, err = q.CreateRecordLink(r.Context(), edge); err != nil {
				writeError(w, 500, "failed to create link")
				return
			}
			changed = true
		} else if !add && readErr == nil {
			if _, err = q.DeleteRecordLink(r.Context(), db.DeleteRecordLinkParams{WorkspaceID: edge.WorkspaceID, FromRecordID: edge.FromRecordID, ID: existing.ID}); err != nil {
				writeError(w, 500, "failed to remove link")
				return
			}
			changed = true
		}
	}
	if changed {
		for _, record := range []db.Record{source, target} {
			if !record.ID.Valid || record.DeletedAt.Valid {
				continue
			}
			updated, err := q.TouchCollectionRecord(r.Context(), db.TouchCollectionRecordParams{WorkspaceID: collection.WorkspaceID, CollectionID: record.CollectionID, ID: record.ID})
			if err != nil {
				writeError(w, 500, "failed to update record")
				return
			}
			if record.ID == source.ID {
				source = updated
			} else {
				target = updated
			}
		}
	}
	if err = tx.Commit(r.Context()); err != nil {
		writeError(w, 500, "failed to commit link")
		return
	}
	if changed && target.ID.Valid && !target.DeletedAt.Valid {
		actorType, actorID := h.resolveActor(r, requestUserID(r), uuidToString(collection.WorkspaceID))
		h.publish("record:updated", uuidToString(collection.WorkspaceID), actorType, actorID, map[string]any{"collection_id": uuidToString(target.CollectionID), "record": collectionRecordResponse(target)})
	}
	status := 200
	if add && changed {
		status = 201
	}
	h.respondCollectionRecord(w, r, source, status)
}
