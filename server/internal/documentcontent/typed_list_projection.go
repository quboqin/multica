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
		if node.Kind() != ast.KindParagraph {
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
		if first == nil || first[2][0] >= '0' && first[2][0] <= '9' {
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
