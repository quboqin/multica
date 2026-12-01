package handler

import (
	"encoding/json"
	"fmt"
	"net/url"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestCollectionFormulaFiltersBeforePagination(t *testing.T) {
	collection := newCollection(t, t.Name())
	number := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": collection, "name": "Quantity", "type": "number"})
	formula := addLookupFormula(t, collection, "Double", "{Quantity} * 2")
	for i := 1; i <= 3; i++ {
		dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": collection, "title": fmt.Sprintf("Row %d", i), "fields": fmt.Sprintf(`{%q:%d}`, number, i)})
	}
	filter, _ := json.Marshal(map[string]any{formula: []any{map[string]any{"op": "gt", "value": "2"}}})
	var page struct {
		Records []formulaRecord `json:"records"`
		Total   int64           `json:"total"`
		Next    *string         `json:"next_cursor"`
	}
	query := "/?properties=" + url.QueryEscape(string(filter)) + "&sort_by=title&limit=1"
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", query, nil), "collectionID", collection)).Want(200).JSON(&page)
	if page.Total != 2 || len(page.Records) != 1 || page.Next == nil || page.Records[0].Fields[formula] != float64(4) {
		t.Fatalf("filtered page=%+v", page)
	}
}

type collectionFilterPage struct {
	Records []formulaRecord `json:"records"`
	Total   int64           `json:"total"`
	Next    *string         `json:"next_cursor"`
	Groups  []struct {
		Key   string `json:"key"`
		Count int64  `json:"count"`
	} `json:"groups"`
}

func collectionFilterURL(t *testing.T, filters map[string][]any, extra url.Values) string {
	t.Helper()
	raw, err := json.Marshal(filters)
	if err != nil {
		t.Fatal(err)
	}
	if extra == nil {
		extra = url.Values{}
	}
	extra.Set("properties", string(raw))
	return "/?" + extra.Encode()
}

func readCollectionFilter(t *testing.T, user, collection string, filters map[string][]any, extra url.Values) collectionFilterPage {
	t.Helper()
	var page collectionFilterPage
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequestAs(user, "GET", collectionFilterURL(t, filters, extra), nil), "collectionID", collection)).Want(200).JSON(&page)
	return page
}

func TestCollectionFormulaFilterSpansBatchesAndCountsGroups(t *testing.T) {
	c := newCollection(t, t.Name())
	number := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "name": "Quantity", "type": "number"})
	category := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "name": "Category", "type": "text"})
	computed := addLookupFormula(t, c, "Double", "{Quantity} * 2")
	for i := 1; i <= 130; i++ {
		group := "Odd"
		if i%2 == 0 {
			group = "Even"
		}
		dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": fmt.Sprintf("Row %03d", i), "fields": fmt.Sprintf(`{%q:%d,%q:%q}`, number, i, category, group)})
	}
	filters := map[string][]any{computed: {map[string]any{"op": "gt", "value": "200"}}}
	extra := url.Values{"sort_by": {"title"}, "limit": {"7"}, "group_by": {category}}
	seen := map[string]bool{}
	pages := 0
	for {
		page := readCollectionFilter(t, testUserID, c, filters, extra)
		if page.Total != 30 || len(page.Groups) != 2 || page.Groups[0].Count != 15 || page.Groups[1].Count != 15 {
			t.Fatalf("counts before paging=%+v", page)
		}
		for _, row := range page.Records {
			if seen[row.ID] || row.Fields[computed].(float64) <= 200 {
				t.Fatalf("duplicate/nonmatching row: %+v", row)
			}
			seen[row.ID] = true
		}
		pages++
		if page.Next == nil {
			break
		}
		extra.Set("cursor", *page.Next)
		if pages > 6 {
			t.Fatal("cursor did not terminate")
		}
	}
	if len(seen) != 30 || pages != 5 {
		t.Fatalf("paged matches=%d pages=%d", len(seen), pages)
	}
	extra.Del("cursor")
	page := readCollectionFilter(t, testUserID, c, filters, extra)
	extra.Set("group_key", page.Groups[0].Key)
	page = readCollectionFilter(t, testUserID, c, filters, extra)
	if page.Total != 30 || len(page.Records) != 7 {
		t.Fatalf("group branch=%+v", page)
	}
	first := page.Records[0].Fields[category]
	for _, row := range page.Records {
		if row.Fields[category] != first {
			t.Fatalf("mixed group branch=%+v", page)
		}
	}
	// Filtering also composes with stored predicates instead of paging first.
	filters[category] = []any{"Odd"}
	extra.Del("group_key")
	if page = readCollectionFilter(t, testUserID, c, filters, extra); page.Total != 15 || len(page.Groups) != 1 {
		t.Fatalf("stored+computed filters=%+v", page)
	}
	extra.Set("cursor", "not-a-cursor")
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", collectionFilterURL(t, filters, extra), nil), "collectionID", c)).Want(400)
}

