package handler

import (
	"net/http"
	"testing"

	"github.com/multica-ai/multica/server/internal/fields"
	"github.com/multica-ai/multica/server/internal/testutil"
)

type reciprocalField struct {
	ID     string `json:"id"`
	Config struct {
		Relation fields.RelationConfig `json:"relation"`
	} `json:"config"`
}

func TestReciprocalRelationCreationAndEditing(t *testing.T) {
	source := newCollection(t, t.Name())
	target := newCollection(t, t.Name()+" target")
	var field reciprocalField
	createField(t, source, map[string]any{"name": "Customers", "type": "relation", "config": map[string]any{"relation": map[string]any{"to_type": "record", "collection_id": target}}, "reverse_relation": map[string]any{"name": "Orders"}}).Want(201).JSON(&field)
	var reverseID string
	dbfx.QueryRow(t, `SELECT id::text FROM collection_field WHERE collection_id=$1 AND name='Orders'`, target).Scan(&reverseID)
	if reverseID == "" {
		t.Fatal("creating the relation did not create the reverse field")
	}
	dbfx.Cleanup(t, "DELETE FROM collection_field WHERE id=$1", reverseID)
	a, b := newRecord(t, source, "Order A"), newRecord(t, target, "Customer B")
	linkRecord(t, source, a, field.ID, b).Want(201)
	reverse := readRecord(t, target, b)
	if len(reverse.Links[reverseID]) != 1 || reverse.Links[reverseID][0].ToID != a {
		t.Fatalf("reverse links: %+v", reverse)
	}
	linkRecord(t, target, b, reverseID, a).Want(200)
	unlinkRecord(t, target, b, reverse.Links[reverseID][0].ID).Want(200)
	if got := readRecord(t, source, a); len(got.Links[field.ID]) != 0 {
		t.Fatalf("unlink left forward edge: %+v", got)
	}
	linkRecord(t, target, b, reverseID, a).Want(201)
	forward := readRecord(t, source, a)
	if len(forward.Links[field.ID]) != 1 {
		t.Fatalf("reverse edit did not create forward edge: %+v", forward)
	}
	unlinkRecord(t, source, a, forward.Links[field.ID][0].ID).Want(200)
	if got := readRecord(t, target, b); len(got.Links[reverseID]) != 0 {
		t.Fatalf("unlink left reverse edge: %+v", got)
	}
	if field.Config.Relation.CollectionID != target {
		t.Fatalf("incorrect target: %+v", field)
	}
}

func reciprocalInput(target, forward, reverse string) map[string]any {
	return map[string]any{"name": forward, "type": "relation", "config": map[string]any{"relation": map[string]any{"to_type": "record", "collection_id": target}}, "reverse_relation": map[string]any{"name": reverse}}
}

func createReciprocalFixture(t *testing.T, source, target string) (string, string) {
	t.Helper()
	var field reciprocalField
	createField(t, source, reciprocalInput(target, "Forward", "Reverse")).Want(201).JSON(&field)
	reverse := field.Config.Relation.ReciprocalFieldID
	if reverse == "" {
		t.Fatal("missing reciprocal field metadata")
	}
	dbfx.Cleanup(t, "DELETE FROM collection_field WHERE id=$1", reverse)
	var config []byte
	dbfx.QueryRow(t, "SELECT config FROM collection_field WHERE id=$1", reverse).Scan(&config)
	relation, valid := fields.ParseRelationConfig(config)
	if !valid || relation.ReciprocalFieldID != field.ID || relation.CollectionID != source {
		t.Fatalf("unpaired reverse config: %s", config)
	}
	return field.ID, reverse
}

func TestReciprocalRelationCreationRollsBack(t *testing.T) {
	for _, scenario := range []string{"duplicate name", "target full", "self table full"} {
		t.Run(scenario, func(t *testing.T) {
			source, target := newCollection(t, t.Name()), newCollection(t, t.Name()+" target")
			if scenario == "self table full" {
				target = source
			}
			if scenario == "duplicate name" {
				dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": target, "name": "Reverse", "type": "text"})
			} else {
				size := 50
				if target == source {
					size = 49
				}
				dbfx.Exec(t, `INSERT INTO collection_field(workspace_id,collection_id,name,type) SELECT $1,$2,'Field '||n,'text' FROM generate_series(1,$3) n`, testWorkspaceID, target, size)
				dbfx.Cleanup(t, "DELETE FROM collection_field WHERE collection_id=$1", target)
			}
			before := dbfx.Count(t, "SELECT count(*) FROM collection_field WHERE collection_id=$1", source)
			status := 400
			if scenario == "duplicate name" {
				status = 409
			}
			createField(t, source, reciprocalInput(target, "Forward", "Reverse")).Want(status)
			if after := dbfx.Count(t, "SELECT count(*) FROM collection_field WHERE collection_id=$1", source); after != before {
				t.Fatalf("failed create left fields: before=%d after=%d", before, after)
			}
		})
	}
}

