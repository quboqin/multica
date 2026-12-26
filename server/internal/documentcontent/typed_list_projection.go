package documentcontent

import (
	"bytes"
	"regexp"
	"slices"
	"unicode"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
)

var typedListMarker = regexp.MustCompile(`^([ \t]*)([0-9]+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)]([ \t]+)(.*)$`)
var typedListBlock = regexp.MustCompile(`^(?:[-+*]\s+|(?:[0-9]+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)]\s+|#{1,6}(?:\s|$)|>|` + "```" + `|~~~|\$\$|(?:\*\s*){3,}$|(?:_\s*){3,}$)`)

type typedListProjection struct {
	start, end int
	bodies     [][]byte
}

var wideQuote = regexp.MustCompile(`^ {4,7}>`)
var wideDelimiter = regexp.MustCompile("^ {4,7}(?:>|~{3,}|`{3,})")
var literalDelimiter = regexp.MustCompile("^ {8,}(?:>|~{3,}|`{3,})")

// A separator tab advances from the physical column, including any parent
// bullet. Gaps wider than four columns contribute only one structural space.
func typedSeparatorWidth(match [][]byte) int {
	gap := match[3]
	if len(gap) > 4 {
		return 1
	}
	if bytes.IndexByte(gap, '\t') < 0 {
		return len(gap)
	}
	advance := func(col int, whitespace []byte) int {
		for _, c := range whitespace {
			if c == '\t' {
				col += 4 - col%4
			} else {
				col++
			}
		}
		return col
	}
	column := advance(0, match[1]) + len(match[2]) + 1
	if width := advance(column, gap) - column; width <= 4 {
		return width
	}
	return 1
}

func expandBulletTabs(line []byte, indent int, paragraph bool) []byte {
	if bytes.IndexByte(line, '\t') < 0 {
		return line
	}
	if child := typedListMarker.FindSubmatch(line); paragraph && child != nil && len(child[1]) == indent && bytes.IndexByte(child[3], '\t') >= 0 {
		end := indent + len(child[2]) + 1
		line = bytes.Join([][]byte{line[:end], child[4]}, bytes.Repeat([]byte(" "), typedSeparatorWidth(child)))
	}
	return bytes.ReplaceAll(line, []byte("\t"), []byte("    "))
}

// Mirror the editor's four-column separator correction. Parse at the item
// content column to distinguish direct delimiters from literal code lines.
func rebaseTypedBlocks(lines [][]byte) {
	if !slices.ContainsFunc(lines, wideDelimiter.Match) {
		return
	}
	relative := make([][]byte, len(lines))
	for i, line := range lines {
		relative[i] = bytes.TrimPrefix(line, []byte("    "))
	}
	raw := bytes.Join(relative, []byte("\n"))
	root := goldmark.New().Parser().Parse(text.NewReader(raw))
	i, offset := 0, 0
	for block := root.FirstChild(); block != nil; block = block.NextSibling() {
		if fence, ok := block.(*ast.FencedCodeBlock); ok {
			if lang := string(fence.Language(raw)); lang != "mermaid" && lang != "plantuml" {
				continue
			}
			for i < len(lines) && offset+len(relative[i]) < fence.Info.Segment.Start {
				offset += len(relative[i]) + 1
				i++
			}
			// Goldmark counts only body lines. An unclosed direct fence
			// consumes the rest of the item and has no closing row.
			end := i + 1 + fence.Lines().Len()
			if i == 0 {
				// The collector trims the first opener, retaining its
				// separator in the source. Later openers keep their indent.
				lines[i] = relative[i]
				if end < len(lines) {
					lines[end] = relative[end]
				}
			} else {
				copy(lines[i:], relative[i:min(end+1, len(lines))])
			}
			continue
		}
		if block.Kind() != ast.KindBlockquote {
			continue
		}
		start := bytes.LastIndexByte(raw[:block.Pos()], '\n') + 1
		end := typedContainerEnd(raw, block)
		for i < len(lines) && offset < end {
			if offset >= start && wideQuote.Match(lines[i]) {
				lines[i] = lines[i][4:]
			}
			offset += len(relative[i]) + 1
			i++
		}
	}
}

