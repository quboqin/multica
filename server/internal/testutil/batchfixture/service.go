// Package batchfixture binds per-source handler test responses to their actual batch frames.
package batchfixture

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"

	"github.com/multica-ai/multica/server/internal/diagramanalysis"
)

func Service(analyze http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/analyze-batch" {
			w.WriteHeader(404)
			return
		}
		header := func(key string) string { return r.Header.Get("X-Multica-" + key) }
		subset, err := hex.DecodeString(header("Subset-Hash"))
		total, _ := strconv.Atoi(header("Total-Items"))
		n, _ := strconv.Atoi(header("Assigned-Items"))
		raw, e := io.ReadAll(r.Body)
		if err != nil || e != nil || n < 1 || n > total || len(subset) != 32 {
			w.WriteHeader(400)
			return
		}
		result := map[string]any{"protocol": header("Protocol"), "contract": header("Contract"), "parser": header("Parser"), "candidateHash": header("Candidate-Hash"), "batchHash": header("Batch-Hash"), "subsetHash": header("Subset-Hash"), "totalItems": total, "assignedItems": n}
		records := []byte{}
		max := int64(-1)
		var index, processed uint32
		for range n {
			if len(raw) < 8 || int(binary.BigEndian.Uint32(raw[4:])) > len(raw)-8 {
				w.WriteHeader(400)
				return
			}
			i, length := binary.BigEndian.Uint32(raw), binary.BigEndian.Uint32(raw[4:])
			source := raw[8 : 8+length]
			digest := sha256.Sum256(source)
			req := r.Clone(r.Context())
			req.Body = io.NopCloser(bytes.NewReader(source))
			req.ContentLength = int64(length)
			rec := httptest.NewRecorder()
			analyze(rec, req)
			if rec.Code != 200 {
				w.WriteHeader(rec.Code)
				return
			}
			var graph diagramanalysis.Result
			if json.Unmarshal(rec.Body.Bytes(), &graph) != nil || graph.SourceHash != hex.EncodeToString(digest[:]) || graph.Parser != header("Parser") {
				w.WriteHeader(500)
				return
			}
			records = append(records, raw[:8]...)
			records = append(records, digest[:]...)
			raw = raw[8+length:]
			processed++
			if graph.Count != nil && *graph.Count > 1000 {
				graph.Status = "exceeded"
			}
			if graph.Status != "counted" {
				result["status"] = "rejected"
				result["firstError"] = map[string]any{"index": i, "sourceHash": graph.SourceHash, "status": graph.Status, "kind": graph.Kind, "count": graph.Count, "categories": graph.Categories}
				break
			}
			if *graph.Count > max {
				max, index = *graph.Count, i
			}
		}
		if result["status"] == nil {
			if len(raw) != 0 {
				w.WriteHeader(400)
				return
			}
			result["status"], result["maxCount"], result["maxIndex"] = "complete", max, index
		}
		const domain = "multica/document-source-batch/v1/coverage"
		buf := binary.BigEndian.AppendUint32(nil, uint32(len(domain)))
		buf = append(buf, domain...)
		buf = append(buf, subset...)
		buf = binary.BigEndian.AppendUint32(buf, processed)
		digest := sha256.Sum256(append(buf, records...))
		result["coverageHash"], result["processedItems"] = hex.EncodeToString(digest[:]), processed
		_ = json.NewEncoder(w).Encode(result)
	}
}
