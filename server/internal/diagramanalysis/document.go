package diagramanalysis

import (
	"context"

	"github.com/multica-ai/multica/server/internal/documentcontent"
)

// ValidateSources checks each rendered source diagram in the final candidate.
// Callers authorize first and release write locks before calling private services.
func ValidateSources(ctx context.Context, mermaidURL, plantUMLURL string, diagrams []documentcontent.SourceDiagram) error {
	for _, diagram := range diagrams {
		var result Result
		var err error
		switch diagram.Language {
		case "mermaid":
			result, err = AnalyzeMermaid(ctx, mermaidURL, []byte(diagram.Body))
		case "plantuml":
			result, err = AnalyzePlantUML(ctx, plantUMLURL, []byte(diagram.Body))
		default:
			return ErrSource
		}
		if err != nil {
			return err
		}
		if result.Status != "counted" {
			return &documentcontent.SourceError{BlockID: diagram.Location(), Message: diagram.Language + " semantic analysis could not determine the diagram elements"}
		}
		if *result.Count > documentcontent.MaxDiagramElements {
			return &documentcontent.DiagramCapacityError{BlockID: diagram.Location(), Count: int(*result.Count)}
		}
	}
	return nil
}
