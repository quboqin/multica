package handler

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/fields"
	"github.com/multica-ai/multica/server/internal/formula"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const maxFormulaRelatedRows = 10000
const maxFormulaEvaluations = 100000
const maxFormulaLookupDepth = 8

type formulaRow struct {
	id, collectionID, title string
	values                  map[string]any
	deleted                 bool
}

type collectionFormulaEvaluator struct {
	catalog                        *collectionFormulaCatalog
	rows                           map[string]*formulaRow
	edges                          map[string]map[string][]string
	edgeLoaded, attempted, limited map[string]bool
	relationErrors                 map[string]error
	programs                       map[string]*formula.Program
	invalid                        map[string]bool
	results                        map[string]any
	errors                         map[string]error
	visiting                       map[string]bool
	relatedRows, evaluations       int
	resourceLimited                bool
	originatorID                   pgtype.UUID
}

func formulaValues(raw any) map[string]any {
	values := map[string]any{}
	switch value := raw.(type) {
	case json.RawMessage:
		_ = json.Unmarshal(value, &values)
	case []byte:
		_ = json.Unmarshal(value, &values)
	case map[string]any:
		for key, item := range value {
			values[key] = item
		}
	}
	if values == nil {
		return map[string]any{}
	}
	return values
}

func (e *collectionFormulaEvaluator) prepare(roots []*formulaRow) error {
	wave := roots
	for depth := 0; len(wave) > 0 && depth <= maxFormulaLookupDepth; depth++ {
		byTable := map[string][]*formulaRow{}
		for _, row := range wave {
			if !e.edgeLoaded[row.id] {
				byTable[row.collectionID] = append(byTable[row.collectionID], row)
				e.edgeLoaded[row.id] = true
			}
		}
		tableIDs := make([]string, 0, len(byTable))
		for id := range byTable {
			tableIDs = append(tableIDs, id)
		}
		sort.Strings(tableIDs)
		next := []*formulaRow{}
		for _, tableID := range tableIDs {
			table := e.catalog.tables[tableID]
			relations := map[string]bool{}
			for _, field := range table.fields {
				cfg := parsePropertyConfig(field.Config).Formula
				if field.Type == fields.TypeFormula && cfg != nil {
					for _, lookup := range cfg.Lookups {
						if source, ok := table.fields[lookup.RelationID]; ok && source.Type == fields.TypeRelation {
							relations[lookup.RelationID] = true
						}
					}
				}
			}
			if len(relations) == 0 {
				continue
			}
			fieldIDs := []pgtype.UUID{}
			relationIDs := []string{}
			for id := range relations {
				relationIDs = append(relationIDs, id)
			}
			sort.Strings(relationIDs)
			for _, id := range relationIDs {
				fieldIDs = append(fieldIDs, parseUUID(id))
			}
			recordIDs := []pgtype.UUID{}
			for _, row := range byTable[tableID] {
				recordIDs = append(recordIDs, parseUUID(row.id))
				e.edges[row.id] = map[string][]string{}
			}
			links, err := e.catalog.q.ListFormulaRecordLinks(e.catalog.ctx, db.ListFormulaRecordLinksParams{WorkspaceID: e.catalog.workspaceID, RecordIds: recordIDs, FieldIds: fieldIDs})
			if err != nil {
				return err
			}
			for _, link := range links {
				source, field := uuidToString(link.FromRecordID), uuidToString(link.FromFieldID)
				e.edges[source][field] = append(e.edges[source][field], uuidToString(link.ToID))
			}
			for _, relationID := range relationIDs {
				target, err := e.catalog.target(table, relationID)
				if err != nil {
					if errors.Is(err, formula.ReferenceError) || errors.Is(err, formula.ValueError) {
						e.relationErrors[tableID+":"+relationID] = err
						continue
					}
					return err
				}
				pending := []pgtype.UUID{}
				for _, row := range byTable[tableID] {
					for _, id := range e.edges[row.id][relationID] {
						attemptKey := uuidToString(target.collection.ID) + ":" + id
						if e.attempted[attemptKey] {
							continue
						}
						e.attempted[attemptKey] = true
						if depth == maxFormulaLookupDepth || e.relatedRows >= maxFormulaRelatedRows {
							e.limited[attemptKey] = true
							e.resourceLimited = true
							continue
						}
						pending = append(pending, parseUUID(id))
						e.relatedRows++
					}
				}
				if len(pending) == 0 {
					continue
				}
				records, err := e.catalog.q.ListFormulaRecords(e.catalog.ctx, db.ListFormulaRecordsParams{WorkspaceID: e.catalog.workspaceID, CollectionID: target.collection.ID, RecordIds: pending, UserID: parseUUID(e.catalog.userID), OriginatorID: e.originatorID})
				if err != nil {
					return err
				}
				for _, record := range records {
					row := &formulaRow{id: uuidToString(record.ID), collectionID: uuidToString(record.CollectionID), title: record.Title, values: formulaValues(record.Fields)}
					e.rows[row.id] = row
					next = append(next, row)
				}
			}
		}
		wave = next
	}
	return nil
}