func TestCollectionFormulaFilterLookupValuesAndLiveChanges(t *testing.T) {
	source, target := newCollection(t, t.Name()), newCollection(t, t.Name()+" directory")
	email := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "name": "Email", "type": "email"})
	relation := newRelationField(t, source, "Institution", fmt.Sprintf(`{"relation":{"to_type":"record","collection_id":%q}}`, target))
	north := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "title": "Example North", "fields": fmt.Sprintf(`{%q:"north@example.test"}`, email)})
	south := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "title": "Example South", "fields": fmt.Sprintf(`{%q:"south@example.test"}`, email)})
	both, one, empty, broken := newRecord(t, source, "Both"), newRecord(t, source, "One"), newRecord(t, source, "Empty"), newRecord(t, source, "Broken")
	for _, row := range []string{both, one, broken} {
		linkRecord(t, source, row, relation, north).Want(201)
	}
	linkRecord(t, source, both, relation, south).Want(201)
	computed := addLookupFormula(t, source, "Emails", "{Institution}.{Email}")
	fault := addLookupFormula(t, source, "With error", `IF({title} == "Broken", 1 / 0, {Institution}.{Email})`)
	for _, tt := range []struct {
		name    string
		filters map[string][]any
		want    int64
	}{
		{"lookup contains", map[string][]any{computed: {map[string]any{"op": "contains", "value": "NORTH@"}}}, 3},
		{"lookup neq", map[string][]any{computed: {map[string]any{"op": "neq", "value": "north@example.test"}}}, 1},
		{"lookup empty", map[string][]any{computed: {nil}}, 1},
		{"formula alternatives OR", map[string][]any{computed: {"north@example.test", "south@example.test"}}, 3},
		{"relation plus formula AND", map[string][]any{computed: {"north@example.test"}, relation: {south}}, 1},
		{"error is not empty", map[string][]any{fault: {map[string]any{"op": "is_empty"}}}, 1},
		{"error never matches inequality", map[string][]any{fault: {map[string]any{"op": "neq", "value": "nothing"}}}, 3},
	} {
		t.Run(tt.name, func(t *testing.T) {
			page := readCollectionFilter(t, testUserID, source, tt.filters, nil)
			if page.Total != tt.want {
				t.Fatalf("matched=%+v want total=%d", page, tt.want)
			}
			if tt.name == "lookup empty" && page.Records[0].ID != empty {
				t.Fatalf("empty lookup row=%+v", page.Records)
			}
		})
	}
	testutil.Call(t, testHandler.SetCollectionRecordField, withURLParams(newRequest("PUT", "/", map[string]any{"value": "changed@example.test"}), "collectionID", target, "recordID", north, "fieldID", email)).Want(200)
	if page := readCollectionFilter(t, testUserID, source, map[string][]any{computed: {map[string]any{"op": "contains", "value": "north@"}}}, nil); page.Total != 0 {
		t.Fatalf("stale lookup filter=%+v", page)
	}
	if _, exists := recordFields(t, one)[computed]; exists {
		t.Fatal("filter persisted computed results")
	}
	// Invalid typed operands and fields fail explicitly rather than dropping a condition.
	foreign := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "name": "Foreign", "type": "text"})
	for _, filters := range []map[string][]any{
		{computed: {map[string]any{"op": "gt", "value": "NaN"}}},
		{computed: {map[string]any{"op": "unknown", "value": "x"}}},
		{computed: {[]string{"unsupported nested array"}}},
		{foreign: {"not in source table"}},
		{relation: {map[string]any{"op": "contains", "value": "North"}}},
		{relation: {map[string]any{"op": "neq"}}},
	} {
		testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", collectionFilterURL(t, filters, nil), nil), "collectionID", source)).Want(400)
	}
}

