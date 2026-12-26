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
	code       []mathRange
}

func diagramBlockMathRanges(raw []byte, root ast.Node) []mathRange {
	hasCode := bytes.Contains(raw, []byte("$$")) && bytes.IndexByte(raw, '`') >= 0
	var convert func(ast.Node) mathNode
	convert = func(node ast.Node) mathNode {
		result := mathNode{kind: node.Kind(), start: node.Pos(), end: node.Pos()}
		if hasCode && (node.Kind() == ast.KindParagraph || node.Kind() == ast.KindTextBlock || node.Kind() == ast.KindHeading) {
			result.code = inlineCodeRanges(node)
		}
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
var mathOrderedPrefix = regexp.MustCompile(`^([0-9]{1,9})[.)] +`)
var mathNextOrdered = regexp.MustCompile(`\n *(?:[0-9]+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)]\s+`)
var mathOrderedBlock = regexp.MustCompile(`^(?:[-+*]\s+|[0-9]+[.)]\s+|#{1,6}(?:\s|$)|>|` + "```" + `|~~~|\$\$|(?:\*\s*){3,}$|(?:_\s*){3,}$)`)
var mathOrderedLine = regexp.MustCompile(`^[ \t]*(?:[0-9]+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)]\s+`)
var mathLazyInterrupt = regexp.MustCompile(`^(?:#{1,6}(?:\s|$)|[-+*]\s+|` + "```" + `|~~~|\$\$|(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$)`)

// The editor's ordered-list collector accepts under-indented continuation
// beyond the CommonMark item. New markers and lazy boundaries still end it.
func orderedMathItemEnd(raw []byte, start int) int {
	newline := bytes.IndexByte(raw[start:], '\n')
	if newline < 0 {
		return len(raw)
	}
	offset := start + newline + 1
	sawBlank := false
	for offset < len(raw) {
		end := len(raw)
		if newline := bytes.IndexByte(raw[offset:], '\n'); newline >= 0 {
			end = offset + newline + 1
		}
		line := bytes.TrimSuffix(bytes.TrimSuffix(raw[offset:end], []byte("\n")), []byte("\r"))
		if mathOrderedLine.Match(line) {
			break
		}
		if len(bytes.TrimSpace(line)) == 0 {
			sawBlank = true
		} else if line[0] != ' ' && line[0] != '\t' && (sawBlank || mathLazyInterrupt.Match(line)) {
			break
		}
		offset = end
	}
	return offset
}

// Ordered items inline-tokenize their first text segment and block-tokenize
// only the trimmed remainder, matching the editor's splitItemContent.
func orderedMathBlockStart(raw []byte) int {
	for offset, index := 0, 0; offset < len(raw); index++ {
		end := len(raw)
		if newline := bytes.IndexByte(raw[offset:], '\n'); newline >= 0 {
			end = offset + newline + 1
		}
		text := bytes.TrimSpace(raw[offset:end])
		if len(text) == 0 || (index > 0 && mathOrderedBlock.Match(text)) {
			return offset + len(raw[offset:]) - len(bytes.TrimLeft(raw[offset:], " \t\r\n"))
		}
		offset = end
	}
	return len(raw)
}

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
		if start < node.start || insideCode(node.code, start) || (node.kind != ast.KindParagraph && node.kind != ast.KindTextBlock && node.kind != ast.KindHeading) {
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
		originalEnd := node.end
		orderedStart := node.kind == ast.KindListItem && mathOrderedPrefix.Match(raw[node.start:node.end])
		if orderedStart {
			node.end = orderedMathItemEnd(raw, node.start)
		}
		content := raw[node.start:node.end]
		if !orderedStart && mathTabPrefix.Match(content) {
			return
		}
		indent := 0
		markerWidth := 0
		ordered := false
		if node.kind == ast.KindListItem {
			marker := mathListPrefix.FindSubmatchIndex(content)
			orderedMarker := mathOrderedPrefix.FindSubmatchIndex(content)
			if orderedMarker != nil {
				marker = orderedMarker
				ordered = true
			}
			if marker == nil {
				return
			}
			spaces := marker[3] - marker[2]
			if !ordered && spaces == 0 && marker[1] < len(content) && content[marker[1]] != '\r' && content[marker[1]] != '\n' {
				return
			}
			padding := spaces
			if padding == 0 || padding > 4 {
				padding = 1
			}
			markerWidth = marker[1] - spaces + padding
			indent = markerWidth
			if ordered {
				markerWidth = marker[1]
				indent = spaces + 1
			}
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
				for prefix < min(indent, len(line)) && (line[prefix] == ' ' || (ordered && line[prefix] == '\t')) {
					prefix++
				}
				if !ordered && prefix < indent && len(bytes.TrimSpace(line)) != 0 {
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
		blockStart := 0
		if ordered {
			for _, child := range node.children {
				if child.kind == ast.KindList {
					visit(child)
				}
			}
			if next := mathNextOrdered.FindIndex(content); next != nil {
				// The editor collects nested ordered items separately.
				normalized = normalized[:toLocal(node.start+next[0]+1)]
			}
			blockStart = orderedMathBlockStart(normalized)
		}
		var mapNode func(mathNode) mathNode
		mapNode = func(child mathNode) mathNode {
			mapped := mathNode{kind: child.kind, start: max(0, toLocal(child.start)-blockStart), end: max(0, toLocal(child.end)-blockStart)}
			for _, span := range child.code {
				mapped.code = append(mapped.code, mathRange{toLocal(span.start) - blockStart, toLocal(span.end) - blockStart})
			}
			for _, item := range child.children {
				mapped.children = append(mapped.children, mapNode(item))
			}
			return mapped
		}
		var children []mathNode
		for _, child := range node.children {
			children = append(children, mapNode(child))
		}
		if ordered && node.end > originalEnd {
			for _, sibling := range nodes {
				if sibling.start >= originalEnd && sibling.start < node.end {
					children = append(children, mapNode(sibling))
				}
			}
		}
		blockContent := normalized
		if ordered {
			blockContent = bytes.TrimRight(normalized[blockStart:], " \t\r\n")
		}
		for _, r := range containerMathRanges(blockContent, children) {
			ranges = append(ranges, mathRange{toSource(r.start+blockStart, false), toSource(r.end+blockStart, true)})
		}
	}
	for _, node := range nodes {
		visit(node)
	}
	sort.Slice(ranges, func(i, j int) bool { return ranges[i].start < ranges[j].start })
	return ranges
}
