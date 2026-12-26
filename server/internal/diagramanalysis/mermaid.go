// Package diagramanalysis calls private semantic analyzers before document write transactions.
package diagramanalysis

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

const Contract = "diagram-elements-v1"
const MermaidParser = "mermaid@11.14.0"
const PlantUMLParser = "plantuml@1.2026.10+semantic-model.34"

var (
	ErrSource      = errors.New("invalid diagram input")
	ErrUnavailable = errors.New("diagram analyzer unavailable")
	ErrTimeout     = errors.New("diagram analyzer deadline exceeded")
	ErrProtocol    = errors.New("diagram analyzer protocol mismatch")
)

type Result struct {
	Contract   string           `json:"contract"`
	Parser     string           `json:"parser"`
	SourceHash string           `json:"sourceHash"`
	Kind       *string          `json:"kind"`
	Status     string           `json:"status"`
	Count      *int64           `json:"count"`
	Categories map[string]int64 `json:"categories"`
}

// AnalyzeMermaid uses trusted deployment configuration, never a caller-provided URL.
// It neither persists source nor starts a transaction. Callers must authorize first
// and CAS the exact analyzed candidate before committing any version or resource.
func AnalyzeMermaid(ctx context.Context, endpoint string, source []byte) (Result, error) {
	return analyze(ctx, endpoint, source, MermaidParser)
}

// AnalyzePlantUML uses the same private transport and exact-source protocol.
func AnalyzePlantUML(ctx context.Context, endpoint string, source []byte) (Result, error) {
	return analyze(ctx, endpoint, source, PlantUMLParser)
}

func analyze(ctx context.Context, endpoint string, source []byte, parser string) (Result, error) {
	var result Result
	if len(source) > 2*1024*1024 || !utf8.Valid(source) {
		return result, ErrSource
	}
	if endpoint == "" {
		return result, ErrUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(endpoint, "/")+"/analyze", bytes.NewReader(source))
	if err != nil {
		return result, ErrUnavailable
	}
	req.Header.Set("Content-Type", "text/plain; charset=utf-8")
	// Never forward credentials, follow redirects or route private source through a proxy.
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
	body, err := io.ReadAll(io.LimitReader(response.Body, 8193))
	if err != nil || len(body) > 8192 {
		return result, ErrProtocol
	}
	if json.Unmarshal(body, &result) != nil {
		return Result{}, ErrProtocol
	}
	hash := sha256.Sum256(source)
	if result.Contract != Contract || result.Parser != parser || result.SourceHash != hex.EncodeToString(hash[:]) {
		return Result{}, ErrProtocol
	}
	if err := validateSemanticResult(result, parser); err != nil {
		return Result{}, err
	}
	return result, nil
}

func validateSemanticResult(result Result, parser string) error {
	switch result.Status {
	case "invalid", "unsupported":
		if result.Count != nil || result.Categories != nil {
			return ErrProtocol
		}
	case "counted":
		if parser == PlantUMLParser {
			if result.Kind == nil {
				return ErrProtocol
			}
			switch *result.Kind {
			case "sequence", "cuca", "activity", "mindmap", "wbs", "json", "yaml", "hcl", "timing", "gantt", "nwdiag", "salt", "board", "wire", "packet", "git", "chen", "bpm", "files", "flow", "regex", "ebnf", "mixed":
			default:
				return ErrProtocol
			}
		}
		if result.Kind == nil || *result.Kind == "" || result.Count == nil || *result.Count < 0 || *result.Count > 1<<53-1 {
			return ErrProtocol
		}
		keys := []string{"nodes", "edges", "containers", "notes", "activations", "destructions", "branches", "events", "dataItems", "series"}
		if len(result.Categories) != len(keys) {
			return ErrProtocol
		}
		var sum int64
		for _, key := range keys {
			value, ok := result.Categories[key]
			if !ok || value < 0 || value > *result.Count-sum {
				return ErrProtocol
			}
			sum += value
		}
		if sum != *result.Count {
			return ErrProtocol
		}
	default:
		return ErrProtocol
	}
	return nil
}
