package documentcontent

import (
	"encoding/json"
	"strings"
	"testing"
)

const columnRoot = "019abcde-1000-7111-8111-111111111111"
const columnID = "019abcde-2000-7111-8111-111111111111"
const childID = "019abcde-3000-7111-8111-111111111111"
const secondChildID = "019abcde-4000-7111-8111-111111111111"
const resourceID = "019abcde-5000-7111-8111-111111111111"
const copiedResourceID = "019abcde-6000-7111-8111-111111111111"

func columnFixture(child string) string {
	body, _ := json.Marshal(child)
	return Header + "\n\n<!-- multica:block " + columnRoot + " -->\n" + Fence("multica-columns", `{"id":"`+columnRoot+`","schemaVersion":1,"future":9007199254740993123,"columns":[{"id":"`+columnID+`","future":9007199254740993124,"body":`+string(body)+`}]}`)
}
func childFixture(a, b string) string {
	return Header + "\n\n<!-- multica:block " + childID + " -->\n" + a + "\n\n<!-- multica:block " + secondChildID + " -->\n" + b + "\n\n"
}

func TestColumnsSourceResourcesAndOpaqueProtection(t *testing.T) {
	body := columnFixture(childFixture("![image](/api/attachments/"+resourceID+"/download)", "```future\nexample\n```"))
	source, err := Parse(body)
	if err != nil {
		t.Fatal(err)
	}
	if source.Encode() != body || len(source.AllBlocks()) != 3 {
		t.Fatal("lost nested source")
	}
	ids, err := DocumentResourceIDs(body)
	if err != nil || len(ids) != 1 || ids[0] != resourceID {
		t.Fatalf("resources %v %v", ids, err)
	}
	copied, err := RewriteDocumentResources(body, map[string]string{resourceID: copiedResourceID})
	if err != nil {
		t.Fatal(err)
	}
	ids, err = DocumentResourceIDs(copied)
	if err != nil || len(ids) != 1 || ids[0] != copiedResourceID {
		t.Fatalf("copied resources %v %v", ids, err)
	}
	for _, unknown := range []string{"9007199254740993123", "9007199254740993124"} {
		if !strings.Contains(copied, unknown) {
			t.Fatal("rounded unknown field")
		}
	}
	opaque := columnFixture(childFixture("```multica-future\nopaque\n```", "safe"))
	if err := ValidateReplacement(opaque, strings.Replace(opaque, "opaque", "changed", 1)); err == nil {
		t.Fatal("nested opaque rewrite accepted")
	}
	collision := columnFixture(childFixture("a", "b"))
	collision = strings.ReplaceAll(collision, secondChildID, childID)
	if _, err := Parse(collision); err == nil {
		t.Fatal("duplicate nested identity accepted")
	}
}
func TestColumnsMergeAndAnchor(t *testing.T) {
	b := columnFixture(childFixture("A", "B"))
	l := columnFixture(childFixture("Local", "B"))
	r := columnFixture(childFixture("A", "Remote"))
	merged, conflicts, err := Merge(b, l, r)
	if err != nil || len(conflicts) > 0 {
		t.Fatalf("merge %v %v", conflicts, err)
	}
	source, err := Parse(merged)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(source.AllBlocks()[1].Content, "Local") || !strings.Contains(source.AllBlocks()[2].Content, "Remote") {
		t.Fatal("lost child edits")
	}
	_, conflicts, err = Merge(b, l, columnFixture(childFixture("Other", "B")))
	if err != nil || len(conflicts) == 0 {
		t.Fatal("overlap not preserved")
	}
	location := ResolveAnchor(source, Anchor{Kind: "text", BlockID: childID, Quote: "Local"})
	if !location.Valid {
		t.Fatalf("nested anchor: %+v", location)
	}
}

func TestColumnsMergeDoesNotInterpretUnknownDiagramFields(t *testing.T) {
	source := func(a, b string) string {
		payload, _ := json.Marshal(map[string]any{"schemaVersion": 1, "id": columnRoot, "kind": "future", "columns": []any{map[string]any{"id": columnID, "body": childFixture(a, b)}}})
		return Header + "\n\n<!-- multica:block " + columnRoot + " -->\n" + Fence("multica-diagram", string(payload))
	}
	_, conflicts, err := Merge(source("A", "B"), source("L", "B"), source("A", "R"))
	if err != nil || len(conflicts) == 0 {
		t.Fatal("interpreted unknown diagram field as a typed column")
	}
}
