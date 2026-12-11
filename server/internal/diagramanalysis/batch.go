package diagramanalysis

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"hash"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/internal/documentcontent"
)

const BatchProtocol = "document-source-batch-v1"
const batchInputLimit = 2097152
const batchOutputLimit = 4096
const batchDomain = "multica/document-source-batch/v1/"

type batchItem struct {
	index    uint32
	length   uint32
	digest   [32]byte
	location string
}
type batchPart struct {
	language   string
	parser     string
	tag        byte
	frames     []byte
	items      []batchItem
	subsetHash [32]byte
}
type batchPlan struct {
	candidateHash [32]byte
	batchHash     [32]byte
	total         uint32
	parts         []batchPart
}

func hashU32(h hash.Hash, n uint32) {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], n)
	_, _ = h.Write(b[:])
}
func hashString(h hash.Hash, s string) {
	hashU32(h, uint32(len(s)))
	_, _ = h.Write([]byte(s))
}
func hashItem(h hash.Hash, item batchItem) {
	hashU32(h, item.index)
	hashU32(h, item.length)
	_, _ = h.Write(item.digest[:])
}
func hashSum(h hash.Hash) (result [32]byte) { copy(result[:], h.Sum(nil)); return }

func prepareBatch(candidate []byte, diagrams []documentcontent.SourceDiagram) (batchPlan, error) {
	if len(candidate) > batchInputLimit || !utf8.Valid(candidate) || len(diagrams) > batchInputLimit/8 {
		return batchPlan{}, ErrSource
	}
	plan := batchPlan{candidateHash: sha256.Sum256(candidate), total: uint32(len(diagrams))}
	plan.parts = []batchPart{{language: "mermaid", parser: MermaidParser, tag: 1}, {language: "plantuml", parser: PlantUMLParser, tag: 2}}
	h := sha256.New()
	hashString(h, batchDomain+"batch")
	hashString(h, BatchProtocol)
	hashString(h, Contract)
	hashString(h, MermaidParser)
	hashString(h, PlantUMLParser)
	_, _ = h.Write(plan.candidateHash[:])
	hashU32(h, plan.total)
	size := 0
	for i, d := range diagrams {
		if d.Index != i+1 || !utf8.ValidString(d.Body) {
			return batchPlan{}, ErrProtocol
		}
		var p *batchPart
		switch d.Language {
		case "mermaid":
			p = &plan.parts[0]
		case "plantuml":
			p = &plan.parts[1]
		default:
			return batchPlan{}, ErrSource
		}
		if len(d.Body) > batchInputLimit-8 || size > batchInputLimit-8-len(d.Body) {
			return batchPlan{}, ErrProtocol
		}
		size += 8 + len(d.Body)
		item := batchItem{index: uint32(d.Index), length: uint32(len(d.Body)), digest: sha256.Sum256([]byte(d.Body)), location: d.Location()}
		hashU32(h, item.index)
		_, _ = h.Write([]byte{p.tag})
		hashU32(h, item.length)
		_, _ = h.Write(item.digest[:])
		p.items = append(p.items, item)
		p.frames = binary.BigEndian.AppendUint32(p.frames, item.index)
		p.frames = binary.BigEndian.AppendUint32(p.frames, item.length)
		p.frames = append(p.frames, []byte(d.Body)...)
	}
	plan.batchHash = hashSum(h)
	active := plan.parts[:0]
	for _, p := range plan.parts {
		if len(p.items) == 0 {
			continue
		}
		h := sha256.New()
		hashString(h, batchDomain+"subset")
		_, _ = h.Write(plan.batchHash[:])
		_, _ = h.Write([]byte{p.tag})
		hashU32(h, uint32(len(p.items)))
		for _, item := range p.items {
			hashItem(h, item)
		}
		p.subsetHash = hashSum(h)
		active = append(active, p)
	}
	plan.parts = active
	return plan, nil
}

func (p batchPart) coverage(k int) string {
	h := sha256.New()
	hashString(h, batchDomain+"coverage")
	_, _ = h.Write(p.subsetHash[:])
	hashU32(h, uint32(k))
	for _, item := range p.items[:k] {
		hashItem(h, item)
	}
	return hex.EncodeToString(h.Sum(nil))
}

