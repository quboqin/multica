package documentcontent

import (
	"encoding/json"
	"fmt"
)

const MaxDiagramElements = 1000

type DiagramCapacityError struct {
	BlockID string
	Count   int
}

func (e *DiagramCapacityError) Error() string {
	return fmt.Sprintf("diagram %s has %d elements; limit is %d", e.BlockID, e.Count, MaxDiagramElements)
}

// ValidateDiagrams checks the native shapes we can edit. The original raw JSON
// remains authoritative; decoding here never serializes a replacement payload.
func ValidateDiagrams(source Source) error { return validateDiagrams(source, true) }

// ValidateStoredDiagrams preserves readable history written before current capacity limits.
// It still checks identities, geometry and attachment-reference structure.
func ValidateStoredDiagrams(source Source) error { return validateDiagrams(source, false) }

func validateDiagrams(source Source, enforceCapacity bool) error {
	for _, block := range source.AllBlocks() {
		if block.Kind != "multica-diagram" || block.ReadOnly {
			continue
		}
		var kind string
		_ = json.Unmarshal(block.Data["kind"], &kind)
		if kind == "excalidraw" {
			if err := validateExcalidraw(block, enforceCapacity); err != nil {
				return err
			}
			continue
		}
		if kind != "flowchart" && kind != "uml" {
			continue
		}
		fail := func(message string) error { return &SourceError{BlockID: block.ID, Message: message} }
		var nodes []struct {
			ID, Type        string
			Label           *string
			Position        struct{ X, Y *float64 }
			Width, Height   float64
			Fields, Methods []string
		}
		var edges []struct {
			ID, Source, Target, Relation string
			Label                        *string
		}
		if json.Unmarshal(block.Data["nodes"], &nodes) != nil || nodes == nil || json.Unmarshal(block.Data["edges"], &edges) != nil || edges == nil {
			return fail("diagram requires nodes and edges arrays")
		}
		if count := len(nodes) + len(edges); enforceCapacity && count > MaxDiagramElements {
			return &DiagramCapacityError{BlockID: block.ID, Count: count}
		}
		ids := make(map[string]bool)
		for _, node := range nodes {
			if node.ID == "" || ids[node.ID] {
				return fail("duplicate or missing diagram node identity")
			}
			ids[node.ID] = true
			validType := node.Type == "rectangle" || node.Type == "rounded" || node.Type == "decision" || node.Type == "text"
			if kind == "uml" {
				validType = node.Type == "class"
			}
			if !validType || node.Label == nil || node.Position.X == nil || node.Position.Y == nil || node.Width <= 0 || node.Height <= 0 {
				return fail("invalid diagram node type, label, position or dimensions")
			}
		}
		edgeIDs := make(map[string]bool)
		for _, edge := range edges {
			if edge.ID == "" || edgeIDs[edge.ID] || !ids[edge.Source] || !ids[edge.Target] {
				return fail("invalid diagram edge identity or endpoint")
			}
			edgeIDs[edge.ID] = true
			validRelation := edge.Relation == "arrow"
			if kind == "uml" {
				validRelation = edge.Relation == "association" || edge.Relation == "inheritance" || edge.Relation == "implementation"
			}
			if !validRelation || edge.Label == nil {
				return fail("invalid diagram edge relation or label")
			}
		}
	}
	return nil
}
