package handler

import "github.com/multica-ai/multica/server/internal/fields"

// Inputs are scalar values or flat lists. Relations must name a target field.
func formulaSourceType(t string) bool {
	switch t {
	case "text", "number", "date", "url", fields.TypeEmail, "checkbox", "select", "multi_select", fields.TypeFormula:
		return true
	}
	return false
}
