package handler

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/fields"
	"github.com/multica-ai/multica/server/internal/formula"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type collectionFormulaFilter struct {
	fieldID      string
	alternatives []formula.Filter
}

func (h *Handler) collectionFilterPredicate(w http.ResponseWriter, r *http.Request, c db.Collection, raw string, add func(any) string) (string, []collectionFormulaFilter, bool) {
	if len(raw) > 32768 {
		writeError(w, 400, "properties filter is too large")
		return "", nil, false
	}
	var input map[string][]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &input); err != nil || len(input) > 50 {
		writeError(w, 400, "invalid properties filter")
		return "", nil, false
	}
	keys := make([]string, 0, len(input))
	for key := range input {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	predicates := []string{}
	computed := []collectionFormulaFilter{}
	for _, key := range keys {
		values := input[key]
		id, ok := parseUUIDOrBadRequest(w, key, "field_id")
		if !ok {
			return "", nil, false
		}
		def, err := h.Queries.GetCollectionField(r.Context(), db.GetCollectionFieldParams{WorkspaceID: c.WorkspaceID, CollectionID: c.ID, ID: id})
		if err != nil {
			writeError(w, 400, "filter field not found")
			return "", nil, false
		}
		if len(values) < 1 || len(values) > 50 {
			writeError(w, 400, "filter needs 1 to 50 values")
			return "", nil, false
		}
		if def.Type == fields.TypeFormula {
			filter := collectionFormulaFilter{fieldID: key}
			for _, value := range values {
				condition, err := formula.CompileFilter(value)
				if err != nil {
					writeError(w, 400, err.Error())
					return "", nil, false
				}
				filter.alternatives = append(filter.alternatives, condition)
			}
			computed = append(computed, filter)
			continue
		}
		alternatives := []string{}
		for _, value := range values {
			var predicate string
			if def.Type == fields.TypeRelation {
				predicate, ok = h.collectionRelationPredicate(w, r, def, value, add)
			} else {
				predicate, ok = collectionValuePredicate(w, key, value, add)
			}
			if !ok {
				return "", nil, false
			}
			alternatives = append(alternatives, predicate)
		}
		predicates = append(predicates, "("+strings.Join(alternatives, " OR ")+")")
	}
	return strings.Join(predicates, " AND "), computed, true
}

func (h *Handler) collectionRelationPredicate(w http.ResponseWriter, r *http.Request, field db.CollectionField, raw json.RawMessage, add func(any) string) (string, bool) {
	var value any
	if json.Unmarshal(raw, &value) != nil {
		writeError(w, 400, "invalid relation filter")
		return "", false
	}
	op := "exact"
	if object, ok := value.(map[string]any); ok {
		op, _ = object["op"].(string)
		value = object["value"]
		if op != "exact" && op != "neq" && op != "is_empty" && op != "not_empty" {
			writeError(w, 400, "unsupported relation filter operator")
			return "", false
		}
		if op == "exact" || op == "neq" {
			if _, exists := object["value"]; !exists {
				writeError(w, 400, "relation filter requires a target")
				return "", false
			}
		}
	}
	relation, valid := fields.ParseRelationConfig(field.Config)
	if !valid || relation.ToType != fields.RelationToRecord && relation.ToType != fields.RelationToIssue {
		writeError(w, 400, "relation target is unavailable")
		return "", false
	}
	predicate := "EXISTS (SELECT 1 " + collectionLiveLinkJoin + " AND l.from_field_id=" + add(field.ID) + "::uuid AND l.to_type=" + add(relation.ToType)
	if relation.ToType == fields.RelationToRecord {
		target := pgtype.UUID{}
		if target.Scan(relation.CollectionID) != nil {
			writeError(w, 400, "relation target is unavailable")
			return "", false
		}
		predicate += " AND t.collection_id=" + add(target) + "::uuid AND collection_can_read(tc.id," + add(parseUUID(requestUserID(r))) + "::uuid)"
		if _, originator, ok := h.taskOriginator(r.Context(), h.Queries, requestTaskID(r)); ok {
			predicate += " AND collection_can_read(tc.id," + add(parseUUID(originator)) + "::uuid)"
		}
	}
	empty := value == nil || value == "" || value == "__none__"
	negate := op == "is_empty" || op == "exact" && empty || op == "neq" && !empty
	if op != "is_empty" && op != "not_empty" && !empty {
		target, ok := value.(string)
		if !ok {
			writeError(w, 400, "relation filters accept target IDs or empty values")
			return "", false
		}
		id, ok := parseUUIDOrBadRequest(w, target, "relation_target_id")
		if !ok {
			return "", false
		}
		predicate += " AND l.to_id=" + add(id) + "::uuid"
	}
	predicate += ")"
	if negate {
		predicate = "NOT " + predicate
	}
	return predicate, true
}

