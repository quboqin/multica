package documentcontent

import (
	"reflect"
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
