package documentcontent

import (
	"bytes"
	"encoding/json"
	"reflect"
	"slices"
	"sort"
	"strings"
)

type Conflict struct {
	BlockID string `json:"block_id,omitempty"`
	Path    string `json:"path"`
}

// Merge returns only a complete source or conflict locations. Callers keep the
// original draft and expose historical version references, never a partial save.
func Merge(base, local, current string) (string, []Conflict, error) {
	if local == current || current == base {
		return local, nil, nil
	}
	if local == base {
		return current, nil, nil
	}
	b, err := Parse(base)
	if err != nil {
		return "", nil, err
	}
	l, err := Parse(local)
	if err != nil {
		return "", nil, err
	}
	r, err := Parse(current)
	if err != nil {
		return "", nil, err
	}
	if b.Format == 0 && l.Format == 0 && r.Format == 0 {
		lines, ok := mergeSequence(strings.SplitAfter(base, "\n"), strings.SplitAfter(local, "\n"), strings.SplitAfter(current, "\n"))
		if !ok {
			return "", []Conflict{{Path: "body"}}, nil
		}
		return strings.Join(lines, ""), nil, nil
	}
	if b.Format != 1 || l.Format != 1 || r.Format != 1 {
		return "", []Conflict{{Path: "document_format"}}, nil
	}
	bm, bi := blockMap(b)
	lm, li := blockMap(l)
	rm, ri := blockMap(r)
	order, ok := mergeSequence(bi, li, ri)
	if !ok {
		return "", []Conflict{{Path: "block_order"}}, nil
	}
	seen := map[string]bool{}
	for _, id := range order {
		if seen[id] {
			return "", []Conflict{{Path: "block_order"}}, nil
		}
		seen[id] = true
	}
	localMoves, remoteMoves := movedIDs(bi, li), movedIDs(bi, ri)
	var conflicts []Conflict
	merged := Source{Format: 1, Preamble: r.Preamble}
	for _, id := range bi {
		bb := bm[id]
		lb, lok := lm[id]
		rb, rok := rm[id]
		if (!lok || localMoves[id]) && rok && rb.Raw != bb.Raw ||
			(!rok || remoteMoves[id]) && lok && lb.Raw != bb.Raw {
			conflicts = append(conflicts, Conflict{BlockID: id, Path: "block_structure"})
		}
	}
	for _, id := range order {
		bb, bok := bm[id]
		lb, lok := lm[id]
		rb, rok := rm[id]
		switch {
		case !lok:
			merged.Blocks = append(merged.Blocks, rb)
		case !rok || lb.Raw == rb.Raw:
			merged.Blocks = append(merged.Blocks, lb)
		case bok && lb.Raw == bb.Raw:
			merged.Blocks = append(merged.Blocks, rb)
		case bok && rb.Raw == bb.Raw:
			merged.Blocks = append(merged.Blocks, lb)
		case !bok || lb.Kind != rb.Kind || lb.Kind != bb.Kind || lb.ReadOnly || rb.ReadOnly || bb.ReadOnly:
			conflicts = append(conflicts, Conflict{BlockID: id, Path: "content"})
		default:
			var content string
			if bb.Data != nil && lb.Data != nil && rb.Data != nil {
				value, paths := mergeJSON(decodeBlockData(bb), decodeBlockData(lb), decodeBlockData(rb), "", lb.Kind == "multica-columns")
				for _, path := range paths {
					conflicts = append(conflicts, Conflict{BlockID: id, Path: path})
				}
				if len(paths) > 0 {
					continue
				}
				encoded, err := json.Marshal(value)
				if err != nil {
					return "", nil, err
				}
				content = Fence(lb.Kind, string(encoded))
			} else {
				lines, ok := mergeSequence(strings.SplitAfter(bb.Content, "\n"), strings.SplitAfter(lb.Content, "\n"), strings.SplitAfter(rb.Content, "\n"))
				if !ok {
					conflicts = append(conflicts, Conflict{BlockID: id, Path: "content"})
					continue
				}
				content = strings.Join(lines, "")
			}
			lb.Content = content
			lb.Raw = "<!-- multica:block " + id + " -->\n" + strings.TrimRight(content, "\n") + "\n\n"
			merged.Blocks = append(merged.Blocks, lb)
		}
	}
	if len(conflicts) > 0 {
		return "", conflicts, nil
	}
	return merged.Encode(), nil, nil
}

