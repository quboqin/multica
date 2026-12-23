package documentcontent

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"unicode/utf16"

	"github.com/multica-ai/multica/server/internal/util"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/text"
	"golang.org/x/net/html"
)

type AnchorTarget struct {
	Start        *int        `json:"start,omitempty"`
	End          *int        `json:"end,omitempty"`
	Prefix       string      `json:"prefix,omitempty"`
	Suffix       string      `json:"suffix,omitempty"`
	AttachmentID string      `json:"attachment_id,omitempty"`
	Rect         *AnchorRect `json:"rect,omitempty"`
	ElementID    string      `json:"element_id,omitempty"`
	SheetID      string      `json:"sheet_id,omitempty"`
	RowID        string      `json:"row_id,omitempty"`
	ColumnID     string      `json:"column_id,omitempty"`
}

func (t *AnchorTarget) UnmarshalJSON(raw []byte) error {
	if trimmed := bytes.TrimSpace(raw); len(trimmed) == 0 || trimmed[0] != '{' {
		return fmt.Errorf("anchor target must be an object")
	}
	type target AnchorTarget
	return json.Unmarshal(raw, (*target)(t))
}

type AnchorRect struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

type Anchor struct {
	Kind        string       `json:"kind"`
	BlockID     string       `json:"block_id"`
	BaseVersion int64        `json:"base_version"`
	Target      AnchorTarget `json:"target"`
	Quote       string       `json:"quote"`
}

type AnchorLocation struct {
	Valid  bool   `json:"valid"`
	Reason string `json:"reason,omitempty"`
	Start  *int   `json:"start,omitempty"`
	End    *int   `json:"end,omitempty"`
}

func (a Anchor) Validate() error {
	if _, err := util.ParseUUID(a.BlockID); err != nil || a.BaseVersion < 1 || len(a.Quote) > 4096 {
		return fmt.Errorf("invalid anchor identity, version or quote")
	}
	t := a.Target
	raw, err := json.Marshal(t)
	if err != nil || len(raw) > 16384 {
		return fmt.Errorf("invalid anchor target")
	}
	textFields := t.Start != nil || t.End != nil || t.Prefix != "" || t.Suffix != ""
	imageFields := t.AttachmentID != "" || t.Rect != nil
	cellFields := t.SheetID != "" || t.RowID != "" || t.ColumnID != ""
	switch a.Kind {
	case "text":
		if imageFields || cellFields || t.ElementID != "" || t.Start == nil || t.End == nil || *t.Start < 0 || *t.End <= *t.Start || a.Quote == "" || len(t.Prefix) > 256 || len(t.Suffix) > 256 {
			return fmt.Errorf("invalid text anchor")
		}
	case "image":
		if textFields || cellFields || t.ElementID != "" {
			return fmt.Errorf("invalid image anchor")
		}
		if _, err := util.ParseUUID(t.AttachmentID); err != nil {
			return fmt.Errorf("invalid image attachment")
		}
		if r := t.Rect; r != nil && (r.X < 0 || r.Y < 0 || r.Width <= 0 || r.Height <= 0 || r.X+r.Width > 1 || r.Y+r.Height > 1) {
			return fmt.Errorf("invalid image region")
		}
	case "diagram":
		if textFields || imageFields || cellFields || len(t.ElementID) > 256 {
			return fmt.Errorf("invalid diagram anchor")
		}
	case "cell":
		if textFields || imageFields || t.ElementID != "" || t.SheetID == "" || t.RowID == "" || t.ColumnID == "" {
			return fmt.Errorf("invalid cell anchor")
		}
	default:
		return fmt.Errorf("unknown anchor kind")
	}
	return nil
}

// AnchorText is rendered Markdown text with whitespace collapsed. Offsets use
// UTF-16 code units, matching browser Range/string coordinates. Block and line
// boundaries become spaces; inline emphasis and links do not add separators.
func AnchorText(markdown string) string {
	var rendered bytes.Buffer
	_ = goldmark.New(goldmark.WithExtensions(extension.GFM)).Convert([]byte(markdown), &rendered)
	root, err := html.Parse(&rendered)
	if err != nil {
		return ""
	}
	var out strings.Builder
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.TextNode {
			out.WriteString(n.Data)
			return
		}
		boundary := false
		if n.Type == html.ElementNode {
			switch n.Data {
			case "p", "div", "li", "ul", "ol", "blockquote", "pre", "h1", "h2", "h3", "h4", "h5", "h6", "br", "hr", "tr", "td", "th":
				boundary = true
			}
			if n.Data == "img" {
				for _, attr := range n.Attr {
					if attr.Key == "alt" {
						out.WriteString(attr.Val)
					}
				}
				return
			}
		}
		if boundary {
			out.WriteByte(' ')
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
		if boundary {
			out.WriteByte(' ')
		}
	}
	walk(root)
	return strings.Join(strings.Fields(out.String()), " ")
}

func utf16Length(s string) int {
	units := 0
	for _, r := range s {
		units += utf16.RuneLen(r)
	}
	return units
}

