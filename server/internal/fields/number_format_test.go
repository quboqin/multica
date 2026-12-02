package fields

import "testing"

func places(n int) *int { return &n }

func TestNumberFormatValidation(t *testing.T) {
	valid := []struct {
		kind   string
		format *NumberFormat
	}{
		{"number", nil}, {"number", &NumberFormat{Style: "currency", Currency: " usd "}},
		{"number", &NumberFormat{Style: "decimal", DecimalPlaces: places(0)}},
		{TypeFormula, &NumberFormat{Style: "decimal", DecimalPlaces: places(10)}},
	}
	for _, tc := range valid {
		result, err := ValidateNumberFormat(tc.kind, tc.format)
		if err != nil {
			t.Fatal(err)
		}
		if result != nil && result.Style == "currency" && (result.Currency != "USD" || *result.DecimalPlaces != 2) {
			t.Fatalf("currency not canonical: %+v", result)
		}
	}
	invalid := []struct {
		kind   string
		format *NumberFormat
	}{
		{"text", &NumberFormat{Style: "decimal", DecimalPlaces: places(2)}},
		{"number", &NumberFormat{Style: "other"}},
		{"number", &NumberFormat{Style: "decimal"}},
		{"number", &NumberFormat{Style: "decimal", DecimalPlaces: places(-1)}},
		{TypeFormula, &NumberFormat{Style: "decimal", DecimalPlaces: places(11)}},
		{"number", &NumberFormat{Style: "decimal", DecimalPlaces: places(2), Currency: "USD"}},
		{"number", &NumberFormat{Style: "currency", Currency: "USD", DecimalPlaces: places(3)}},
		{"number", &NumberFormat{Style: "currency", Currency: "US1"}},
		{"number", &NumberFormat{Style: "currency", Currency: ""}},
	}
	for _, tc := range invalid {
		if _, err := ValidateNumberFormat(tc.kind, tc.format); err == nil {
			t.Fatalf("accepted %s %+v", tc.kind, tc.format)
		}
	}
}