func blockMap(source Source) (map[string]Block, []string) {
	blocks := make(map[string]Block, len(source.Blocks))
	ids := make([]string, 0, len(source.Blocks))
	for _, block := range source.Blocks {
		blocks[block.ID] = block
		ids = append(ids, block.ID)
	}
	return blocks, ids
}

func decodeBlockData(block Block) any {
	encoded, _ := json.Marshal(block.Data)
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.UseNumber()
	var value any
	_ = decoder.Decode(&value)
	return value
}

// An absent map entry differs from an explicit null. This distinction preserves
// deletion conflicts and unknown extension fields.
type missingValue struct{}

func mergeJSON(base, local, current any, path string, columns bool) (any, []string) {
	if reflect.DeepEqual(local, current) || reflect.DeepEqual(base, current) {
		return local, nil
	}
	if reflect.DeepEqual(base, local) {
		return current, nil
	}
	if columns && strings.HasPrefix(path, "/columns/") && strings.HasSuffix(path, "/body") && strings.Count(path, "/") == 3 {
		b, bok := base.(string)
		l, lok := local.(string)
		r, rok := current.(string)
		if bok && lok && rok && Format(b) == 1 && Format(l) == 1 && Format(r) == 1 {
			merged, conflicts, err := Merge(b, l, r)
			if err == nil && len(conflicts) == 0 {
				return merged, nil
			}
			return nil, []string{path}
		}
	}
	b, bok := base.(map[string]any)
	l, lok := local.(map[string]any)
	r, rok := current.(map[string]any)
	if bok && lok && rok {
		keys := map[string]bool{}
		for k := range b {
			keys[k] = true
		}
		for k := range l {
			keys[k] = true
		}
		for k := range r {
			keys[k] = true
		}
		result := map[string]any{}
		var conflicts []string
		get := func(m map[string]any, k string) any {
			if v, ok := m[k]; ok {
				return v
			}
			return missingValue{}
		}
		for key := range keys {
			value, paths := mergeJSON(get(b, key), get(l, key), get(r, key), path+"/"+key, columns)
			conflicts = append(conflicts, paths...)
			if _, missing := value.(missingValue); !missing {
				result[key] = value
			}
		}
		sort.Strings(conflicts)
		return result, conflicts
	}
	// Diagram elements have stable IDs; their separate fields can merge without
	// treating the entire scene array as one competing value.
	ba, baok := base.([]any)
	la, laok := local.([]any)
	ra, raok := current.([]any)
	if baok && laok && raok {
		bm, bi, bok := idArray(ba)
		lm, li, lok := idArray(la)
		rm, ri, rok := idArray(ra)
		if bok && lok && rok {
			order, ok := mergeSequence(bi, li, ri)
			if ok {
				merged, conflicts := mergeJSON(bm, lm, rm, path, columns)
				if len(conflicts) > 0 {
					return nil, conflicts
				}
				values := merged.(map[string]any)
				result := make([]any, 0, len(order))
				for _, id := range order {
					if v, exists := values[id]; exists {
						result = append(result, v)
					}
				}
				return result, nil
			}
		}
	}
	return nil, []string{path}
}

func idArray(values []any) (map[string]any, []string, bool) {
	objects := map[string]any{}
	ids := make([]string, 0, len(values))
	for _, v := range values {
		object, ok := v.(map[string]any)
		if !ok {
			return nil, nil, false
		}
		id, ok := object["id"].(string)
		if !ok || id == "" {
			return nil, nil, false
		}
		if _, duplicate := objects[id]; duplicate {
			return nil, nil, false
		}
		objects[id] = object
		ids = append(ids, id)
	}
	return objects, ids, true
}

