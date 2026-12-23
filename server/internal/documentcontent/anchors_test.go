package documentcontent

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestAnchorTextAndUniqueRebase(t *testing.T) {
	id := "11111111-1111-4111-8111-111111111111"
	body := func(s string) Source {
		parsed, err := Parse(Header + "\n\n<!-- multica:block " + id + " -->\n" + s + "\n")
		if err != nil {
			t.Fatal(err)
		}
		return parsed
	}
	if got := AnchorText("# 😀foo**bar** [中文](https://example.com) &amp; `x`\n\n- first\n- second"); got != "😀foobar 中文 & x first second" {
		t.Fatalf("projection %q", got)
	}
	start, end := 2, 5
	a := Anchor{Kind: "text", BlockID: id, BaseVersion: 1, Quote: "foo", Target: AnchorTarget{Start: &start, End: &end}}
	if err := a.Validate(); err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		content, reason string
		start           int
	}{
		{"😀**foo**", "", 2}, {"before 😀foo", "", 9}, {"foo foo", "ambiguous_text", 0}, {"gone", "text_changed", 0},
	} {
		t.Run(tt.content, func(t *testing.T) {
			got := ResolveAnchor(body(tt.content), a)
			if got.Reason != tt.reason || got.Valid != (tt.reason == "") || (got.Valid && *got.Start != tt.start) {
				t.Fatalf("%+v", got)
			}
		})
	}
	a.Target.Prefix = "one "
	a.Target.Suffix = " two"
	if !ResolveAnchor(body("foo one foo two foo"), a).Valid {
		t.Fatal("context should disambiguate")
	}
	if ResolveAnchor(body("one foo two one foo two"), a).Valid {
		t.Fatal("must not guess among identical contexts")
	}
}

func TestAnchorStableObjectsDeletionAndRestoration(t *testing.T) {
	id := "11111111-1111-4111-8111-111111111111"
	att := "22222222-2222-4222-8222-222222222222"
	for _, tt := range []struct {
		kind, content, deleted string
		target                 AnchorTarget
	}{
		{"image", "![caption](/api/attachments/" + att + "/download)", "image removed", AnchorTarget{AttachmentID: att}},
		{"diagram", Fence("multica-diagram", `{"schemaVersion":1,"id":"`+id+`","kind":"flowchart","nodes":[{"id":"n"}],"edges":[]}`), Fence("multica-diagram", `{"schemaVersion":1,"id":"`+id+`","kind":"flowchart","nodes":[],"edges":[]}`), AnchorTarget{ElementID: "n"}},
		{"cell", Fence("multica-sheet", `{"schemaVersion":1,"id":"`+id+`","rows":["new","r"],"columns":["c"],"cells":{}}`), Fence("multica-sheet", `{"schemaVersion":1,"id":"`+id+`","rows":["new"],"columns":["c"],"cells":{}}`), AnchorTarget{SheetID: id, RowID: "r", ColumnID: "c"}},
	} {
		t.Run(tt.kind, func(t *testing.T) {
			a := Anchor{Kind: tt.kind, BlockID: id, BaseVersion: 1, Target: tt.target}
			if err := a.Validate(); err != nil {
				t.Fatal(err)
			}
			parse := func(content string) Source {
				s, err := Parse(Header + "\n\n<!-- multica:block " + id + " -->\n" + content + "\n")
				if err != nil {
					t.Fatal(err)
				}
				return s
			}
			original := parse(tt.content)
			if !ResolveAnchor(original, a).Valid || ResolveAnchor(parse(tt.deleted), a).Valid || !ResolveAnchor(original, a).Valid {
				t.Fatal("stable target did not survive move/restore or deletion was guessed")
			}
			copied := original
			copied.Blocks = append([]Block(nil), original.Blocks...)
			copied.Blocks[0].ID = att
			if ResolveAnchor(copied, a).Valid {
				t.Fatal("copy must not inherit original anchor")
			}
		})
	}
	for _, kind := range []string{"mermaid", "plantuml"} {
		source, _ := Parse(Header + "\n\n<!-- multica:block " + id + " -->\n" + Fence(kind, "source"))
		if !ResolveAnchor(source, Anchor{Kind: "diagram", BlockID: id}).Valid {
			t.Fatal(kind)
		}
	}
	source, _ := Parse(Header + "\n\n<!-- multica:block " + id + " -->\n" + Fence("multica-diagram", `{"schemaVersion":1,"id":"`+id+`","kind":"excalidraw","elements":[{"id":"n","isDeleted":true}],"files":{},"appState":{}}`))
	if ResolveAnchor(source, Anchor{Kind: "diagram", BlockID: id, Target: AnchorTarget{ElementID: "n"}}).Valid {
		t.Fatal("deleted whiteboard element located")
	}
}

