package documentsheet

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"

	"github.com/xuri/excelize/v2"
)

const MaxCells = 10000

var rgbColor = regexp.MustCompile(`^#?[0-9a-fA-F]{6}$`)

type Cell struct {
	Type    string          `json:"type"`
	Value   json.RawMessage `json:"value"`
	Formula string          `json:"formula"`
	StyleID string          `json:"styleId"`
}

type Style struct {
	NumberFormat string            `json:"numberFormat"`
	Bold         bool              `json:"bold"`
	Italic       bool              `json:"italic"`
	Color        string            `json:"color"`
	Background   string            `json:"background"`
	Alignment    string            `json:"alignment"`
	Borders      []excelize.Border `json:"borders"`
}

type Sheet struct {
	SchemaVersion int                `json:"schemaVersion"`
	ID            string             `json:"id"`
	Rows          []string           `json:"rows"`
	Columns       []string           `json:"columns"`
	Cells         map[string]Cell    `json:"cells"`
	Styles        map[string]Style   `json:"styles"`
	RowHeights    map[string]float64 `json:"rowHeights"`
	ColumnWidths  map[string]float64 `json:"columnWidths"`
}

type Result struct {
	Display string `json:"display"`
	Error   string `json:"error,omitempty"`
}

// Decode does not serialize the model back to source: unknown source fields and
// numeric lexemes remain owned by the lossless document codec.
func Decode(raw []byte) (Sheet, error) {
	var s Sheet
	if err := json.Unmarshal(raw, &s); err != nil {
		return s, fmt.Errorf("invalid sheet: %w", err)
	}
	if s.SchemaVersion != 1 || s.ID == "" || len(s.Rows) == 0 || len(s.Columns) == 0 || len(s.Rows) > 1048576 || len(s.Columns) > 16384 || len(s.Cells) > MaxCells {
		return s, fmt.Errorf("invalid sheet dimensions, version or cell limit")
	}
	index := func(ids []string) (map[string]int, error) {
		out := map[string]int{}
		for i, id := range ids {
			if id == "" || strings.Contains(id, ":") || out[id] != 0 {
				return nil, fmt.Errorf("ambiguous sheet identity")
			}
			out[id] = i + 1
		}
		return out, nil
	}
	rows, err := index(s.Rows)
	if err != nil {
		return s, err
	}
	cols, err := index(s.Columns)
	if err != nil {
		return s, err
	}
	for key, cell := range s.Cells {
		r, c, ok := strings.Cut(key, ":")
		if !ok || rows[r] == 0 || cols[c] == 0 {
			return s, fmt.Errorf("unknown cell identity %s", key)
		}
		if cell.Formula == "" {
			if _, err := cellValue(cell); err != nil {
				return s, fmt.Errorf("cell %s: %w", key, err)
			}
		}
		if cell.StyleID != "" {
			if _, ok := s.Styles[cell.StyleID]; !ok {
				return s, fmt.Errorf("unknown cell style %s", cell.StyleID)
			}
		}
	}
	for id, height := range s.RowHeights {
		if rows[id] == 0 || height <= 0 || height > 409 {
			return s, fmt.Errorf("invalid row height")
		}
	}
	for id, width := range s.ColumnWidths {
		if cols[id] == 0 || width <= 0 || width > 255 {
			return s, fmt.Errorf("invalid column width")
		}
	}
	for id, style := range s.Styles {
		if style.Alignment != "" && style.Alignment != "left" && style.Alignment != "center" && style.Alignment != "right" {
			return s, fmt.Errorf("style %s: invalid alignment", id)
		}
		for _, color := range []string{style.Color, style.Background} {
			if color != "" && !rgbColor.MatchString(color) {
				return s, fmt.Errorf("style %s: invalid RGB color", id)
			}
		}
		for _, border := range style.Borders {
			if border.Type != "left" && border.Type != "right" && border.Type != "top" && border.Type != "bottom" {
				return s, fmt.Errorf("style %s: invalid border side", id)
			}
			if border.Style < 0 || border.Style > 13 || (border.Color != "" && !rgbColor.MatchString(border.Color)) {
				return s, fmt.Errorf("style %s: invalid border", id)
			}
		}
	}
	return s, nil
}

func cellValue(cell Cell) (any, error) {
	switch cell.Type {
	case "text":
		var value string
		err := json.Unmarshal(cell.Value, &value)
		if string(cell.Value) == "null" {
			err = fmt.Errorf("text required")
		}
		return value, err
	case "number":
		var value float64
		err := json.Unmarshal(cell.Value, &value)
		if string(cell.Value) == "null" || math.IsNaN(value) || math.IsInf(value, 0) {
			return nil, fmt.Errorf("number must be finite")
		}
		return value, err
	case "boolean":
		var value bool
		err := json.Unmarshal(cell.Value, &value)
		if string(cell.Value) == "null" {
			err = fmt.Errorf("boolean required")
		}
		return value, err
	case "date":
		var value string
		if err := json.Unmarshal(cell.Value, &value); err != nil {
			return nil, err
		}
		date, err := time.Parse(time.RFC3339, value)
		return date.UTC(), err
	case "":
		if len(cell.Value) == 0 || string(cell.Value) == "null" {
			return nil, nil
		}
	}
	return nil, fmt.Errorf("unsupported cell type %q", cell.Type)
}

