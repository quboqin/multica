package diagramanalysis

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/documentcontent"
)

// This verifies the private runtime and strict Go binding, not a DB write path.
func TestPrivateMermaidBatch(t *testing.T) {
	endpoint := os.Getenv("MULTICA_MERMAID_BATCH_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private batch runtime")
	}
	nodes := func(n int) string {
		var b strings.Builder
		b.WriteString("flowchart LR\n")
		for i := 0; i < n; i++ {
			fmt.Fprintf(&b, "n%d;", i)
		}
		return b.String()
	}
	light := "\ufeffflowchart LR\r\nA[中文]-->B"
	cases := []struct {
		name                  string
		sources               []string
		processed, max, index int
		status                string
	}{
		{"duplicate exact source", []string{light, light}, 2, 3, 1, "complete"},
		{"independent 600 limits", []string{nodes(600), nodes(600)}, 2, 600, 1, "complete"},
		{"1000", []string{light, nodes(1000), light}, 3, 1000, 2, "complete"},
		{"1001", []string{light, nodes(1001), light}, 2, 1001, 2, "exceeded"},
		{"empty first", []string{"", light, light}, 1, 0, 1, "invalid"},
		{"empty middle", []string{light, "", light}, 2, 0, 2, "invalid"},
		{"empty last", []string{light, light, ""}, 3, 0, 3, "invalid"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var candidate strings.Builder
			var diagrams []documentcontent.SourceDiagram
			for i, s := range tc.sources {
				fmt.Fprintf(&candidate, "```mermaid\n%s\n```\n\n", s)
				diagrams = append(diagrams, documentcontent.SourceDiagram{Index: i + 1, Language: "mermaid", Body: s})
			}
			plan, err := prepareBatch([]byte(candidate.String()), diagrams)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			started := time.Now()
			r, err := requestBatch(ctx, endpoint, plan, plan.parts[0])
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("complete private analysis and close: %s", time.Since(started))
			if r.ProcessedItems != tc.processed {
				t.Fatalf("processed=%d", r.ProcessedItems)
			}
			if tc.status == "complete" {
				if r.Status != "complete" || r.MaxCount == nil || *r.MaxCount != int64(tc.max) || r.MaxIndex == nil || *r.MaxIndex != tc.index {
					t.Fatalf("incorrect complete: %+v", r)
				}
			} else {
				if r.Status != "rejected" || r.FirstError == nil || r.FirstError.Status != tc.status || r.FirstError.Index != tc.index {
					t.Fatalf("incorrect first error: %+v", r)
				}
				if tc.status == "exceeded" && (r.FirstError.Count == nil || *r.FirstError.Count != 1001) {
					t.Fatal("lost actual count")
				}
			}
		})
	}
}