type batchError struct {
	Index      int              `json:"index"`
	SourceHash string           `json:"sourceHash"`
	Kind       *string          `json:"kind"`
	Status     string           `json:"status"`
	Count      *int64           `json:"count"`
	Categories map[string]int64 `json:"categories"`
}
type batchResponse struct {
	Protocol       string      `json:"protocol"`
	Contract       string      `json:"contract"`
	Parser         string      `json:"parser"`
	CandidateHash  string      `json:"candidateHash"`
	BatchHash      string      `json:"batchHash"`
	SubsetHash     string      `json:"subsetHash"`
	TotalItems     int         `json:"totalItems"`
	AssignedItems  int         `json:"assignedItems"`
	ProcessedItems int         `json:"processedItems"`
	CoverageHash   string      `json:"coverageHash"`
	Status         string      `json:"status"`
	MaxCount       *int64      `json:"maxCount,omitempty"`
	MaxIndex       *int        `json:"maxIndex,omitempty"`
	FirstError     *batchError `json:"firstError,omitempty"`
}

// ValidateCandidateSources is the B0 client boundary. Write paths must pass the
// exact final candidate after authorization/receipt and before the CAS transaction.
// It has no fallback to the single-diagram protocol.
func ValidateCandidateSources(ctx context.Context, mermaidURL, plantUMLURL string, candidate []byte, diagrams []documentcontent.SourceDiagram) error {
	plan, err := prepareBatch(candidate, diagrams)
	if err != nil {
		return err
	}
	if len(plan.parts) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	type answer struct {
		part   batchPart
		result batchResponse
		err    error
	}
	answers := make(chan answer, len(plan.parts))
	for _, part := range plan.parts {
		endpoint := mermaidURL
		if part.language == "plantuml" {
			endpoint = plantUMLURL
		}
		go func(p batchPart, url string) { r, e := requestBatch(ctx, url, plan, p); answers <- answer{p, r, e} }(part, endpoint)
	}
	var first *batchError
	var firstPart batchPart
	var failure error
	for range plan.parts {
		a := <-answers
		if a.err != nil {
			if failure == nil {
				failure = a.err
			}
			cancel()
			continue
		}
		if e := a.result.FirstError; e != nil && (first == nil || e.Index < first.Index) {
			first = e
			firstPart = a.part
		}
	}
	// A semantic rejection is not a global first error when another language did
	// not finish its required prefix. Runtime failure wins; all requests are joined.
	if failure != nil {
		return failure
	}
	if first == nil {
		return nil
	}
	location := ""
	for _, item := range firstPart.items {
		if int(item.index) == first.Index {
			location = item.location
			break
		}
	}
	if first.Status == "exceeded" {
		return &documentcontent.DiagramCapacityError{BlockID: location, Count: int(*first.Count)}
	}
	return &documentcontent.SourceError{BlockID: location, Message: firstPart.language + " semantic analysis could not determine the diagram elements"}
}

