package handler

import (
	"io"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/diagramanalysis"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func plantUMLAnalysisRequest(docID, source string) *http.Request {
	return withURLParam(newRequest("POST", "/api/documents/"+docID+"/analyze/plantuml", map[string]string{"source": source, "url": "https://untrusted.invalid"}), "id", docID)
}

func TestDocumentPlantUMLPreflightAccessAndProtocol(t *testing.T) {
	doc := createTestDocument(t, "")
	before := readContent(t, doc.ID)
	const source = "\ufeff@startuml\r\nAlice -> Bob: 中文\r\n@enduml"
	calls := 0
	count, status, response := int64(1000), "counted", 200
	usePlantUMLAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path != "/analyze" || r.Method != "POST" || string(body) != source || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Error("analysis changed source, destination, or forwarded credentials")
		}
		if response != 200 {
			w.WriteHeader(response)
			return
		}
		plantUMLReply(w, string(body), count, status)
	})
	viewer := dbfx.User(t, "Preflight reader", t.Name()+"@test.local")
	dbfx.Member(t, testWorkspaceID, viewer, "member")
	request := func() *http.Request {
		r := plantUMLAnalysisRequest(doc.ID, source)
		r.Header.Set("X-User-ID", viewer)
		return r
	}
	testutil.Call(t, testHandler.AnalyzeDocumentPlantUML, request()).Want(404)
	if calls != 0 {
		t.Fatal("unauthorized analysis reached private service")
	}
	shareDocument(t, doc.ID, "workspace", "view", nil, nil, 1, 200)
	var out diagramanalysis.Result
	testutil.Call(t, testHandler.AnalyzeDocumentPlantUML, request()).Want(200).JSON(&out)
	if out.SourceHash != documentcontent.Hash(source) || out.Count == nil || *out.Count != 1000 {
		t.Fatal("incorrect exact-source result")
	}
	for _, tc := range []struct {
		name, status   string
		count          int64
		response, want int
	}{
		{"over", "counted", 1001, 200, 413}, {"invalid", "invalid", 0, 200, 422},
		{"unknown", "unsupported", 0, 200, 422}, {"busy", "counted", 3, 503, 503}, {"deadline", "counted", 3, 504, 504},
	} {
		t.Run(tc.name, func(t *testing.T) {
			count, status, response = tc.count, tc.status, tc.response
			var failure struct {
				Error string `json:"error"`
			}
			testutil.Call(t, testHandler.AnalyzeDocumentPlantUML, request()).Want(tc.want).JSON(&failure)
			if strings.Contains(failure.Error, "block :") || strings.Contains(failure.Error, "diagram  has") {
				t.Fatal("single-source analysis invented an empty block identity")
			}
		})
	}
	previousCalls := calls
	shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
	testutil.Call(t, testHandler.AnalyzeDocumentPlantUML, request()).Want(404)
	testutil.Call(t, testHandler.AnalyzeDocumentPlantUML, plantUMLAnalysisRequest(doc.ID, strings.Repeat("x", documentcontent.MaxSourceBytes+1))).Want(413)
	testutil.Call(t, testHandler.AnalyzeDocumentPlantUML, plantUMLAnalysisRequest(doc.ID, " ")).Want(422)
	if calls != previousCalls {
		t.Fatal("rejected request reached private analyzer")
	}
	if after := readContent(t, doc.ID); after.Body != before.Body || after.Version != before.Version || after.DocumentRevision != before.DocumentRevision {
		t.Fatal("preflight changed document")
	}
}

func TestDocumentPlantUMLPreflightPrivateIntegration(t *testing.T) {
	url := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if url == "" {
		t.Skip("private PlantUML semantic runtime is opt-in")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = url
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	doc := createTestDocument(t, "")
	before := readContent(t, doc.ID)
	for _, count := range []int{1000, 1001} {
		source := "@startuml\n" + strings.Repeat("A -> B\n", count-2) + "@enduml"
		want := 200
		if count > 1000 {
			want = 413
		}
		testutil.Call(t, testHandler.AnalyzeDocumentPlantUML, plantUMLAnalysisRequest(doc.ID, source)).Want(want)
	}
	testutil.Call(t, testHandler.AnalyzeDocumentPlantUML, plantUMLAnalysisRequest(doc.ID, "@startuml\nthis is invalid\n@enduml")).Want(422)
	if after := readContent(t, doc.ID); after.Body != before.Body || after.Version != before.Version {
		t.Fatal("analysis changed document")
	}
}
