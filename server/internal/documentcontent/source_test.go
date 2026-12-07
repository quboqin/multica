package documentcontent

import (
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"
)

func TestSharedSourceContract(t *testing.T) {
	raw, err := os.ReadFile("../../../packages/core/documents/testdata/source-contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name   string
		Body   string
		Format int
		IDs    []string
		Error  bool
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			parsed, err := Parse(tc.Body)
			if tc.Error {
				if err == nil {
					t.Fatal("invalid source accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var ids []string
			for _, block := range parsed.Blocks {
				ids = append(ids, block.ID)
			}
			if parsed.Format != tc.Format || !slices.Equal(ids, tc.IDs) || parsed.Encode() != tc.Body {
				t.Fatalf("contract mismatch: %+v", parsed)
			}
		})
	}
}

const blockID = "019abcde-1111-7111-8111-111111111111"

func TestSourceRoundTripKeepsUnknownFieldsAndFencedMarkers(t *testing.T) {
	for _, body := range []string{
		"# Legacy\n\ntext\n",
		Header + "\n\n",
		Header + "\n\n<!-- multica:block " + blockID + " -->\n## 标题\n\n",
		Header + "\n\n<!-- multica:block " + blockID + " -->\n" + Fence("multica-sheet", `{"schemaVersion":1,"id":"`+blockID+`","rows":[],"future":{"retain":true}}`) + "\n",
		Header + "\n\n<!-- multica:block " + blockID + " -->\n" + Fence("multica-future", "opaque bytes not understood by this client") + "\n",
		Header + "\n\n<!-- multica:block " + blockID + " -->\n" + Fence("text", "<!-- multica:block "+blockID+" -->\n```mermaid\ngraph LR\n```") + "\n",
	} {
		parsed, err := Parse(body)
		if err != nil {
			t.Fatalf("parse %q: %v", body, err)
		}
		if got := parsed.Encode(); got != body {
			t.Fatalf("source bytes changed:\ngot %q\nwant %q", got, body)
		}
	}
}

func TestSourceRejectsAmbiguousIdentityAndInvalidData(t *testing.T) {
	marker := "<!-- multica:block " + blockID + " -->\n"
	for _, body := range []string{
		Header + "\n\nunmarked text",
		Header + "\n\n<!-- multica:block invalid -->\ntext",
		Header + "\n\n" + marker + "one\n\n" + marker + "two",
		Header + "\n\n" + marker + Fence("multica-sheet", "broken json"),
		Header + "\n\n" + marker + Fence("multica-sheet", `{"schemaVersion":1,"id":"wrong"}`),
		strings.Repeat("a", MaxSourceBytes+1),
	} {
		if _, err := Parse(body); err == nil {
			t.Fatalf("accepted invalid source %q", body[:min(len(body), 200)])
		}
	}
}

func TestUnknownSourceVersionRemainsReadableWithoutReencoding(t *testing.T) {
	body := "<!-- multica-document:27 -->\nfuture source"
	parsed, err := Parse(body)
	if err != nil || parsed.Format != 27 || parsed.Encode() != body {
		t.Fatalf("unknown source lost: %+v, %v", parsed, err)
	}
}

func TestUnknownBlocksCannotBeChangedOrDropped(t *testing.T) {
	opaque := Header + "\n\n<!-- multica:block " + blockID + " -->\n" + Fence("multica-future", "opaque original")
	if err := ValidateReplacement(opaque, opaque); err != nil {
		t.Fatal(err)
	}
	for _, next := range []string{Header + "\n", strings.Replace(opaque, "opaque original", "edited", 1)} {
		if err := ValidateReplacement(opaque, next); err == nil {
			t.Fatal("unknown source was rewritten")
		}
	}
}