func TestReciprocalRelationPermissionsAndInput(t *testing.T) {
	source, target := newCollection(t, t.Name()), newCollection(t, t.Name()+" target")
	_, _, member := privateAgentTestFixture(t)
	shareCollection(t, source, "private", "view", nil, []map[string]string{{"user_id": member, "role": "edit"}}, 1, 200)
	shareCollection(t, target, "private", "view", nil, []map[string]string{{"user_id": member, "role": "view"}}, 1, 200)
	request := withURLParam(newRequestAs(member, "POST", "/", reciprocalInput(target, "Forward", "Reverse")), "collectionID", source)
	testutil.Call(t, testHandler.CreateCollectionField, request).Want(http.StatusForbidden)
	if got := dbfx.Count(t, "SELECT count(*) FROM collection_field WHERE collection_id=$1 OR collection_id=$2", source, target); got != 0 {
		t.Fatalf("permission failure created %d fields", got)
	}
	// The old one-way API continues to work with a read-only target.
	input := reciprocalInput(target, "One way", "Reverse")
	delete(input, "reverse_relation")
	request = withURLParam(newRequestAs(member, "POST", "/", input), "collectionID", source)
	var created reciprocalField
	testutil.Call(t, testHandler.CreateCollectionField, request).Want(201).JSON(&created)
	dbfx.Cleanup(t, "DELETE FROM collection_field WHERE id=$1", created.ID)
	if created.Config.Relation.ReciprocalFieldID != "" {
		t.Fatal("ordinary relation unexpectedly paired")
	}
	for _, body := range []map[string]any{
		{"name": "Bad", "type": "text", "reverse_relation": map[string]any{"name": "Back"}},
		{"name": "Bad", "type": "relation", "config": map[string]any{"relation": map[string]any{"to_type": "issue"}}, "reverse_relation": map[string]any{"name": "Back"}},
		{"name": "Bad", "type": "relation", "config": map[string]any{"relation": map[string]any{"to_type": "record", "collection_id": target, "reciprocal_field_id": created.ID}}},
		reciprocalInput(target, "Bad", " "),
	} {
		createField(t, source, body).Want(400)
	}
}

func TestReciprocalRelationsWithinOneTable(t *testing.T) {
	collection := newCollection(t, t.Name())
	forward, reverse := createReciprocalFixture(t, collection, collection)
	a, b := newRecord(t, collection, "A"), newRecord(t, collection, "B")
	linkRecord(t, collection, a, forward, a).Want(400)
	linkRecord(t, collection, a, forward, b).Want(201)
	got := readRecord(t, collection, b)
	if len(got.Links[reverse]) != 1 || got.Links[reverse][0].ToID != a {
		t.Fatalf("self table reverse: %+v", got)
	}
	unlinkRecord(t, collection, b, got.Links[reverse][0].ID).Want(200)
	if len(readRecord(t, collection, a).Links[forward]) != 0 {
		t.Fatal("self table forward link remains")
	}
}

func TestReciprocalRelationLimitsAndTrash(t *testing.T) {
	source, target := newCollection(t, t.Name()), newCollection(t, t.Name()+" target")
	forward, reverse := createReciprocalFixture(t, source, target)
	a, b := newRecord(t, source, "A"), newRecord(t, target, "B")
	dbfx.Exec(t, `INSERT INTO record_link(workspace_id,collection_id,from_record_id,from_field_id,to_type,to_id) SELECT $1,$2,$3,$4,'record',gen_random_uuid() FROM generate_series(1,50)`, testWorkspaceID, target, b, reverse)
	linkRecord(t, source, a, forward, b).Want(400)
	if got := dbfx.Count(t, "SELECT count(*) FROM record_link WHERE from_record_id=$1", a); got != 0 {
		t.Fatalf("reverse cap left %d forward edges", got)
	}
	dbfx.Exec(t, "DELETE FROM record_link WHERE from_record_id=$1", b)
	linkRecord(t, source, a, forward, b).Want(201)
	// Archiving the reverse column keeps its values synchronized for restoration.
	patchField(t, target, reverse, map[string]any{"archived": true}).Want(200)
	got := readRecord(t, source, a)
	unlinkRecord(t, source, a, got.Links[forward][0].ID).Want(200)
	if got := dbfx.Count(t, "SELECT count(*) FROM record_link WHERE from_record_id=$1", b); got != 0 {
		t.Fatal("archived reverse retained removed link")
	}
	linkRecord(t, source, a, forward, b).Want(201)
	request := withURLParams(newRequest("DELETE", "/", nil), "collectionID", target, "recordID", b)
	testutil.Call(t, testHandler.DeleteCollectionRecord, request).Want(200)
	got = readRecord(t, source, a)
	if len(got.Links[forward]) != 1 || !got.Links[forward][0].Missing {
		t.Fatalf("trashed target: %+v", got)
	}
	unlinkRecord(t, source, a, got.Links[forward][0].ID).Want(200)
	if got := dbfx.Count(t, "SELECT count(*) FROM record_link WHERE from_record_id=$1", b); got != 0 {
		t.Fatal("trashed reverse retained removed link")
	}
}
