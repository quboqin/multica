package documentcontent

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func twoColumnAnchorSource(t testing.TB, left, right string) Source {
	t.Helper()
	child := func(id, content string) string {
		return Header + "\n\n<!-- multica:block " + id + " -->\n" + content + "\n"
	}
	data, err := json.Marshal(map[string]any{"id": columnRoot, "schemaVersion": 1, "columns": []map[string]string{
		{"id": columnID, "body": child(childID, left)},
		{"id": "019abcde-7000-7111-8111-111111111111", "body": child(secondChildID, right)},
	}})
	if err != nil {
		t.Fatal(err)
	}
	raw := child(columnRoot, Fence("multica-columns", string(data)))
	source, err := Parse(raw)
	if err != nil || source.Encode() != raw {
		t.Fatalf("column round trip: %v", err)
	}
	return source
}

func BenchmarkDocumentAnchorList(b *testing.B) {
	var block strings.Builder
	var oneBlock, mixed []Anchor
	for i := 0; i < 32; i++ {
		label := fmt.Sprintf("review%02d", i)
		image := fmt.Sprintf("019abcde-5000-7111-8111-%012d", i)
		fmt.Fprintf(&block, "😀 **%s** %s ![image](/api/attachments/%s/download)\n\n", label, strings.Repeat("正文 ", 32), image)
		text := Anchor{Kind: "text", BlockID: childID, Quote: label}
		oneBlock = append(oneBlock, text)
		img := Anchor{Kind: "image", BlockID: childID, Target: AnchorTarget{AttachmentID: image}}
		if i%2 == 1 {
			text.BlockID, img.BlockID = secondChildID, secondChildID
		}
		mixed = append(mixed, text, img)
	}
	source := twoColumnAnchorSource(b, block.String(), "right side "+block.String())
	for _, tc := range []struct {
		name    string
		anchors []Anchor
	}{
		{"single", oneBlock[:1]}, {"sameBlockText", oneBlock}, {"crossColumnTextImage", mixed},
	} {
		b.Run(tc.name, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				locations := ResolveAnchors(source, tc.anchors)
				for _, location := range locations {
					if !location.Valid {
						b.Fatal(location)
					}
				}
			}
		})
	}
}

func TestAnchorListMixedMarkdownTargets(t *testing.T) {
	path := "/api/attachments/" + resourceID + "/download"
	left := "😀 **one** one\n\n![a](" + path + "?size=2) ![b][ref]\n\n[ref]: " + path
	right := "one\n\n![c][ref] [ordinary](" + path + ")\n\n[ref]: https://example.org" + path + "#part"
	source := twoColumnAnchorSource(t, left, right)
	text := Anchor{BlockID: childID, Kind: "text", Quote: "one"}
	second := text
	second.BlockID = strings.ToUpper(childID)
	second.Target.Prefix = "one "
	image := Anchor{BlockID: secondChildID, Kind: "image", Target: AnchorTarget{AttachmentID: resourceID}}
	firstImage := image
	firstImage.BlockID = childID
	missing := image
	missing.Target.AttachmentID = copiedResourceID
	other := text
	other.BlockID = secondChildID
	deleted := text
	deleted.BlockID = columnID
	anchors := []Anchor{second, image, text, other, firstImage, missing, deleted, second}
	check := func(source Source, expected []string) {
		t.Helper()
		got := ResolveAnchors(source, anchors)
		if len(got) != len(expected) {
			t.Fatalf("got %d locations, want %d", len(got), len(expected))
		}
		for i, location := range got {
			value := location.Reason
			if location.Valid {
				value = "image"
				if location.Start != nil && location.End != nil {
					value = fmt.Sprintf("%d-%d", *location.Start, *location.End)
				}
			} else if location.Start != nil || location.End != nil {
				t.Fatalf("invalid location %d retained offsets", i)
			}
			if value != expected[i] {
				t.Errorf("location %d: got %q, want %q", i, value, expected[i])
			}
		}
	}
	original := []string{"7-10", "image", "ambiguous_text", "0-3", "ambiguous_image", "image_deleted", "block_deleted", "7-10"}
	check(source, original)
	check(twoColumnAnchorSource(t, right, left), []string{"text_changed", "ambiguous_image", "0-3", "ambiguous_text", "image", "image_deleted", "block_deleted", "text_changed"})
	check(source, original)
}

func TestAnchorListMissingAndUnsupported(t *testing.T) {
	source := Source{Blocks: []Block{{ID: childID, ReadOnly: true}, {ID: secondChildID, Kind: "multica-sheet"}}}
	if got := ResolveAnchors(source, nil); len(got) != 0 {
		t.Fatal(got)
	}
	anchors := []Anchor{{Kind: "text", BlockID: childID}, {Kind: "image", BlockID: secondChildID}}
	for _, targets := range [][]Anchor{anchors, anchors[:1]} {
		got := ResolveAnchors(source, targets)
		if len(got) != len(targets) || got[0].Reason != "unsupported_block" || (len(got) == 2 && got[1].Reason != "target_changed") {
			t.Fatal(got)
		}
	}
}
