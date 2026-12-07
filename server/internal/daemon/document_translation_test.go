package daemon

import (
	"strings"
	"testing"
)

func TestDocumentTranslationPromptUsesOnlySelection(t *testing.T) {
	task := Task{IssueID: "document-secret", TranslationPrompt: `{"quote":"你好","target_language":"en"}`, HandoffNote: "unselected secret", QuickCreatePrompt: "create issue"}
	prompt := BuildPrompt(task, "codex")
	if !strings.Contains(prompt, "你好") || strings.Contains(prompt, "document-secret") || strings.Contains(prompt, "unselected secret") || strings.Contains(prompt, "multica issue get") {
		t.Fatal("translation prompt exposed issue workflow or lost selection")
	}
}
