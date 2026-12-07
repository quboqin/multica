package documentcontent

import (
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
