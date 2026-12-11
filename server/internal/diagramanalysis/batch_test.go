package diagramanalysis

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/documentcontent"
)

func batchFixture(t *testing.T) (batchPlan, []byte, []documentcontent.SourceDiagram) {
	t.Helper()
	body := []byte("candidate\r\n中文😀")
	diagrams := []documentcontent.SourceDiagram{{Index: 1, Language: "mermaid", Body: "\ufeffflowchart LR\r\nA-->B", BlockID: "first"}, {Index: 2, Language: "plantuml", Body: "@startuml\nA -> B\n@enduml", BlockID: "second"}, {Index: 3, Language: "mermaid", Body: "\ufeffflowchart LR\r\nA-->B", BlockID: "third"}, {Index: 4, Language: "mermaid", Body: "", BlockID: "empty"}}
	p, err := prepareBatch(body, diagrams)
	if err != nil {
		t.Fatal(err)
	}
	return p, body, diagrams
}
func completeBatch(p batchPlan, part batchPart) batchResponse {
	count := int64(3)
	index := int(part.items[0].index)
	return batchResponse{Protocol: BatchProtocol, Contract: Contract, Parser: part.parser, CandidateHash: hex.EncodeToString(p.candidateHash[:]), BatchHash: hex.EncodeToString(p.batchHash[:]), SubsetHash: hex.EncodeToString(part.subsetHash[:]), TotalItems: int(p.total), AssignedItems: len(part.items), ProcessedItems: len(part.items), CoverageHash: part.coverage(len(part.items)), Status: "complete", MaxCount: &count, MaxIndex: &index}
}
func rejectedBatch(p batchPlan, part batchPart, k int, status string) batchResponse {
	r := completeBatch(p, part)
	r.Status = "rejected"
	r.ProcessedItems = k
	r.CoverageHash = part.coverage(k)
	r.MaxCount = nil
	r.MaxIndex = nil
	item := part.items[k-1]
	r.FirstError = &batchError{Index: int(item.index), SourceHash: hex.EncodeToString(item.digest[:]), Status: status}
	if status == "exceeded" {
		kind := "flowchart-v2"
		if part.language == "plantuml" {
			kind = "sequence"
		}
		count := int64(1001)
		categories := map[string]int64{}
		for _, key := range []string{"nodes", "edges", "containers", "notes", "activations", "destructions", "branches", "events", "dataItems", "series"} {
			categories[key] = 0
		}
		categories["nodes"] = 1001
		r.FirstError.Kind = &kind
		r.FirstError.Count = &count
		r.FirstError.Categories = categories
	}
	return r
}
func responseBytes(t *testing.T, r any) []byte {
	t.Helper()
	b, e := json.Marshal(r)
	if e != nil {
		t.Fatal(e)
	}
	return b
}

