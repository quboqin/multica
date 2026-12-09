package diagramanalysis

import (
	"context"

	"github.com/multica-ai/multica/server/internal/documentcontent"
)

// ValidateMermaid checks every Mermaid fence in the final write candidate. It
// deliberately does not claim PlantUML authority; that uses its own semantic model.
func ValidateMermaid(ctx context.Context, endpoint string, diagrams []documentcontent.SourceDiagram) error {
	for _, diagram := range diagrams {
		if diagram.Language != "mermaid" {
			continue
		}
		result, err := AnalyzeMermaid(ctx, endpoint, []byte(diagram.Body))
		if err != nil {
			return err
		}
		if result.Status != "counted" {
			return &documentcontent.SourceError{BlockID: diagram.Location(), Message: "Mermaid semantic analysis could not determine the diagram elements"}
		}
		if *result.Count > documentcontent.MaxDiagramElements {
			return &documentcontent.DiagramCapacityError{BlockID: diagram.Location(), Count: int(*result.Count)}
		}
	}
	return nil
}
