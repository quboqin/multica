package service

import (
	"encoding/json"
	"testing"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestDocumentTranslationLifecyclePrivacy(t *testing.T) {
	task := db.AgentTaskQueue{
		Context: json.RawMessage(`{"type":"document_translation","quote":"private selection","target_language":"zh"}`),
		Status:  "failed", Attempt: 1, MaxAttempts: 3,
	}
	event := taskEvent(protocol.EventTaskFailed, "workspace", task, map[string]any{
		"error": "private error", "output": "private translation", "result": map[string]string{"output": "private translation"}, "failure_reason": "provider_network",
	})
	payload, ok := event.Payload.(map[string]any)
	if !ok {
		t.Fatal("missing lifecycle payload")
	}
	for _, key := range []string{"error", "output", "result"} {
		if _, exists := payload[key]; exists {
			t.Fatalf("translation event exposed %s", key)
		}
	}
	if payload["status"] != "failed" || payload["failure_reason"] != "provider_network" {
		t.Fatal("translation lost its ordinary lifecycle state")
	}
	if retryEligible("provider_network", task) {
		t.Fatal("translation retry did not require a new explicit request")
	}
}
