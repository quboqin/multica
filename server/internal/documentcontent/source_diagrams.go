package documentcontent

import (
	"fmt"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/text"
)

type SourceDiagram struct {
	BlockID  string
	Language string
	Body     string
	Index    int
}

// Location identifies fences even in legacy Markdown without stable block IDs.
func (d SourceDiagram) Location() string {
	if d.BlockID == "" {
		return fmt.Sprintf("source diagram %d", d.Index)
	}
	return fmt.Sprintf("%s (source diagram %d)", d.BlockID, d.Index)
}

// SourceDiagrams visits actual Markdown fences, including legacy Markdown and
// column children. Opaque future blocks are data, not executable diagram source.
func SourceDiagrams(source Source) []SourceDiagram {
	var diagrams []SourceDiagram
	var visit func(Source)
	var markdown func(string, string)
	markdown = func(id, body string) {
		raw := []byte(body)
		root := goldmark.New(goldmark.WithExtensions(extension.GFM)).Parser().Parse(text.NewReader(raw))
		mathRanges := diagramBlockMathRanges(raw, root)
		projections := typedListProjections(raw, root)
		active := projections[:0]
		for _, projection := range projections {
			inMath := false
			for _, r := range mathRanges {
				if projection.start >= r.start && projection.start < r.end {
					inMath = true
					break
				}
			}
			if !inMath {
				active = append(active, projection)
			}
		}
		projections = active
		projectionIndex := 0
		mathIndex := 0
		_ = ast.Walk(root, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
			if entering && node.Type() == ast.TypeBlock && node != root {
				position := node.Pos()
				for projectionIndex < len(projections) && projections[projectionIndex].start <= position {
					projection := projections[projectionIndex]
					projectionIndex++
					for _, body := range projection.bodies {
						markdown(id, string(body))
					}
				}
				if projectionIndex > 0 && position < projections[projectionIndex-1].end {
					// A list can share its first item's position and still contain
					// later siblings outside that item's projected scope.
					if node.Kind() == ast.KindList && typedContainerEnd(raw, node) > projections[projectionIndex-1].end {
						return ast.WalkContinue, nil
					}
					return ast.WalkSkipChildren, nil
				}
			}
			if fence, ok := node.(*ast.FencedCodeBlock); ok && entering {
				if fence.Info != nil {
					position := fence.Info.Segment.Start
					for mathIndex < len(mathRanges) && mathRanges[mathIndex].end <= position {
						mathIndex++
					}
					if mathIndex < len(mathRanges) && position >= mathRanges[mathIndex].start {
						return ast.WalkSkipChildren, nil
					}
				}
				language := string(fence.Language(raw))
				if language == "mermaid" || language == "plantuml" {
					diagrams = append(diagrams, SourceDiagram{BlockID: id, Language: language, Body: string(fence.Lines().Value(raw)), Index: len(diagrams) + 1})
				}
			}
			return ast.WalkContinue, nil
		})
	}
	visit = func(current Source) {
		markdown("", current.Preamble)
		for _, block := range current.Blocks {
			if block.ReadOnly {
				continue
			}
			if block.Kind == "multica-columns" {
				for _, column := range block.Columns {
					visit(column.Source)
				}
			} else {
				markdown(block.ID, block.Content)
			}
		}
	}
	visit(source)
	return diagrams
}
