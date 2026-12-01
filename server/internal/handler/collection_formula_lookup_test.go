package handler

import (
	"fmt"
	"reflect"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestCollectionFormulaRelatedField(t *testing.T) {
	source := newCollection(t, t.Name())
	target := newCollection(t, t.Name()+" directory")
	email := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "name": "Email", "type": "email"})
	relation := newRelationField(t, source, "Institution", fmt.Sprintf(`{"relation":{"to_type":"record","collection_id":%q}}`, target))
	row := newRecord(t, source, "Account")
	contact := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "title": "Example institution", "fields": fmt.Sprintf(`{%q:"support@example.test"}`, email)})
	linkRecord(t, source, row, relation, contact).Want(201)
	var computed struct {
		ID string `json:"id"`
	}
	createField(t, source, map[string]any{"name": "Contact email", "type": "formula", "config": map[string]any{"formula": map[string]any{"expression": "{Institution}.{Email}"}}}).Want(201).JSON(&computed)
	var page struct {
		Records []formulaRecord `json:"records"`
	}
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequest("GET", "/?record_id="+row, nil), "collectionID", source)).Want(200).JSON(&page)
	if len(page.Records) != 1 || !reflect.DeepEqual(page.Records[0].Fields[computed.ID], []any{"support@example.test"}) {
		t.Fatalf("related field projection: %+v", page)
	}
}

func addLookupFormula(t *testing.T, collection, name, expression string) string {
	t.Helper()
	var field struct {
		ID string `json:"id"`
	}
	createField(t, collection, map[string]any{"name": name, "type": "formula", "config": map[string]any{"formula": map[string]any{"expression": expression}}}).Want(201).JSON(&field)
	return field.ID
}

func lookupFormulaRow(t *testing.T, user, collection, row string) formulaRecord {
	t.Helper()
	var page struct {
		Records []formulaRecord `json:"records"`
	}
	testutil.Call(t, testHandler.ListCollectionRecords, withURLParam(newRequestAs(user, "GET", "/?record_id="+row, nil), "collectionID", collection)).Want(200).JSON(&page)
	if len(page.Records) != 1 {
		t.Fatalf("record response=%+v", page)
	}
	return page.Records[0]
}

