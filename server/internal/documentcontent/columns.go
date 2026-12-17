package documentcontent

import (
	"bytes"
	"encoding/json"
	"strings"
)

// Only the body string token changes; unknown column/root JSON stays byte exact.
func rewriteColumnBodies(block Block, rewrite func(string) (string, error)) (string, error) {
	if len(block.Columns) == 0 {
		return block.Raw, nil
	}
	root, err := rawMembers([]byte(block.Payload))
	if err != nil {
		return "", err
	}
	array := root["columns"]
	decoder := json.NewDecoder(bytes.NewReader(array.raw))
	if _, err = decoder.Token(); err != nil {
		return "", err
	}
	type edit struct {
		start, end int
		value      []byte
	}
	var edits []edit
	for i := 0; decoder.More(); i++ {
		var entry json.RawMessage
		if err = decoder.Decode(&entry); err != nil {
			return "", err
		}
		fields, err := rawMembers(entry)
		if err != nil {
			return "", err
		}
		next, err := rewrite(block.Columns[i].Body)
		if err != nil {
			return "", err
		}
		if next == block.Columns[i].Body {
			continue
		}
		value, _ := json.Marshal(next)
		start := array.offset + int(decoder.InputOffset()) - len(entry) + fields["body"].offset
		edits = append(edits, edit{start, start + len(fields["body"].raw), value})
	}
	if len(edits) == 0 {
		return block.Raw, nil
	}
	var payload strings.Builder
	cursor := 0
	for _, e := range edits {
		payload.WriteString(block.Payload[cursor:e.start])
		payload.Write(e.value)
		cursor = e.end
	}
	payload.WriteString(block.Payload[cursor:])
	return "<!-- multica:block " + block.ID + " -->\n" + Fence("multica-columns", payload.String()) + "\n", nil
}
