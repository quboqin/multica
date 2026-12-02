package fields

import (
	"fmt"
	"strings"
)

// NumberFormat affects presentation only; stored values retain their precision.
type NumberFormat struct {
	Style         string `json:"style"`
	DecimalPlaces *int   `json:"decimal_places,omitempty"`
	Currency      string `json:"currency,omitempty"`
}

func ValidateNumberFormat(fieldType string, input *NumberFormat) (*NumberFormat, error) {
	if input == nil {
		return nil, nil
	}
	if fieldType != "number" && fieldType != TypeFormula {
		return nil, fmt.Errorf("type %q does not accept number formatting", fieldType)
	}
	result := *input
	switch result.Style {
	case "decimal":
		if result.DecimalPlaces == nil || *result.DecimalPlaces < 0 || *result.DecimalPlaces > 10 {
			return nil, fmt.Errorf("decimal_places must be an integer from 0 to 10")
		}
		if result.Currency != "" {
			return nil, fmt.Errorf("decimal formatting does not take a currency")
		}
	case "currency":
		if result.DecimalPlaces != nil && *result.DecimalPlaces != 2 {
			return nil, fmt.Errorf("currency formatting requires two decimal places")
		}
		result.Currency = strings.ToUpper(strings.TrimSpace(result.Currency))
		if len(result.Currency) != 3 {
			return nil, fmt.Errorf("currency must be a three-letter code")
		}
		for _, letter := range result.Currency {
			if letter < 'A' || letter > 'Z' {
				return nil, fmt.Errorf("currency must be a three-letter code")
			}
		}
		places := 2
		result.DecimalPlaces = &places
	default:
		return nil, fmt.Errorf("unknown number format %q", result.Style)
	}
	return &result, nil
}