func TestAnchorRejectsMalformedTargets(t *testing.T) {
	for _, raw := range []string{
		`{"kind":"text","target":{"start":0,"end":1},"quote":""}`,
		`{"kind":"image","target":{"attachment_id":"not-uuid"}}`,
		`{"kind":"image","target":{"attachment_id":"11111111-1111-4111-8111-111111111111","rect":{"x":0.9,"y":0,"width":0.5,"height":1}}}`,
		`{"kind":"cell","target":{"sheet_id":"s","row_id":"r"}}`,
		`{"kind":"diagram","target":{"row_id":"r"}}`,
		`{"kind":"future","target":{}}`,
	} {
		var a Anchor
		_ = json.Unmarshal([]byte(raw), &a)
		a.BlockID = "11111111-1111-4111-8111-111111111111"
		a.BaseVersion = 1
		if a.Validate() == nil {
			t.Fatal(raw)
		}
	}
	a := Anchor{Kind: "diagram", BlockID: "11111111-1111-4111-8111-111111111111", BaseVersion: 1, Quote: strings.Repeat("x", 4097)}
	if a.Validate() == nil {
		t.Fatal("oversized quote accepted")
	}
}

func TestAnchorSharedTextProjection(t *testing.T) {
	raw, err := os.ReadFile("../../../packages/core/documents/testdata/anchor-text.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct{ Markdown, Text string }
	if err = json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		if got := AnchorText(tc.Markdown); got != tc.Text {
			t.Fatalf("%q: got %q, want %q", tc.Markdown, got, tc.Text)
		}
	}
}

func TestAnchorOverlappingOccurrences(t *testing.T) {
	const id = "11111111-1111-4111-8111-111111111111"
	source, err := Parse(Header + "\n\n<!-- multica:block " + id + " -->\n😀aaa tail\n")
	if err != nil {
		t.Fatal(err)
	}
	start, end := 3, 5
	a := Anchor{Kind: "text", BlockID: id, BaseVersion: 1, Quote: "aa", Target: AnchorTarget{Start: &start, End: &end}}
	if got := ResolveAnchor(source, a); got.Valid || got.Reason != "ambiguous_text" {
		t.Fatalf("overlap ignored: %+v", got)
	}
	a.Target.Suffix = " tail"
	if got := ResolveAnchor(source, a); !got.Valid || *got.Start != start || *got.End != end {
		t.Fatalf("wrong UTF-16 range: %+v", got)
	}
}

func BenchmarkAmbiguousDocumentAnchor(b *testing.B) {
	const id = "11111111-1111-4111-8111-111111111111"
	source, err := Parse(Header + "\n\n<!-- multica:block " + id + " -->\n" + strings.Repeat("😀a", 4096) + "\n")
	if err != nil {
		b.Fatal(err)
	}
	start, end := 2, 3
	a := Anchor{Kind: "text", BlockID: id, BaseVersion: 1, Quote: "a", Target: AnchorTarget{Start: &start, End: &end}}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if got := ResolveAnchor(source, a); got.Valid || got.Reason != "ambiguous_text" {
			b.Fatal(got)
		}
	}
}
