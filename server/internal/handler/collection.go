package handler

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/fields"
	"github.com/multica-ai/multica/server/internal/logger"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func collectionRecordResponse(record db.Record) map[string]any {
	var parent any
	if record.ParentID.Valid {
		parent = uuidToString(record.ParentID)
	}
	return map[string]any{"id": uuidToString(record.ID), "workspace_id": uuidToString(record.WorkspaceID), "collection_id": uuidToString(record.CollectionID), "parent_id": parent, "title": record.Title, "fields": json.RawMessage(record.Fields), "reminders": json.RawMessage(record.Reminders), "revision": record.Revision, "position": record.Position, "created_at": timestampToString(record.CreatedAt), "updated_at": timestampToString(record.UpdatedAt)}
}
func collectionFieldResponse(field db.CollectionField) map[string]any {
	return map[string]any{"id": uuidToString(field.ID), "workspace_id": uuidToString(field.WorkspaceID), "collection_id": uuidToString(field.CollectionID), "name": field.Name, "type": field.Type, "config": json.RawMessage(field.Config), "position": field.Position}
}
func decodeCollectionBody(w http.ResponseWriter, r *http.Request, target any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		writeError(w, 400, "invalid collection request: "+err.Error())
		return false
	}
	if decoder.Decode(new(any)) != io.EOF {
		writeError(w, 400, "request must contain one JSON object")
		return false
	}
	return true
}
func (h *Handler) loadCollection(w http.ResponseWriter, r *http.Request) (db.Collection, bool) {
	ws, ok := parseUUIDOrBadRequest(w, h.resolveWorkspaceID(r), "workspace_id")
	if !ok {
		return db.Collection{}, false
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "collectionID"), "collection_id")
	if !ok {
		return db.Collection{}, false
	}
	collection, err := h.Queries.GetCollection(r.Context(), db.GetCollectionParams{WorkspaceID: ws, ID: id})
	if err != nil {
		writeError(w, 404, "collection not found")
		return db.Collection{}, false
	}
	return collection, h.checkCollectionAccess(w, r, collection)
}
func (h *Handler) ListCollections(w http.ResponseWriter, r *http.Request) {
	ws, ok := parseUUIDOrBadRequest(w, h.resolveWorkspaceID(r), "workspace_id")
	if !ok {
		return
	}
	collections, err := h.Queries.ListCollections(r.Context(), db.ListCollectionsParams{WorkspaceID: ws, UserID: parseUUID(requestUserID(r)), Archived: r.URL.Query().Get("archived") == "true"})
	if err != nil {
		writeError(w, 500, "failed to list collections")
		return
	}
	writeJSON(w, 200, collections)
}
func (h *Handler) CreateCollection(w http.ResponseWriter, r *http.Request) {
	user, ok := requireUserID(w, r)
	if !ok {
		return
	}
	ws, ok := parseUUIDOrBadRequest(w, h.resolveWorkspaceID(r), "workspace_id")
	if !ok {
		return
	}
	var req struct {
		Name        string  `json:"name"`
		Icon        string  `json:"icon"`
		Description string  `json:"description"`
		ProjectID   *string `json:"project_id"`
	}
	if !decodeCollectionBody(w, r, &req) {
		return
	}
	name := strings.TrimSpace(req.Name)
	if len([]rune(name)) < 1 || len([]rune(name)) > 80 {
		writeError(w, 400, "name must be 1 to 80 characters")
		return
	}
	if !validateCollectionMetadata(w, req.Icon, req.Description) {
		return
	}
	var project pgtype.UUID
	if req.ProjectID != nil {
		project, ok = parseUUIDOrBadRequest(w, *req.ProjectID, "project_id")
		if !ok {
			return
		}
		if _, err := h.Queries.GetProjectInWorkspace(r.Context(), db.GetProjectInWorkspaceParams{ID: project, WorkspaceID: ws}); err != nil {
			writeError(w, 400, "project not found")
			return
		}
	}
	// created_by is always a person. A run's task token authenticates as its
	// runtime's owner, so a table an agent creates is that person's to manage.
	// When a run created it on someone's behalf, that person owns it and the
	// runtime owner keeps edit access (task_resource_access.go).
	ownerID, runtimeEditorID := h.createdResourceOwners(r, ws, user)
	collection, err := h.Queries.CreateCollection(r.Context(), db.CreateCollectionParams{WorkspaceID: ws, ProjectID: project, Name: name, CreatedBy: ownerID, Icon: req.Icon, Description: req.Description})
	if err != nil {
		writeError(w, 500, "failed to create collection")
		return
	}
	if runtimeEditorID.Valid {
		if err := h.Queries.AddCollectionCollaborator(r.Context(), db.AddCollectionCollaboratorParams{CollectionID: collection.ID, WorkspaceID: ws, UserID: runtimeEditorID, Role: "edit"}); err != nil {
			slog.Warn("grant runtime owner edit access on created table failed", "error", err, "collection_id", uuidToString(collection.ID))
		}
	}
	// A table created from the CLI or by a run has no client mutation to refresh
	// the list, so open clients learn about it here.
	actorType, actorID := h.resolveActor(r, user, uuidToString(ws))
	h.publish("collection:updated", uuidToString(ws), actorType, actorID, map[string]any{"collection_id": uuidToString(collection.ID)})
	writeJSON(w, 201, collection)
}
func (h *Handler) GetCollection(w http.ResponseWriter, r *http.Request) {
	collection, ok := h.loadCollection(w, r)
	if !ok {
		return
	}
	fields, err := h.Queries.ListCollectionFields(r.Context(), db.ListCollectionFieldsParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID})
	if err != nil {
		writeError(w, 500, "failed to list fields")
		return
	}
	formulas := newCollectionFormulaCatalog(h, r.Context(), h.Queries, collection, fields, requestUserID(r), requestTaskID(r))
	result := make([]map[string]any, 0, len(fields))
	for _, field := range fields {
		if field.Type == "formula" {
			field.Config = formulas.display(field.Config, uuidToString(collection.ID))
		}
		result = append(result, collectionFieldResponse(field))
	}
	access, err := h.collectionAccessResponse(r, collection)
	if err != nil {
		writeError(w, 500, "failed to read collection sharing")
		return
	}
	writeJSON(w, 200, map[string]any{"collection": collection, "access": access, "fields": result, "capabilities": map[string]any{"layouts": []string{"table", "calendar", "gallery"}, "side_effects": false, "max_page_size": 100}})
}
func (h *Handler) CreateCollectionField(w http.ResponseWriter, r *http.Request) {
	collection, ok := h.loadCollection(w, r)
	if !ok {
		return
	}
	// A table's catalog is managed independently of task-property
	// administration, which stays closed to agents.
	actorType, actorID, ok := h.requireCollectionManager(w, r, collection)
	if !ok {
		return
	}
	var req struct {
		Name            string                `json:"name"`
		Type            string                `json:"type"`
		Config          *PropertyConfig       `json:"config"`
		ReverseRelation *reverseRelationInput `json:"reverse_relation"`
	}
	if !decodeCollectionBody(w, r, &req) {
		return
	}
	name, err := validateLabelName(req.Name)
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if err = validateCollectionFieldType(req.Type); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if req.ReverseRelation != nil {
		h.createReciprocalCollectionFields(w, r, collection, name, req.Type, req.Config, *req.ReverseRelation, actorType, actorID)
		return
	}
	var config []byte
	if req.Type == fields.TypeRelation {
		config, err = h.relationFieldConfig(r.Context(), collection, req.Config, requestUserID(r), requestTaskID(r))
	} else if req.Type != fields.TypeFormula {
		config, err = fields.ValidateConfig(req.Type, req.Config, 0, 50, validateLabelName, normalizeColor)
	}
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, 500, "failed to begin field change")
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	if req.Type == fields.TypeFormula {
		if err = q.LockCollectionFormulaGraph(r.Context(), collection.WorkspaceID); err != nil {
			writeError(w, 500, "failed to lock formula dependencies")
			return
		}
	}

	if _, err = q.LockCollection(r.Context(), db.LockCollectionParams{WorkspaceID: collection.WorkspaceID, ID: collection.ID}); err != nil {
		writeError(w, 404, "collection not found")
		return
	}
	catalog, err := q.ListCollectionFields(r.Context(), db.ListCollectionFieldsParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID})
	if err != nil {
		writeError(w, 500, "failed to read fields")
		return
	}
	if len(catalog) >= 50 {
		writeError(w, 400, "a collection may have at most 50 fields")
		return
	}
	if req.Type == fields.TypeFormula {
		config, err = newCollectionFormulaCatalog(h, r.Context(), q, collection, catalog, requestUserID(r), requestTaskID(r)).validate(uuidToString(collection.ID), "new", req.Config)
		if err != nil {
			writeError(w, 400, err.Error())
			return
		}
	}
	field, err := q.CreateCollectionField(r.Context(), db.CreateCollectionFieldParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, Name: name, Type: req.Type, Config: config, Position: float64(len(catalog))})
	if err != nil {
		writeError(w, 409, "field name already exists or field is invalid")
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		writeError(w, 500, "failed to commit field")
		return
	}
	h.publish("collection:updated", uuidToString(collection.WorkspaceID), actorType, actorID, map[string]any{"collection_id": uuidToString(collection.ID)})
	writeJSON(w, 201, collectionFieldResponse(field))
}
func (h *Handler) CreateCollectionRecord(w http.ResponseWriter, r *http.Request) {
	collection, ok := h.loadCollection(w, r)
	if !ok {
		return
	}
	var req struct {
		Title    string                     `json:"title"`
		Fields   map[string]json.RawMessage `json:"fields"`
		ParentID *string                    `json:"parent_id"`
	}
	if !decodeCollectionBody(w, r, &req) {
		return
	}
	if len([]rune(req.Title)) > 2048 {
		writeError(w, 400, "title is too long")
		return
	}
	initial, ok := h.initialRecordFields(w, r, collection, req.Fields)
	if !ok {
		return
	}
	var parent pgtype.UUID
	if req.ParentID != nil {
		parent, ok = parseUUIDOrBadRequest(w, *req.ParentID, "parent_id")
		if !ok {
			return
		}
	}
	// Parent links are assigned only at creation. A new row cannot be its own
	// ancestor, and no update endpoint rewires the tree.
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, 500, "failed to create record")
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	if _, err = q.LockCollection(r.Context(), db.LockCollectionParams{WorkspaceID: collection.WorkspaceID, ID: collection.ID}); err != nil {
		writeError(w, 404, "collection not found")
		return
	}
	if parent.Valid {
		var exists bool
		err = tx.QueryRow(r.Context(), "SELECT EXISTS(SELECT 1 FROM record WHERE workspace_id=$1 AND collection_id=$2 AND id=$3 AND deleted_at IS NULL)", collection.WorkspaceID, collection.ID, parent).Scan(&exists)
		if err != nil || !exists {
			writeError(w, 400, "parent must be a live record in this collection")
			return
		}
	}
	record, err := q.CreateCollectionRecord(r.Context(), db.CreateCollectionRecordParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, Title: req.Title, Fields: initial, ParentID: parent})
	if err != nil {
		writeError(w, 500, "failed to create record")
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		writeError(w, 500, "failed to commit record")
		return
	}
	h.respondCollectionRecord(w, r, record, 201)
}
func (h *Handler) UpdateCollectionRecord(w http.ResponseWriter, r *http.Request) {
	collection, ok := h.loadCollection(w, r)
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "recordID"), "record_id")
	if !ok {
		return
	}
	var req struct {
		Title string `json:"title"`
		Base  string `json:"title_base"`
	}
	if !decodeCollectionBody(w, r, &req) {
		return
	}
	if len([]rune(req.Title)) > 2048 {
		writeError(w, 400, "title is too long")
		return
	}
	record, err := h.Queries.UpdateCollectionRecordTitle(r.Context(), db.UpdateCollectionRecordTitleParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: id, Title: req.Title, TitleBase: req.Base})
	if err != nil {
		writeError(w, 409, "record changed; reload and retry")
		return
	}
	h.respondCollectionRecord(w, r, record, 200)
}
func (h *Handler) SetCollectionRecordField(w http.ResponseWriter, r *http.Request) {
	collection, ok := h.loadCollection(w, r)
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "recordID"), "record_id")
	if !ok {
		return
	}
	fieldID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "fieldID"), "field_id")
	if !ok {
		return
	}
	definition, err := h.Queries.GetCollectionField(r.Context(), db.GetCollectionFieldParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: fieldID})
	if err != nil {
		writeError(w, 404, "field not found")
		return
	}
	// Clearing takes the same path as setting, so relations are turned away
	// before either: their cells are edges, not entries in the value bag.
	if definition.Type == fields.TypeFormula {
		writeError(w, 400, "formula fields are read-only")
		return
	}
	if definition.Type == fields.TypeRelation {
		writeError(w, 400, "a relation field is edited through record links, not as a value")
		return
	}
	var req struct {
		Value               json.RawMessage `json:"value"`
		ExpectedValue       json.RawMessage `json:"expected_value"`
		Reminder            json.RawMessage `json:"reminder"`
		ExpectedReminderKey string          `json:"expected_reminder_key"`
	}
	if !decodeCollectionBody(w, r, &req) {
		return
	}
	unset := string(req.Value) == "null"
	value := []byte("null")
	if !unset {
		value, err = fields.ValidateValue(fields.Definition{Type: definition.Type, Config: definition.Config}, req.Value)
		if err != nil {
			writeError(w, 400, err.Error())
			return
		}
	}
	if propertyTypeIsActor(definition.Type) && !unset {
		refs, err := actorRefsInValue(definition.Type, value)
		if err != nil {
			writeError(w, 400, err.Error())
			return
		}
		if status, msg := h.resolveActorRefs(r, uuidToString(collection.WorkspaceID), refs); status != 0 {
			writeError(w, status, msg)
			return
		}
	}
	reminder := []byte("null")
	updateReminder := len(req.Reminder) > 0
	if updateReminder {
		if definition.Type != "date" {
			writeError(w, 400, "only date cells accept reminders")
			return
		}
		var rule *fields.DateReminder
		if err = json.Unmarshal(req.Reminder, &rule); err != nil {
			writeError(w, 400, "invalid reminder")
			return
		}
		if err = fields.ValidateDateReminder("date", rule); err != nil {
			writeError(w, 400, err.Error())
			return
		}
		if rule != nil && unset {
			writeError(w, 400, "choose a date before enabling its reminder")
			return
		}
		current, e := h.Queries.GetCollectionRecord(r.Context(), db.GetCollectionRecordParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: id})
		if e != nil {
			writeError(w, 404, "record not found")
			return
		}
		var previous map[string]*fields.DateReminder
		_ = json.Unmarshal(current.Reminders, &previous)
		rule = canonicalCellReminder(rule, previous[uuidToString(fieldID)])
		reminder, _ = json.Marshal(rule)
	}
	compare := len(req.ExpectedValue) > 0
	if !compare {
		req.ExpectedValue = json.RawMessage("null")
	}
	record, err := h.Queries.SetCollectionRecordField(r.Context(), db.SetCollectionRecordFieldParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: id, FieldID: uuidToString(fieldID), Value: value, Unset: unset, CompareValue: compare, ExpectedValue: req.ExpectedValue, UpdateReminder: updateReminder, Reminder: reminder, ExpectedReminderKey: req.ExpectedReminderKey})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, 409, "field changed; reload and retry")
		} else {
			writeError(w, 400, "field value exceeds record limits")
		}
		return
	}
	h.respondCollectionRecord(w, r, record, 200)
}
func (h *Handler) respondCollectionRecord(w http.ResponseWriter, r *http.Request, record db.Record, status int) {
	response := collectionRecordResponse(record)
	if children, err := h.Queries.CountCollectionRecordChildren(r.Context(), db.CountCollectionRecordChildrenParams{WorkspaceID: record.WorkspaceID, CollectionID: record.CollectionID, ParentID: record.ID}); err == nil {
		response["child_count"] = children
	}
	if _, err := h.attachFormulaValues(r.Context(), h.Queries, requestUserID(r), requestTaskID(r), record.WorkspaceID, record.CollectionID, []map[string]any{response}); err != nil {
		slog.Warn("read formula values failed", "error", err)
	}
	// The write has already happened, so a failed link read must not turn it
	// into an error. The payload goes out without "links" and the client's next
	// read brings them back.
	if err := h.attachRecordLinks(r.Context(), h.Queries, requestUserID(r), record.WorkspaceID, []pgtype.UUID{record.ID}, []map[string]any{response}); err != nil {
		slog.Warn("read record links failed", append(logger.RequestAttrs(r), "error", err, "record_id", uuidToString(record.ID))...)
	}
	user, _ := requireUserID(w, r)
	actorType, actorID := h.resolveActor(r, user, uuidToString(record.WorkspaceID))
	// Keep the record payload contract, but omit per-reader hydrated links.
	h.publish("record:updated", uuidToString(record.WorkspaceID), actorType, actorID, map[string]any{"collection_id": uuidToString(record.CollectionID), "record": collectionRecordResponse(record)})
	writeJSON(w, status, response)
}

