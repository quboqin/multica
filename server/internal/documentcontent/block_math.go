package documentcontent

import (
	"bytes"
	"regexp"
	"sort"
	"unicode/utf8"

	"github.com/yuin/goldmark/ast"
)

// Keep delimiters aligned with the editor's blockMathPattern. Only root
// paragraph/heading candidates can hide root block markers; code, HTML and
// container contents retain their own parser context.
var blockMathPattern = regexp.MustCompile(`(?s)^\$\$[ \t]*(?:\r?\n)?(.+?)(?:\r?\n)?\$\$(?:\r?\n|$)`)
var blockMathStart = regexp.MustCompile(`(?m)^\$\$`)

type mathRange struct{ start, end int }

// Goldmark keeps the original byte segments of complete spans. In particular,
// their normalized text length need not match the distance between delimiters.
func inlineCodeRanges(block ast.Node) []mathRange {
	var spans []mathRange
	_ = ast.Walk(block, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if entering && node.Kind() == ast.KindCodeSpan {
			first, ok := node.FirstChild().(*ast.Text)
			last, lastOK := node.LastChild().(*ast.Text)
			if ok && lastOK {
				spans = append(spans, mathRange{first.Segment.Start, last.Segment.Stop})
			}
			return ast.WalkSkipChildren, nil
		}
		return ast.WalkContinue, nil
	})
	return spans
}

func insideCode(spans []mathRange, start int) bool {
	i := sort.Search(len(spans), func(i int) bool { return spans[i].end > start })
	return i < len(spans) && spans[i].start <= start
}

func rootBlockMathRanges(raw []byte, root ast.Node) []mathRange {
	var ranges []mathRange
	var paragraphs []int
	var code []mathRange
	hasCode := bytes.Contains(raw, []byte("$$")) && bytes.IndexByte(raw, '`') >= 0
	for node := root.FirstChild(); node != nil; node = node.NextSibling() {
		if node.Kind() == ast.KindParagraph || node.Kind() == ast.KindHeading {
			paragraphs = append(paragraphs, node.Pos())
			if hasCode {
				code = append(code, inlineCodeRanges(node)...)
			}
		}
	}
	node := root.FirstChild()
	for _, start := range blockMathStarts(raw, paragraphs) {
		if len(ranges) > 0 && start < ranges[len(ranges)-1].end {
			continue
		}
		for node != nil && (node.Lines().Len() == 0 || node.Lines().At(node.Lines().Len()-1).Stop <= start) {
			node = node.NextSibling()
		}
		if node == nil || start < node.Pos() || insideCode(code, start) {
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

func blockMathStarts(raw []byte, paragraphs []int) []int {
	var starts []int
	for _, match := range blockMathStart.FindAllIndex(raw, -1) {
		starts = append(starts, match[0])
	}
	// The editor's src.slice(1) consumes one UTF-16 code unit. A supplementary
	// Unicode character occupies two units, even though Go decodes it as one rune.
	for _, offset := range paragraphs {
		if offset < 0 || offset >= len(raw) {
			continue
		}
		lineStart := bytes.LastIndexByte(raw[:offset], '\n') + 1
		character, width := utf8.DecodeRune(raw[lineStart:])
		candidate := lineStart + width
		if character > 0xffff || offset > candidate {
			continue
		}
		if bytes.HasPrefix(raw[candidate:], []byte("$$")) {
			starts = append(starts, candidate)
		}
	}
	sort.Ints(starts)
	unique := starts[:0]
	for _, start := range starts {
		if len(unique) == 0 || unique[len(unique)-1] != start {
			unique = append(unique, start)
		}
	}
	return unique
}