func TestBatchFramesAndBindings(t *testing.T) {
	p, body, diagrams := batchFixture(t)
	for _, part := range p.parts {
		frames := part.frames
		for _, item := range part.items {
			index, n := binary.BigEndian.Uint32(frames), binary.BigEndian.Uint32(frames[4:])
			frames = frames[8:]
			if index != item.index || n != item.length || string(frames[:n]) != diagrams[index-1].Body {
				t.Fatal("frame changed source bytes/order")
			}
			frames = frames[n:]
		}
		if len(frames) != 0 {
			t.Fatal("trailing frame")
		}
	}
	if len(p.parts[0].items) != 3 || p.parts[0].items[0].digest != p.parts[0].items[1].digest || p.parts[0].items[2].length != 0 {
		t.Fatal("duplicates or empty source removed")
	}
	changed, err := prepareBatch(append(body, 'x'), diagrams)
	if err != nil || changed.batchHash == p.batchHash || changed.parts[0].subsetHash == p.parts[0].subsetHash {
		t.Fatal("candidate not bound")
	}
	diagrams[2].Body += " "
	changed, err = prepareBatch(body, diagrams)
	if err != nil || changed.batchHash == p.batchHash || changed.parts[0].coverage(2) == p.parts[0].coverage(2) {
		t.Fatal("exact source not bound")
	}
	diagrams[0].Index = 3
	if _, err = prepareBatch(body, diagrams); !errors.Is(err, ErrProtocol) {
		t.Fatal(err)
	}
}
func TestBatchInputLimits(t *testing.T) {
	for _, size := range []int{batchInputLimit - 8, batchInputLimit - 7} {
		_, err := prepareBatch([]byte("x"), []documentcontent.SourceDiagram{{Index: 1, Language: "mermaid", Body: strings.Repeat("x", size)}})
		if (err == nil) != (size == batchInputLimit-8) {
			t.Fatal(size, err)
		}
	}
	_, err := prepareBatch([]byte("x"), []documentcontent.SourceDiagram{{Index: 1, Language: "mermaid", Body: strings.Repeat("x", batchInputLimit/2-8)}, {Index: 2, Language: "plantuml", Body: strings.Repeat("x", batchInputLimit/2-7)}})
	if !errors.Is(err, ErrProtocol) {
		t.Fatal("aggregate budget", err)
	}
	for _, body := range [][]byte{bytes.Repeat([]byte{'x'}, batchInputLimit+1), {0xff}} {
		if _, err := prepareBatch(body, nil); !errors.Is(err, ErrSource) {
			t.Fatal(err)
		}
	}
	if _, err := prepareBatch(nil, []documentcontent.SourceDiagram{{Index: 1, Language: "mermaid", Body: string([]byte{0xff})}}); !errors.Is(err, ErrProtocol) {
		t.Fatal(err)
	}
}
func TestBatchResponseForgery(t *testing.T) {
	p, _, _ := batchFixture(t)
	part := p.parts[0]
	for _, r := range []batchResponse{completeBatch(p, part), rejectedBatch(p, part, 1, "invalid"), rejectedBatch(p, part, 2, "unsupported"), rejectedBatch(p, part, 3, "exceeded")} {
		if _, err := validateBatchResponse(responseBytes(t, r), p, part); err != nil {
			t.Fatal(err)
		}
	}
	base := responseBytes(t, completeBatch(p, part))
	mutations := map[string]func(map[string]any){
		"protocol": func(m map[string]any) { m["protocol"] = "old" }, "parser": func(m map[string]any) { m["parser"] = PlantUMLParser }, "contract": func(m map[string]any) { m["contract"] = "old" },
		"candidate": func(m map[string]any) { m["candidateHash"] = strings.Repeat("0", 64) }, "batch": func(m map[string]any) { m["batchHash"] = strings.Repeat("0", 64) }, "subset": func(m map[string]any) { m["subsetHash"] = strings.Repeat("0", 64) }, "coverage": func(m map[string]any) { m["coverageHash"] = part.coverage(1) },
		"assigned": func(m map[string]any) { m["assignedItems"] = 2 }, "total": func(m map[string]any) { m["totalItems"] = 3 }, "missing": func(m map[string]any) { delete(m, "processedItems") }, "null": func(m map[string]any) { m["maxCount"] = nil }, "fraction": func(m map[string]any) { m["maxIndex"] = 1.5 }, "overflow": func(m map[string]any) { m["maxCount"] = 1e30 }, "tooBig": func(m map[string]any) { m["maxCount"] = 1001 }, "wrongIndex": func(m map[string]any) { m["maxIndex"] = 2 }, "extra": func(m map[string]any) { m["debug"] = "x" }, "partialComplete": func(m map[string]any) { m["processedItems"] = 1; m["coverageHash"] = part.coverage(1) }, "nullError": func(m map[string]any) { m["firstError"] = nil },
	}
	for name, mutate := range mutations {
		t.Run(name, func(t *testing.T) {
			m := map[string]any{}
			_ = json.Unmarshal(base, &m)
			mutate(m)
			if _, err := validateBatchResponse(responseBytes(t, m), p, part); !errors.Is(err, ErrProtocol) {
				t.Fatal(err)
			}
		})
	}
	for name, body := range map[string][]byte{"duplicate": append([]byte(`{"status":"complete",`), base[1:]...), "trailing": append(append([]byte{}, base...), []byte("{}")...), "truncated": base[:len(base)-1], "oversize": append(base, bytes.Repeat([]byte{' '}, 4097-len(base))...), "utf8": append(base, 0xff)} {
		t.Run(name, func(t *testing.T) {
			if _, err := validateBatchResponse(body, p, part); !errors.Is(err, ErrProtocol) {
				t.Fatal(err)
			}
		})
	}
	for _, status := range []string{"invalid", "unsupported", "exceeded"} {
		t.Run(status, func(t *testing.T) {
			r := rejectedBatch(p, part, 2, status)
			r.FirstError.Index = 1 // same source hash, different occurrence
			if _, err := validateBatchResponse(responseBytes(t, r), p, part); !errors.Is(err, ErrProtocol) {
				t.Fatal(err)
			}
			r = rejectedBatch(p, part, 2, status)
			r.ProcessedItems = 3
			r.CoverageHash = part.coverage(3)
			if _, err := validateBatchResponse(responseBytes(t, r), p, part); !errors.Is(err, ErrProtocol) {
				t.Fatal(err)
			}
		})
	}
	t.Run("nullCategory", func(t *testing.T) {
		r := rejectedBatch(p, part, 2, "exceeded")
		body := bytes.Replace(responseBytes(t, r), []byte(`"edges":0`), []byte(`"edges":null`), 1)
		if _, err := validateBatchResponse(body, p, part); !errors.Is(err, ErrProtocol) {
			t.Fatal("null category accepted as zero", err)
		}
	})
	t.Run("duplicateCategory", func(t *testing.T) {
		r := rejectedBatch(p, part, 2, "exceeded")
		body := bytes.Replace(responseBytes(t, r), []byte(`"edges":0`), []byte(`"edges":0,"edges":0`), 1)
		if _, err := validateBatchResponse(body, p, part); !errors.Is(err, ErrProtocol) {
			t.Fatal(err)
		}
	})
	r := rejectedBatch(p, part, 2, "exceeded")
	r.FirstError.Categories["nodes"] = 1000
	if _, err := validateBatchResponse(responseBytes(t, r), p, part); !errors.Is(err, ErrProtocol) {
		t.Fatal(err)
	}
	r = rejectedBatch(p, p.parts[1], 1, "exceeded")
	unknown := "invented"
	r.FirstError.Kind = &unknown
	if _, err := validateBatchResponse(responseBytes(t, r), p, p.parts[1]); !errors.Is(err, ErrProtocol) {
		t.Fatal(err)
	}
	r = rejectedBatch(p, part, 1, "invalid")
	zero := int64(0)
	r.FirstError.Count = &zero
	if _, err := validateBatchResponse(responseBytes(t, r), p, part); !errors.Is(err, ErrProtocol) {
		t.Fatal(err)
	}
}

