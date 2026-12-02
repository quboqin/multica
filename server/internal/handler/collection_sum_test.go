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
