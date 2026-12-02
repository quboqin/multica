package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/fields"
	"github.com/multica-ai/multica/server/internal/formula"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const maxFormulaTables = 64

type formulaTable struct {
	collection db.Collection
	fields     map[string]db.CollectionField
}

type collectionFormulaCatalog struct {
	h               *Handler
	ctx             context.Context
	q               *db.Queries
	workspaceID     pgtype.UUID
	userID, taskID  string
	tables          map[string]*formulaTable
	unavailable     map[string]bool
	resourceLimited bool
}

func newCollectionFormulaCatalog(h *Handler, ctx context.Context, q *db.Queries, collection db.Collection, catalog []db.CollectionField, userID, taskID string) *collectionFormulaCatalog {
	c := &collectionFormulaCatalog{h: h, ctx: ctx, q: q, workspaceID: collection.WorkspaceID, userID: userID, taskID: taskID, tables: map[string]*formulaTable{}, unavailable: map[string]bool{}}
	c.add(collection, catalog)
	return c
}

func (c *collectionFormulaCatalog) add(collection db.Collection, catalog []db.CollectionField) *formulaTable {
	table := &formulaTable{collection: collection, fields: map[string]db.CollectionField{}}
	for _, field := range catalog {
		table.fields[uuidToString(field.ID)] = field
	}
	c.tables[uuidToString(collection.ID)] = table
	return table
}

func (c *collectionFormulaCatalog) table(id string) (*formulaTable, error) {
	if table, ok := c.tables[id]; ok {
		return table, nil
	}
	if c.unavailable[id] {
		return nil, formula.ReferenceError
	}
	if len(c.tables)+len(c.unavailable) >= maxFormulaTables {
		c.resourceLimited = true
		return nil, formula.ValueError
	}
	parsed := pgtype.UUID{}
	if parsed.Scan(id) != nil {
		return nil, formula.ReferenceError
	}
	collection, err := c.q.GetCollection(c.ctx, db.GetCollectionParams{WorkspaceID: c.workspaceID, ID: parsed})
	if errors.Is(err, pgx.ErrNoRows) {
		c.unavailable[id] = true
		return nil, formula.ReferenceError
	}
	if err != nil {
		return nil, err
	}
	if c.h.effectiveCollectionPermission(c.ctx, c.q, collection, c.userID, c.taskID) == "" {
		c.unavailable[id] = true
		return nil, formula.ReferenceError
	}
	catalog, err := c.q.ListCollectionFields(c.ctx, db.ListCollectionFieldsParams{WorkspaceID: c.workspaceID, CollectionID: parsed})
	if err != nil {
		return nil, err
	}
	return c.add(collection, catalog), nil
}

func (c *collectionFormulaCatalog) target(table *formulaTable, relationID string) (*formulaTable, error) {
	field, ok := table.fields[relationID]
	if !ok || field.Type != fields.TypeRelation {
		return nil, formula.ReferenceError
	}
	relation, ok := fields.ParseRelationConfig(field.Config)
	if !ok || relation.ToType != fields.RelationToRecord {
		return nil, formula.ReferenceError
	}
	return c.table(relation.CollectionID)
}

func formulaField(table *formulaTable, name, bound string, relation bool) (string, error) {
	if !relation && (bound == "title" || bound == "" && (name == "title" || name == table.collection.TitleName && name != "")) {
		return "title", nil
	}
	for id, field := range table.fields {
		if bound != "" && id == bound || bound == "" && (name == field.Name || name == id) {
			if relation && field.Type != fields.TypeRelation || !relation && !formulaSourceType(field.Type) {
				return "", fmt.Errorf("field %q cannot be used in this reference", name)
			}
			return id, nil
		}
	}
	return "", fmt.Errorf("unknown or archived field %q", name)
}

