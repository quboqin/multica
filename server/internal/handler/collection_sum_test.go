package handler

import (
	"fmt"
	"github.com/multica-ai/multica/server/internal/testutil"
	"net/url"
	"testing"
)

func TestCollectionSumAcrossPagesAndHierarchy(t *testing.T) {
	c := newCollection(t, t.Name())
	var field struct{ ID string }
	createField(t, c, map[string]any{"name": "Money", "type": "number", "config": map[string]any{"number_format": map[string]any{"style": "currency", "currency": "USD"}}}).Want(201).JSON(&field)
	root := newRecord(t, c, "Root")
	for i := 0; i < 105; i++ {
		dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "parent_id": root, "title": "Match", "fields": fmt.Sprintf(`{%q:0.123}`, field.ID)})
	}
	dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": "Excluded", "fields": fmt.Sprintf(`{%q:99}`, field.ID)})
	dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": "Match deleted", "deleted_at": "2020-01-01", "fields": fmt.Sprintf(`{%q:99}`, field.ID)})
	var page struct {
		Total      int
		Records    []any
		Sums       map[string]string
		NextCursor *string `json:"next_cursor"`
	}
	path := "/api/collections/records?aggregate=true&limit=1&search=Match"
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", path, nil), "collectionID", c)).Want(200).JSON(&page)
	if page.Total != 105 || len(page.Records) != 1 || page.Sums[field.ID] != "12.915" || page.NextCursor == nil {
		t.Fatalf("page=%+v", page)
	}
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", path+"&cursor="+url.QueryEscape(*page.NextCursor), nil), "collectionID", c)).Want(200).JSON(&page)
	if page.Sums[field.ID] != "12.915" {
		t.Fatal("cursor changed sum")
	}
	path = "/api/collections/records?aggregate=true&search=absent"
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", path, nil), "collectionID", c)).Want(200).JSON(&page)
	if page.Total != 0 {
		t.Fatalf("empty projection=%+v", page)
	}
}

func TestCollectionSumGroupsAndFilters(t *testing.T) {
	c := newCollection(t, t.Name())
	amount := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "name": "Amount", "type": "number"})
	group := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "name": "Stage", "type": "select", "config": `{"options":[{"id":"a","name":"A"},{"id":"b","name":"B"}]}`})
	for _, item := range []struct {
		group string
		value float64
	}{{"a", 10.1}, {"a", 20.2}, {"b", 99}} {
		dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": "Row", "fields": fmt.Sprintf(`{%q:%q,%q:%v}`, group, item.group, amount, item.value)})
	}
	for _, tc := range []struct{ query, want string }{{"&group_by=" + group + "&group_key=a", "30.3"}, {"&properties=" + url.QueryEscape(fmt.Sprintf(`{%q:["b"]}`, group)), "99"}, {"&search=absent", "0"}} {
		var page struct{ Sums map[string]string }
		testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", "/api/collections/records?aggregate=true"+tc.query, nil), "collectionID", c)).Want(200).JSON(&page)
		if page.Sums[amount] != tc.want {
			t.Fatalf("%s sums=%+v", tc.query, page.Sums)
		}
	}
}

func TestCollectionFormulaSumsAllPagesAndResults(t *testing.T) {
	c := newCollection(t, t.Name())
	amount := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "name": "Amount", "type": "number"})
	create := func(name, expr string, currency bool) string {
		var out struct{ ID string }
		cfg := map[string]any{"formula": map[string]any{"expression": expr}}
		if currency {
			cfg["number_format"] = map[string]any{"style": "currency", "currency": "USD"}
		}
		createField(t, c, map[string]any{"name": name, "type": "formula", "config": cfg}).Want(201).JSON(&out)
		return out.ID
	}
	money := create("Balance", "{Amount} * 2", true)
	numeric := create("Quantity", "{Amount} / 2", false)
	text := create("Label", `"Text"`, false)
	broken := create("Error", "1 / 0", false)
	group := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "name": "Stage", "type": "select", "config": `{"options":[{"id":"a","name":"A"},{"id":"b","name":"B"}]}`})
	for i := 0; i < 105; i++ {
		key := "a"
		if i%2 == 1 {
			key = "b"
		}
		dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": "Match", "fields": fmt.Sprintf(`{%q:0.1,%q:%q}`, amount, group, key)})
	}
	dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": "Excluded", "fields": fmt.Sprintf(`{%q:999,%q:"b"}`, amount, group)})
	var page struct {
		Sums map[string]string
		Next *string `json:"next_cursor"`
	}
	path := "/api/collections/records?aggregate=true&search=Match&limit=1"
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", path, nil), "collectionID", c)).Want(200).JSON(&page)
	if page.Sums[money] != "21" || page.Sums[numeric] != "5.25" {
		t.Fatalf("formula totals=%+v", page.Sums)
	}
	if _, ok := page.Sums[text]; ok {
		t.Fatal("text formula total shown")
	}
	if _, ok := page.Sums[broken]; ok {
		t.Fatal("error formula total shown")
	}
	if page.Next == nil {
		t.Fatal("missing cursor")
	}
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", path+"&cursor="+url.QueryEscape(*page.Next), nil), "collectionID", c)).Want(200).JSON(&page)
	if page.Sums[money] != "21" {
		t.Fatal("cursor changed total")
	}
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", path+"&group_by="+group+"&group_key=a", nil), "collectionID", c)).Want(200).JSON(&page)
	if page.Sums[money] != "10.6" || page.Sums[numeric] != "2.65" {
		t.Fatalf("formula group totals=%+v", page.Sums)
	}

}

func TestCollectionRelatedFormulaSumsNumericLists(t *testing.T) {
	source := newCollection(t, t.Name())
	target := newCollection(t, "Balances")
	price := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "name": "Balance", "type": "number"})
	relation := newRelationField(t, source, "Bank", fmt.Sprintf(`{"relation":{"to_type":"record","collection_id":%q}}`, target))
	computed := addLookupFormula(t, source, "Total", "{Bank}.{Balance}")
	a := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "title": "A", "fields": fmt.Sprintf(`{%q:10.1}`, price)})
	b := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "title": "B", "fields": fmt.Sprintf(`{%q:20.2}`, price)})
	row := newRecord(t, source, "Linked")
	linkRecord(t, source, row, relation, a).Want(201)
	linkRecord(t, source, row, relation, b).Want(201)
	var page struct{ Sums map[string]string }
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", "/?aggregate=true", nil), "collectionID", source)).Want(200).JSON(&page)
	if page.Sums[computed] != "30.3" {
		t.Fatalf("lookup sum=%+v", page.Sums)
	}
	_, _, viewer := privateAgentTestFixture(t)
	shareCollection(t, source, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	shareCollection(t, target, "private", "view", nil, nil, 1, 200)
	page.Sums = nil
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequestAs(viewer, "GET", "/?aggregate=true", nil), "collectionID", source)).Want(200).JSON(&page)
	if _, ok := page.Sums[computed]; ok {
		t.Fatal("private related values leaked through formula totals")
	}

}
