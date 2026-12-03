package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/fields"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

var errFormulaSumLimit = errors.New("formula totals exceed calculation limits; narrow the search or filters")

type formulaTotal struct {
	value big.Rat
	scale int
	found bool
}

func (s *formulaTotal) add(value any) {
	switch value := value.(type) {
	case []any:
		for _, item := range value {
			s.add(item)
		}
	case float64:
		if math.IsNaN(value) || math.IsInf(value, 0) {
			return
		}
		text := strconv.FormatFloat(value, 'f', -1, 64)
		if dot := strings.IndexByte(text, '.'); dot >= 0 && len(text)-dot-1 > s.scale {
			s.scale = len(text) - dot - 1
		}
		n, ok := new(big.Rat).SetString(text)
		if !ok {
			return
		}
		s.value.Add(&s.value, n)
		s.found = true
	}
}
func (s *formulaTotal) text() string {
	text := s.value.FloatString(s.scale)
	if strings.Contains(text, ".") {
		text = strings.TrimRight(strings.TrimRight(text, "0"), ".")
	}
	return text
}

// Evaluate matching records in bounded batches under the list's snapshot and
// reader permissions. Cursor position and unloaded UI pages never limit totals.
func (h *Handler) collectionFormulaSums(ctx context.Context, tx pgx.Tx, collection db.Collection, catalog []db.CollectionField, userID, taskID string, where []string, args []any, sums map[string]string) error {
	totals := map[string]*formulaTotal{}
	for _, field := range catalog {
		if field.Type == fields.TypeFormula {
			totals[uuidToString(field.ID)] = &formulaTotal{}
		}
	}
	if len(totals) == 0 {
		return nil
	}
	after := pgtype.UUID{}
	for {
		queryArgs := append([]any(nil), args...)
		condition := strings.Join(where, " AND ")
		if after.Valid {
			queryArgs = append(queryArgs, after)
			condition += fmt.Sprintf(" AND r.id>$%d::uuid", len(queryArgs))
		}
		rows, err := tx.Query(ctx, "SELECT r.id,r.title,r.fields FROM record r WHERE "+condition+" ORDER BY r.id LIMIT 100", queryArgs...)
		if err != nil {
			return err
		}
		records := []map[string]any{}
		for rows.Next() {
			var id pgtype.UUID
			var title string
			var raw []byte
			if err = rows.Scan(&id, &title, &raw); err != nil {
				break
			}
			after = id
			records = append(records, map[string]any{"id": uuidToString(id), "title": title, "fields": json.RawMessage(raw)})
		}
		if err == nil {
			err = rows.Err()
		}
		rows.Close()
		if err != nil {
			return err
		}
		if len(records) == 0 {
			break
		}
		limited, err := h.attachFormulaValues(ctx, h.Queries.WithTx(tx), userID, taskID, collection.WorkspaceID, collection.ID, records)
		if err != nil {
			return err
		}
		if limited {
			return errFormulaSumLimit
		}
		for _, record := range records {
			values := record["fields"].(map[string]any)
			for id, total := range totals {
				total.add(values[id])
			}
		}
		if len(records) < 100 {
			break
		}
	}
	for id, total := range totals {
		if total.found {
			sums[id] = total.text()
		}
	}
	return nil
}
