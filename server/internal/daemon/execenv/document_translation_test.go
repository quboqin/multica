package execenv

import (
	"strings"
	"testing"
)

func TestDocumentTranslationBriefHasNoIssueWorkflow(t *testing.T) {
	brief := buildMetaSkillContent("codex", TaskContextForEnv{IssueID: "document-secret", TranslationPrompt: "selected", AgentName: "Agent"})
	if strings.Contains(brief, "multica issue") || strings.Contains(brief, "document-secret") || !strings.Contains(brief, "Return the translation as final output") {
		t.Fatalf("unexpected brief: %s", brief)
	}
}