func (c *collectionFormulaCatalog) validate(collectionID, fieldID string, cfg *PropertyConfig) ([]byte, error) {
	if cfg == nil || cfg.Formula == nil {
		return nil, fmt.Errorf("formula fields require config.formula.expression")
	}
	if len(cfg.Options) > 0 || cfg.Relation != nil || cfg.DateReminder != nil {
		return nil, fmt.Errorf("formula fields cannot have options or relation targets")
	}
	numeric, err := fields.ValidateNumberFormat(fields.TypeFormula, cfg.NumberFormat)
	if err != nil {
		return nil, err
	}
	table := c.tables[collectionID]
	next := &formula.Config{Expression: strings.TrimSpace(cfg.Formula.Expression), Bindings: map[string]string{}, Lookups: map[string]formula.Lookup{}}
	_, err = formula.Compile(next.Expression, func(path []string) (string, error) {
		if len(path) == 1 {
			id, err := formulaField(table, path[0], cfg.Formula.Bindings[path[0]], false)
			if err == nil {
				next.Bindings[path[0]] = id
			}
			return id, err
		}
		if len(path) != 2 {
			return "", fmt.Errorf("use one relation and one target field per reference")
		}
		key := formula.PathReference(path)
		bound := cfg.Formula.Lookups[key]
		relationID, err := formulaField(table, path[0], bound.RelationID, true)
		if err != nil {
			return "", err
		}
		target, err := c.target(table, relationID)
		if err != nil {
			return "", fmt.Errorf("related table or field is unavailable")
		}
		targetID, err := formulaField(target, path[1], bound.FieldID, false)
		if err != nil {
			return "", fmt.Errorf("related table or field is unavailable")
		}
		next.Lookups[key] = formula.Lookup{RelationID: relationID, FieldID: targetID}
		return relationID + "." + targetID, nil
	})
	if err != nil {
		return nil, err
	}
	visiting, done := map[string]bool{}, map[string]bool{}
	var visit func(*formulaTable, string, *formula.Config, int) error
	visit = func(table *formulaTable, id string, config *formula.Config, depth int) error {
		if visiting[id] {
			return fmt.Errorf("formula contains a circular reference")
		}
		if done[id] || config == nil {
			return nil
		}
		if depth > 32 || len(done) > 2500 {
			return fmt.Errorf("formula dependencies are too complex")
		}
		visiting[id] = true
		for _, dependency := range config.Bindings {
			if dependency == fieldID && table == c.tables[collectionID] {
				return fmt.Errorf("formula contains a circular reference")
			}
			if field, ok := table.fields[dependency]; ok && field.Type == fields.TypeFormula {
				dependent := parsePropertyConfig(field.Config).Formula
				if dependency == fieldID {
					dependent = next
				}
				if err := visit(table, dependency, dependent, depth+1); err != nil {
					return err
				}
			}
		}
		for _, lookup := range config.Lookups {
			target, err := c.target(table, lookup.RelationID)
			if err != nil {
				continue
			}
			if lookup.FieldID == fieldID && target == c.tables[collectionID] {
				return fmt.Errorf("formula contains a circular reference")
			}
			if field, ok := target.fields[lookup.FieldID]; ok && field.Type == fields.TypeFormula {
				dependent := parsePropertyConfig(field.Config).Formula
				if lookup.FieldID == fieldID {
					dependent = next
				}
				if err := visit(target, lookup.FieldID, dependent, depth+1); err != nil {
					return err
				}
			}
		}
		visiting[id] = false
		done[id] = true
		return nil
	}
	if err = visit(table, fieldID, next, 0); err != nil {
		return nil, err
	}
	return json.Marshal(PropertyConfig{Formula: next, NumberFormat: numeric})
}

func formulaLabel(table *formulaTable, id string) string {
	if id == "title" {
		return "title"
	}
	if field, ok := table.fields[id]; ok && field.Name != "title" {
		return field.Name
	}
	return id
}

func (c *collectionFormulaCatalog) display(raw []byte, collectionID string) []byte {
	cfg := parsePropertyConfig(raw)
	if cfg.Formula == nil {
		return raw
	}
	table := c.tables[collectionID]
	next := &formula.Config{Bindings: map[string]string{}, Lookups: map[string]formula.Lookup{}}
	expression, err := formula.RewriteReferences(cfg.Formula.Expression, func(path []string) (string, error) {
		if len(path) == 1 {
			id := cfg.Formula.Bindings[path[0]]
			name := formulaLabel(table, id)
			if name == "" {
				name = path[0]
			}
			if bound, ok := next.Bindings[name]; ok && bound != id {
				name = id
			}
			next.Bindings[name] = id
			return formula.Reference(name), nil
		}
		lookup, ok := cfg.Formula.Lookups[formula.PathReference(path)]
		if !ok {
			return "", formula.ReferenceError
		}
		names := []string{formulaLabel(table, lookup.RelationID), lookup.FieldID}
		if target, err := c.target(table, lookup.RelationID); err == nil {
			names[1] = formulaLabel(target, lookup.FieldID)
		}
		key := formula.PathReference(names)
		if bound, ok := next.Lookups[key]; ok && bound != lookup {
			names = []string{lookup.RelationID, lookup.FieldID}
			key = formula.PathReference(names)
		}
		next.Lookups[key] = lookup
		return key, nil
	})
	if err != nil {
		return raw
	}
	next.Expression = expression
	cfg.Formula = next
	encoded, err := json.Marshal(cfg)
	if err != nil {
		return raw
	}
	return encoded
}