// Computed filters scan bounded batches in the same repeatable-read snapshot.
// Only matching IDs enter SQL counts, grouping and pagination. Results and
// dependencies remain per-reader projections and are never written to records.
func (h *Handler) collectionFormulaFilterPredicate(w http.ResponseWriter, r *http.Request, tx pgx.Tx, c db.Collection, where []string, args *[]any, filters []collectionFormulaFilter) (string, bool) {
	q := h.Queries.WithTx(tx)
	for _, filter := range filters {
		field, err := q.GetCollectionField(r.Context(), db.GetCollectionFieldParams{WorkspaceID: c.WorkspaceID, CollectionID: c.ID, ID: parseUUID(filter.fieldID)})
		if err != nil || field.Type != fields.TypeFormula {
			writeError(w, 400, "formula filter field is no longer available")
			return "", false
		}
	}
	matched := []pgtype.UUID{}
	after := pgtype.UUID{}
	for {
		batchArgs := append([]any(nil), (*args)...)
		condition := strings.Join(where, " AND ")
		if after.Valid {
			batchArgs = append(batchArgs, after)
			condition += fmt.Sprintf(" AND r.id>$%d::uuid", len(batchArgs))
		}
		rows, err := tx.Query(r.Context(), "SELECT r.id,r.title,r.fields FROM record r WHERE "+condition+" ORDER BY r.id LIMIT 100", batchArgs...)
		if err != nil {
			writeError(w, 500, "failed to read formula filter candidates")
			return "", false
		}
		records := []map[string]any{}
		ids := []pgtype.UUID{}
		for rows.Next() {
			var id pgtype.UUID
			var title string
			var raw []byte
			if err = rows.Scan(&id, &title, &raw); err != nil {
				break
			}
			ids = append(ids, id)
			records = append(records, map[string]any{"id": uuidToString(id), "title": title, "fields": json.RawMessage(raw)})
		}
		rowErr := rows.Err()
		rows.Close()
		if err != nil || rowErr != nil {
			writeError(w, 500, "failed to read formula filter candidates")
			return "", false
		}
		if len(records) == 0 {
			break
		}
		limited, err := h.attachFormulaValues(r.Context(), q, requestUserID(r), requestTaskID(r), c.WorkspaceID, c.ID, records)
		if err != nil {
			writeError(w, 500, "failed to evaluate formula filters")
			return "", false
		}
		if limited {
			writeError(w, 422, "formula filtering exceeds calculation limits; simplify the formula or narrow the search or other filters")
			return "", false
		}
		for index, record := range records {
			values := record["fields"].(map[string]any)
			errors := record["formula_errors"].(map[string]string)
			keep := true
			for _, filter := range filters {
				if errors[filter.fieldID] != "" {
					keep = false
					break
				}
				anyMatch := false
				for _, alternative := range filter.alternatives {
					if alternative.Match(values[filter.fieldID]) {
						anyMatch = true
						break
					}
				}
				if !anyMatch {
					keep = false
					break
				}
			}
			if keep {
				matched = append(matched, ids[index])
			}
		}
		if len(records) < 100 {
			break
		}
		after = ids[len(ids)-1]
	}
	*args = append(*args, matched)
	return fmt.Sprintf("r.id=ANY($%d::uuid[])", len(*args)), true
}
