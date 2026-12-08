package documentcontent

import (
	"bytes"
	"encoding/json"
	"fmt"
	"html"
	"regexp"
	"sort"
	"strings"

	"github.com/multica-ai/multica/server/internal/util"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/text"
	nethtml "golang.org/x/net/html"
)

type resourceSpan struct {
	start, end int
	id         string
	json       bool
	autolink   bool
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
		} else if span.autolink {
			label := strings.TrimSuffix(strings.TrimPrefix(body[span.start:span.end], "<"), ">")
			out.WriteString("[" + label + "](" + util.AttachmentDownloadPath(id) + ")")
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
	spans := []resourceSpan{}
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
		case *ast.AutoLink:
			if id, ok := util.AttachmentIDFromDownloadURL(string(node.URL(data))); ok {
				label := node.Label(data)
				if len(label) > 0 {
					destinations[&label[0]] = resourceSpan{end: len(label), id: id, autolink: true}
				}
			}
		case *ast.RawHTML:
			if node.Segments.Len() > 0 {
				start, end := node.Segments.At(0).Start, node.Segments.At(node.Segments.Len()-1).Stop
				spans = append(spans, htmlResourceSpans(data[start:end], start)...)
			}
		case *ast.HTMLBlock:
			if node.Lines().Len() > 0 {
				start, end := node.Lines().At(0).Start, node.Lines().At(node.Lines().Len()-1).Stop
				if node.HasClosure() {
					end = node.ClosureLine.Stop
				}
				spans = append(spans, htmlResourceSpans(data[start:end], start)...)
			}
		}
		if id, ok := util.AttachmentIDFromDownloadURL(string(destination)); ok {
			destinations[&destination[0]] = resourceSpan{end: len(destination), id: id}
		}
		return ast.WalkContinue, nil
	})
	// Goldmark destinations retain source slices, including reference definitions.
	// Match their byte addresses so equal URLs in prose/code remain untouched.
	for i := range data {
		if span, ok := destinations[&data[i]]; ok {
			span.start = i
			span.end += i
			if span.autolink && i > 0 && data[i-1] == '<' && span.end < len(data) && data[span.end] == '>' {
				span.start--
				span.end++
			}
			spans = append(spans, span)
			delete(destinations, &data[i])
		}
	}
	if len(destinations) != 0 {
		return nil, fmt.Errorf("attachment destination cannot be located in source")
	}
	return spans, nil
}

// Only tokenize HTML regions identified by the Markdown parser. Attribute
// spans preserve all surrounding bytes, including unknown attributes and code.
var resourceHTMLAttribute = regexp.MustCompile("(?s)([^\\s\"'<>/=]+)(?:\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'=<>`]+)))?")

func htmlResourceSpans(data []byte, offset int) []resourceSpan {
	z := nethtml.NewTokenizer(bytes.NewReader(data))
	spans := []resourceSpan{}
	cursor := 0
	for {
		kind := z.Next()
		raw := z.Raw()
		start := cursor
		cursor += len(raw)
		if kind == nethtml.ErrorToken {
			break
		}
		if kind != nethtml.StartTagToken && kind != nethtml.SelfClosingTagToken {
			continue
		}
		name, _ := z.TagName()
		attribute := ""
		switch strings.ToLower(string(name)) {
		case "a":
			attribute = "href"
		case "img":
			attribute = "src"
		case "div":
			for {
				key, value, more := z.TagAttr()
				if strings.EqualFold(string(key), "data-type") {
					if string(value) == "fileCard" {
						attribute = "data-href"
					}
					break
				}
				if !more {
					break
				}
			}
		}
		if attribute == "" {
			continue
		}
		for _, match := range resourceHTMLAttribute.FindAllSubmatchIndex(raw, -1) {
			if !strings.EqualFold(string(raw[match[2]:match[3]]), attribute) {
				continue
			}
			for group := 4; group <= 8; group += 2 {
				if match[group] < 0 {
					continue
				}
				valueStart, valueEnd := match[group], match[group+1]
				if id, ok := util.AttachmentIDFromDownloadURL(html.UnescapeString(string(raw[valueStart:valueEnd]))); ok {
					spans = append(spans, resourceSpan{start: offset + start + valueStart, end: offset + start + valueEnd, id: id})
				}
				break
			}
			// Browsers use the first occurrence of a duplicate attribute.
			break
		}
	}
	return spans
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
		result = append(result, resourceSpan{start: start, end: start + len(value.raw), id: util.UUIDToString(uuid), json: true})
	}
	return result, nil
}
