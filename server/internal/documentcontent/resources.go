package documentcontent

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sort"

	"github.com/multica-ai/multica/server/internal/util"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/text"
)

type resourceSpan struct {
	start, end int
	id         string
	json       bool
}

// DocumentResourceIDs inventories authored references, not URLs in code examples
// or opaque fields. The same spans drive copying so inventory and rewriting agree.
func DocumentResourceIDs(body string) ([]string, error) {
	spans, err := documentResourceSpans(body)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	ids := []string{}
	for _, span := range spans {
		if !seen[span.id] {
			seen[span.id] = true
			ids = append(ids, span.id)
		}
	}
	source, err := Parse(body)
	if err != nil {
		return nil, err
	}
	for _, block := range source.Blocks {
		for _, column := range block.Columns {
			children, err := DocumentResourceIDs(column.Body)
			if err != nil {
				return nil, err
			}
			for _, id := range children {
				if !seen[id] {
					seen[id] = true
					ids = append(ids, id)
				}
			}
		}
	}
	sort.Strings(ids)
	return ids, nil
}

func RewriteDocumentResources(body string, replacements map[string]string) (string, error) {
	source, err := Parse(body)
	if err != nil {
		return "", err
	}
	for index, block := range source.Blocks {
		rewritten, err := rewriteColumnBodies(block, func(child string) (string, error) { return RewriteDocumentResources(child, replacements) })
		if err != nil {
			return "", err
		}
		source.Blocks[index].Raw = rewritten
	}
	body = source.Encode()
	spans, err := documentResourceSpans(body)
	if err != nil {
		return "", err
	}
	sort.Slice(spans, func(i, j int) bool { return spans[i].start < spans[j].start })
	var out bytes.Buffer
	cursor := 0
	for _, span := range spans {
		if span.start < cursor {
			continue
		}
		id, ok := replacements[span.id]
		if !ok {
			return "", fmt.Errorf("missing copied resource")
		}
		out.WriteString(body[cursor:span.start])
		if span.json {
			encoded, _ := json.Marshal(id)
			out.Write(encoded)
		} else {
			out.WriteString(util.AttachmentDownloadPath(id))
		}
		cursor = span.end
	}
	out.WriteString(body[cursor:])
	return out.String(), nil
}

func documentResourceSpans(body string) ([]resourceSpan, error) {
	source, err := Parse(body)
	if err != nil {
		return nil, err
	}
	if source.Format == 0 {
		return markdownResourceSpans(body)
	}
	if source.Format != 1 {
		return nil, fmt.Errorf("unsupported source format")
	}
	spans := []resourceSpan{}
	offset := len(source.Preamble)
	for _, block := range source.Blocks {
		contentOffset := offset + len(block.Raw) - len(block.Content)
		var found []resourceSpan
		if block.Kind == "markdown" {
			found, err = markdownResourceSpans(block.Content)
		}
		if block.Kind == "multica-diagram" && !block.ReadOnly {
			var kind string
			_ = json.Unmarshal(block.Data["kind"], &kind)
			if kind == "excalidraw" {
				data := []byte(block.Content)
				tree := goldmark.New().Parser().Parse(text.NewReader(data))
				fence := tree.FirstChild().(*ast.FencedCodeBlock)
				payload := fence.Lines().Value(data)
				payloadOffset := bytes.Index(data, payload)
				if payloadOffset < 0 {
					return nil, fmt.Errorf("scene payload has no source position")
				}
				found, err = sceneResourceSpans(payload)
				for i := range found {
					found[i].start += payloadOffset
					found[i].end += payloadOffset
				}
			}
		}
		if err != nil {
			return nil, err
		}
		for _, span := range found {
			span.start += contentOffset
			span.end += contentOffset
			spans = append(spans, span)
		}
		offset += len(block.Raw)
	}
	return spans, nil
}

func markdownResourceSpans(body string) ([]resourceSpan, error) {
	data := []byte(body)
	tree := goldmark.New(goldmark.WithExtensions(extension.GFM)).Parser().Parse(text.NewReader(data))
	destinations := map[*byte]resourceSpan{}
	_ = ast.Walk(tree, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		var destination []byte
		switch node := node.(type) {
		case *ast.Link:
			destination = node.Destination
		case *ast.Image:
			destination = node.Destination
		}
		if id, ok := util.AttachmentIDFromDownloadURL(string(destination)); ok {
			destinations[&destination[0]] = resourceSpan{end: len(destination), id: id}
		}
		return ast.WalkContinue, nil
	})
	spans := []resourceSpan{}
	// Goldmark destinations retain source slices, including reference definitions.
	// Match their byte addresses so equal URLs in prose/code remain untouched.
	for i := range data {
		if span, ok := destinations[&data[i]]; ok {
			span.start = i
			span.end += i
			spans = append(spans, span)
			delete(destinations, &data[i])
		}
	}
	if len(destinations) != 0 {
		return nil, fmt.Errorf("attachment destination cannot be located in source")
	}
	return spans, nil
}

type jsonMember struct {
	raw    json.RawMessage
	offset int
}

func rawMembers(raw []byte) (map[string]jsonMember, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	token, err := decoder.Token()
	if err != nil || token != json.Delim('{') {
		return nil, fmt.Errorf("expected JSON object")
	}
	result := map[string]jsonMember{}
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			return nil, err
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return nil, err
		}
		result[key.(string)] = jsonMember{value, int(decoder.InputOffset()) - len(value)}
	}
	return result, nil
}

func sceneResourceSpans(raw []byte) ([]resourceSpan, error) {
	root, err := rawMembers(raw)
	if err != nil {
		return nil, err
	}
	files, ok := root["files"]
	if !ok {
		return nil, nil
	}
	entries, err := rawMembers(files.raw)
	if err != nil {
		return nil, err
	}
	result := []resourceSpan{}
	for _, entry := range entries {
		fields, err := rawMembers(entry.raw)
		if err != nil {
			return nil, err
		}
		value, ok := fields["attachmentId"]
		if !ok {
			continue
		}
		var id string
		if err := json.Unmarshal(value.raw, &id); err != nil {
			return nil, err
		}
		uuid, err := util.ParseUUID(id)
		if err != nil {
			return nil, err
		}
		start := files.offset + entry.offset + value.offset
		result = append(result, resourceSpan{start, start + len(value.raw), util.UUIDToString(uuid), true})
	}
	return result, nil
}
