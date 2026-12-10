// Package documentcontent owns the lossless document source protocol. Storage
// and authorization remain in the application layer.
package documentcontent

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/multica-ai/multica/server/internal/util"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/text"
)

const MaxSourceBytes = 2 * 1024 * 1024
const Header = "<!-- multica-document:1 -->"

type Source struct {
	Format   int
	Preamble string
	Blocks   []Block
}

// Raw includes the marker and trailing whitespace. Keeping the original bytes
// makes an untouched block lossless, including fields from a newer client.
type Block struct {
	ID       string
	Raw      string
	Content  string
	Payload  string
	Kind     string
	Data     map[string]json.RawMessage
	ReadOnly bool
	Columns  []Column
}

type Column struct {
	ID     string
	Body   string
	Source Source
}

type SourceError struct {
	BlockID string
	Message string
}

func (e *SourceError) Error() string { return fmt.Sprintf("block %s: %s", e.BlockID, e.Message) }

func Format(body string) int {
	first, _, _ := strings.Cut(strings.TrimLeft(body, " \t\r\n"), "\n")
	first = strings.TrimSpace(first)
	if !strings.HasPrefix(first, "<!-- multica-document:") || !strings.HasSuffix(first, " -->") {
		return 0
	}
	v, err := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(first, "<!-- multica-document:"), " -->"))
	if err != nil || v < 1 {
		return -1
	}
	return v
}

func Hash(body string) string {
	hash := sha256.Sum256([]byte(body))
	return hex.EncodeToString(hash[:])
}

func (s Source) Encode() string {
	var out strings.Builder
	out.WriteString(s.Preamble)
	for _, block := range s.Blocks {
		out.WriteString(block.Raw)
	}
	return out.String()
}

// ValidateReplacement prevents a client that only understands the surrounding
// document from rewriting or dropping an opaque block.
func ValidateReplacement(before, after string) error {
	previous, err := Parse(before)
	if err != nil {
		return err
	}
	next, err := Parse(after)
	if err != nil {
		return err
	}
	byID := make(map[string]Block, len(next.Blocks))
	for _, block := range next.AllBlocks() {
		byID[block.ID] = block
	}
	for _, block := range previous.AllBlocks() {
		if block.ReadOnly && byID[block.ID].Raw != block.Raw {
			return &SourceError{BlockID: block.ID, Message: "unknown block must remain unchanged"}
		}
	}
	return nil
}

// Parse uses Markdown block nodes to identify markers. A marker printed in a
// code fence, list or quote is content, never a document boundary.
func Parse(body string) (Source, error) {
	return parseSource(body, map[string]bool{})
}

