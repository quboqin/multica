package diagramanalysis

import (
	"context"
	"fmt"
	"net/http"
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

func TestPrivatePlantUMLBatch(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_BATCH_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private PlantUML runtime")
	}
	light := "\ufeff@startuml\r\nAlice -> Bob: 中文\r\n@enduml"
	sequence := func(n int) string { return "@startuml\n" + strings.Repeat("A -> B\n", n-2) + "@enduml" }
	config := "@startuml\n!theme plain\n!pragma teoz true\nskinparam BackgroundColor red\n!define LOCAL_SYMBOL A -> B\nLOCAL_SYMBOL\n@enduml"
	labels := "\ufeff@startuml\r\nstart\r\nlabel first\r\n" + strings.Repeat("label L\r\n", 11999)
	// An inherited macro would incorrectly produce a valid second diagram.
	unbound := "@startuml\nLOCAL_SYMBOL\n@enduml"
	for _, tc := range []struct {
		name                  string
		sources               []string
		processed, max, index int
		status                string
	}{
		{"duplicate", []string{light, light}, 2, 3, 1, "complete"},
		{"independent", []string{sequence(600), sequence(600)}, 2, 600, 1, "complete"},
		{"multi block", []string{config, sequence(5) + "\n" + sequence(6), light}, 3, 11, 2, "complete"},
		{"no inherited macro", []string{config, unbound, light}, 2, 0, 2, "invalid"},
		{"cross family", []string{config, "@startuml\nclass Foo\n@enduml", sequence(1000)}, 3, 1000, 3, "complete"},
		{"exceeded", []string{light, sequence(1001), ""}, 2, 1001, 2, "exceeded"},
		{"empty", []string{"", light}, 1, 0, 1, "invalid"},
		{"long bound route", []string{labels + ":中文;\r\ngoto first\r\n@enduml"}, 1, 4, 1, "complete"},
		{"port cycle", []string{labels + "goto first\r\n@enduml", light}, 1, 0, 1, "unsupported"},
		{"grammar", []string{light, "@startregex\na+b\n@endregex", "@startebnf\nR = a | b | c;\n@endebnf"}, 3, 9, 3, "complete"},
		{"syntax error after rule", []string{light, "@startebnf\nR = a;\nS = a b;\n@endebnf", light}, 2, 0, 2, "invalid"},
		{"unsupported", []string{light, "@startregex\na\nb\n@endregex", light}, 2, 0, 2, "unsupported"},
		{"sandbox", []string{config, "@startuml\n!include /etc/passwd\n@enduml"}, 2, 0, 2, "invalid"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var body strings.Builder
			var ds []documentcontent.SourceDiagram
			for i, s := range tc.sources {
				fmt.Fprintf(&body, "~~~plantuml\n%s\n~~~\n", s)
				ds = append(ds, documentcontent.SourceDiagram{Index: i + 1, Language: "plantuml", Body: s})
			}
			plan, err := prepareBatch([]byte(body.String()), ds)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			r, err := requestBatch(ctx, endpoint, plan, plan.parts[0])
			if err != nil {
				t.Fatal(err)
			}
			if r.ProcessedItems != tc.processed {
				t.Fatalf("processed %d status %s error %+v", r.ProcessedItems, r.Status, r.FirstError)
			}
			if tc.status == "complete" {
				if r.Status != "complete" || *r.MaxCount != int64(tc.max) || *r.MaxIndex != tc.index {
					t.Fatalf("max=%v index=%v error=%+v", r.MaxCount, r.MaxIndex, r.FirstError)
				}
			} else if r.FirstError == nil || r.FirstError.Status != tc.status || r.FirstError.Index != tc.index || (tc.max > 0 && *r.FirstError.Count != int64(tc.max)) {
				t.Fatalf("wrong rejection %+v", r.FirstError)
			} else if tc.status == "unsupported" && r.FirstError.Count != nil {
				t.Fatal("unsupported diagram returned a partial count")
			}
		})
	}
}

