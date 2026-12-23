// Package documentsheet calculates native document sheets from their saved source.
package documentsheet

import (
	"regexp"
	"strings"

	"github.com/xuri/efp"
	"github.com/xuri/excelize/v2"
)

type reference struct{ c1, r1, c2, r2 int }

var cellAddress = regexp.MustCompile(`^\$?[A-Za-z]{1,3}\$?[1-9][0-9]*$`)

// Validation only: Excelize remains the single calculation engine. Ranges are
// retained as rectangles rather than allocating one edge per referenced cell.
func formulaReferences(formula string, rows, columns int) ([]reference, string) {
	if !strings.HasPrefix(formula, "=") || len(formula) < 2 {
		return nil, "#FORMULA!"
	}
	p := efp.ExcelParser()
	tokens := p.Parse(formula)
	if len(tokens) == 0 || p.InString || p.InPath || p.InRange || len(p.TokenStack.Items) != 0 {
		return nil, "#FORMULA!"
	}
	var refs []reference
	depth := 0
	expectOperand := true
	for _, token := range tokens {
		switch token.TType {
		case efp.TokenTypeFunction:
			if token.TSubType == efp.TokenSubTypeStart {
				if !expectOperand {
					return nil, "#FORMULA!"
				}
				switch strings.ToUpper(token.TValue) {
				case "SUM", "AVERAGE", "MIN", "MAX", "COUNT", "IF", "ROUND":
				default:
					return nil, "#UNSUPPORTED!"
				}
				depth++
			} else {
				if expectOperand || depth == 0 {
					return nil, "#FORMULA!"
				}
				depth--
				expectOperand = false
			}
		case efp.TokenTypeSubexpression:
			if token.TSubType == efp.TokenSubTypeStart {
				if !expectOperand {
					return nil, "#FORMULA!"
				}
				depth++
			} else {
				if expectOperand || depth == 0 {
					return nil, "#FORMULA!"
				}
				depth--
				expectOperand = false
			}
		case efp.TokenTypeArgument:
			if expectOperand || depth == 0 {
				return nil, "#FORMULA!"
			}
			expectOperand = true
		case efp.TokenTypeOperatorPrefix:
			if !expectOperand || token.TValue != "-" {
				return nil, "#UNSUPPORTED!"
			}
		case efp.TokenTypeOperatorInfix:
			if expectOperand {
				return nil, "#FORMULA!"
			}
			switch token.TValue {
			case "+", "-", "*", "/", "=", "<>", ">", "<", ">=", "<=":
			default:
				return nil, "#UNSUPPORTED!"
			}
			expectOperand = true
		case efp.TokenTypeOperand:
			if !expectOperand {
				return nil, "#FORMULA!"
			}
			expectOperand = false
			switch token.TSubType {
			case efp.TokenSubTypeNumber, efp.TokenSubTypeText, efp.TokenSubTypeLogical:
			case efp.TokenSubTypeError:
				return nil, token.TValue
			case efp.TokenSubTypeRange:
				parts := strings.Split(token.TValue, ":")
				if len(parts) > 2 {
					return nil, "#REF!"
				}
				var ref reference
				for i, part := range parts {
					if !cellAddress.MatchString(part) {
						return nil, "#REF!"
					}
					c, r, err := excelize.CellNameToCoordinates(strings.ReplaceAll(strings.ToUpper(part), "$", ""))
					if err != nil || r > rows || c > columns {
						return nil, "#REF!"
					}
					if i == 0 {
						ref = reference{c, r, c, r}
					} else {
						ref.c2, ref.r2 = c, r
					}
				}
				if ref.c1 > ref.c2 {
					ref.c1, ref.c2 = ref.c2, ref.c1
				}
				if ref.r1 > ref.r2 {
					ref.r1, ref.r2 = ref.r2, ref.r1
				}
				refs = append(refs, ref)
			default:
				return nil, "#UNSUPPORTED!"
			}
		default:
			return nil, "#UNSUPPORTED!"
		}
	}
	if expectOperand || depth != 0 {
		return nil, "#FORMULA!"
	}
	return refs, ""
}
