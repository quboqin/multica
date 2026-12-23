package documentcontent

import (
	"encoding/json"

	"github.com/multica-ai/multica/server/internal/documentsheet"
)

type SheetCalculation struct {
	Cells map[string]documentsheet.Result `json:"cells"`
	Error string                          `json:"error,omitempty"`
}

func ValidateSheets(source Source) error {
	for _, block := range source.AllBlocks() {
		if block.Kind != "multica-sheet" || block.ReadOnly {
			continue
		}
		raw, err := json.Marshal(block.Data)
		if err == nil {
			_, err = documentsheet.Decode(raw)
		}
		if err != nil {
			return &SourceError{BlockID: block.ID, Message: err.Error()}
		}
	}
	return nil
}

// SheetCalculations is a projection of this exact source, never a second saved
// truth. Older invalid sheets remain readable with an explicit block error.
func SheetCalculations(body string) map[string]SheetCalculation {
	results := map[string]SheetCalculation{}
	source, err := Parse(body)
	if err != nil {
		return results
	}
	for _, block := range source.AllBlocks() {
		if block.Kind != "multica-sheet" || block.ReadOnly {
			continue
		}
		result := SheetCalculation{Cells: map[string]documentsheet.Result{}}
		raw, err := json.Marshal(block.Data)
		if err == nil {
			var sheet documentsheet.Sheet
			sheet, err = documentsheet.Decode(raw)
			if err == nil {
				result.Cells, err = documentsheet.Calculate(sheet)
			}
		}
		if err != nil {
			result.Error = err.Error()
			result.Cells = map[string]documentsheet.Result{}
		}
		results[block.ID] = result
	}
	return results
}
