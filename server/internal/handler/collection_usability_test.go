package handler

import (
	"encoding/json"
	"fmt"
	"net/url"
	"reflect"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestCollectionManualOrderPersistsAcrossPagesAndPreservesHierarchy(t *testing.T) {
	c := dbfx.Insert(t, "collection", testutil.Cols{"workspace_id": testWorkspaceID, "created_by": testUserID, "name": t.Name()})
	insert := func(title string, position int, parent any) string {
		return dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": title, "position": position, "parent_id": parent})
	}
	a, b, d := insert("A", 1, nil), insert("B", 2, nil), insert("D", 3, nil)
	child, sibling := insert("Child", 1, a), insert("Sibling", 2, a)
	move := func(id, target, placement string, status int) {
		t.Helper()
		testutil.Call(t, testHandler.MoveCollectionRecord, withURLParams(newRequest("POST", "/", map[string]any{"target_id": target, "placement": placement}), "collectionID", c, "recordID", id)).Want(status)
	}
	move(d, a, "before", 200)
	move(child, sibling, "after", 200)
	move(a, child, "after", 400)
	move(a, "invalid", "before", 400)
	move(a, b, "invalid", 400)
	other := dbfx.Insert(t, "collection", testutil.Cols{"workspace_id": testWorkspaceID, "created_by": testUserID, "name": "Other"})
	outside := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": other, "title": "Outside"})
	move(a, outside, "before", 400)
	var seen []string
	cursor := ""
	for range 3 {
		var page struct {
			Records []struct {
				ID string `json:"id"`
			}
			Next string `json:"next_cursor"`
		}
		testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", "/?parent_id=root&sort_by=position&sort_dir=asc&limit=1&cursor="+url.QueryEscape(cursor), nil), "collectionID", c)).Want(200).JSON(&page)
		if len(page.Records) != 1 {
			t.Fatalf("page=%+v", page)
		}
		seen = append(seen, page.Records[0].ID)
		cursor = page.Next
	}
	if !reflect.DeepEqual(seen, []string{d, a, b}) || cursor != "" {
		t.Fatalf("order=%v cursor=%s", seen, cursor)
	}
	var kept bool
	dbfx.QueryRow(t, "SELECT parent_id=$2::uuid AND position>(SELECT position FROM record WHERE id=$3) FROM record WHERE id=$1", child, a, sibling).Scan(&kept)
	if !kept {
		t.Fatal("child order or parent changed")
	}
}

func TestCollectionOptionAppendPreservesCatalogAndReusesNames(t *testing.T) {
	c := dbfx.Insert(t, "collection", testutil.Cols{"workspace_id": testWorkspaceID, "created_by": testUserID, "name": t.Name()})
	for _, kind := range []string{"select", "multi_select"} {
		var field struct {
			ID     string
			Config PropertyConfig
		}
		testutil.Call(t, testHandler.CreateCollectionField, withURLParam(newRequest("POST", "/", map[string]any{"name": kind, "type": kind, "config": map[string]any{"options": []map[string]string{{"name": "Original", "color": "#2563eb"}}}}), "collectionID", c)).Want(201).JSON(&field)
		dbfx.Cleanup(t, "DELETE FROM collection_field WHERE id=$1", field.ID)
		original := field.Config.Options[0].ID
		add := func(name string, status int) {
			t.Helper()
			result := testutil.Call(t, testHandler.AddCollectionFieldOption, withURLParams(newRequest("POST", "/", map[string]any{"name": name}), "collectionID", c, "fieldID", field.ID)).Want(status)
			if status == 200 {
				result.JSON(&field)
			}
		}
		add(" New ", 200)
		if len(field.Config.Options) != 2 || field.Config.Options[0].ID != original || field.Config.Options[1].Name != "New" || field.Config.Options[1].ID == "" {
			t.Fatalf("config=%+v", field.Config)
		}
		added := field.Config.Options[1].ID
		add("new", 200)
		if len(field.Config.Options) != 2 || field.Config.Options[1].ID != added {
			t.Fatal("duplicate option created")
		}
		add("", 400)
	}
}

func TestCollectionEmptyInequalityAndPartialFilters(t *testing.T) {
	c := dbfx.Insert(t, "collection", testutil.Cols{"workspace_id": testWorkspaceID, "created_by": testUserID, "name": t.Name()})
	f := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "name": "Text", "type": "text"})
	for i, value := range []string{`{}`, fmt.Sprintf(`{"%s":null}`, f), fmt.Sprintf(`{"%s":""}`, f), fmt.Sprintf(`{"%s":[]}`, f), fmt.Sprintf(`{"%s":"Alpha 50%%"}`, f), fmt.Sprintf(`{"%s":"Beta"}`, f)} {
		dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": fmt.Sprint(i), "fields": value})
	}
	for _, tc := range []struct {
		value any
		count int
	}{
		{map[string]any{"op": "is_empty"}, 4}, {map[string]any{"op": "not_empty"}, 2},
		{map[string]any{"op": "neq", "value": "Beta"}, 5}, {map[string]any{"op": "neq", "value": nil}, 2},
		{map[string]any{"op": "contains", "value": "50%"}, 1}, {nil, 4}, {[]any{}, 4},
	} {
		encoded, _ := json.Marshal(map[string][]any{f: {tc.value}})
		var page struct{ Total int }
		testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", "/?properties="+url.QueryEscape(string(encoded)), nil), "collectionID", c)).Want(200).JSON(&page)
		if page.Total != tc.count {
			t.Fatalf("filter=%s total=%d want=%d", encoded, page.Total, tc.count)
		}
	}
	n := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "name": "Number", "type": "number"})
	dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": "Numeric", "fields": fmt.Sprintf(`{"%s":4}`, n)})
	var page struct{ Total int }
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", "/?properties="+url.QueryEscape(fmt.Sprintf(`{"%s":[4]}`, n)), nil), "collectionID", c)).Want(200).JSON(&page)
	if page.Total != 1 {
		t.Fatalf("typed equality=%+v", page)
	}
}
