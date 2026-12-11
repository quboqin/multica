package documentcontent

import (
	"bytes"
	"regexp"

	"github.com/yuin/goldmark/ast"
)

var typedListMarker = regexp.MustCompile(`^([ \t]*)([0-9]+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)][ \t]+(.*)$`)
var typedListBlock = regexp.MustCompile(`^(?:[-+*]\s+|(?:[0-9]+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)]\s+|#{1,6}(?:\s|$)|>|` + "```" + `|~~~|\$\$|(?:\*\s*){3,}$|(?:_\s*){3,}$)`)

type typedListProjection struct {
	start, end int
	bodies     [][]byte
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
				content := bytes.ReplaceAll(raw[start:end], []byte("\r\n"), []byte("\n"))
				lines := bytes.Split(content, []byte("\n"))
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
					lines[0] = lines[0][len(prefix[0]):]
					for i := 1; i < len(lines); i++ {
						line := bytes.ReplaceAll(lines[i], []byte("\t"), []byte("    "))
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
			content := [][]byte{match[3]}
			indent := len(match[1]) + len(match[2]) + 1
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
					additional := bytes.TrimSpace(bytes.Join(content[i:], []byte("\n")))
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
