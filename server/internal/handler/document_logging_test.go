package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"

	chimw "github.com/go-chi/chi/v5/middleware"
)

func TestDocumentLogsAttributeRequestsWithoutContentOrCredentials(t *testing.T) {
	previous := slog.Default()
	t.Cleanup(func() { slog.SetDefault(previous) })
	const workspace = "10000000-0000-4000-8000-000000000001"
	const document = "10000000-0000-4000-8000-000000000002"
	const task = "10000000-0000-4000-8000-000000000003"
	for _, source := range []string{"task_token", "member", ""} {
		t.Run("actor_"+source, func(t *testing.T) {
			var output bytes.Buffer
			slog.SetDefault(slog.New(slog.NewJSONHandler(&output, nil)))
			r := httptest.NewRequest("POST", "/api/documents/private-alias?selection=secret-selection", strings.NewReader("secret-body"))
			r.Header.Set("Authorization", "Bearer secret-token")
			r.Header.Set("X-Actor-Source", source)
			r.Header.Set("X-Task-ID", task)
			r = r.WithContext(context.WithValue(r.Context(), chimw.RequestIDKey, "request-123"))
			documentRequestLogger(r, parseUUID(workspace), parseUUID(document)).Info("document operation", "base_version", 3)
			var fields map[string]any
			if err := json.Unmarshal(output.Bytes(), &fields); err != nil {
				t.Fatal(err)
			}
			for name, want := range map[string]string{"workspace_id": workspace, "document_id": document, "request_id": "request-123"} {
				if fields[name] != want {
					t.Fatalf("%s = %v, want %s", name, fields[name], want)
				}
			}
			if source == "task_token" {
				if fields["task_id"] != task {
					t.Fatalf("authenticated task attribution missing: %v", fields)
				}
			} else if _, exists := fields["task_id"]; exists {
				t.Fatal("a task header without task-token authentication was attributed to a run")
			}
			for _, secret := range []string{"secret-body", "secret-selection", "secret-token", "private-alias"} {
				if strings.Contains(output.String(), secret) {
					t.Fatalf("request content leaked into logs: %s", secret)
				}
			}
		})
	}
}
