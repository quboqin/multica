package handler

import (
	"encoding/json"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestDeleteCollectionOptionCleansLiveAndTrashedRecordsAndAllowsEmptyCatalog(t *testing.T) {
	for _, kind := range []string{"select", "multi_select"} {
		t.Run(kind, func(t *testing.T) {
			c := dbfx.Insert(t, "collection", testutil.Cols{"workspace_id": testWorkspaceID, "created_by": testUserID, "name": kind + " option cleanup"})
			f := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "name": "Stage", "type": kind, "config": collectionOptionsConfig()})
			other := dbfx.Insert(t, "collection", testutil.Cols{"workspace_id": testWorkspaceID, "created_by": testUserID, "name": "Other"})
			outsideField := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": other, "name": "Other stage", "type": kind, "config": collectionOptionsConfig()})
			testutil.Call(t, testHandler.DeleteCollectionFieldOption, withURLParams(newRequest("DELETE", "/", nil), "collectionID", c, "fieldID", outsideField, "optionID", optionRed)).Want(404)
			outside := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": other, "title": "Unrelated", "fields": `{"untouched":"yes"}`})
			value := any(optionRed)
			if kind == "multi_select" {
				value = []string{optionRed, optionGreen}
			}
			raw, _ := json.Marshal(map[string]any{f: value, "other": "kept"})
			live := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": "Live", "fields": string(raw)})
			trash := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": "Trash", "fields": string(raw), "deleted_at": "2026-01-01T00:00:00Z"})
			remove := func(id string, status int) {
				t.Helper()
				testutil.Call(t, testHandler.DeleteCollectionFieldOption, withURLParams(newRequest("DELETE", "/", nil), "collectionID", c, "fieldID", f, "optionID", id)).Want(status)
			}
			remove("invalid", 400)
			remove("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 404)
			remove(optionRed, 200)
			for _, id := range []string{live, trash} {
				got := recordFields(t, id)
				if got["other"] != "kept" {
					t.Fatalf("unrelated value changed: %v", got)
				}
				if kind == "select" {
					if _, ok := got[f]; ok {
						t.Fatalf("removed value retained: %v", got)
					}
				} else {
					list, _ := got[f].([]any)
					if len(list) != 1 || list[0] != optionGreen {
						t.Fatalf("remaining selection lost: %v", got)
					}
				}
			}
			if recordFields(t, outside)["untouched"] != "yes" {
				t.Fatal("other collection changed")
			}
			remove(optionRed, 404)
			remove(optionGreen, 200)
			remove(optionBlue, 200)
			for _, id := range []string{live, trash} {
				if _, ok := recordFields(t, id)[f]; ok {
					t.Fatal("last option value remains")
				}
			}
			var field struct{ Config PropertyConfig }
			testutil.Call(t, testHandler.AddCollectionFieldOption, withURLParams(newRequest("POST", "/", map[string]any{"name": "New"}), "collectionID", c, "fieldID", f)).Want(200).JSON(&field)
			if len(field.Config.Options) != 1 || field.Config.Options[0].Name != "New" {
				t.Fatalf("empty catalog could not be reused: %+v", field)
			}
		})
	}
}