func (h *Handler) ListCollectionRecords(w http.ResponseWriter, r *http.Request) {
	collection, ok := h.loadCollection(w, r)
	if !ok {
		return
	}
	args := []any{collection.WorkspaceID, collection.ID}
	add := func(value any) string { args = append(args, value); return fmt.Sprintf("$%d", len(args)) }
	where := []string{"r.workspace_id=$1", "r.collection_id=$2", "r.deleted_at IS NULL"}
	if raw := r.URL.Query().Get("parent_id"); raw != "" {
		if raw == "root" {
			where = append(where, "r.parent_id IS NULL")
		} else {
			parent, ok := parseUUIDOrBadRequest(w, raw, "parent_id")
			if !ok {
				return
			}
			where = append(where, "r.parent_id="+add(parent))
		}
	}
	if raw := r.URL.Query().Get("record_id"); raw != "" {
		recordID, ok := parseUUIDOrBadRequest(w, raw, "record_id")
		if !ok {
			return
		}
		where = append(where, "r.id = "+add(recordID))
	}
	if search := r.URL.Query().Get("search"); search != "" {
		where = append(where, "r.title ILIKE "+add("%"+escapeLikePattern(search)+"%"))
	}
	var formulaFilters []collectionFormulaFilter
	if raw := r.URL.Query().Get("properties"); raw != "" {
		predicate, computed, ok := h.collectionFilterPredicate(w, r, collection, raw, add)
		if !ok {
			return
		}
		if predicate != "" {
			where = append(where, predicate)
		}
		formulaFilters = computed
	}
	if raw := r.URL.Query().Get("date_field"); raw != "" {
		fieldID, ok := parseUUIDOrBadRequest(w, raw, "date_field")
		if !ok {
			return
		}
		def, err := h.Queries.GetCollectionField(r.Context(), db.GetCollectionFieldParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: fieldID})
		if err != nil || def.Type != "date" {
			writeError(w, 400, "calendar field must be a date")
			return
		}
		start, end := r.URL.Query().Get("date_start"), r.URL.Query().Get("date_end")
		if _, err = fields.ValidateValue(fields.Definition{Type: "date"}, json.RawMessage(strconv.Quote(start))); err != nil {
			writeError(w, 400, "invalid date_start")
			return
		}
		if _, err = fields.ValidateValue(fields.Definition{Type: "date"}, json.RawMessage(strconv.Quote(end))); err != nil || start > end {
			writeError(w, 400, "invalid date_end")
			return
		}
		column := "r.fields->>" + add(uuidToString(fieldID))
		where = append(where, column+">="+add(start)+" AND "+column+"<="+add(end))
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, 500, "failed to read records")
		return
	}
	defer tx.Rollback(r.Context())
	if _, err = tx.Exec(r.Context(), "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"); err != nil {
		writeError(w, 500, "failed to read snapshot")
		return
	}
	if len(formulaFilters) > 0 {
		predicate, ok := h.collectionFormulaFilterPredicate(w, r, tx, collection, where, &args, formulaFilters)
		if !ok {
			return
		}
		where = append(where, predicate)
	}
	groupExpr, groupValues, ok := h.collectionGroupExpression(w, r, tx, collection, where, &args)
	if !ok {
		return
	}
	byOption := r.URL.Query().Get("group_mode") == "options"
	if r.URL.Query().Get("group_by") != "" && !byOption {
		where = append(where, "("+groupExpr+") IS NOT NULL")
	}
	groupSQL := "SELECT " + groupExpr + ",count(*) FROM record r WHERE " + strings.Join(where, " AND ") + " GROUP BY 1 ORDER BY 1"
	if byOption {
		groupSQL = "SELECT membership.key,count(*) FROM record r CROSS JOIN LATERAL unnest(" + groupExpr + ") AS membership(key) WHERE " + strings.Join(where, " AND ") + " GROUP BY 1 ORDER BY 1"
	}
	groupRows, err := tx.Query(r.Context(), groupSQL, args...)
	if err != nil {
		writeError(w, 500, "failed to count groups")
		return
	}
	groups := []map[string]any{}
	var total int64
	for groupRows.Next() {
		var key string
		var count int64
		if groupRows.Scan(&key, &count) != nil {
			groupRows.Close()
			writeError(w, 500, "failed to read groups")
			return
		}
		item := map[string]any{"key": key, "count": count}
		if value, exists := groupValues[key]; exists {
			item["value"] = value
		}
		groups = append(groups, item)
		if !byOption {
			total += count
		}
	}
	err = groupRows.Err()
	groupRows.Close()
	if err != nil {
		writeError(w, 500, "failed to count records")
		return
	}
	if byOption {
		if err = tx.QueryRow(r.Context(), "SELECT count(*) FROM record r WHERE "+strings.Join(where, " AND "), args...).Scan(&total); err != nil {
			writeError(w, 500, "failed to count records")
			return
		}
	}
	if r.URL.Query().Has("group_key") {
		key := add(r.URL.Query().Get("group_key"))
		if byOption {
			where = append(where, key+"=ANY("+groupExpr+")")
		} else {
			where = append(where, groupExpr+"="+key)
		}
	}
	sums := map[string]string{}
	if r.URL.Query().Get("aggregate") == "true" {
		catalog, e := h.Queries.WithTx(tx).ListCollectionFields(r.Context(), db.ListCollectionFieldsParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID})
		if e != nil {
			writeError(w, 500, "failed to read sum fields")
			return
		}
		for _, field := range catalog {
			if field.Type == "number" {
				sums[uuidToString(field.ID)] = "0"
			}
		}
		// JSON numbers are summed as PostgreSQL numeric, without display rounding.
		rows, e := tx.Query(r.Context(), `SELECT f.id::text, COALESCE(sum(CASE WHEN jsonb_typeof(r.fields->f.id::text)='number' THEN (r.fields->>f.id::text)::numeric END),0)::text
		FROM record r JOIN collection_field f ON f.workspace_id=r.workspace_id AND f.collection_id=r.collection_id AND f.type='number' AND f.archived_at IS NULL
		WHERE `+strings.Join(where, " AND ")+` GROUP BY f.id`, args...)
		if e != nil {
			writeError(w, 500, "failed to sum records")
			return
		}
		for rows.Next() {
			var id, value string
			if e = rows.Scan(&id, &value); e != nil {
				break
			}
			sums[id] = value
		}
		if e == nil {
			e = rows.Err()
		}
		rows.Close()
		if e != nil {
			writeError(w, 500, "failed to read sums")
			return
		}
		if e = h.collectionFormulaSums(r.Context(), tx, collection, catalog, requestUserID(r), requestTaskID(r), where, args, sums); e != nil {
			if errors.Is(e, errFormulaSumLimit) {
				writeError(w, 422, e.Error())
			} else {
				writeError(w, 500, "failed to evaluate formula totals")
			}
			return
		}
	}
	// Sort parameters join the argument list only after the group count,
	// which must not see placeholders it does not use.
	orderBy := "r.created_at DESC,r.id DESC"
	sorted := false
	if sortBy := r.URL.Query().Get("sort_by"); sortBy != "" {
		direction := "ASC"
		switch r.URL.Query().Get("sort_dir") {
		case "", "asc":
		case "desc":
			direction = "DESC"
		default:
			writeError(w, 400, "sort_dir must be asc or desc")
			return
		}
		expr, ok := h.collectionSortExpression(w, r, collection, sortBy, add)
		if !ok {
			return
		}
		orderBy = expr + " " + direction + " NULLS LAST,r.created_at DESC,r.id DESC"
		sorted = true
	}
	limit := 50
	if raw := r.URL.Query().Get("limit"); raw != "" {
		parsed, e := strconv.Atoi(raw)
		if e != nil || parsed < 1 || parsed > 100 {
			writeError(w, 400, "limit must be 1 to 100")
			return
		}
		limit = parsed
	}
	fingerprintQuery := r.URL.Query()
	fingerprintQuery.Del("cursor")
	fingerprintQuery.Del("limit")
	fingerprint := fmt.Sprintf("%x", sha256.Sum256([]byte(uuidToString(collection.WorkspaceID)+":"+uuidToString(collection.ID)+":"+fingerprintQuery.Encode())))
	type recordCursor struct {
		Fingerprint string `json:"fingerprint"`
		CreatedAt   string `json:"created_at,omitempty"`
		ID          string `json:"id,omitempty"`
		// Offset pages a sorted query. Sorting by an arbitrary field value has
		// no stable keyset, so these cursors are positional.
		Offset int `json:"offset,omitempty"`
	}
	offset := 0
	if encoded := r.URL.Query().Get("cursor"); encoded != "" {
		bytes, err := base64.RawURLEncoding.DecodeString(encoded)
		var cursor recordCursor
		if err != nil || json.Unmarshal(bytes, &cursor) != nil || cursor.Fingerprint != fingerprint {
			writeError(w, 400, "cursor does not match this query")
			return
		}
		if sorted {
			if cursor.Offset < 1 {
				writeError(w, 400, "invalid cursor offset")
				return
			}
			offset = cursor.Offset
		}
		at, err := time.Parse(time.RFC3339Nano, cursor.CreatedAt)
		if sorted {
			err = nil
		}
		if err != nil {
			writeError(w, 400, "invalid cursor date")
			return
		}
		if !sorted {
			recordID, ok := parseUUIDOrBadRequest(w, cursor.ID, "cursor.id")
			if !ok {
				return
			}
			where = append(where, "(r.created_at,r.id)<("+add(at)+","+add(recordID)+")")
		}
	}
	rows, err := tx.Query(r.Context(), "SELECT r.id,r.workspace_id,r.collection_id,r.title,r.fields,r.reminders,r.revision,r.position,r.created_at,r.updated_at,r.parent_id,(SELECT count(*) FROM record child WHERE child.workspace_id=r.workspace_id AND child.collection_id=r.collection_id AND child.parent_id=r.id AND child.deleted_at IS NULL) FROM record r WHERE "+strings.Join(where, " AND ")+" ORDER BY "+orderBy+" LIMIT "+add(limit+1)+" OFFSET "+add(offset), args...)
	if err != nil {
		writeError(w, 500, "failed to list records")
		return
	}
	defer rows.Close()
	records := []map[string]any{}
	recordIDs := []pgtype.UUID{}
	cursors := []recordCursor{}
	for rows.Next() {
		var record db.Record
		var children int64
		if err = rows.Scan(&record.ID, &record.WorkspaceID, &record.CollectionID, &record.Title, &record.Fields, &record.Reminders, &record.Revision, &record.Position, &record.CreatedAt, &record.UpdatedAt, &record.ParentID, &children); err != nil {
			writeError(w, 500, "failed to decode record")
			return
		}
		response := collectionRecordResponse(record)
		response["child_count"] = children
		records = append(records, response)
		recordIDs = append(recordIDs, record.ID)
		cursors = append(cursors, recordCursor{Fingerprint: fingerprint, CreatedAt: record.CreatedAt.Time.Format(time.RFC3339Nano), ID: uuidToString(record.ID)})
	}
	if rows.Err() != nil {
		writeError(w, 500, "failed to read records")
		return
	}
	more := len(records) > limit
	if more {
		records = records[:limit]
		recordIDs = recordIDs[:limit]
	}
	// Relation cells read from the same snapshot as the rows they belong to.
	if err = h.attachRecordLinks(r.Context(), h.Queries.WithTx(tx), requestUserID(r), collection.WorkspaceID, recordIDs, records); err != nil {
		writeError(w, 500, "failed to read record links")
		return
	}
	var next *string
	if more {
		cursor := cursors[limit-1]
		if sorted {
			cursor = recordCursor{Fingerprint: fingerprint, Offset: offset + limit}
		}
		raw, _ := json.Marshal(cursor)
		encoded := base64.RawURLEncoding.EncodeToString(raw)
		next = &encoded
	}
	if _, err := h.attachFormulaValues(r.Context(), h.Queries.WithTx(tx), requestUserID(r), requestTaskID(r), collection.WorkspaceID, collection.ID, records); err != nil {
		writeError(w, 500, "failed to evaluate formulas")
		return
	}
	writeJSON(w, 200, map[string]any{"records": records, "total": total, "groups": groups, "next_cursor": next, "sums": sums})
}