func TestBatchHTTPGlobalOrderAndFailure(t *testing.T) {
	p, body, diagrams := batchFixture(t)
	for _, mode := range []string{"complete", "earliest", "capacity", "runtime", "cancel", "redirect", "bad-wire"} {
		t.Run(mode, func(t *testing.T) {
			var calls atomic.Int32
			var active atomic.Int32
			entered := make(chan struct{}, 2)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				active.Add(1)
				defer active.Add(-1)
				part := p.parts[0]
				if r.Header.Get("X-Multica-Parser") == PlantUMLParser {
					part = p.parts[1]
				}
				input, _ := io.ReadAll(r.Body)
				if r.URL.Path != "/analyze-batch" || !bytes.Equal(input, part.frames) || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
					t.Error("invalid transport")
				}
				headerBytes := 0
				for key, values := range r.Header {
					if strings.HasPrefix(key, "X-Multica-") {
						for _, v := range values {
							headerBytes += len(key) + len(v) + 4
						}
					}
				}
				if headerBytes > 2048 {
					t.Error("header budget")
				}
				if mode == "cancel" {
					entered <- struct{}{}
					<-r.Context().Done()
					return
				}
				if mode == "redirect" {
					w.Header().Set("Location", "/analyze")
					w.WriteHeader(302)
					return
				}
				if mode == "bad-wire" {
					_, _ = w.Write(bytes.Repeat([]byte{'x'}, 4097))
					return
				}
				if mode == "runtime" && part.language == "plantuml" {
					w.WriteHeader(504)
					return
				}
				result := completeBatch(p, part)
				if mode == "earliest" || mode == "runtime" || mode == "capacity" {
					k := 1
					if part.language == "mermaid" {
						k = 2
						time.Sleep(20 * time.Millisecond)
					}
					result = rejectedBatch(p, part, k, "invalid")
					if mode == "capacity" {
						result = rejectedBatch(p, part, k, "exceeded")
					}
				}
				_ = json.NewEncoder(w).Encode(result)
			}))
			defer server.Close()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if mode == "cancel" {
				go func() { <-entered; <-entered; cancel() }()
			}
			err := ValidateCandidateSources(ctx, server.URL, server.URL, body, diagrams)
			switch mode {
			case "complete":
				if err != nil {
					t.Fatal(err)
				}
			case "earliest":
				var e *documentcontent.SourceError
				if !errors.As(err, &e) || !strings.Contains(e.BlockID, "second") {
					t.Fatal(err)
				}
			case "capacity":
				var e *documentcontent.DiagramCapacityError
				if !errors.As(err, &e) || e.Count != 1001 || !strings.Contains(e.BlockID, "second") {
					t.Fatal(err)
				}
			case "runtime":
				if !errors.Is(err, ErrTimeout) {
					t.Fatal(err)
				}
			case "cancel":
				if !errors.Is(err, context.Canceled) {
					t.Fatal(err)
				}
			default:
				if err == nil {
					t.Fatal("accepted failure")
				}
			}
			if calls.Load() > 2 {
				t.Fatal("retried or followed redirect")
			}
			// Closing the test servers joins their canceled handlers as well.
			server.Close()
			if active.Load() != 0 {
				t.Fatal("handler left active")
			}
		})
	}
	if err := ValidateCandidateSources(context.Background(), "", "", nil, nil); err != nil {
		t.Fatal(err)
	}
}

func TestBatchGolden(t *testing.T) {
	p, body, diagrams := batchFixture(t)
	type subset struct {
		Language string        `json:"language"`
		Frames   string        `json:"framesHex"`
		Response batchResponse `json:"response"`
	}
	expected := struct {
		Candidate string                          `json:"candidate"`
		Diagrams  []documentcontent.SourceDiagram `json:"diagrams"`
		Parts     []subset                        `json:"parts"`
	}{Candidate: string(body), Diagrams: diagrams}
	for _, part := range p.parts {
		expected.Parts = append(expected.Parts, subset{part.language, hex.EncodeToString(part.frames), completeBatch(p, part)})
	}
	data, err := os.ReadFile("testdata/batch-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	actual := responseBytes(t, expected)
	var golden any
	if json.Unmarshal(data, &golden) != nil {
		t.Fatal("invalid golden")
	}
	if !bytes.Equal(actual, responseBytes(t, golden)) { // Compare decoded objects, not object serialization order.
		var a any
		_ = json.Unmarshal(actual, &a)
		if !bytes.Equal(responseBytes(t, a), responseBytes(t, golden)) {
			t.Fatal("cross-language golden changed")
		}
	}
}
