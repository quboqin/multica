package handler

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestCollectionNumberDisplayFormat(t *testing.T) {
	collection := newCollection(t, t.Name())
	var field struct {
		ID     string         `json:"id"`
		Config map[string]any `json:"config"`
	}
	createField(t, collection, map[string]any{"name": "Amount", "type": "number", "config": map[string]any{"number_format": map[string]any{"style": "currency", "currency": "USD"}}}).Want(201).JSON(&field)
	if field.Config["number_format"] == nil {
		t.Fatal("currency format was discarded")
	}
	record := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": collection, "title": "Unrounded", "fields": `{"` + field.ID + `":12.34567}`})
	patchField(t, collection, field.ID, map[string]any{"config": map[string]any{"number_format": map[string]any{"style": "decimal", "decimal_places": 4}}}).Want(200)
	var value float64
	dbfx.QueryRow(t, "SELECT (fields->>$1)::double precision FROM record WHERE id=$2", field.ID, record).Scan(&value)
	if value != 12.34567 {
		t.Fatalf("formatting changed stored value: %v", value)
	}
}

func TestCollectionFormulaNumberFormatPersists(t *testing.T) {
	collection := newCollection(t, t.Name())
	var field struct {
		ID     string `json:"id"`
		Config struct {
			NumberFormat struct {
				DecimalPlaces int `json:"decimal_places"`
			} `json:"number_format"`
		} `json:"config"`
	}
	createField(t, collection, map[string]any{"name": "Computed", "type": "formula", "config": map[string]any{"formula": map[string]any{"expression": "1 / 3"}, "number_format": map[string]any{"style": "decimal", "decimal_places": 4}}}).Want(201).JSON(&field)
	if field.Config.NumberFormat.DecimalPlaces != 4 {
		t.Fatalf("format missing: %+v", field)
	}
	record := newRecord(t, collection, "Row")
	var page struct {
		Records []struct {
			Fields map[string]float64 `json:"fields"`
		} `json:"records"`
	}
	request := withURLParam(newRequest("GET", "/?record_id="+record, nil), "collectionID", collection)
	testutil.Call(t, testHandler.ListCollectionRecords, request).Want(200).JSON(&page)
	if len(page.Records) != 1 || page.Records[0].Fields[field.ID] != float64(1)/3 {
		t.Fatalf("formula prematurely rounded: %+v", page)
	}
	patchField(t, collection, field.ID, map[string]any{"config": map[string]any{"formula": map[string]any{"expression": "1 / 3"}}}).Want(200)
}