func (e *collectionFormulaEvaluator) program(table *formulaTable, field db.CollectionField) *formula.Program {
	id := uuidToString(field.ID)
	if p, ok := e.programs[id]; ok {
		return p
	}
	if e.invalid[id] {
		return nil
	}
	cfg := parsePropertyConfig(field.Config).Formula
	if cfg == nil {
		e.invalid[id] = true
		return nil
	}
	p, err := formula.Compile(cfg.Expression, func(path []string) (string, error) {
		if len(path) == 1 {
			bound := cfg.Bindings[path[0]]
			if bound != "title" {
				if source, ok := table.fields[bound]; !ok || !formulaSourceType(source.Type) {
					return "", formula.ReferenceError
				}
			}
			return "field:" + bound, nil
		}
		if len(path) != 2 {
			return "", formula.ReferenceError
		}
		lookup, ok := cfg.Lookups[formula.PathReference(path)]
		if !ok {
			return "", formula.ReferenceError
		}
		return "lookup:" + lookup.RelationID + "." + lookup.FieldID, nil
	})
	if err != nil {
		e.invalid[id] = true
		return nil
	}
	e.programs[id] = p
	return p
}

func (e *collectionFormulaEvaluator) lookup(row *formulaRow, relationID, fieldID string) (any, error) {
	table := e.catalog.tables[row.collectionID]
	if err := e.relationErrors[row.collectionID+":"+relationID]; err != nil {
		return nil, err
	}
	target, err := e.catalog.target(table, relationID)
	if err != nil {
		return nil, formula.ReferenceError
	}
	if fieldID != "title" {
		if field, ok := target.fields[fieldID]; !ok || !formulaSourceType(field.Type) {
			return nil, formula.ReferenceError
		}
	}
	values := []any{}
	for _, id := range e.edges[row.id][relationID] {
		if e.limited[uuidToString(target.collection.ID)+":"+id] {
			return nil, formula.ValueError
		}
		linked, ok := e.rows[id]
		if !ok || linked.deleted || linked.collectionID != uuidToString(target.collection.ID) {
			return nil, formula.ReferenceError
		}
		value, err := e.resolve(linked, fieldID)
		if err != nil {
			return nil, err
		}
		if list, ok := value.([]any); ok {
			values = append(values, list...)
		} else {
			values = append(values, value)
		}
		if len(values) > formula.MaxListItems {
			return nil, formula.ValueError
		}
	}
	return values, nil
}