func TestPrivateMixedBatch(t *testing.T) {
	m, p := os.Getenv("MULTICA_MERMAID_BATCH_TEST_URL"), os.Getenv("MULTICA_PLANTUML_BATCH_TEST_URL")
	if m == "" || p == "" {
		t.Skip("requires both private runtimes")
	}
	for _, first := range []string{"mermaid", "plantuml"} {
		t.Run(first, func(t *testing.T) {
			other := "plantuml"
			if first == "plantuml" {
				other = "mermaid"
			}
			body := "~~~plantuml\n@startuml\nA -> B\n@enduml\n~~~\n~~~" + first + "\ninvalid\n~~~\n~~~" + other + "\ninvalid\n~~~\n"
			source, err := documentcontent.Parse(body)
			if err != nil {
				t.Fatal(err)
			}
			ds := documentcontent.SourceDiagrams(source)
			if len(ds) != 3 {
				t.Fatal(len(ds))
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			err = ValidateCandidateSources(ctx, m, p, []byte(body), ds)
			got, ok := err.(*documentcontent.SourceError)
			if !ok || got.BlockID != ds[1].Location() || !strings.HasPrefix(got.Message, first) {
				t.Fatalf("wrong global first error %v", err)
			}
		})
	}
}

// A bad frame is a cheap admission probe. It must never start another parser
// while a batch owns the slot, including while an aborted worker is reaped.
func TestPrivateBatchCancellation(t *testing.T) {
	m, p := os.Getenv("MULTICA_MERMAID_BATCH_TEST_URL"), os.Getenv("MULTICA_PLANTUML_BATCH_TEST_URL")
	if m == "" || p == "" {
		t.Skip("requires both private runtimes")
	}
	probe := func(endpoint string) int {
		client := &http.Client{Timeout: time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
		response, err := client.Post(endpoint+"/analyze-batch", "application/octet-stream", nil)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		if response.StatusCode == 503 && response.Header.Get("Retry-After") != "2" {
			t.Fatal("missing retry interval")
		}
		return response.StatusCode
	}
	const plant = "~~~plantuml\n@startuml\nA -> B\n@enduml\n~~~\n"
	body := strings.Repeat(plant+"~~~mermaid\nflowchart LR\nA-->B\n~~~\n", 40)
	source, err := documentcontent.Parse(body)
	if err != nil {
		t.Fatal(err)
	}
	ds := documentcontent.SourceDiagrams(source)
	if len(ds) != 80 {
		t.Fatal(len(ds))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- ValidateCandidateSources(ctx, m, p, []byte(body), ds) }()
	time.Sleep(300 * time.Millisecond)
	pm, pp := probe(m), probe(p)
	started := time.Now()
	cancel()
	if err := <-done; err != context.Canceled || pm != 503 || pp != 503 {
		t.Fatalf("admission M=%d P=%d err=%v", pm, pp, err)
	}
	for _, endpoint := range []string{m, p} {
		for {
			status := probe(endpoint)
			if status == 400 {
				break
			}
			if status != 503 || time.Since(started) > 2*time.Second {
				t.Fatalf("slot not recovered: %d", status)
			}
			time.Sleep(25 * time.Millisecond)
		}
	}
	t.Logf("both slots recovered after cancellation in %v", time.Since(started))

	// The short cancellation batch can finish well within the worker budget.
	// Keep each diagram valid and the entire candidate below the byte limit,
	// but give the single PlantUML worker enough separate diagrams to time out.
	deadlineBody := strings.Repeat(plant, 1024)
	deadlineSource, err := documentcontent.Parse(deadlineBody)
	if err != nil {
		t.Fatal(err)
	}
	plan, err := prepareBatch([]byte(deadlineBody), documentcontent.SourceDiagrams(deadlineSource))
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.parts) != 1 || plan.parts[0].language != "plantuml" || plan.total != 1024 {
		t.Fatal("expected one complete PlantUML input batch")
	}
	started = time.Now()
	ctx, stop := context.WithTimeout(context.Background(), 10*time.Second)
	defer stop()
	_, err = requestBatch(ctx, p, plan, plan.parts[0])
	if err != ErrTimeout || time.Since(started) < 8*time.Second || probe(p) != 400 {
		t.Fatalf("worker deadline %v after %v", err, time.Since(started))
	}
	t.Logf("one PlantUML deadline for the whole batch: %v", time.Since(started))
}