// The existing AST determines block entry; only the typed-list continuation
// view is reparsed. First segments remain paragraphs as in the editor lexer.
func typedListProjections(raw []byte, root ast.Node) []typedListProjection {
	var result []typedListProjection
	for node := root.FirstChild(); node != nil; node = node.NextSibling() {
		if len(result) > 0 && node.Pos() < result[len(result)-1].end {
			continue
		}
		if node.Kind() == ast.KindBlockquote || node.Kind() == ast.KindList && !node.(*ast.List).IsOrdered() {
			containers := []ast.Node{node}
			if node.Kind() == ast.KindList {
				containers = nil
				for item := node.FirstChild(); item != nil; item = item.NextSibling() {
					containers = append(containers, item)
				}
			}
			for _, container := range containers {
				if !hasTypedListEntry(raw, container) {
					continue
				}
				start, end := container.Pos(), typedContainerEnd(raw, container)
				if start < 0 || start >= end {
					continue
				}
				lines := bytes.Split(raw[start:end], []byte("\n"))
				for i, line := range lines {
					lines[i] = bytes.TrimSuffix(line, []byte("\r"))
				}
				if container.Kind() == ast.KindBlockquote {
					for i, line := range lines {
						lines[i] = mathQuotePrefix.ReplaceAll(line, nil)
					}
				} else {
					prefix := typedBulletPrefix.FindSubmatch(lines[0])
					if prefix == nil || len(prefix[1]) > 4 {
						continue
					}
					indent := len(prefix[0]) + start - (bytes.LastIndexByte(raw[:start], '\n') + 1)
					// Compare positions in the original bytes, including CRLF.
					starts := make(map[int]bool)
					for child := container.FirstChild(); child != nil; child = child.NextSibling() {
						if child.Kind() == ast.KindParagraph || child.Kind() == ast.KindTextBlock {
							starts[child.Pos()] = true
						}
					}
					offset := start
					lines[0] = lines[0][len(prefix[0]):]
					for i := 1; i < len(lines); i++ {
						offset += bytes.IndexByte(raw[offset:], '\n') + 1
						line := expandBulletTabs(lines[i], indent, starts[offset+indent])
						leading := len(line) - len(bytes.TrimLeft(line, " "))
						if len(bytes.TrimSpace(line)) == 0 || leading >= indent {
							lines[i] = line[min(indent, len(line)):]
						}
					}
				}
				result = append(result, typedListProjection{start: start, end: end, bodies: [][]byte{bytes.Join(lines, []byte("\n"))}})
			}
			continue
		}
		if node.Kind() != ast.KindParagraph && !(node.Kind() == ast.KindList && node.(*ast.List).IsOrdered()) {
			continue
		}
		position := node.Pos()
		if position < 0 || position > len(raw) {
			continue
		}
		start := bytes.LastIndexByte(raw[:position], '\n') + 1
		leading := raw[start:position]
		if len(leading) > 3 || len(bytes.Trim(leading, " ")) != 0 || (len(result) > 0 && start < result[len(result)-1].end) {
			continue
		}
		lineAt := func(offset int) []byte {
			end := len(raw)
			if newline := bytes.IndexByte(raw[offset:], '\n'); newline >= 0 {
				end = offset + newline
			}
			return bytes.TrimSuffix(raw[offset:end], []byte("\r"))
		}
		first := typedListMarker.FindSubmatch(lineAt(start))
		if first == nil {
			continue
		}
		p := typedListProjection{start: start, end: start}
		advance := func() {
			if n := bytes.IndexByte(raw[p.end:], '\n'); n >= 0 {
				p.end += n + 1
			} else {
				p.end = len(raw)
			}
		}
		for p.end < len(raw) {
			match := typedListMarker.FindSubmatch(lineAt(p.end))
			if match == nil {
				break
			}
			content := [][]byte{match[4]}
			indent := len(match[1]) + len(match[2]) + 1
			wide := typedSeparatorWidth(match) == 4
			advance()
			blank := false
			for p.end < len(raw) && !typedListMarker.Match(lineAt(p.end)) {
				line := lineAt(p.end)
				if len(bytes.TrimSpace(line)) == 0 {
					content = append(content, []byte{})
					blank = true
				} else if line[0] == ' ' || line[0] == '\t' {
					whitespace := len(line) - len(bytes.TrimLeft(line, " \t"))
					content = append(content, line[min(indent, whitespace):])
				} else if blank || mathLazyInterrupt.Match(line) {
					break
				} else {
					content = append(content, line)
				}
				advance()
			}
			for i, line := range content {
				if len(bytes.TrimSpace(line)) == 0 || i > 0 && typedListBlock.Match(bytes.TrimLeft(line, " \t")) {
					first := i
					for first < len(content) && len(bytes.TrimSpace(content[first])) == 0 {
						first++
					}
					if first == len(content) {
						break
					}
					lines := content[first:]
					if wide {
						rebaseTypedBlocks(lines)
					}
					additional := bytes.Join(lines, []byte("\n"))
					// A literal delimiter after a blank is already at code depth.
					if wide && first > i && literalDelimiter.Match(lines[0]) {
						additional = bytes.TrimRightFunc(additional, unicode.IsSpace)
					} else {
						additional = bytes.TrimSpace(additional)
					}
					if len(additional) > 0 {
						p.bodies = append(p.bodies, additional)
					}
					break
				}
			}
		}
		result = append(result, p)
	}
	return result
}

var typedBulletPrefix = regexp.MustCompile(`^[*+-]( +)`)

func hasTypedListEntry(raw []byte, node ast.Node) bool {
	start := node.Pos()
	if start >= 0 && start < len(raw) && (node.Kind() == ast.KindParagraph || node.Kind() == ast.KindTextBlock || node.Kind() == ast.KindList && node.(*ast.List).IsOrdered()) {
		end := len(raw)
		if newline := bytes.IndexByte(raw[start:], '\n'); newline >= 0 {
			end = start + newline
		}
		if typedListMarker.Match(raw[start:end]) {
			return true
		}
	}
	for child := node.FirstChild(); child != nil; child = child.NextSibling() {
		if child.Type() == ast.TypeBlock && hasTypedListEntry(raw, child) {
			return true
		}
	}
	return false
}

// Goldmark stores content line segments, not a container's closing fence. The
// next sibling (or enclosing sibling) bounds the original lexical input.
func typedContainerEnd(raw []byte, node ast.Node) int {
	for current := node; current != nil; current = current.Parent() {
		if next := current.NextSibling(); next != nil {
			position := next.Pos()
			if position >= 0 && position <= len(raw) {
				return bytes.LastIndexByte(raw[:position], '\n') + 1
			}
		}
	}
	return len(raw)
}