func ResolveAnchor(source Source, a Anchor) AnchorLocation {
	for _, block := range source.AllBlocks() {
		if strings.EqualFold(block.ID, a.BlockID) {
			var projection anchorProjection
			return projection.resolve(block, a)
		}
	}
	return AnchorLocation{Reason: "block_deleted"}
}

// ResolveAnchors returns locations in input order. Stable IDs are unique across
// columns, so each block's projections can be discarded before visiting the next.
func ResolveAnchors(source Source, anchors []Anchor) []AnchorLocation {
	if len(anchors) == 0 {
		return nil
	}
	if len(anchors) == 1 {
		return []AnchorLocation{ResolveAnchor(source, anchors[0])}
	}
	locations := make([]AnchorLocation, len(anchors))
	byBlock := make(map[string][]int)
	for i, a := range anchors {
		id := strings.ToLower(a.BlockID)
		byBlock[id] = append(byBlock[id], i)
		locations[i].Reason = "block_deleted"
	}
	for _, block := range source.AllBlocks() {
		var projection anchorProjection
		for _, i := range byBlock[strings.ToLower(block.ID)] {
			locations[i] = projection.resolve(block, anchors[i])
		}
	}
	return locations
}

type anchorProjection struct {
	plain  *string
	images map[string]int
}

// Image anchors use Markdown image destinations, independently of the GFM
// rendering used for text offsets.
func imagePathCounts(markdown string) map[string]int {
	counts := make(map[string]int)
	content := []byte(markdown)
	tree := goldmark.New().Parser().Parse(text.NewReader(content))
	_ = ast.Walk(tree, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if img, ok := node.(*ast.Image); ok && entering {
			u, err := url.Parse(string(img.Destination))
			if err == nil {
				counts[u.Path]++
			}
		}
		return ast.WalkContinue, nil
	})
	return counts
}

// Offsets are evidence at creation, never a fallback when a quote becomes
// ambiguous. A restored stable ID is eligible again without mutating the anchor.
func (p *anchorProjection) resolve(b Block, a Anchor) AnchorLocation {
	invalid := func(reason string) AnchorLocation { return AnchorLocation{Reason: reason} }
	if b.ReadOnly {
		return invalid("unsupported_block")
	}
	switch a.Kind {
	case "text":
		if b.Kind != "markdown" {
			return invalid("target_changed")
		}
		if p.plain == nil {
			rendered := AnchorText(b.Content)
			p.plain = &rendered
		}
		plain := *p.plain
		match := -1
		for from := 0; from <= len(plain); {
			index := strings.Index(plain[from:], a.Quote)
			if index < 0 || a.Quote == "" {
				break
			}
			index += from
			end := index + len(a.Quote)
			if strings.HasSuffix(plain[:index], a.Target.Prefix) && strings.HasPrefix(plain[end:], a.Target.Suffix) {
				if match >= 0 {
					return invalid("ambiguous_text")
				}
				match = index
			}
			from = index + 1
		}
		if match < 0 {
			return invalid("text_changed")
		}
		start := utf16Length(plain[:match])
		end := start + utf16Length(a.Quote)
		return AnchorLocation{Valid: true, Start: &start, End: &end}
	case "image":
		if b.Kind != "markdown" {
			return invalid("target_changed")
		}
		if p.images == nil {
			p.images = imagePathCounts(b.Content)
		}
		count := p.images["/api/attachments/"+a.Target.AttachmentID+"/download"]
		if count == 1 {
			return AnchorLocation{Valid: true}
		}
		if count > 1 {
			return invalid("ambiguous_image")
		}
		return invalid("image_deleted")
	case "diagram":
		if b.Kind != "multica-diagram" && b.Kind != "mermaid" && b.Kind != "plantuml" {
			return invalid("target_changed")
		}
		if a.Target.ElementID == "" {
			return AnchorLocation{Valid: true}
		}
		count := 0
		for _, key := range []string{"nodes", "edges", "elements"} {
			var items []struct {
				ID      string `json:"id"`
				Deleted bool   `json:"isDeleted"`
			}
			_ = json.Unmarshal(b.Data[key], &items)
			for _, item := range items {
				if item.ID == a.Target.ElementID && !item.Deleted {
					count++
				}
			}
		}
		if count == 1 {
			return AnchorLocation{Valid: true}
		}
		if count > 1 {
			return invalid("ambiguous_element")
		}
		return invalid("element_deleted")
	case "cell":
		var id string
		_ = json.Unmarshal(b.Data["id"], &id)
		if b.Kind != "multica-sheet" || id != a.Target.SheetID {
			return invalid("target_changed")
		}
		has := func(key, want string) bool {
			var ids []string
			_ = json.Unmarshal(b.Data[key], &ids)
			for _, id := range ids {
				if id == want {
					return true
				}
			}
			return false
		}
		if !has("rows", a.Target.RowID) || !has("columns", a.Target.ColumnID) {
			return invalid("cell_deleted")
		}
		return AnchorLocation{Valid: true}
	}
	return invalid("unsupported_anchor")
}