func requestBatch(ctx context.Context, endpoint string, plan batchPlan, part batchPart) (batchResponse, error) {
	var result batchResponse
	if endpoint == "" {
		return result, ErrUnavailable
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(endpoint, "/")+"/analyze-batch", bytes.NewReader(part.frames))
	if err != nil {
		return result, ErrUnavailable
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	headers := map[string]string{"X-Multica-Protocol": BatchProtocol, "X-Multica-Contract": Contract, "X-Multica-Parser": part.parser, "X-Multica-Candidate-Hash": hex.EncodeToString(plan.candidateHash[:]), "X-Multica-Batch-Hash": hex.EncodeToString(plan.batchHash[:]), "X-Multica-Subset-Hash": hex.EncodeToString(part.subsetHash[:]), "X-Multica-Total-Items": strconv.Itoa(int(plan.total)), "X-Multica-Assigned-Items": strconv.Itoa(len(part.items))}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	transport := &http.Transport{Proxy: nil, DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		return result, ErrUnavailable
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusGatewayTimeout {
		return result, ErrTimeout
	}
	if response.StatusCode != http.StatusOK {
		return result, ErrUnavailable
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, batchOutputLimit+1))
	if err != nil {
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		return result, ErrProtocol
	}
	return validateBatchResponse(body, plan, part)
}

func validateBatchResponse(body []byte, plan batchPlan, part batchPart) (batchResponse, error) {
	var r batchResponse
	if len(body) > batchOutputLimit || !utf8.Valid(body) || !uniqueJSON(body) {
		return r, ErrProtocol
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&r) != nil {
		return batchResponse{}, ErrProtocol
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(body, &fields) != nil {
		return batchResponse{}, ErrProtocol
	}
	required := []string{"protocol", "contract", "parser", "candidateHash", "batchHash", "subsetHash", "totalItems", "assignedItems", "processedItems", "coverageHash", "status"}
	for _, key := range required {
		if value, ok := fields[key]; !ok || bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return batchResponse{}, ErrProtocol
		}
	}
	if r.Protocol != BatchProtocol || r.Contract != Contract || r.Parser != part.parser || r.CandidateHash != hex.EncodeToString(plan.candidateHash[:]) || r.BatchHash != hex.EncodeToString(plan.batchHash[:]) || r.SubsetHash != hex.EncodeToString(part.subsetHash[:]) || r.TotalItems != int(plan.total) || r.AssignedItems != len(part.items) || r.ProcessedItems < 1 || r.ProcessedItems > len(part.items) || r.CoverageHash != part.coverage(r.ProcessedItems) {
		return batchResponse{}, ErrProtocol
	}
	switch r.Status {
	case "complete":
		if len(fields) != 13 || fields["firstError"] != nil || r.ProcessedItems != len(part.items) || r.MaxCount == nil || *r.MaxCount < 0 || *r.MaxCount > documentcontent.MaxDiagramElements || r.MaxIndex == nil {
			return batchResponse{}, ErrProtocol
		}
		found := false
		for _, item := range part.items {
			if int(item.index) == *r.MaxIndex {
				found = true
				break
			}
		}
		if !found {
			return batchResponse{}, ErrProtocol
		}
	case "rejected":
		if len(fields) != 12 || fields["maxCount"] != nil || fields["maxIndex"] != nil || r.FirstError == nil {
			return batchResponse{}, ErrProtocol
		}
		var errorFields map[string]json.RawMessage
		if json.Unmarshal(fields["firstError"], &errorFields) != nil || len(errorFields) != 6 {
			return batchResponse{}, ErrProtocol
		}
		for _, key := range []string{"index", "sourceHash", "kind", "status", "count", "categories"} {
			if _, ok := errorFields[key]; !ok {
				return batchResponse{}, ErrProtocol
			}
		}
		e := r.FirstError
		item := part.items[r.ProcessedItems-1]
		if e.Index != int(item.index) || e.SourceHash != hex.EncodeToString(item.digest[:]) {
			return batchResponse{}, ErrProtocol
		}
		status := e.Status
		if status == "exceeded" {
			if e.Count == nil || *e.Count <= documentcontent.MaxDiagramElements {
				return batchResponse{}, ErrProtocol
			}
			var categories map[string]json.RawMessage
			if json.Unmarshal(errorFields["categories"], &categories) != nil {
				return batchResponse{}, ErrProtocol
			}
			for _, value := range categories {
				// encoding/json otherwise coerces null to a zero map value.
				if bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
					return batchResponse{}, ErrProtocol
				}
			}
			status = "counted"
		} else if status != "invalid" && status != "unsupported" {
			return batchResponse{}, ErrProtocol
		}
		if validateSemanticResult(Result{Kind: e.Kind, Status: status, Count: e.Count, Categories: e.Categories}, part.parser) != nil {
			return batchResponse{}, ErrProtocol
		}
	default:
		return batchResponse{}, ErrProtocol
	}
	return r, nil
}

// Reject duplicate keys (also inside categories), extra JSON documents and
// pathological nesting before decoding the bounded response into typed fields.
func uniqueJSON(body []byte) bool {
	d := json.NewDecoder(bytes.NewReader(body))
	d.UseNumber()
	var value func(int) bool
	value = func(depth int) bool {
		if depth > 8 {
			return false
		}
		token, err := d.Token()
		if err != nil {
			return false
		}
		delimiter, ok := token.(json.Delim)
		if !ok {
			return true
		}
		switch delimiter {
		case '{':
			keys := map[string]bool{}
			for d.More() {
				token, err := d.Token()
				if err != nil {
					return false
				}
				key, ok := token.(string)
				if !ok || keys[key] {
					return false
				}
				keys[key] = true
				if !value(depth + 1) {
					return false
				}
			}
			token, err = d.Token()
			return err == nil && token == json.Delim('}')
		case '[':
			for d.More() {
				if !value(depth + 1) {
					return false
				}
			}
			token, err = d.Token()
			return err == nil && token == json.Delim(']')
		default:
			return false
		}
	}
	if !value(0) {
		return false
	}
	_, err := d.Token()
	return err == io.EOF
}
