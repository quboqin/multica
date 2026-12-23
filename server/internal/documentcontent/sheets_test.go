package documentcontent

import (
	"strings"
	"testing"
)

func TestSheetProjectionPreservesSourceAndReportsInvalidBlock(t *testing.T) {
	const id = "019abcde-1111-7111-8111-111111111111"
	body := Header + "\n\n<!-- multica:block " + id + " -->\n```multica-sheet\n" + `{"schemaVersion":1,"id":"` + id + `","rows":["r"],"columns":["a"],"cells":{"r:a":{"formula":"=2+3"}},"future":90071992547409931234}` + "\n```\n"
	source, err := Parse(body)
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateSheets(source); err != nil {
		t.Fatal(err)
	}
	result := SheetCalculations(body)[id]
	if result.Error != "" || result.Cells["r:a"].Display != "5" || source.Encode() != body {
		t.Fatalf("projection changed source or failed: %+v", result)
	}
	invalid := strings.Replace(body, `"r:a"`, `"removed:a"`, 1)
	source, err = Parse(invalid)
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateSheets(source); err == nil || !strings.Contains(err.Error(), id) {
		t.Fatalf("missing block diagnostic: %v", err)
	}
	result = SheetCalculations(invalid)[id]
	if result.Error == "" || result.Cells == nil || len(result.Cells) != 0 {
		t.Fatalf("invalid historical block got fabricated values: %+v", result)
	}
	future := strings.Replace(body, `"schemaVersion":1`, `"schemaVersion":2`, 1)
	if results := SheetCalculations(future); len(results) != 0 {
		t.Fatalf("calculated an unsupported future schema: %+v", results)
	}
}