func TestCollectionFormulaLookupLifecycle(t *testing.T) {
	source, target := newCollection(t, t.Name()), newCollection(t, t.Name()+" directory")
	email := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "name": "Email", "type": "email"})
	amount := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "name": "Balance", "type": "number"})
	flag := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "name": "Enabled", "type": "checkbox"})
	addLookupFormula(t, target, "Double", "{Balance} * 2")
	relation := newRelationField(t, source, "Bank", fmt.Sprintf(`{"relation":{"to_type":"record","collection_id":%q}}`, target))
	a := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "title": "Example A", "fields": fmt.Sprintf(`{%q:"one@example.test",%q:12,%q:false}`, email, amount, flag)})
	b := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "title": "Example B", "fields": fmt.Sprintf(`{%q:"two@example.test",%q:8,%q:true}`, email, amount, flag)})
	row := newRecord(t, source, "Account")
	empty := newRecord(t, source, "No relation")
	linkRecord(t, source, row, relation, a).Want(201)
	linkRecord(t, source, row, relation, b).Want(201)
	emails := addLookupFormula(t, source, "Emails", "{Bank}.{Email}")
	joined := addLookupFormula(t, source, "Joined", `JOIN("; ", {Bank}.Email)`)
	total := addLookupFormula(t, source, "Total", `SUM({Bank}.{Balance})`)
	doubled := addLookupFormula(t, source, "Doubled", `SUM({Bank}.{Double})`)
	flags := addLookupFormula(t, source, "Flags", `{Bank}.{Enabled}`)
	titles := addLookupFormula(t, source, "Titles", `{Bank}.{title}`)
	fallback := addLookupFormula(t, source, "Fallback", `IFERROR(JOIN(", ", {Bank}.{Email}), "unavailable")`)
	read := func(id string) formulaRecord { return lookupFormulaRow(t, testUserID, source, id) }
	value := read(row)
	if !reflect.DeepEqual(value.Fields[emails], []any{"one@example.test", "two@example.test"}) || value.Fields[joined] != "one@example.test; two@example.test" || value.Fields[total] != float64(20) || value.Fields[doubled] != float64(40) || !reflect.DeepEqual(value.Fields[flags], []any{false, true}) || !reflect.DeepEqual(value.Fields[titles], []any{"Example A", "Example B"}) {
		t.Fatalf("lookup values=%+v", value)
	}
	blank := read(empty)
	if !reflect.DeepEqual(blank.Fields[emails], []any{}) || blank.Fields[total] != float64(0) || blank.Fields[joined] != "" {
		t.Fatalf("empty lookup=%+v", blank)
	}
	if len(recordFields(t, row)) != 0 {
		t.Fatal("lookup results were persisted into source data")
	}
	testutil.Call(t, testHandler.SetCollectionRecordField, withURLParams(newRequest("PUT", "/", map[string]any{"value": 5}), "collectionID", target, "recordID", a, "fieldID", amount)).Want(200)
	if value = read(row); value.Fields[total] != float64(13) || value.Fields[doubled] != float64(26) {
		t.Fatalf("target edit left stale results=%+v", value)
	}
	patchField(t, source, relation, map[string]any{"name": "Institution"}).Want(200)
	patchField(t, target, email, map[string]any{"name": "Contact"}).Want(200)
	var detail struct {
		Fields []struct {
			ID     string         `json:"id"`
			Config PropertyConfig `json:"config"`
		} `json:"fields"`
	}
	testutil.Call(t, testHandler.GetCollection, withURLParam(newRequest("GET", "/", nil), "collectionID", source)).Want(200).JSON(&detail)
	for _, field := range detail.Fields {
		if field.ID == emails {
			if field.Config.Formula.Expression != "{Institution}.{Contact}" || field.Config.Formula.Lookups["{Institution}.{Contact}"].RelationID != relation || field.Config.Formula.Lookups["{Institution}.{Contact}"].FieldID != email {
				t.Fatalf("unstable lookup binding=%+v", field.Config.Formula)
			}
			patchField(t, source, emails, map[string]any{"config": field.Config}).Want(200)
		}
	}
	if read(row).Fields[joined] != "one@example.test; two@example.test" {
		t.Fatal("rename broke stored lookup")
	}
	patchField(t, target, email, map[string]any{"archived": true}).Want(200)
	value = read(row)
	if value.Errors[emails] != "#REF!" || value.Fields[fallback] != "unavailable" {
		t.Fatalf("archived target=%+v", value)
	}
	testutil.Call(t, testHandler.RestoreCollectionField, withURLParams(newRequest("POST", "/", nil), "collectionID", target, "fieldID", email)).Want(200)
	if read(row).Fields[joined] != "one@example.test; two@example.test" {
		t.Fatal("restoring target field did not recover lookup")
	}
	testutil.Call(t, testHandler.DeleteCollectionRecord, withURLParams(newRequest("DELETE", "/", nil), "collectionID", target, "recordID", b)).Want(200)
	if value = read(row); value.Errors[total] != "#REF!" || value.Fields[fallback] != "unavailable" {
		t.Fatalf("deleted target=%+v", value)
	}
	testutil.Call(t, testHandler.RestoreCollectionRecord, withURLParams(newRequest("POST", "/", nil), "collectionID", target, "recordID", b)).Want(200)
	if read(row).Fields[total] != float64(13) {
		t.Fatal("restoring target record did not recover lookup")
	}
	links := readRecord(t, source, row).Links[relation]
	unlinkRecord(t, source, row, links[1].ID).Want(200)
	if value = read(row); value.Fields[total] != float64(5) || !reflect.DeepEqual(value.Fields[emails], []any{"one@example.test"}) {
		t.Fatalf("unlink left stale results=%+v", value)
	}
}

func TestCollectionFormulaLookupPermissionAndTaskOriginator(t *testing.T) {
	source, target := newCollection(t, t.Name()), newCollection(t, t.Name()+" private")
	email := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "name": "Email", "type": "email"})
	relation := newRelationField(t, source, "Institution", fmt.Sprintf(`{"relation":{"to_type":"record","collection_id":%q}}`, target))
	contact := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "title": "Private directory", "fields": fmt.Sprintf(`{%q:"private@example.test"}`, email)})
	row := newRecord(t, source, "Shared source")
	linkRecord(t, source, row, relation, contact).Want(201)
	computed := addLookupFormula(t, source, "Contact", "{Institution}.{Email}")
	viewer := newWorkspaceMember(t, "lookup-reader")
	shareCollection(t, source, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "edit"}}, 1, 200)
	read := func() formulaRecord { return lookupFormulaRow(t, viewer, source, row) }
	value := read()
	if value.Errors[computed] != "#REF!" || value.Fields[computed] != nil {
		t.Fatalf("private target exposed=%+v", value)
	}
	testutil.Call(t, testHandler.CreateCollectionField, withURLParam(newRequestAs(viewer, "POST", "/", map[string]any{"name": "Forbidden lookup", "type": "formula", "config": map[string]any{"formula": map[string]any{"expression": "{Institution}.{Email}"}}}), "collectionID", source)).Want(400)
	shareCollection(t, target, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	if value = read(); !reflect.DeepEqual(value.Fields[computed], []any{"private@example.test"}) {
		t.Fatalf("authorized lookup=%+v", value)
	}
	shareCollection(t, target, "private", "view", nil, nil, 2, 200)
	if value = read(); value.Errors[computed] != "#REF!" || value.Fields[computed] != nil {
		t.Fatalf("revoked target exposed=%+v", value)
	}
	_, agent := agentOnRuntimeOwnedBy(t, testUserID)
	run := runFor(t, agent, dbfx.Issue(t, t.Name()+" task"), viewer)
	var page struct {
		Records []formulaRecord `json:"records"`
	}
	request := run.as(withURLParam(newRequest("GET", "/?record_id="+row, nil), "collectionID", source))
	testutil.Call(t, testHandler.ListCollectionRecords, request).Want(200).JSON(&page)
	if len(page.Records) != 1 || page.Records[0].Errors[computed] != "#REF!" {
		t.Fatalf("runtime owner bypassed originator permissions=%+v", page)
	}
}