// Calculate builds a disposable workbook; it neither rewrites formulas nor
// stores cached values in the source. The caller binds results to source_hash.
func Calculate(s Sheet) (map[string]Result, error) {
	f := excelize.NewFile()
	defer f.Close()
	const name = "Sheet1"
	results := map[string]Result{}
	addresses := map[string]string{}
	positions := map[string][2]int{}
	rows, cols := map[string]int{}, map[string]int{}
	for r, row := range s.Rows {
		rows[row] = r + 1
	}
	for c, col := range s.Columns {
		cols[col] = c + 1
	}
	for key := range s.Cells {
		row, col, _ := strings.Cut(key, ":")
		c, r := cols[col], rows[row]
		address, err := excelize.CoordinatesToCellName(c, r)
		if err != nil {
			return nil, err
		}
		addresses[key], positions[key] = address, [2]int{c, r}
	}
	styles := map[string]int{}
	for id, style := range s.Styles {
		borders := append([]excelize.Border(nil), style.Borders...)
		for i := range borders {
			borders[i].Color = strings.TrimPrefix(borders[i].Color, "#")
		}
		value := &excelize.Style{Font: &excelize.Font{Bold: style.Bold, Italic: style.Italic, Color: strings.TrimPrefix(style.Color, "#")}, Alignment: &excelize.Alignment{Horizontal: style.Alignment}, Border: borders}
		if style.NumberFormat != "" {
			value.CustomNumFmt = &style.NumberFormat
		}
		if style.Background != "" {
			value.Fill = excelize.Fill{Type: "pattern", Pattern: 1, Color: []string{strings.TrimPrefix(style.Background, "#")}}
		}
		n, err := f.NewStyle(value)
		if err != nil {
			return nil, fmt.Errorf("style %s: %w", id, err)
		}
		styles[id] = n
	}
	refs := map[string][]reference{}
	for key, cell := range s.Cells {
		address := addresses[key]
		var err error
		if cell.Formula != "" {
			var code string
			refs[key], code = formulaReferences(cell.Formula, len(s.Rows), len(s.Columns))
			if code != "" {
				results[key] = Result{Display: code, Error: code}
				// Install only a safe error literal so dependent formulas can let
				// Excelize apply IF semantics without executing rejected source.
				literal := "#VALUE!"
				if code == "#REF!" {
					literal = code
				}
				if code == "#UNSUPPORTED!" {
					literal = "#NAME?"
				}
				if err := f.SetCellFormula(name, address, "="+literal); err != nil {
					return nil, err
				}
				continue
			}
			err = f.SetCellFormula(name, address, cell.Formula)
		} else {
			var value any
			value, err = cellValue(cell)
			if err == nil {
				err = f.SetCellValue(name, address, value)
			}
			if err == nil && cell.Type == "date" && cell.StyleID == "" {
				format := "yyyy-mm-dd hh:mm:ss"
				var style int
				style, err = f.NewStyle(&excelize.Style{CustomNumFmt: &format})
				if err == nil {
					err = f.SetCellStyle(name, address, address, style)
				}
			}
		}
		if err != nil {
			return nil, err
		}
		if cell.StyleID != "" {
			if err = f.SetCellStyle(name, address, address, styles[cell.StyleID]); err != nil {
				return nil, err
			}
		}
	}
	state := map[string]int{}
	var calculate func(string) Result
	calculate = func(key string) Result {
		if result, ok := results[key]; ok {
			return result
		}
		if state[key] == 1 {
			return Result{Display: "#CYCLE!", Error: "#CYCLE!"}
		}
		state[key] = 1
		for _, ref := range refs[key] {
			if (ref.c2-ref.c1+1)*(ref.r2-ref.r1+1) <= len(positions) {
				for r := ref.r1; r <= ref.r2; r++ {
					for c := ref.c1; c <= ref.c2; c++ {
						other := s.Rows[r-1] + ":" + s.Columns[c-1]
						if _, exists := positions[other]; !exists {
							continue
						}
						if result := calculate(other); result.Error == "#CYCLE!" {
							results[key] = result
							return result
						}
					}
				}
				continue
			}
			for other, pos := range positions {
				if pos[0] >= ref.c1 && pos[0] <= ref.c2 && pos[1] >= ref.r1 && pos[1] <= ref.r2 {
					if result := calculate(other); result.Error == "#CYCLE!" {
						results[key] = result
						return result
					}
				}
			}
		}
		var value string
		var err error
		if s.Cells[key].Formula != "" {
			value, err = f.CalcCellValue(name, addresses[key])
		} else {
			value, err = f.GetCellValue(name, addresses[key])
		}
		result := Result{Display: value}
		if err != nil {
			code := "#VALUE!"
			for _, known := range []string{"#DIV/0!", "#REF!", "#NUM!", "#NAME?", "#N/A"} {
				if strings.Contains(err.Error(), known) {
					code = known
					break
				}
			}
			result = Result{Display: code, Error: code}
		}
		results[key], state[key] = result, 2
		return result
	}
	for key := range s.Cells {
		calculate(key)
	}
	return results, nil
}