// collectionSortExpression orders by title, creation time, or one field.
// Select options sort in their catalog order; numbers and checkboxes by value;
// every other type by its stored text.
func (h *Handler) collectionSortExpression(w http.ResponseWriter, r *http.Request, collection db.Collection, sortBy string, add func(any) string) (string, bool) {
	switch sortBy {
	case "title":
		return "lower(r.title)", true
	case "created_at":
		return "r.created_at", true
	case "position":
		return "r.position", true
	}
	id, ok := parseUUIDOrBadRequest(w, sortBy, "sort_by")
	if !ok {
		return "", false
	}
	def, err := h.Queries.GetCollectionField(r.Context(), db.GetCollectionFieldParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: id})
	if err != nil {
		writeError(w, 400, "sort_by must name a field")
		return "", false
	}
	if def.Type == fields.TypeFormula {
		writeError(w, 400, "formula fields do not support sorting yet")
		return "", false
	}
	key := add(uuidToString(id))
	switch def.Type {
	case fields.TypeRelation:
		return "(SELECT min(lower(COALESCE(i.title,t.title))) " + collectionLiveLinkJoin + " AND (l.to_type='issue' OR collection_can_read(tc.id," + add(parseUUID(requestUserID(r))) + "::uuid))" + " AND l.from_field_id=" + key + "::uuid)", true
	case "number":
		return "CASE WHEN jsonb_typeof(r.fields->" + key + ")='number' THEN (r.fields->>" + key + ")::numeric END", true
	case "checkbox":
		return "CASE WHEN jsonb_typeof(r.fields->" + key + ")='boolean' THEN (r.fields->>" + key + ")::boolean END", true
	case "select":
		ids := []string{}
		for _, option := range parsePropertyConfig(def.Config).Options {
			ids = append(ids, option.ID)
		}
		return "array_position(" + add(ids) + "::text[],r.fields->>" + key + ")", true
	case "multi_select", "multi_actor":
		return "(r.fields->" + key + ")->>0", true
	}
	return "r.fields->>" + key, true
}
