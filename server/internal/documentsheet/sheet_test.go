package documentsheet

import (
	"encoding/json"
	"fmt"
	"testing"
)

func sample(t *testing.T, cells string) Sheet {
	t.Helper()
	s, err := Decode([]byte(`{"schemaVersion":1,"id":"sheet","rows":["r1","r2","r3"],"columns":["a","b","c"],"cells":` + cells + `,"styles":{"money":{"numberFormat":"$0.00","bold":true},"percent":{"numberFormat":"0.0%"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestCalculateFormalSamples(t *testing.T) {
	for _, tc := range []struct{ formula, want string }{
		{"=A1+B1", "5"}, {"=SUM($A$1:B1)", "5"},
		{"=IF(A1>1,ROUND(2.345,2),0)", "2.35"},
		{"=-A1*(B1+1)/2", "-4"}, {"=AVERAGE(A1:B1)", "2.5"},
		{"=MIN(A1:B1)", "2"}, {"=MAX(A1:B1)", "3"}, {"=COUNT(A1:B1)", "2"},
		{"=IF(TRUE,\"中文\",\"no\")", "中文"},
	} {
		t.Run(tc.formula, func(t *testing.T) {
			formula, _ := json.Marshal(tc.formula)
			s := sample(t, `{"r1:a":{"type":"number","value":2},"r1:b":{"type":"number","value":3},"r1:c":{"formula":`+string(formula)+`}}`)
			values, err := Calculate(s)
			if err != nil {
				t.Fatal(err)
			}
			if got := values["r1:c"]; got.Error != "" || got.Display != tc.want {
				t.Fatalf("got %+v, want %s", got, tc.want)
			}
			if tc.formula == "=A1+B1" {
				cell := s.Cells["r1:a"]
				cell.Value = json.RawMessage("4")
				s.Cells["r1:a"] = cell
				values, err = Calculate(s)
				if err != nil || values["r1:c"].Display != "7" {
					t.Fatalf("recalculate: %v, %v", values, err)
				}
			}
		})
	}
}

func TestCalculateErrorsPreserveFormula(t *testing.T) {
	for _, tc := range []struct{ formula, code string }{
		{"=1/0", "#DIV/0!"}, {"=Z99", "#REF!"}, {"=#REF!+1", "#REF!"},
		{"=C1", "#CYCLE!"}, {"=WEBSERVICE(\"https://example.com\")", "#UNSUPPORTED!"},
		{"=Sheet2!A1", "#REF!"}, {"='[book.xlsx]Sheet1'!A1", "#REF!"},
		{"=2^3", "#UNSUPPORTED!"}, {"=1+", "#FORMULA!"}, {"=SUM(A1", "#FORMULA!"}, {"=\"unclosed", "#FORMULA!"},
	} {
		t.Run(tc.formula, func(t *testing.T) {
			formula, _ := json.Marshal(tc.formula)
			s := sample(t, `{"r1:c":{"formula":`+string(formula)+`}}`)
			values, err := Calculate(s)
			if err != nil {
				t.Fatal(err)
			}
			if got := values["r1:c"]; got.Error != tc.code || got.Display != tc.code {
				t.Fatalf("got %+v, want %s", got, tc.code)
			}
			if s.Cells["r1:c"].Formula != tc.formula {
				t.Fatal("formula source changed")
			}
		})
	}
	s := sample(t, `{"r1:a":{"formula":"=B1"},"r1:b":{"formula":"=A1"},"r1:c":{"formula":"=SUM(A1:B1)"}}`)
	values, err := Calculate(s)
	if err != nil {
		t.Fatal(err)
	}
	for key, result := range values {
		if result.Error != "#CYCLE!" {
			t.Fatalf("%s: %+v", key, result)
		}
	}
}

func TestCalculateFormatsAndUTCDate(t *testing.T) {
	s := sample(t, `{"r1:a":{"type":"number","value":2.3,"styleId":"money"},"r1:b":{"type":"number","value":0.125,"styleId":"percent"},"r1:c":{"type":"date","value":"2026-12-07T08:30:00+08:00"},"r2:a":{"type":"text","value":"中文"},"r2:b":{"type":"boolean","value":true},"r2:c":{"formula":"=A1*2","styleId":"money"}}`)
	values, err := Calculate(s)
	if err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]string{"r1:a": "$2.30", "r1:b": "12.5%", "r1:c": "2026-12-07 00:30:00", "r2:a": "中文", "r2:b": "TRUE", "r2:c": "$4.60"} {
		if got := values[key]; got.Display != want || got.Error != "" {
			t.Fatalf("%s: %+v, want %s", key, got, want)
		}
	}
}

func TestIfDoesNotPropagateAnUnusedBranchError(t *testing.T) {
	s := sample(t, `{"r1:a":{"formula":"=1/0"},"r1:b":{"formula":"=IF(TRUE,5,A1)"}}`)
	values, err := Calculate(s)
	if err != nil {
		t.Fatal(err)
	}
	if got := values["r1:b"]; got.Display != "5" || got.Error != "" {
		t.Fatalf("unused error escaped IF: %+v", got)
	}
}

func TestDecodeRejectsAmbiguousOrInvalidCells(t *testing.T) {
	for _, cells := range []string{
		`{"r1:a":{"type":"number","value":1e999}}`, `{"r1:a":{"type":"number","value":null}}`,
		`{"r1:a":{"type":"text","value":null}}`, `{"r1:a":{"type":"date","value":"tomorrow"}}`,
		`{"missing:a":{"type":"number","value":1}}`, `{"r1:a":{"type":"number","value":1,"styleId":"missing"}}`,
	} {
		_, err := Decode([]byte(`{"schemaVersion":1,"id":"sheet","rows":["r1"],"columns":["a"],"cells":` + cells + `}`))
		if err == nil {
			t.Errorf("accepted %s", cells)
		}
	}
}

func TestDecodeRejectsInvalidStyleAndDimensions(t *testing.T) {
	for _, fields := range []string{
		`"styles":{"bad":{"alignment":"sideways"}}`,
		`"styles":{"bad":{"color":"red"}}`,
		`"styles":{"bad":{"borders":[{"type":"top","style":99}]}}`,
		`"rowHeights":{"missing":20}`, `"columnWidths":{"a":0}`,
	} {
		_, err := Decode([]byte(`{"schemaVersion":1,"id":"sheet","rows":["r1"],"columns":["a"],"cells":{},` + fields + `}`))
		if err == nil {
			t.Errorf("accepted %s", fields)
		}
	}
}

func BenchmarkCalculate10000Cells(b *testing.B) {
	s := Sheet{SchemaVersion: 1, ID: "sheet", Columns: []string{"a", "b"}, Cells: map[string]Cell{}}
	for i := range 5000 {
		row := fmt.Sprintf("r%d", i)
		s.Rows = append(s.Rows, row)
		s.Cells[row+":a"] = Cell{Type: "number", Value: json.RawMessage("2")}
		s.Cells[row+":b"] = Cell{Formula: fmt.Sprintf("=A%d+3", i+1)}
	}
	b.ResetTimer()
	for range b.N {
		values, err := Calculate(s)
		if err != nil || values["r4999:b"].Display != "5" {
			b.Fatalf("%v", err)
		}
	}
}
