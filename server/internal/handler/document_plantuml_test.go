package handler

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func plantUMLTestPNG(t *testing.T) []byte {
	t.Helper()
	var out bytes.Buffer
	if err := png.Encode(&out, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func TestDocumentPlantUMLTransport(t *testing.T) {
	valid := plantUMLTestPNG(t)
	for _, tc := range []struct {
		name    string
		status  int
		body    []byte
		success bool
	}{
		{"png", 200, valid, true}, {"syntax", 400, valid, false},
		{"unavailable", 503, nil, false}, {"redirect", 302, nil, false},
		{"svg rejected", 200, []byte(`<svg onload="alert(1)"/>`), false},
		{"oversized", 200, append(valid, make([]byte, maxPlantUMLImageBytes)...), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if r.Method != "POST" || r.URL.Path != "/png" || string(body) != "Alice -> Bob" || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
					t.Error("unexpected renderer request")
				}
				w.Header().Set("Location", "/proxy?src=http://internal")
				w.WriteHeader(tc.status)
				_, _ = w.Write(tc.body)
			}))
			defer server.Close()
			got, err := renderPlantUML(context.Background(), server.URL, "Alice -> Bob")
			if (err == nil) != tc.success {
				t.Fatalf("unexpected result: %v", err)
			}
			if tc.success && !bytes.Equal(got, valid) {
				t.Fatal("image changed")
			}
		})
	}
	t.Run("cancellation", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, err := renderPlantUML(ctx, "http://127.0.0.1:1", "Alice -> Bob"); err == nil {
			t.Fatal("ignored cancellation")
		}
	})
}

func TestDocumentPlantUMLSharedRendererCapacity(t *testing.T) {
	doc := createTestDocument(t, "")
	before := readContent(t, doc.ID)
	previous := testHandler.cfg.PlantUMLURL
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	for _, status := range []int{503, 504} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			renderer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(status) }))
			defer renderer.Close()
			testHandler.cfg.PlantUMLURL = renderer.URL
			req := withURLParam(newRequest("POST", "/api/documents/"+doc.ID+"/render/plantuml", map[string]string{"source": "Alice -> Bob"}), "id", doc.ID)
			testutil.Call(t, testHandler.RenderDocumentPlantUML, req).Want(status)
			_, err := renderPlantUML(context.Background(), renderer.URL, "Alice -> Bob")
			want := errPlantUMLBusy
			if status == 504 {
				want = context.DeadlineExceeded
			}
			if !errors.Is(err, want) {
				t.Fatalf("status %d became %v", status, err)
			}
		})
	}
	after := readContent(t, doc.ID)
	if after.Body != before.Body || after.Version != before.Version {
		t.Fatal("failed render changed source")
	}
}

func TestDocumentPlantUMLAccessAndBounds(t *testing.T) {
	doc := createTestDocument(t, "")
	before := readContent(t, doc.ID)
	valid := plantUMLTestPNG(t)
	calls := 0
	renderer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls++; _, _ = w.Write(valid) }))
	defer renderer.Close()
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = renderer.URL
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	request := func(source string) *http.Request {
		return withURLParam(newRequest("POST", "/api/documents/"+doc.ID+"/render/plantuml", map[string]string{"source": source}), "id", doc.ID)
	}
	var out struct {
		PNG        string `json:"png"`
		SourceHash string `json:"source_hash"`
	}
	testutil.Call(t, testHandler.RenderDocumentPlantUML, request("Alice -> Bob")).Want(200).JSON(&out)
	if out.PNG != base64.StdEncoding.EncodeToString(valid) || out.SourceHash != documentcontent.Hash("Alice -> Bob") {
		t.Fatal("incorrect derived image")
	}
	viewer := dbfx.User(t, "Diagram reader", t.Name()+"@test.local")
	dbfx.Member(t, testWorkspaceID, viewer, "member")
	denied := request("secret")
	denied.Header.Set("X-User-ID", viewer)
	testutil.Call(t, testHandler.RenderDocumentPlantUML, denied).Want(404)
	shareDocument(t, doc.ID, "workspace", "view", nil, nil, 1, 200)
	readable := request("Alice -> Bob")
	readable.Header.Set("X-User-ID", viewer)
	testutil.Call(t, testHandler.RenderDocumentPlantUML, readable).Want(200)
	shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
	revoked := request("Alice -> Bob")
	revoked.Header.Set("X-User-ID", viewer)
	testutil.Call(t, testHandler.RenderDocumentPlantUML, revoked).Want(404)
	testutil.Call(t, testHandler.RenderDocumentPlantUML, request(strings.Repeat("x", documentcontent.MaxSourceBytes+1))).Want(413)
	testutil.Call(t, testHandler.RenderDocumentPlantUML, request(" ")).Want(422)
	plantUMLSlots <- struct{}{}
	testutil.Call(t, testHandler.RenderDocumentPlantUML, request("busy")).Want(503)
	<-plantUMLSlots
	testHandler.cfg.PlantUMLURL = ""
	testutil.Call(t, testHandler.RenderDocumentPlantUML, request("missing")).Want(503)
	if calls != 2 {
		t.Fatalf("rejected inputs reached renderer: %d", calls)
	}
	if after := readContent(t, doc.ID); after.Body != before.Body || after.Version != before.Version {
		t.Fatal("preview changed saved content")
	}
}