func parseSource(body string, seen map[string]bool) (Source, error) {
	source := Source{Format: Format(body)}
	if len(body) > MaxSourceBytes {
		return source, &SourceError{Message: "source exceeds 2 MiB"}
	}
	if source.Format != 1 {
		source.Preamble = body
		return source, nil
	}
	raw := []byte(body)
	root := goldmark.New(goldmark.WithExtensions(extension.GFM)).Parser().Parse(text.NewReader(raw))
	mathRanges := rootBlockMathRanges(raw, root)
	mathIndex := 0
	type marker struct {
		id         string
		start, end int
	}
	var markers []marker
	for node := root.FirstChild(); node != nil; node = node.NextSibling() {
		html, ok := node.(*ast.HTMLBlock)
		if !ok {
			continue
		}
		for mathIndex < len(mathRanges) && mathRanges[mathIndex].end <= node.Pos() {
			mathIndex++
		}
		if mathIndex < len(mathRanges) && node.Pos() >= mathRanges[mathIndex].start {
			continue
		}
		literal := string(html.Lines().Value(raw))
		if html.HasClosure() {
			literal += string(html.ClosureLine.Value(raw))
		}
		literal = strings.TrimSpace(literal)
		if !strings.HasPrefix(literal, "<!-- multica:block ") {
			continue
		}
		if !strings.HasSuffix(literal, " -->") {
			return source, &SourceError{Message: "invalid block marker"}
		}
		id := strings.TrimSuffix(strings.TrimPrefix(literal, "<!-- multica:block "), " -->")
		if _, err := util.ParseUUID(id); err != nil || len(id) != 36 {
			return source, &SourceError{Message: "invalid block ID"}
		}
		key := strings.ToLower(id)
		if seen[key] {
			return source, &SourceError{BlockID: id, Message: "duplicate block ID"}
		}
		seen[key] = true
		start := node.Pos()
		// The marker is one standalone HTML comment; its newline belongs to it.
		end := start + len(literal)
		if end < len(body) && body[end] == '\r' {
			end++
		}
		if end < len(body) && body[end] == '\n' {
			end++
		}
		markers = append(markers, marker{id, start, end})
	}
	if len(markers) == 0 {
		if strings.TrimSpace(body) != Header {
			return source, &SourceError{Message: "structured source requires stable block markers"}
		}
		source.Preamble = body
		return source, nil
	}
	source.Preamble = body[:markers[0].start]
	if strings.TrimSpace(source.Preamble) != Header {
		return source, &SourceError{Message: "content before first block marker"}
	}
	for i, m := range markers {
		end := len(body)
		if i+1 < len(markers) {
			end = markers[i+1].start
		}
		block := Block{ID: m.id, Raw: body[m.start:end], Content: body[m.end:end], Kind: "markdown"}
		tree := goldmark.New(goldmark.WithExtensions(extension.GFM)).Parser().Parse(text.NewReader([]byte(block.Content)))
		// Structured blocks occupy the whole group; ordinary Markdown groups
		// can contain lists, tables and nested fenced examples.
		if fence, ok := tree.FirstChild().(*ast.FencedCodeBlock); ok && fence.NextSibling() == nil {
			content := []byte(block.Content)
			kind := string(fence.Language(content))
			if kind == "mermaid" || kind == "plantuml" {
				block.Kind = kind
			}
			if strings.HasPrefix(kind, "multica-") {
				block.Kind = kind
				if kind != "multica-sheet" && kind != "multica-diagram" && kind != "multica-columns" {
					block.ReadOnly = true
					source.Blocks = append(source.Blocks, block)
					continue
				}
				block.Payload = string(fence.Lines().Value(content))
				if err := json.Unmarshal([]byte(block.Payload), &block.Data); err != nil || block.Data == nil {
					return source, &SourceError{BlockID: m.id, Message: "structured block must contain a JSON object"}
				}
				var version int
				if err := json.Unmarshal(block.Data["schemaVersion"], &version); err != nil || version < 1 {
					return source, &SourceError{BlockID: m.id, Message: "invalid schemaVersion"}
				}
				var id string
				if err := json.Unmarshal(block.Data["id"], &id); err != nil || id != m.id {
					return source, &SourceError{BlockID: m.id, Message: "structured ID must match block marker"}
				}
				block.ReadOnly = version != 1 || (kind != "multica-sheet" && kind != "multica-diagram" && kind != "multica-columns")
			}
		}
		if block.Kind == "multica-columns" && !block.ReadOnly {
			var columns []struct {
				ID   string  `json:"id"`
				Body *string `json:"body"`
			}
			if json.Unmarshal(block.Data["columns"], &columns) != nil || len(columns) == 0 {
				return source, &SourceError{BlockID: block.ID, Message: "columns require stable IDs and child source"}
			}
			for _, column := range columns {
				key := strings.ToLower(column.ID)
				if _, err := util.ParseUUID(column.ID); err != nil || len(column.ID) != 36 || seen[key] || column.Body == nil {
					return source, &SourceError{BlockID: block.ID, Message: "invalid or duplicate column ID or source"}
				}
				seen[key] = true
				child, err := parseSource(*column.Body, seen)
				if err != nil {
					return source, err
				}
				if child.Format != 1 {
					return source, &SourceError{BlockID: column.ID, Message: "column requires structured child source"}
				}
				block.Columns = append(block.Columns, Column{ID: column.ID, Body: *column.Body, Source: child})
			}
		}
		source.Blocks = append(source.Blocks, block)
	}
	return source, nil
}

// Fence chooses a delimiter longer than any run in the payload, including
// nested Markdown stored inside a columns block.
func Fence(language, payload string) string {
	longest, run := 2, 0
	for _, r := range payload {
		if r == '`' {
			run++
			if run > longest {
				longest = run
			}
		} else {
			run = 0
		}
	}
	delimiter := strings.Repeat("`", longest+1)
	return delimiter + language + "\n" + strings.TrimSuffix(payload, "\n") + "\n" + delimiter + "\n"
}

// AllBlocks traverses known typed children; opaque payloads never define targets.
func (s Source) AllBlocks() []Block {
	var blocks []Block
	for _, block := range s.Blocks {
		blocks = append(blocks, block)
		for _, column := range block.Columns {
			blocks = append(blocks, column.Source.AllBlocks()...)
		}
	}
	return blocks
}
