package documentcontent

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestValidateDiagrams(t *testing.T) {
	const id = "019abcde-1111-7111-8111-111111111111"
	base := `{"schemaVersion":1,"id":"` + id + `","kind":"uml","nodes":[{"id":"n","type":"class","label":"用户","position":{"x":0,"y":1},"width":180,"height":150,"fields":["+ name: string"],"methods":["+ run(): void"],"future":900719925474099312345}],"edges":[{"id":"e","source":"n","target":"n","label":"inherits","relation":"inheritance"}]}`
	for _, tc := range []struct {
		name, raw string
		valid     bool
	}{
		{"uml", base, true},
		{"flow", strings.ReplaceAll(strings.ReplaceAll(strings.ReplaceAll(base, `"uml"`, `"flowchart"`), `"class"`, `"decision"`), `"inheritance"`, `"arrow"`), true},
		{"missing endpoint", strings.Replace(base, `"target":"n"`, `"target":"missing"`, 1), false},
		{"negative size", strings.Replace(base, `"width":180`, `"width":-1`, 1), false},
		{"unknown node", strings.Replace(base, `"class"`, `"future"`, 1), false},
		{"invalid position", strings.Replace(base, `"x":0`, `"x":null`, 1), false},
		{"wrong relationship", strings.Replace(base, `"inheritance"`, `"arrow"`, 1), false},
		{"missing nodes", strings.Replace(base, `"nodes":`, `"futureNodes":`, 1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			source, err := Parse(Header + "\n\n<!-- multica:block " + id + " -->\n" + Fence("multica-diagram", tc.raw))
			if err != nil {
				t.Fatal(err)
			}
			err = ValidateDiagrams(source)
			if storedErr := ValidateStoredDiagrams(source); (storedErr == nil) != tc.valid {
				t.Fatalf("stored structure valid=%v: %v", tc.valid, storedErr)
			}
			if (err == nil) != tc.valid {
				t.Fatalf("valid=%v: %v", tc.valid, err)
			}
			if err != nil && !strings.Contains(err.Error(), id) {
				t.Fatalf("missing block location: %v", err)
			}
			if source.Blocks[0].Raw != "<!-- multica:block "+id+" -->\n"+Fence("multica-diagram", tc.raw) {
				t.Fatal("validation changed source")
			}
		})
	}
}

func TestDiagramCapacity(t *testing.T) {
	const id = "019abcde-1111-7111-8111-111111111111"
	for _, kind := range []string{"flowchart", "uml", "excalidraw"} {
		for _, count := range []int{1000, 1001} {
			t.Run(fmt.Sprintf("%s/%d", kind, count), func(t *testing.T) {
				data := map[string]any{"id": id, "schemaVersion": 1, "kind": kind}
				nodes := make([]any, 0, count)
				for i := 0; i < count; i++ {
					if kind == "excalidraw" {
						nodes = append(nodes, map[string]any{"id": fmt.Sprint(i), "type": "rectangle", "x": 0, "y": 0, "width": 10, "height": 10})
					} else {
						typ := "rectangle"
						if kind == "uml" {
							typ = "class"
						}
						nodes = append(nodes, map[string]any{"id": fmt.Sprint(i), "type": typ, "label": "node", "position": map[string]int{"x": 0, "y": 0}, "width": 10, "height": 10})
					}
				}
				if kind == "excalidraw" {
					nodes = append(nodes, map[string]any{"id": "deleted", "type": "rectangle", "isDeleted": true, "x": 0, "y": 0, "width": 10, "height": 10})
					data["elements"], data["appState"], data["files"] = nodes, map[string]any{}, map[string]any{}
				} else {
					// Connections count toward the same per-diagram budget.
					data["nodes"] = nodes[:len(nodes)-1]
					data["edges"] = []any{map[string]any{"id": "edge", "source": "0", "target": "0", "label": "edge", "relation": map[bool]string{true: "association", false: "arrow"}[kind == "uml"]}}
				}
				raw, _ := json.Marshal(data)
				body := Header + "\n\n<!-- multica:block " + id + " -->\n" + Fence("multica-diagram", string(raw))
				source, err := Parse(body)
				if err != nil {
					t.Fatal(err)
				}
				err = ValidateDiagrams(source)
				if storedErr := ValidateStoredDiagrams(source); storedErr != nil {
					t.Fatalf("stored history: %v", storedErr)
				}
				var capacity *DiagramCapacityError
				if count == 1001 {
					if !errors.As(err, &capacity) || capacity.Count != count || capacity.BlockID != id {
						t.Fatalf("capacity error: %v", err)
					}
				} else if err != nil {
					t.Fatal(err)
				}
			})
		}
	}
}
