package handler

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestCollectionOptionGroupingKeepsRecordsUniqueAcrossCountsPagesAndSums(t *testing.T) {
	c := newCollection(t, "Option grouping")
	field := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "name": "Tags", "type": "multi_select", "config": collectionOptionsConfig()})
	amount := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "name": "Amount", "type": "number"})
	var formula struct{ ID string }
	createField(t, c, map[string]any{"name": "Double", "type": "formula", "config": map[string]any{"formula": map[string]any{"expression": "{Amount} * 2"}}}).Want(201).JSON(&formula)
	insert := func(title string, tags any, money float64, position int, parent any, deleted any) string {
		raw, _ := json.Marshal(map[string]any{field: tags, amount: money})
		return dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": title, "fields": string(raw), "position": position, "parent_id": parent, "deleted_at": deleted})
	}
	shared := insert("Shared", []string{optionRed, optionRed, optionGreen}, 10.005, 1, nil, nil)
	onlyRed := insert("Only red", []string{optionRed}, 20.005, 2, shared, nil)
	insert("Empty", []string{}, 5, 3, nil, nil)
	insert("Null", nil, 1, 4, nil, nil)
	insert("Deleted", []string{optionRed}, 999, 5, nil, "2020-01-01")
	type page struct {
		Total   int
		Records []struct {
			ID     string
			Fields map[string]any
		}
		Groups []struct {
			Key   string
			Count int
		}
		Sums map[string]string
		Next *string `json:"next_cursor"`
	}
	base := "/api/collections/records?group_by=" + field + "&group_mode=options&aggregate=true&sort_by=position&sort_dir=asc"
	fetch := func(extra string) page {
		t.Helper()
		var out page
		testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", base+extra, nil), "collectionID", c)).Want(200).JSON(&out)
		return out
	}
	all := fetch("")
	counts := map[string]int{}
	for _, g := range all.Groups {
		counts[g.Key] = g.Count
	}
	if all.Total != 4 || len(all.Records) != 4 || counts[optionRed] != 2 || counts[optionGreen] != 1 || counts["__none__"] != 2 || len(counts) != 3 {
		t.Fatalf("unique records and memberships: %+v, counts=%v", all, counts)
	}
	if all.Sums[amount] != "36.010" || all.Sums[formula.ID] != "72.02" {
		t.Fatalf("whole-view totals duplicated: %v", all.Sums)
	}
	first := fetch("&group_key=" + optionRed + "&limit=1")
	if first.Total != 4 || len(first.Records) != 1 || first.Records[0].ID != shared || first.Next == nil || first.Sums[amount] != "30.010" || first.Sums[formula.ID] != "60.02" {
		t.Fatalf("group totals/page: %+v", first)
	}
	second := fetch("&group_key=" + optionRed + "&limit=1&cursor=" + url.QueryEscape(*first.Next))
	if len(second.Records) != 1 || second.Records[0].ID != onlyRed || second.Next != nil || second.Sums[amount] != first.Sums[amount] {
		t.Fatalf("group cursor repeated rows or changed totals: %+v", second)
	}
	green := fetch("&group_key=" + optionGreen)
	if len(green.Records) != 1 || green.Records[0].ID != shared {
		t.Fatalf("overlapping group must reference original record: %+v", green)
	}
	filtered := fetch("&search=Shared")
	if filtered.Total != 1 || len(filtered.Groups) != 2 || filtered.Sums[amount] != "10.005" {
		t.Fatalf("search was applied after expansion: %+v", filtered)
	}
	props := url.QueryEscape(fmt.Sprintf(`{%q:[{"op":"gt","value":"10"}]}`, amount))
	if got := fetch("&properties=" + props); got.Total != 2 {
		t.Fatalf("filter count=%d", got.Total)
	}
	if got := fetch("&group_key=__none__"); len(got.Records) != 2 || got.Sums[amount] != "6" {
		t.Fatalf("empty group=%+v", got)
	}
	var classic page
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", "/api/collections/records?group_by="+field, nil), "collectionID", c)).Want(200).JSON(&classic)
	if classic.Total != 4 {
		t.Fatalf("classic total=%d", classic.Total)
	}
	for _, g := range classic.Groups {
		if g.Key != "__none__" && !strings.HasPrefix(g.Key, "value:") {
			t.Fatalf("default grouping changed: %s", g.Key)
		}
	}
	testutil.Call(t, testHandler.SetCollectionRecordField, withURLParams(newRequest("PUT", "/", map[string]any{"value": 11, "expected_value": 10.005}), "collectionID", c, "recordID", shared, "fieldID", amount)).Want(200)
	for _, key := range []string{optionRed, optionGreen} {
		got := fetch("&group_key=" + key)
		if got.Records[0].ID != shared || got.Records[0].Fields[amount] != float64(11) {
			t.Fatalf("edit was not shared: %+v", got)
		}
	}
	testutil.Call(t, testHandler.SetCollectionRecordField, withURLParams(newRequest("PUT", "/", map[string]any{"value": []string{optionGreen}, "expected_value": []string{optionRed, optionRed, optionGreen}}), "collectionID", c, "recordID", shared, "fieldID", field)).Want(200)
	if got := fetch("&group_key=" + optionRed); len(got.Records) != 1 || got.Records[0].ID != onlyRed {
		t.Fatalf("removed membership remains: %+v", got)
	}
	var stored int
	dbfx.QueryRow(t, "SELECT count(*) FROM record WHERE collection_id=$1", c).Scan(&stored)
	if stored != 5 {
		t.Fatalf("grouping created copies: %d", stored)
	}
	for _, query := range []string{"?group_mode=unknown", "?group_mode=options", "?group_mode=options&group_by=title", "?group_mode=options&group_by=" + amount} {
		testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", "/api/collections/records"+query, nil), "collectionID", c)).Want(400)
	}
}
