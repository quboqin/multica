package formula

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
)

// Filter compares a computed scalar or any member of a flat lookup result.
// Parsing stays independent of records, permissions and SQL pagination.
type Filter struct {
	op      string
	value   any
	numeric float64
}

func CompileFilter(raw json.RawMessage) (Filter, error) {
	var value any
	if len(raw) > 32768 || json.Unmarshal(raw, &value) != nil {
		return Filter{}, fmt.Errorf("invalid formula filter value")
	}
	filter := Filter{op: "exact", value: value}
	if object, ok := value.(map[string]any); ok {
		op, ok := object["op"].(string)
		if !ok {
			return Filter{}, fmt.Errorf("formula filter requires an operator")
		}
		for key := range object {
			if key != "op" && key != "value" {
				return Filter{}, fmt.Errorf("unknown formula filter key %q", key)
			}
		}
		filter.op = op
		filter.value = object["value"]
		switch op {
		case "is_empty", "not_empty":
			return filter, nil
		case "exact", "neq", "contains", "gt", "gte", "lt", "lte":
			if _, exists := object["value"]; !exists {
				return Filter{}, fmt.Errorf("formula filter %s requires a value", op)
			}
		default:
			return Filter{}, fmt.Errorf("unsupported formula filter operator %q", op)
		}
	}
	switch value := filter.value.(type) {
	case nil, bool:
	case string:
		if len(value) > 8192 {
			return Filter{}, fmt.Errorf("formula filter text exceeds 8192 bytes")
		}
	case float64:
		if math.IsInf(value, 0) || math.IsNaN(value) {
			return Filter{}, fmt.Errorf("formula filter requires a finite number")
		}
	default:
		return Filter{}, fmt.Errorf("formula filters accept text, numbers, booleans or null")
	}
	switch filter.op {
	case "exact", "neq":
		if filter.value == nil || filter.value == "" || filter.value == "__none__" {
			if filter.op == "neq" {
				filter.op = "not_empty"
			} else {
				filter.op = "is_empty"
			}
		}
	case "contains":
		text, ok := filter.value.(string)
		if !ok || text == "" {
			return Filter{}, fmt.Errorf("formula contains requires non-empty text")
		}
	case "gt", "gte", "lt", "lte":
		num, ok := filterNumber(filter.value)
		if !ok {
			return Filter{}, fmt.Errorf("formula comparison requires a finite number")
		}
		filter.numeric = num
	}
	return filter, nil
}

func filterNumber(value any) (float64, bool) {
	var num float64
	switch value := value.(type) {
	case float64:
		num = value
	case string:
		var err error
		num, err = strconv.ParseFloat(value, 64)
		if err != nil {
			return 0, false
		}
	default:
		return 0, false
	}
	return num, !math.IsInf(num, 0) && !math.IsNaN(num)
}

func formulaScalarEquals(value, expected any) bool {
	switch value := value.(type) {
	case nil:
		return expected == nil
	case string:
		text, ok := expected.(string)
		return ok && value == text
	case float64:
		num, ok := filterNumber(expected)
		return ok && value == num
	case bool:
		if flag, ok := expected.(bool); ok {
			return value == flag
		}
		if text, ok := expected.(string); ok {
			switch strings.ToLower(text) {
			case "true":
				return value
			case "false":
				return !value
			}
		}
	}
	return false
}

func (f Filter) Match(value any) bool {
	switch f.op {
	case "is_empty":
		return isBlank(value)
	case "not_empty":
		return !isBlank(value)
	}
	values, ok := value.([]any)
	if !ok {
		values = []any{value}
	}
	match := false
	for _, item := range values {
		switch f.op {
		case "exact", "neq":
			match = formulaScalarEquals(item, f.value)
		case "contains":
			if text, ok := item.(string); ok {
				match = strings.Contains(strings.ToLower(text), strings.ToLower(f.value.(string)))
			}
		case "gt", "gte", "lt", "lte":
			if num, ok := item.(float64); ok {
				switch f.op {
				case "gt":
					match = num > f.numeric
				case "gte":
					match = num >= f.numeric
				case "lt":
					match = num < f.numeric
				case "lte":
					match = num <= f.numeric
				}
			}
		}
		if match {
			break
		}
	}
	if f.op == "neq" {
		return !match
	}
	return match
}
