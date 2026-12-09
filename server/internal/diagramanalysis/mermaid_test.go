package diagramanalysis

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
)

func TestSourceDiagramProtocol(t *testing.T) {
	for _, analyzer := range []struct {
		name, parser, kind string
		analyze            func(context.Context, string, []byte) (Result, error)
	}{
		{"Mermaid", MermaidParser, "flowchart-v2", AnalyzeMermaid},
		{"PlantUML", PlantUMLParser, "sequence", AnalyzePlantUML},
	} {
		t.Run(analyzer.name, func(t *testing.T) { testSourceDiagramProtocol(t, analyzer.parser, analyzer.kind, analyzer.analyze) })
	}
}

func testSourceDiagramProtocol(t *testing.T, parser, kind string, analyze func(context.Context, string, []byte) (Result, error)) {
	source := []byte("flowchart LR\nA-->B")
	hash := sha256.Sum256(source)
	for _, tc := range []struct {
		name   string
		mutate func(*Result)
		bad    bool
	}{
		{"valid", func(*Result) {}, false},
		{"unknown contract", func(r *Result) { r.Contract = "next" }, true},
		{"unknown parser", func(r *Result) { r.Parser = "mermaid@next" }, true},
		{"different bytes", func(r *Result) { r.SourceHash = "other" }, true},
		{"missing count", func(r *Result) { r.Count = nil }, true},
		{"wrong total", func(r *Result) { *r.Count = 4 }, true},
		{"negative category", func(r *Result) { r.Categories["notes"] = -1 }, true},
		{"missing category", func(r *Result) { delete(r.Categories, "notes") }, true},
		{"unknown status", func(r *Result) { r.Status = "valid" }, true},
		{"unknown is not zero", func(r *Result) { r.Status = "unsupported" }, true},
		{"invalid", func(r *Result) { r.Status = "invalid"; r.Count = nil; r.Categories = nil }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			count := int64(3)
			result := Result{Contract: Contract, Parser: parser, SourceHash: hex.EncodeToString(hash[:]), Kind: &kind, Status: "counted", Count: &count, Categories: map[string]int64{"nodes": 2, "edges": 1, "containers": 0, "notes": 0, "activations": 0, "destructions": 0, "branches": 0, "events": 0, "dataItems": 0, "series": 0}}
			tc.mutate(&result)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if string(body) != string(source) || r.URL.Path != "/analyze" || r.Header.Get("Authorization") != "" {
					t.Error("source/request changed")
				}
				_ = json.NewEncoder(w).Encode(result)
			}))
			defer server.Close()
			_, err := analyze(context.Background(), server.URL, source)
			if tc.bad && !errors.Is(err, ErrProtocol) || !tc.bad && err != nil {
				t.Fatalf("unexpected error %v", err)
			}
		})
	}
}

func TestPrivateMermaid(t *testing.T) {
	endpoint := os.Getenv("MULTICA_MERMAID_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private parser")
	}
	result, err := AnalyzeMermaid(context.Background(), endpoint, []byte("flowchart LR\nA-->B"))
	if err != nil || result.Count == nil || *result.Count != 3 {
		t.Fatalf("analysis: %+v, %v", result, err)
	}
	result, err = AnalyzeMermaid(context.Background(), endpoint, []byte("\uFEFFflowchart LR\r\nA[中文]-->B"))
	if err != nil || result.Count == nil || *result.Count != 3 {
		t.Fatalf("exact UTF8 source: %+v, %v", result, err)
	}
	result, err = AnalyzeMermaid(context.Background(), endpoint, []byte("flowchart LR\nA[invalid"))
	if err != nil || result.Status != "invalid" || result.Count != nil {
		t.Fatalf("invalid: %+v, %v", result, err)
	}
}

func TestMermaidTransport(t *testing.T) {
	for _, status := range []int{302, 413, 422, 503, 504} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Location", "http://invalid.example")
			w.WriteHeader(status)
		}))
		_, err := AnalyzeMermaid(context.Background(), server.URL, []byte("source"))
		server.Close()
		want := ErrUnavailable
		if status == 504 {
			want = ErrTimeout
		}
		if !errors.Is(err, want) {
			t.Fatalf("status %d: %v", status, err)
		}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(make([]byte, 8193)) }))
	defer server.Close()
	if _, err := AnalyzeMermaid(context.Background(), server.URL, []byte("source")); !errors.Is(err, ErrProtocol) {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := AnalyzeMermaid(ctx, server.URL, []byte("source")); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