func TestCollectionRelationFiltersRespectLiveTargetsAndOriginator(t *testing.T) {
	source, target := newCollection(t, t.Name()), newCollection(t, t.Name()+" private")
	relation := newRelationField(t, source, "Institution", fmt.Sprintf(`{"relation":{"to_type":"record","collection_id":%q}}`, target))
	linked, empty, contact := newRecord(t, source, "Linked"), newRecord(t, source, "Empty"), newRecord(t, target, "Example target")
	linkRecord(t, source, linked, relation, contact).Want(201)
	computed := addLookupFormula(t, source, "Names", "{Institution}.{title}")
	for _, tt := range []struct {
		value  any
		wantID string
	}{
		{contact, linked},
		{"__none__", empty},
		{nil, empty},
		{map[string]any{"op": "neq", "value": contact}, empty},
		{map[string]any{"op": "not_empty"}, linked},
		{map[string]any{"op": "is_empty"}, empty},
		{map[string]any{"op": "neq", "value": nil}, linked},
	} {
		page := readCollectionFilter(t, testUserID, source, map[string][]any{relation: {tt.value}}, nil)
		if page.Total != 1 || len(page.Records) != 1 || page.Records[0].ID != tt.wantID {
			t.Fatalf("relation condition=%#v result=%+v", tt.value, page)
		}
	}
	viewer := newWorkspaceMember(t, "computed-filter-viewer")
	shareCollection(t, source, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	for _, value := range []any{map[string]any{"op": "is_empty"}, map[string]any{"op": "neq", "value": "secret"}, map[string]any{"op": "contains", "value": "Example"}} {
		if page := readCollectionFilter(t, viewer, source, map[string][]any{computed: {value}}, nil); page.Total != 0 {
			t.Fatalf("inaccessible formula target matched=%+v", page)
		}
	}
	if page := readCollectionFilter(t, viewer, source, map[string][]any{relation: {contact}}, nil); page.Total != 0 {
		t.Fatalf("inaccessible relation matched=%+v", page)
	}
	if page := readCollectionFilter(t, viewer, source, map[string][]any{relation: {"__none__"}}, nil); page.Total != 2 {
		t.Fatalf("hidden links did not count as empty=%+v", page)
	}
	shareCollection(t, target, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	if page := readCollectionFilter(t, viewer, source, map[string][]any{computed: {"Example target"}}, nil); page.Total != 1 {
		t.Fatalf("granted formula filter=%+v", page)
	}
	shareCollection(t, target, "private", "view", nil, nil, 2, 200)
	if page := readCollectionFilter(t, viewer, source, map[string][]any{computed: {"Example target"}}, nil); page.Total != 0 {
		t.Fatalf("revoked formula filter=%+v", page)
	}
	_, agent := agentOnRuntimeOwnedBy(t, testUserID)
	run := runFor(t, agent, dbfx.Issue(t, t.Name()+" delegated task"), viewer)
	for _, filters := range []map[string][]any{{relation: {contact}}, {computed: {"Example target"}}} {
		var page collectionFilterPage
		req := run.as(withURLParam(newRequest("GET", collectionFilterURL(t, filters, nil), nil), "collectionID", source))
		testutil.Call(t, testHandler.ListCollectionRecords, req).Want(200).JSON(&page)
		if page.Total != 0 {
			t.Fatalf("originator filter bypassed access=%+v", page)
		}
	}
	testutil.Call(t, testHandler.DeleteCollectionRecord, withURLParams(newRequest("DELETE", "/", nil), "collectionID", target, "recordID", contact)).Want(200)
	if page := readCollectionFilter(t, testUserID, source, map[string][]any{relation: {map[string]any{"op": "not_empty"}}}, nil); page.Total != 0 {
		t.Fatalf("deleted relation target matched=%+v", page)
	}
}

func TestCollectionRelationFilterTaskTarget(t *testing.T) {
	c := newCollection(t, t.Name())
	relation := newRelationField(t, c, "Tasks", `{"relation":{"to_type":"issue"}}`)
	linked, empty := newRecord(t, c, "Linked"), newRecord(t, c, "Empty")
	task := dbfx.Issue(t, "Example linked task")
	linkRecord(t, c, linked, relation, task).Want(201)
	for _, tt := range []struct {
		value any
		want  string
	}{{task, linked}, {map[string]any{"op": "neq", "value": task}, empty}, {map[string]any{"op": "not_empty"}, linked}, {"__none__", empty}} {
		page := readCollectionFilter(t, testUserID, c, map[string][]any{relation: {tt.value}}, nil)
		if page.Total != 1 || page.Records[0].ID != tt.want {
			t.Fatalf("task target condition=%#v page=%+v", tt.value, page)
		}
	}
}

func TestCollectionFormulaFilterRejectsIncompleteEvaluation(t *testing.T) {
	collections := make([]string, 10)
	records := make([]string, 10)
	for i := range collections {
		collections[i] = newCollection(t, fmt.Sprintf("%s %d", t.Name(), i))
		records[i] = newRecord(t, collections[i], "Example")
	}
	computed := addLookupFormula(t, collections[9], "Value", "1")
	for i := 8; i >= 0; i-- {
		relation := newRelationField(t, collections[i], "Next", fmt.Sprintf(`{"relation":{"to_type":"record","collection_id":%q}}`, collections[i+1]))
		linkRecord(t, collections[i], records[i], relation, records[i+1]).Want(201)
		computed = addLookupFormula(t, collections[i], "Value", "{Next}.{Value}")
	}
	filters := map[string][]any{computed: {map[string]any{"op": "is_empty"}}}
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", collectionFilterURL(t, filters, nil), nil), "collectionID", collections[0])).Want(422)
}
