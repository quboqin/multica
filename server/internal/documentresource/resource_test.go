package documentresource

import (
	"context"
	"errors"
	"fmt"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"strings"
	"testing"
)

func TestImageMIMEHandlesLongSVGPrologWithoutGuessingRasterType(t *testing.T) {
	for _, tc := range []struct {
		mime, body string
		valid      bool
	}{
		{"image/svg+xml", "<?xml version=\"1.0\"?><!--" + strings.Repeat("comment ", 2000) + "--><svg xmlns=\"http://www.w3.org/2000/svg\"></svg>", true},
		{"image/svg+xml", "<html><svg/></html>", false},
		{"image/svg+xml", "<svg xmlns=\"https://wrong.example\"/>", false},
		{"image/png", "<svg/>", false},
		{"image/png", "\x89PNG\r\n\x1a\n", true},
	} {
		if got := documentImageBytesMatch(strings.NewReader(tc.body), tc.mime); got != tc.valid {
			t.Errorf("%s validity=%v, want %v", tc.mime, got, tc.valid)
		}
	}
}

func TestHistoricalDiagramCapacityDoesNotBlockResourceBackfill(t *testing.T) {
	const id = "019abcde-1111-7111-8111-111111111111"
	nodes := make([]string, 1001)
	for i := range nodes {
		nodes[i] = fmt.Sprintf(`{"id":"n%d","type":"rectangle","label":"node","position":{"x":0,"y":0},"width":100,"height":60}`, i)
	}
	body := documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n" + documentcontent.Fence("multica-diagram", `{"schemaVersion":1,"id":"`+id+`","kind":"flowchart","nodes":[`+strings.Join(nodes, ",")+`],"edges":[]}`)
	version := db.DocumentVersion{Body: body}
	if _, err := CaptureDocumentVersionResources(context.Background(), nil, nil, version, true); err != nil {
		t.Fatalf("historical read: %v", err)
	}
	_, err := CaptureDocumentVersionResources(context.Background(), nil, nil, version, false)
	var capacity *documentcontent.DiagramCapacityError
	if !errors.As(err, &capacity) {
		t.Fatalf("new write must reject capacity: %v", err)
	}
	version.Body = strings.Replace(body, `"width":100`, `"width":-1`, 1)
	if _, err := CaptureDocumentVersionResources(context.Background(), nil, nil, version, true); err == nil {
		t.Fatal("history bypassed structure validation")
	}
}