func (e *collectionFormulaEvaluator) resolve(row *formulaRow, id string) (any, error) {
	if id == "title" {
		return row.title, nil
	}
	table := e.catalog.tables[row.collectionID]
	field, ok := table.fields[id]
	if !ok || !formulaSourceType(field.Type) {
		return nil, formula.ReferenceError
	}
	if field.Type != fields.TypeFormula {
		value := row.values[id]
		if field.Type == "select" || field.Type == "multi_select" {
			options := parsePropertyConfig(field.Config).Options
			label := func(value any) any {
				for _, option := range options {
					if option.ID == value {
						return option.Name
					}
				}
				return nil
			}
			if field.Type == "select" {
				return label(value), nil
			}
			values := []any{}
			if list, ok := value.([]any); ok {
				for _, item := range list {
					if name := label(item); name != nil {
						values = append(values, name)
					}
				}
			}
			return values, nil
		}
		return value, nil
	}
	key := row.id + ":" + id
	if err := e.errors[key]; err != nil {
		return nil, err
	}
	if value, ok := e.results[key]; ok {
		return value, nil
	}
	if e.visiting[key] {
		return nil, formula.ReferenceError
	}
	if e.evaluations >= maxFormulaEvaluations {
		e.resourceLimited = true
		return nil, formula.ValueError
	}
	e.evaluations++
	p := e.program(table, field)
	if p == nil {
		return nil, formula.ReferenceError
	}
	e.visiting[key] = true
	value, err := p.Evaluate(func(token string) (any, error) {
		if strings.HasPrefix(token, "field:") {
			return e.resolve(row, strings.TrimPrefix(token, "field:"))
		}
		parts := strings.Split(strings.TrimPrefix(token, "lookup:"), ".")
		if len(parts) != 2 {
			return nil, formula.ReferenceError
		}
		return e.lookup(row, parts[0], parts[1])
	})
	e.visiting[key] = false
	if err != nil {
		e.errors[key] = err
		return nil, err
	}
	e.results[key] = value
	return value, nil
}

// Values are computed for this reader and response, never stored in record.fields.
// The boolean reports traversal/evaluation budget exhaustion, so filtering can
// reject incomplete projections instead of returning partial counts.
func (h *Handler) attachFormulaValues(ctx context.Context, q *db.Queries, userID, taskID string, workspaceID, collectionID pgtype.UUID, responses []map[string]any) (bool, error) {
	catalog, err := q.ListCollectionFields(ctx, db.ListCollectionFieldsParams{WorkspaceID: workspaceID, CollectionID: collectionID})
	if err != nil {
		return false, err
	}
	formulaIDs := []string{}
	for _, field := range catalog {
		if field.Type == fields.TypeFormula {
			formulaIDs = append(formulaIDs, uuidToString(field.ID))
		}
	}
	if len(formulaIDs) == 0 {
		return false, nil
	}
	sort.Strings(formulaIDs)
	c := newCollectionFormulaCatalog(h, ctx, q, db.Collection{ID: collectionID, WorkspaceID: workspaceID}, catalog, userID, taskID)
	e := &collectionFormulaEvaluator{catalog: c, rows: map[string]*formulaRow{}, edges: map[string]map[string][]string{}, edgeLoaded: map[string]bool{}, attempted: map[string]bool{}, limited: map[string]bool{}, relationErrors: map[string]error{}, programs: map[string]*formula.Program{}, invalid: map[string]bool{}, results: map[string]any{}, errors: map[string]error{}, visiting: map[string]bool{}}
	if _, originator, ok := h.taskOriginator(ctx, q, taskID); ok {
		e.originatorID = parseUUID(originator)
	}
	roots := []*formulaRow{}
	for _, response := range responses {
		id, _ := response["id"].(string)
		title, _ := response["title"].(string)
		row := &formulaRow{id: id, collectionID: uuidToString(collectionID), title: title, values: formulaValues(response["fields"])}
		row.deleted = response["deleted_at"] != nil
		roots = append(roots, row)
		e.rows[id] = row
		e.attempted[row.collectionID+":"+id] = true
	}
	if err = e.prepare(roots); err != nil {
		return false, err
	}
	for index, row := range roots {
		values := formulaValues(responses[index]["fields"])
		issues := map[string]string{}
		for _, id := range formulaIDs {
			value, err := e.resolve(row, id)
			if err != nil {
				values[id] = nil
				issues[id] = err.Error()
			} else {
				values[id] = value
			}
		}
		responses[index]["fields"] = values
		responses[index]["formula_errors"] = issues
	}
	return e.resourceLimited || c.resourceLimited, nil
}