func TestCollectionFormulaLookupCannotCrossWorkspaceOrForgeTargetField(t *testing.T) {
	source, target := newCollection(t, t.Name()), newCollection(t, t.Name()+" target")
	otherWS := dbfx.Workspace(t, t.Name()+" foreign", "formula-lookup-foreign")
	foreign := dbfx.Insert(t, "collection", testutil.Cols{"workspace_id": otherWS, "created_by": testUserID, "name": "Foreign"})
	foreignField := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": otherWS, "collection_id": foreign, "name": "Secret", "type": "text"})
	relation := newRelationField(t, source, "Linked", fmt.Sprintf(`{"relation":{"to_type":"record","collection_id":%q}}`, target))
	newRelationField(t, source, "Foreign", fmt.Sprintf(`{"relation":{"to_type":"record","collection_id":%q}}`, foreign))
	for _, config := range []map[string]any{
		{"expression": "{Foreign}.{Secret}"},
		{"expression": "{Linked}.{Secret}", "lookups": map[string]any{"{Linked}.{Secret}": map[string]string{"relation_id": relation, "field_id": foreignField}}},
		{"expression": "{Linked}.{Secret}.{Other}"},
	} {
		createField(t, source, map[string]any{"name": "Rejected", "type": "formula", "config": map[string]any{"formula": config}}).Want(400)
	}
	row := newRecord(t, source, "Row")
	forged := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": source, "name": "Forged", "type": "formula", "config": fmt.Sprintf(`{"formula":{"expression":"{Linked}.{Secret}","lookups":{"{Linked}.{Secret}":{"relation_id":%q,"field_id":%q}}}}`, relation, foreignField)})
	if value := lookupFormulaRow(t, testUserID, source, row); value.Errors[forged] != "#REF!" {
		t.Fatalf("forged cross-workspace field accepted=%+v", value)
	}
}

func TestCollectionFormulaLookupCyclesAndConcurrentEdits(t *testing.T) {
	a, b := newCollection(t, t.Name()+" A"), newCollection(t, t.Name()+" B")
	ar := newRelationField(t, a, "B", fmt.Sprintf(`{"relation":{"to_type":"record","collection_id":%q}}`, b))
	br := newRelationField(t, b, "A", fmt.Sprintf(`{"relation":{"to_type":"record","collection_id":%q}}`, a))
	af, bf := addLookupFormula(t, a, "Value", "1"), addLookupFormula(t, b, "Value", "1")
	body := func(expression string) map[string]any {
		return map[string]any{"config": map[string]any{"formula": map[string]any{"expression": expression}}}
	}
	patchField(t, a, af, body("SUM({B}.{Value})")).Want(200)
	patchField(t, b, bf, body("SUM({A}.{Value})")).Want(400)
	patchField(t, a, af, body("1")).Want(200)
	type result struct {
		code int
		body string
	}
	results := make(chan result, 2)
	for _, input := range []struct{ collection, field, expression string }{{a, af, "SUM({B}.{Value})"}, {b, bf, "SUM({A}.{Value})"}} {
		request := withURLParams(newRequest("PATCH", "/", body(input.expression)), "collectionID", input.collection, "fieldID", input.field)
		go func() {
			response := testutil.Call(t, testHandler.UpdateCollectionField, request)
			results <- result{response.Code, response.Body.String()}
		}()
	}
	counts := map[int]int{}
	for range 2 {
		got := <-results
		counts[got.code]++
		if got.code != 200 && got.code != 400 {
			t.Errorf("unexpected concurrent write=%+v", got)
		}
	}
	if counts[200] != 1 || counts[400] != 1 {
		t.Fatalf("concurrent graph accepted a cycle: %v", counts)
	}
	// Damaged stored data still fails safely at evaluation time.
	dbfx.Exec(t, `UPDATE collection_field SET config=$1::jsonb WHERE id=$2`, fmt.Sprintf(`{"formula":{"expression":"{B}.{Value}","lookups":{"{B}.{Value}":{"relation_id":%q,"field_id":%q}}}}`, ar, bf), af)
	dbfx.Exec(t, `UPDATE collection_field SET config=$1::jsonb WHERE id=$2`, fmt.Sprintf(`{"formula":{"expression":"{A}.{Value}","lookups":{"{A}.{Value}":{"relation_id":%q,"field_id":%q}}}}`, br, af), bf)
	rowA, rowB := newRecord(t, a, "A"), newRecord(t, b, "B")
	linkRecord(t, a, rowA, ar, rowB).Want(201)
	linkRecord(t, b, rowB, br, rowA).Want(201)
	if value := lookupFormulaRow(t, testUserID, a, rowA); value.Errors[af] != "#REF!" {
		t.Fatalf("runtime cycle did not terminate=%+v", value)
	}
}