type hunk struct {
	start, end int
	values     []string
}

func mergeSequence(base, local, current []string) ([]string, bool) {
	left, right := diffHunks(base, local, 0), diffHunks(base, current, 0)
	var combined []hunk
	for _, l := range left {
		for _, r := range right {
			if l.start == r.start && l.end == r.end && slices.Equal(l.values, r.values) {
				continue
			}
			if l.start < r.end && r.start < l.end ||
				l.start == l.end && r.start <= l.start && l.start < r.end ||
				r.start == r.end && l.start <= r.start && r.start < l.end ||
				l.start == l.end && r.start == r.end && l.start == r.start {
				return nil, false
			}
		}
		combined = append(combined, l)
	}
	for _, r := range right {
		if !slices.ContainsFunc(left, func(l hunk) bool { return l.start == r.start && l.end == r.end && slices.Equal(l.values, r.values) }) {
			combined = append(combined, r)
		}
	}
	sort.Slice(combined, func(i, j int) bool { return combined[i].start < combined[j].start })
	result := make([]string, 0, len(base))
	position := 0
	for _, change := range combined {
		result = append(result, base[position:change.start]...)
		result = append(result, change.values...)
		position = change.end
	}
	result = append(result, base[position:]...)
	return result, true
}

// Patience anchors align unique unchanged lines/IDs in O(n log n). Ambiguous
// repeated regions become one hunk instead of guessing which occurrence moved.
func diffHunks(base, next []string, offset int) []hunk {
	start := 0
	for start < len(base) && start < len(next) && base[start] == next[start] {
		start++
	}
	endBase, endNext := len(base), len(next)
	for endBase > start && endNext > start && base[endBase-1] == next[endNext-1] {
		endBase--
		endNext--
	}
	if start == endBase && start == endNext {
		return nil
	}
	a, b := base[start:endBase], next[start:endNext]
	type occurrence struct{ count, index int }
	am, bm := map[string]occurrence{}, map[string]occurrence{}
	for i, v := range a {
		x := am[v]
		x.count++
		x.index = i
		am[v] = x
	}
	for i, v := range b {
		x := bm[v]
		x.count++
		x.index = i
		bm[v] = x
	}
	type anchor struct{ a, b, previous int }
	var anchors []anchor
	var tails []int
	for i, v := range a {
		if am[v].count != 1 || bm[v].count != 1 {
			continue
		}
		j := bm[v].index
		slot := sort.Search(len(tails), func(k int) bool { return anchors[tails[k]].b >= j })
		previous := -1
		if slot > 0 {
			previous = tails[slot-1]
		}
		anchors = append(anchors, anchor{i, j, previous})
		if slot == len(tails) {
			tails = append(tails, len(anchors)-1)
		} else {
			tails[slot] = len(anchors) - 1
		}
	}
	if len(tails) == 0 {
		return []hunk{{offset + start, offset + endBase, b}}
	}
	var chain []anchor
	for index := tails[len(tails)-1]; index >= 0; index = anchors[index].previous {
		chain = append(chain, anchors[index])
	}
	slices.Reverse(chain)
	var changes []hunk
	ap, bp := 0, 0
	for _, point := range chain {
		changes = append(changes, diffHunks(a[ap:point.a], b[bp:point.b], offset+start+ap)...)
		ap, bp = point.a+1, point.b+1
	}
	changes = append(changes, diffHunks(a[ap:], b[bp:], offset+start+ap)...)
	return changes
}

func movedIDs(base, next []string) map[string]bool {
	moved := map[string]bool{}
	present := map[string]bool{}
	for _, id := range next {
		present[id] = true
	}
	for _, change := range diffHunks(base, next, 0) {
		for _, id := range base[change.start:change.end] {
			if present[id] {
				moved[id] = true
			}
		}
	}
	return moved
}
