package formula

import (
	"encoding/json"
	"testing"
)

func TestFormulaFilterValues(t *testing.T) {
	for _, tt := range []struct {
		name, raw string
		value     any
		want      bool
	}{
		{"numeric string", `"4"`, float64(4), true},
		{"numeric mismatch", `"5"`, float64(4), false},
		{"typed number", `4`, float64(4), true},
		{"typed number is not text", `4`, "4", false},
		{"boolean string", `"false"`, false, true},
		{"boolean typed", `false`, false, true},
		{"zero remains populated", `{"op":"not_empty"}`, float64(0), true},
		{"false remains populated", `{"op":"is_empty"}`, false, false},
		{"text exact", `"A"`, "A", true},
		{"text exact case", `"a"`, "A", false},
		{"list exact", `"a"`, []any{"a", "b"}, true},
		{"list neq excludes any matching item", `{"op":"neq","value":"a"}`, []any{"a", "b"}, false},
		{"list neq includes nonmatches", `{"op":"neq","value":"c"}`, []any{"a", "b"}, true},
		{"neq includes empty", `{"op":"neq","value":"a"}`, nil, true},
		{"empty lookup", `null`, []any{}, true},
		{"all blank lookup", `{"op":"is_empty"}`, []any{nil, ""}, true},
		{"mixed blank lookup", `{"op":"is_empty"}`, []any{nil, "x"}, false},
		{"empty inequality", `{"op":"neq","value":null}`, []any{nil, ""}, false},
		{"legacy empty", `"__none__"`, nil, true},
		{"case folded contains", `{"op":"contains","value":"EXAMPLE"}`, []any{"a@example.test"}, true},
		{"unicode contains", `{"op":"contains","value":"机构"}`, "机构甲", true},
		{"literal wildcards", `{"op":"contains","value":"%_"}`, "ab%_cd", true},
		{"no wildcard expansion", `{"op":"contains","value":"%_"}`, "abcd", false},
		{"contains ignores numbers", `{"op":"contains","value":"4"}`, []any{float64(4)}, false},
		{"gt any list value", `{"op":"gt","value":"3"}`, []any{float64(2), float64(4)}, true},
		{"gte includes equal", `{"op":"gte","value":4}`, float64(4), true},
		{"lt excludes equal", `{"op":"lt","value":"4"}`, float64(4), false},
		{"lte includes equal", `{"op":"lte","value":"4"}`, float64(4), true},
		{"numeric ops ignore text", `{"op":"gt","value":"3"}`, "4", false},
		{"empty list is not numeric zero", `{"op":"gte","value":"0"}`, []any{}, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			f, err := CompileFilter(json.RawMessage(tt.raw))
			if err != nil {
				t.Fatal(err)
			}
			if got := f.Match(tt.value); got != tt.want {
				t.Fatalf("Match(%#v)=%v want %v", tt.value, got, tt.want)
			}
		})
	}
}

func TestFormulaFilterRejectsMalformedInput(t *testing.T) {
	for _, raw := range []string{`{`, `[]`, `{}`, `{"x":"y"}`, `{"op":"unknown","value":"x"}`, `{"op":"exact"}`, `{"op":"neq","value":{}}`, `{"op":"contains","value":0}`, `{"op":"contains","value":""}`, `{"op":"gt","value":"NaN"}`, `{"op":"gt","value":"Infinity"}`, `{"op":"gt","value":false}`, `{"op":"is_empty","typo":1}`} {
		if _, err := CompileFilter(json.RawMessage(raw)); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}
