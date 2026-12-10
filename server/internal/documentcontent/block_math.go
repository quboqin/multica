package documentcontent

import (
	"regexp"

	"github.com/yuin/goldmark/ast"
)

// Keep delimiters aligned with the editor's blockMathPattern. Only root
// paragraph/heading candidates can hide root block markers; code, HTML and
// container contents retain their own parser context.
var blockMathPattern = regexp.MustCompile(`(?s)^\$\$[ \t]*(?:\r?\n)?(.+?)(?:\r?\n)?\$\$(?:\r?\n|$)`)
var blockMathStart = regexp.MustCompile(`(?m)^\$\$`)

type mathRange struct{ start, end int }

func rootBlockMathRanges(raw []byte, root ast.Node) []mathRange {
	var ranges []mathRange
	node := root.FirstChild()
	for _, candidate := range blockMathStart.FindAllIndex(raw, -1) {
		start := candidate[0]
		if len(ranges) > 0 && start < ranges[len(ranges)-1].end {
			continue
		}
		for node != nil && (node.Lines().Len() == 0 || node.Lines().At(node.Lines().Len()-1).Stop <= start) {
			node = node.NextSibling()
		}
		if node == nil || start < node.Pos() {
			continue
		}
		if node.Kind() != ast.KindParagraph && node.Kind() != ast.KindHeading {
			continue
		}
		match := blockMathPattern.FindIndex(raw[start:])
		if match == nil {
			break
		}
		ranges = append(ranges, mathRange{start: start, end: start + match[1]})
	}
	return ranges
}
