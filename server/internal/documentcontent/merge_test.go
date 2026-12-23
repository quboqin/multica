package documentcontent

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestMergeNonOverlappingLinesAndConflicts(t *testing.T) {
	for _, tc := range []struct {
		name, base, local, current, want string
		conflict                         bool
	}{
		{"separate edits", "one\ntwo\nthree\n", "ONE\ntwo\nthree\n", "one\ntwo\nTHREE\n", "ONE\ntwo\nTHREE\n", false},
		{"insert and edit", "one\ntwo\nthree\n", "new\none\ntwo\nthree\n", "one\ntwo\nTHREE\n", "new\none\ntwo\nTHREE\n", false},
		{"delete and edit", "one\ntwo\nthree\n", "one\nthree\n", "ONE\ntwo\nthree\n", "ONE\nthree\n", false},
		{"same edit", "one\ntwo\n", "ONE\ntwo\n", "ONE\ntwo\n", "ONE\ntwo\n", false},
		{"competing edit", "one\ntwo\n", "ONE\ntwo\n", "different\ntwo\n", "", true},
		{"competing insert", "one\n", "local\none\n", "remote\none\n", "", true},
		{"multiple separated edits", "a\nb\nc\nd\ne\n", "A\nb\nc\nd\nE\n", "a\nb\nC\nd\ne\n", "A\nb\nC\nd\nE\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, conflicts, err := Merge(tc.base, tc.local, tc.current)
			if err != nil || (len(conflicts) > 0) != tc.conflict || got != tc.want {
				t.Fatalf("merge = %q, %+v, %v", got, conflicts, err)
			}
		})
	}
}

func TestMergeSheetCellsAndDiagramFields(t *testing.T) {
	for _, kind := range []string{"multica-sheet", "multica-diagram"} {
		t.Run(kind, func(t *testing.T) {
			source := func(payload string) string {
				return Header + "\n\n<!-- multica:block " + blockID + " -->\n" + Fence(kind, payload)
			}
			base := `{"schemaVersion":1,"id":"` + blockID + `","cells":{"row:a":{"value":2},"row:b":{"value":3}},"nodes":[{"id":"node","label":"Old","position":{"x":0,"y":0}}],"future":{"number":9007199254740993}}`
			local := strings.Replace(base, `"value":2`, `"value":4`, 1)
			local = strings.Replace(local, `"label":"Old"`, `"label":"New"`, 1)
			current := strings.Replace(base, `"value":3`, `"value":5`, 1)
			current = strings.Replace(current, `"x":0`, `"x":10`, 1)
			merged, conflicts, err := Merge(source(base), source(local), source(current))
			if err != nil || len(conflicts) > 0 {
				t.Fatalf("merge failed: %+v, %v", conflicts, err)
			}
			parsed, err := Parse(merged)
			if err != nil {
				t.Fatal(err)
			}
			data := parsed.Blocks[0].Data
			for _, field := range []string{"cells", "nodes", "future"} {
				if !json.Valid(data[field]) {
					t.Fatalf("lost %s", field)
				}
			}
			if !strings.Contains(merged, "9007199254740993") || !strings.Contains(merged, `"value":4`) || !strings.Contains(merged, `"value":5`) || !strings.Contains(merged, `"label":"New"`) || !strings.Contains(merged, `"x":10`) {
				t.Fatalf("merged fields lost: %s", merged)
			}
			conflicting := strings.Replace(base, `"value":2`, `"value":9`, 1)
			_, conflicts, err = Merge(source(base), source(local), source(conflicting))
			if err != nil || len(conflicts) != 1 || conflicts[0].Path != "/cells/row:a/value" {
				t.Fatalf("wrong conflict: %+v, %v", conflicts, err)
			}
		})
	}
}

func TestMergeBlockRemovalAndMoveConflictWithContentChange(t *testing.T) {
	secondID := "019abcde-2222-7222-8222-222222222222"
	thirdID := "019abcde-3333-7333-8333-333333333333"
	block := func(id, body string) string { return "<!-- multica:block " + id + " -->\n" + body + "\n\n" }
	a, b, c := block(blockID, "a"), block(secondID, "b"), block(thirdID, "c")
	base := Header + "\n\n" + a + b + c
	for _, local := range []string{Header + "\n\n" + b + c, Header + "\n\n" + b + c + a} {
		_, conflicts, err := Merge(base, local, Header+"\n\n"+block(blockID, "changed")+b+c)
		if err != nil || len(conflicts) == 0 || conflicts[0].BlockID != blockID {
			t.Fatalf("lost structural conflict: %+v, %v", conflicts, err)
		}
	}
}
