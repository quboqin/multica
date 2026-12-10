package documentcontent

import (
	"bytes"
	"regexp"
	"sort"

	"github.com/yuin/goldmark/ast"
)

type mathNode struct {
	kind       ast.NodeKind
	start, end int
	children   []mathNode
}

func diagramBlockMathRanges(raw []byte, root ast.Node) []mathRange {
	var convert func(ast.Node) mathNode
	convert = func(node ast.Node) mathNode {
		result := mathNode{kind: node.Kind(), start: node.Pos(), end: node.Pos()}
		if node.Type() == ast.TypeBlock {
			for i := 0; i < node.Lines().Len(); i++ {
				result.end = max(result.end, node.Lines().At(i).Stop)
			}
		}
		for child := node.FirstChild(); child != nil; child = child.NextSibling() {
			if child.Type() != ast.TypeBlock {
				continue
			}
			item := convert(child)
			result.children = append(result.children, item)
			result.end = max(result.end, item.end)
		}
		return result
	}
	return containerMathRanges(raw, convert(root).children)
}

var mathQuotePrefix = regexp.MustCompile(`^ {0,3}>[ \t]?`)
var mathTabPrefix = regexp.MustCompile(`(?m)^[ >]*\t`)
var mathListPrefix = regexp.MustCompile(`^[*+-]( *)`)

// Prefix removal is limited to AST-confirmed containers. Delimiters cannot
// consume an adjacent item or escape into the enclosing document.
func containerMathRanges(raw []byte, nodes []mathNode) []mathRange {
	var ranges []mathRange
	index := 0
	var paragraphs []int
	for _, node := range nodes {
		if node.kind == ast.KindParagraph || node.kind == ast.KindTextBlock || node.kind == ast.KindHeading {
			paragraphs = append(paragraphs, node.start)
		}
	}
	for _, start := range blockMathStarts(raw, paragraphs) {
		if len(ranges) > 0 && start < ranges[len(ranges)-1].end {
			continue
		}
		for index < len(nodes) && nodes[index].end <= start {
			index++
		}
		if index == len(nodes) {
			break
		}
		node := nodes[index]
		if start < node.start || (node.kind != ast.KindParagraph && node.kind != ast.KindTextBlock && node.kind != ast.KindHeading) {
			continue
		}
		match := blockMathPattern.FindIndex(raw[start:])
		if match == nil {
			break
		}
		ranges = append(ranges, mathRange{start, start + match[1]})
	}
	var visit func(mathNode)
	visit = func(node mathNode) {
		for _, r := range ranges {
			if node.start >= r.start && node.start < r.end {
				return
			}
		}
		if node.kind != ast.KindBlockquote && node.kind != ast.KindListItem {
			for _, child := range node.children {
				visit(child)
			}
			return
		}
		if node.start < 0 || node.end > len(raw) || node.start >= node.end {
			return
		}
		content := raw[node.start:node.end]
		if mathTabPrefix.Match(content) {
			return
		}
		indent := 0
		markerWidth := 0
		if node.kind == ast.KindListItem {
			marker := mathListPrefix.FindSubmatchIndex(content)
			if marker == nil {
				return
			}
			spaces := marker[3] - marker[2]
			if spaces == 0 && marker[1] < len(content) && content[marker[1]] != '\r' && content[marker[1]] != '\n' {
				return
			}
			padding := spaces
			if padding == 0 || padding > 4 {
				padding = 1
			}
			markerWidth = marker[1] - spaces + padding
			indent = markerWidth
			leading := raw[bytes.LastIndexByte(raw[:node.start], '\n')+1 : node.start]
			if len(bytes.Trim(leading, " ")) == 0 {
				indent += len(leading)
			}
		}
		type span struct{ local, source, length int }
		var spans []span
		var normalized []byte
		for source, lineIndex := node.start, 0; source < node.end; lineIndex++ {
			end := node.end
			if newline := bytes.IndexByte(raw[source:node.end], '\n'); newline >= 0 {
				end = source + newline + 1
			}
			line := raw[source:end]
			prefix := 0
			if node.kind == ast.KindBlockquote {
				if match := mathQuotePrefix.FindIndex(line); match != nil {
					prefix = match[1]
				}
			} else if lineIndex == 0 {
				prefix = min(markerWidth, len(line))
			} else {
				for prefix < min(indent, len(line)) && line[prefix] == ' ' {
					prefix++
				}
				if prefix < indent && len(bytes.TrimSpace(line)) != 0 {
					prefix = 0
				}
			}
			spans = append(spans, span{len(normalized), source + prefix, len(line) - prefix})
			normalized = append(normalized, line[prefix:]...)
			source = end
		}
		toLocal := func(offset int) int {
			i := sort.Search(len(spans), func(i int) bool { return spans[i].source > offset }) - 1
			s := spans[max(0, i)]
			return s.local + max(0, min(s.length, offset-s.source))
		}
		toSource := func(offset int, endBoundary bool) int {
			i := sort.Search(len(spans), func(i int) bool { return spans[i].local > offset || (endBoundary && spans[i].local == offset) }) - 1
			s := spans[max(0, i)]
			return s.source + max(0, min(s.length, offset-s.local))
		}
		var mapNode func(mathNode) mathNode
		mapNode = func(child mathNode) mathNode {
			mapped := mathNode{kind: child.kind, start: toLocal(child.start), end: toLocal(child.end)}
			for _, item := range child.children {
				mapped.children = append(mapped.children, mapNode(item))
			}
			return mapped
		}
		var children []mathNode
		for _, child := range node.children {
			children = append(children, mapNode(child))
		}
		for _, r := range containerMathRanges(normalized, children) {
			ranges = append(ranges, mathRange{toSource(r.start, false), toSource(r.end, true)})
		}
	}
	for _, node := range nodes {
		visit(node)
	}
	sort.Slice(ranges, func(i, j int) bool { return ranges[i].start < ranges[j].start })
	return ranges
}
