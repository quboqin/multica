package documentcontent

import (
	"encoding/json"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestSourceDiagramsFollowRenderedFences(t *testing.T) {
	plain := "```mermaid title\r\nflowchart LR\r\nA-->B\r\n```\r\n\n> ```plantuml\n> Alice -> Bob\n> ```\n\n````text\n```mermaid\nnot a diagram\n```\n````\n\n<div>\n```mermaid\nhtml literal\n```\n</div>\n"
	source, err := Parse(plain)
	if err != nil {
		t.Fatal(err)
	}
	want := []SourceDiagram{{Index: 1, Language: "mermaid", Body: "flowchart LR\r\nA-->B\r\n"}, {Index: 2, Language: "plantuml", Body: "Alice -> Bob\n"}}
	if got := SourceDiagrams(source); !reflect.DeepEqual(got, want) {
		t.Fatalf("fences: %#v", got)
	}
	if source.Encode() != plain {
		t.Fatal("source changed")
	}
	nested := columnFixture(childFixture("```mermaid\nflowchart LR\nA-->B\n```", "````multica-future\n```mermaid\nhidden\n```\n````"))
	source, err = Parse(nested)
	if err != nil {
		t.Fatal(err)
	}
	want = []SourceDiagram{{BlockID: childID, Index: 1, Language: "mermaid", Body: "flowchart LR\nA-->B\n"}}
	if got := SourceDiagrams(source); !reflect.DeepEqual(got, want) {
		t.Fatalf("columns: %#v", got)
	}
	if source.Encode() != nested {
		t.Fatal("nested source changed")
	}
}

func TestRootMathDiagramContract(t *testing.T) {
	data, err := os.ReadFile("../../../packages/core/documents/testdata/math-diagrams.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures []struct {
		Name, Body string
		Languages  []string
		Sources    []string
	}
	if err := json.Unmarshal(data, &fixtures); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"container-math-diagrams.json", "prefix-math-diagrams.json", "ordered-math-diagrams.json", "ordered-scope-diagrams.json", "ordered-tab-diagrams.json", "typed-list-diagrams.json", "quoted-list-diagrams.json", "direct-list-diagrams.json", "inline-code-diagrams.json"} {
		additional, err := os.ReadFile("../../../packages/core/documents/testdata/" + name)
		if err != nil {
			t.Fatal(err)
		}
		var containers []struct {
			Name, Body string
			Languages  []string
			Sources    []string
		}
		if err := json.Unmarshal(additional, &containers); err != nil {
			t.Fatal(err)
		}
		fixtures = append(fixtures, containers...)
	}
	for _, fixture := range fixtures {
		t.Run(fixture.Name, func(t *testing.T) {
			child := childFixture(fixture.Body, "")
			for _, body := range []string{fixture.Body, child, columnFixture(child)} {
				source, err := Parse(body)
				if err != nil {
					t.Fatal(err)
				}
				var languages []string
				var sources []string
				for _, diagram := range SourceDiagrams(source) {
					languages = append(languages, diagram.Language)
					sources = append(sources, strings.TrimSuffix(strings.ReplaceAll(diagram.Body, "\r\n", "\n"), "\n"))
				}
				if !slices.Equal(languages, fixture.Languages) {
					t.Fatalf("got %v want %v", languages, fixture.Languages)
				}
				if fixture.Sources != nil && !slices.Equal(sources, fixture.Sources) {
					t.Fatalf("code body got %q want %q", sources, fixture.Sources)
				}
				if source.Encode() != body {
					t.Fatal("source changed")
				}
			}
		})
	}
}
