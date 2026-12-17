package handler

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/diagramanalysis"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/testutil/batchfixture"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

func plantUMLBody(n int) string {
	return "```plantuml\n@startuml\n" + strings.Repeat("A -> B\n", n-2) + "@enduml\n```"
}

func usePlantUMLAnalyzer(t *testing.T, callback http.HandlerFunc) {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/analyze", callback)
	mux.HandleFunc("/analyze-batch", batchfixture.Service(callback))
	server := httptest.NewServer(mux)
	previous, previousService := testHandler.cfg.PlantUMLURL, testHandler.IssueService.PlantUMLURL
	testHandler.cfg.PlantUMLURL, testHandler.IssueService.PlantUMLURL = server.URL, server.URL
	t.Cleanup(func() {
		testHandler.cfg.PlantUMLURL, testHandler.IssueService.PlantUMLURL = previous, previousService
		server.Close()
	})
}

func plantUMLReply(w http.ResponseWriter, body string, count int64, status string) {
	kind := "sequence"
	result := diagramanalysis.Result{Contract: diagramanalysis.Contract, Parser: diagramanalysis.PlantUMLParser, SourceHash: documentcontent.Hash(body), Status: status, Kind: &kind}
	if status == "counted" {
		result.Count = &count
		result.Categories = map[string]int64{"nodes": 2, "edges": count - 2, "containers": 0, "notes": 0, "activations": 0, "destructions": 0, "branches": 0, "events": 0, "dataItems": 0, "series": 0}
	}
	_ = json.NewEncoder(w).Encode(result)
}

func TestDocumentPlantUMLWriteAuthority(t *testing.T) {
	prepareDocumentStatuses(t)
	count, status, httpStatus := int64(1000), "counted", 200
	calls := 0
	usePlantUMLAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		body, _ := io.ReadAll(r.Body)
		if httpStatus != 200 {
			w.WriteHeader(httpStatus)
			return
		}
		plantUMLReply(w, string(body), count, status)
	})
	doc := createTestDocument(t, "")
	historical := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), plantUMLBody(1000)), 200)
	current := commitContent(t, doc.ID, contentInput(historical, "Plain current"), 200)
	for _, tc := range []struct {
		name, status   string
		count          int64
		response, want int
	}{
		{"over", "counted", 1001, 200, 413}, {"invalid", "invalid", 0, 200, 422}, {"unsupported", "unsupported", 0, 200, 422}, {"unavailable", "counted", 0, 503, 503}, {"deadline", "counted", 0, 504, 504},
	} {
		t.Run(tc.name, func(t *testing.T) {
			count, status, httpStatus = tc.count, tc.status, tc.response
			before := calls
			commitContent(t, doc.ID, contentInput(current, historical.Body), tc.want)
			input := documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: historical.Version, Title: t.Name(), Body: historical.Body}
			copyDocument(t, testUserID, doc.ID, input, tc.want)
			testutil.Call(t, testHandler.RestoreDocumentVersion, analysisRestoreRequest(t, testUserID, doc.ID, historical.Version)).Want(tc.want)
			testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/issues", map[string]any{"description": historical.Body, "expected_document_revision": current.DocumentRevision}), "id", doc.ID)).Want(tc.want)
			testutil.Call(t, testHandler.CreateIssue, newRequest("POST", "/issues", map[string]any{"kind": "doc", "title": t.Name(), "description": historical.Body, "allow_duplicate": true})).Want(tc.want)
			if calls-before != 5 {
				t.Fatalf("write entry bypassed analysis: %d", calls-before)
			}
			if got := readContent(t, doc.ID); got.Body != current.Body || got.Version != current.Version || got.DocumentRevision != current.DocumentRevision {
				t.Fatal("rejected write changed saved version")
			}
			var created, receipts int
			dbfx.QueryRow(t, "SELECT count(*) FROM issue WHERE workspace_id=$1 AND title=$2", testWorkspaceID, t.Name()).Scan(&created)
			dbfx.QueryRow(t, "SELECT count(*) FROM document_operation WHERE issue_id=$1 AND mutation_id=$2", doc.ID, input.MutationID).Scan(&receipts)
			if created != 0 || receipts != 0 {
				t.Fatal("rejected create/copy left issue or receipt")
			}
		})
	}
	count, status, httpStatus = 1000, "counted", 200
	input := contentInput(current, historical.Body)
	saved := commitContent(t, doc.ID, input, 200)
	httpStatus = 503
	before := calls
	if got := commitContent(t, doc.ID, input, 200); got.Version != saved.Version || calls != before {
		t.Fatal("successful receipt needs analyzer")
	}
	testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/issues", map[string]any{"title": "Renamed PlantUML"}), "id", doc.ID)).Want(200)
	if calls != before {
		t.Fatal("metadata-only change analyzed retained source")
	}
}

func TestDocumentPlantUMLCommitRechecksWithoutLocks(t *testing.T) {
	for _, change := range []string{"body", "title", "revoke", "downgrade", "delete"} {
		t.Run(change, func(t *testing.T) {
			doc := createTestDocument(t, "")
			base := readContent(t, doc.ID)
			user := newWorkspaceMember(t, "plantuml-editor")
			shareDocument(t, doc.ID, "workspace", "edit", nil, nil, 1, 200)
			want := 409
			usePlantUMLAnalyzer(t, func(w http.ResponseWriter, r *http.Request) {
				tx, err := testHandler.TxStarter.Begin(context.Background())
				if err != nil {
					t.Error(err)
					w.WriteHeader(500)
					return
				}
				_, err = tx.Exec(context.Background(), "SELECT id FROM issue WHERE id=$1 FOR UPDATE NOWAIT", doc.ID)
				_ = tx.Rollback(context.Background())
				if err != nil {
					t.Error("held row lock across analysis", err)
					w.WriteHeader(500)
					return
				}
				switch change {
				case "body":
					commitContent(t, doc.ID, contentInput(base, "Concurrent body"), 200)
				case "title":
					testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/issues", map[string]any{"title": "Concurrent title"}), "id", doc.ID)).Want(200)
				case "revoke":
					shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
					want = 404
				case "downgrade":
					shareDocument(t, doc.ID, "workspace", "view", nil, nil, 2, 200)
					want = 403
				case "delete":
					testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/issues", nil), "id", doc.ID)).Want(204)
					want = 404
				}
				body, _ := io.ReadAll(r.Body)
				plantUMLReply(w, string(body), 3, "counted")
			})
			response := httptest.NewRecorder()
			testHandler.CommitDocumentContent(response, withURLParam(newRequestAs(user, "POST", "/commit", contentInput(base, plantUMLBody(3))), "id", doc.ID))
			if response.Code != want {
				t.Fatalf("status=%d want=%d body=%s", response.Code, want, response.Body.String())
			}
		})
	}
}

func TestDocumentPlantUMLPrivateWrites(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous, previousService := testHandler.cfg.PlantUMLURL, testHandler.IssueService.PlantUMLURL
	testHandler.cfg.PlantUMLURL, testHandler.IssueService.PlantUMLURL = endpoint, endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL, testHandler.IssueService.PlantUMLURL = previous, previousService })
	prepareDocumentStatuses(t)
	for _, n := range []int{1000, 1001} {
		t.Run(strconv.Itoa(n), func(t *testing.T) {
			want := 200
			if n == 1001 {
				want = 413
			}
			doc := createTestDocument(t, "")
			base := readContent(t, doc.ID)
			body := plantUMLBody(n)
			input := contentInput(base, body)
			start := time.Now()
			saved := commitContent(t, doc.ID, input, want)
			t.Logf("actual complete commit %d: %s", n, time.Since(start))
			copyWant := 201
			if n == 1001 {
				copyWant = 413
			}
			copyDocument(t, testUserID, doc.ID, documentCopyInput{MutationID: uuidToString(dbid.NewV7()), SourceVersion: base.Version, Title: t.Name(), Body: body}, copyWant)
			current := readContent(t, doc.ID)
			testutil.Call(t, testHandler.UpdateIssue, withURLParam(newRequest("PUT", "/issues", map[string]any{"description": body, "expected_document_revision": current.DocumentRevision}), "id", doc.ID)).Want(want)
			created := testutil.Call(t, testHandler.CreateIssue, newRequest("POST", "/issues", map[string]any{"kind": "doc", "title": t.Name(), "description": body, "allow_duplicate": true})).Want(copyWant)
			if n == 1000 {
				var newDoc IssueResponse
				created.JSON(&newDoc)
				testutil.Call(t, testHandler.DeleteIssue, withURLParam(newRequest("DELETE", "/issues", nil), "id", newDoc.ID)).Want(204)
				commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "Plain"), 200)
				testutil.Call(t, testHandler.RestoreDocumentVersion, analysisRestoreRequest(t, testUserID, doc.ID, saved.Version)).Want(200)
			} else if got := readContent(t, doc.ID); got.Body != base.Body || got.Version != base.Version {
				t.Fatal("private rejection changed source")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateTrees(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, family := range []string{"mindmap", "wbs"} {
		t.Run(family, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				t.Run(strconv.Itoa(count), func(t *testing.T) {
					var source string
					if family == "mindmap" {
						source = "@startmindmap\n* Root\n" + strings.Repeat("** Child\n", 499)
						if count == 1000 {
							source += "* Other\n"
						} else {
							source += "** Child\n"
						}
						source += "@endmindmap"
					} else {
						source = "@startwbs\n* Root\n**(a) Child\n" + strings.Repeat("** Child\n", 498) + strings.Repeat("a --> a\n", count-999) + "@endwbs"
					}
					base := readContent(t, doc.ID)
					body := "```plantuml\n" + source + "\n```"
					want := http.StatusOK
					if count == 1001 {
						want = http.StatusRequestEntityTooLarge
					}
					started := time.Now()
					commitContent(t, doc.ID, contentInput(base, body), want)
					t.Logf("actual %s %d complete commit: %s", family, count, time.Since(started))
					got := readContent(t, doc.ID)
					if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
						t.Fatal("accepted tree was not persisted exactly")
					}
					if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version) {
						t.Fatal("rejected tree changed saved content")
					}
				})
			}
		})
	}
}

func TestDocumentPlantUMLPrivateData(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, family := range []string{"json", "yaml", "hcl"} {
		t.Run(family, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				t.Run(strconv.Itoa(count), func(t *testing.T) {
					children := 500
					if count == 1000 {
						children = 499
					}
					var source string
					if family == "hcl" {
						var blocks strings.Builder
						blocks.WriteString("@starthcl\n")
						for i := 0; i < count; i++ {
							blocks.WriteString("resource \"" + strconv.Itoa(i) + "\" {}\n")
						}
						blocks.WriteString("@endhcl")
						source = blocks.String()
					} else if family == "json" {
						source = "@startjson\n[" + strings.Repeat("{},", children-1) + "{}]\n@endjson"
						if count == 1000 {
							source += "\n@startjson\n{}\n@endjson"
						}
					} else {
						source = "@startyaml\n" + strings.Repeat("- name: 中文\n", children) + "@endyaml"
						if count == 1000 {
							source += "\n@startyaml\nx: value\n@endyaml"
						}
					}
					body := "```plantuml\n" + source + "\n```"
					base := readContent(t, doc.ID)
					want := http.StatusOK
					if count > 1000 {
						want = http.StatusRequestEntityTooLarge
					}
					started := time.Now()
					commitContent(t, doc.ID, contentInput(base, body), want)
					t.Logf("actual %s %d complete commit: %s", family, count, time.Since(started))
					got := readContent(t, doc.ID)
					if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
						t.Fatal("accepted data diagram was not persisted exactly")
					}
					if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version) {
						t.Fatal("rejected data diagram changed saved content")
					}
				})
			}
		})
	}
	for _, tc := range []struct{ name, source string }{
		{"json", "@startjson\n{broken\n@endjson"},
		{"hcl", "@starthcl\na { x = }\n@endhcl"},
	} {
		t.Run("invalid "+tc.name+" is rejected without rewriting saved body", func(t *testing.T) {
			doc := createTestDocument(t, "")
			base := readContent(t, doc.ID)
			commitContent(t, doc.ID, contentInput(base, "```plantuml\n"+tc.source+"\n```"), http.StatusUnprocessableEntity)
			got := readContent(t, doc.ID)
			if got.Body != base.Body || got.Version != base.Version {
				t.Fatal("invalid data diagram changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateTiming(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, family := range []string{"robust", "analog", "messages"} {
		t.Run(family, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				t.Run(strconv.Itoa(count), func(t *testing.T) {
					var source strings.Builder
					source.WriteString("@startuml\n")
					if family == "messages" {
						source.WriteString("robust A\nrobust B\n@0\n")
						source.WriteString(strings.Repeat("A -> B : same\n", count-2))
					} else {
						source.WriteString(family + " A\n")
						value := "idle"
						if family == "analog" {
							value = "5"
						}
						for i := 0; i < count-1; i++ {
							source.WriteString("@" + strconv.Itoa(i) + "\nA is " + value + "\n")
						}
					}
					source.WriteString("@enduml")
					body := "```plantuml\n" + source.String() + "\n```"
					base := readContent(t, doc.ID)
					want := http.StatusOK
					if count > 1000 {
						want = http.StatusRequestEntityTooLarge
					}
					started := time.Now()
					commitContent(t, doc.ID, contentInput(base, body), want)
					t.Logf("actual timing %s %d complete commit: %s", family, count, time.Since(started))
					got := readContent(t, doc.ID)
					if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
						t.Fatal("accepted timing source was not persisted exactly")
					}
					if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version) {
						t.Fatal("rejected timing source changed saved content")
					}
				})
			}
		})
	}
}

func TestDocumentPlantUMLPrivateGantt(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, family := range []string{"tasks", "constraints", "assignments"} {
		t.Run(family, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				t.Run(strconv.Itoa(count), func(t *testing.T) {
					var source strings.Builder
					source.WriteString("@startgantt\n")
					switch family {
					case "tasks":
						for i := 0; i < count; i++ {
							source.WriteString("[T" + strconv.Itoa(i) + "] lasts 1 day\n")
						}
					case "constraints":
						source.WriteString("[A] lasts 1 day\n[B] lasts 1 day\n")
						source.WriteString(strings.Repeat("[A] -> [B]\n", count-2))
					case "assignments":
						// One resource, 499 tasks and 499 assignments; one/two extra tasks.
						for i := 0; i < 499; i++ {
							source.WriteString("[T" + strconv.Itoa(i) + "] on {R} lasts 1 day\n")
						}
						for i := 999; i < count; i++ {
							source.WriteString("[Extra" + strconv.Itoa(i) + "] lasts 1 day\n")
						}
					}
					source.WriteString("@endgantt")
					body := "```plantuml\n" + source.String() + "\n```"
					base := readContent(t, doc.ID)
					want := http.StatusOK
					if count > 1000 {
						want = http.StatusRequestEntityTooLarge
					}
					started := time.Now()
					commitContent(t, doc.ID, contentInput(base, body), want)
					t.Logf("actual gantt %s %d complete commit: %s", family, count, time.Since(started))
					got := readContent(t, doc.ID)
					if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
						t.Fatal("accepted Gantt source was not persisted exactly")
					}
					if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
						t.Fatal("rejected Gantt source changed saved content")
					}
				})
			}
			base := readContent(t, doc.ID)
			commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startgantt\n[A] lasts nonsense\n@endgantt\n```"), 422)
			if got := readContent(t, doc.ID); got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
				t.Fatal("invalid Gantt source changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateLocalRouting(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, count := range []int{1000, 1001} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			source := "@startuml\ngroup Group\nlabel target\n" + strings.Repeat(":work;\n", 499) + "note right: first\n"
			if count == 1001 {
				source += "note left: second\n"
			}
			body := "```plantuml\n" + source + "goto target\nend group\n@enduml\n```"
			base := readContent(t, doc.ID)
			want := http.StatusOK
			if count > 1000 {
				want = http.StatusRequestEntityTooLarge
			}
			started := time.Now()
			commitContent(t, doc.ID, contentInput(base, body), want)
			t.Logf("actual local routing %d complete commit: %s", count, time.Since(started))
			got := readContent(t, doc.ID)
			if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
				t.Fatal("accepted local routing source was not persisted exactly")
			}
			if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
				t.Fatal("rejected local routing source changed saved content")
			}
		})
	}
	for _, source := range []string{
		"|Other|\n|Lane|\nif (test) then\nlabel target\n:left;\nelse\n:right;\ngoto target\nendif",
		"|Other|\n|Lane|\nlabel target\n:first;\nwhile (again)\nlabel target\n:second;\nendwhile\ngoto target",
		"group Group\n:work;\ngoto later\nlabel later\n:next;\nend group",
	} {
		base := readContent(t, doc.ID)
		commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startuml\n"+source+"\n@enduml\n```"), http.StatusUnprocessableEntity)
		if got := readContent(t, doc.ID); got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
			t.Fatal("unknown local routing source changed saved content")
		}
	}
}

func TestDocumentPlantUMLPrivateKilledRepeat(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, count := range []int{1000, 1001} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			source := "@startuml\nstart\nrepeat\n" + strings.Repeat(":work;\n", 496)
			if count == 1001 {
				source += "note right: note\n"
			}
			body := "```plantuml\n" + source + "break\nrepeat while (again)\nkill\n@enduml\n```"
			base := readContent(t, doc.ID)
			want := http.StatusOK
			if count > 1000 {
				want = http.StatusRequestEntityTooLarge
			}
			started := time.Now()
			commitContent(t, doc.ID, contentInput(base, body), want)
			t.Logf("actual killed repeat %d complete commit: %s", count, time.Since(started))
			got := readContent(t, doc.ID)
			if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
				t.Fatal("accepted killed repeat source was not persisted exactly")
			}
			if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
				t.Fatal("rejected killed repeat source changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateKilledWhile(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, count := range []int{1000, 1001} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			source := "@startuml\nstart\nwhile (again)\n" + strings.Repeat(":work;\n", 498)
			if count == 1001 {
				source += "note right: note\n"
			}
			body := "```plantuml\n" + source + "break\nendwhile\nkill\n@enduml\n```"
			base := readContent(t, doc.ID)
			want := http.StatusOK
			if count > 1000 {
				want = http.StatusRequestEntityTooLarge
			}
			started := time.Now()
			commitContent(t, doc.ID, contentInput(base, body), want)
			t.Logf("actual killed while %d complete commit: %s", count, time.Since(started))
			got := readContent(t, doc.ID)
			if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
				t.Fatal("accepted killed while source was not persisted exactly")
			}
			if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
				t.Fatal("rejected killed while source changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateNetwork(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, count := range []int{1000, 1001} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			var source strings.Builder
			source.WriteString("@startnwdiag\nnwdiag {\n network N {\n")
			for i := 0; i < 499; i++ {
				source.WriteString("S" + strconv.Itoa(i) + ";\n")
			}
			source.WriteString("}\nstandalone;\n")
			if count == 1001 {
				source.WriteString("extra;\n")
			}
			body := "```plantuml\n" + source.String() + "}\n@endnwdiag\n```"
			base := readContent(t, doc.ID)
			want := http.StatusOK
			if count > 1000 {
				want = http.StatusRequestEntityTooLarge
			}
			started := time.Now()
			commitContent(t, doc.ID, contentInput(base, body), want)
			t.Logf("actual network %d complete commit: %s", count, time.Since(started))
			got := readContent(t, doc.ID)
			if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
				t.Fatal("accepted network source was not persisted exactly")
			}
			if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
				t.Fatal("rejected network source changed saved content")
			}
		})
	}
	for _, source := range []string{
		"@startnwdiag\nnwdiag {\n network N {\n A;\n }\n Missing -- B;\n}\n@endnwdiag",
		"@startnwdiag\nnwdiag {\n network N {\n network M {\n }\n }\n}\n@endnwdiag",
	} {
		base := readContent(t, doc.ID)
		commitContent(t, doc.ID, contentInput(base, "```plantuml\n"+source+"\n```"), 422)
		got := readContent(t, doc.ID)
		if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
			t.Fatal("invalid or unknown network source changed saved content")
		}
	}
}

func TestDocumentPlantUMLPrivateEnclosingRouting(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, count := range []int{1000, 1001} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			source := "@startuml\nlabel target\n" + strings.Repeat(":work;\n", 496) + "if (test) then\n:left;\ngoto target\nelse\n:right;\nendif\nstop\n"
			if count == 1001 {
				source += "note right: extra\n"
			}
			body := "```plantuml\n" + source + "@enduml\n```"
			base := readContent(t, doc.ID)
			want := http.StatusOK
			if count > 1000 {
				want = http.StatusRequestEntityTooLarge
			}
			started := time.Now()
			commitContent(t, doc.ID, contentInput(base, body), want)
			t.Logf("actual enclosing routing %d complete commit: %s", count, time.Since(started))
			got := readContent(t, doc.ID)
			if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
				t.Fatal("accepted enclosing routing was not persisted exactly")
			}
			if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
				t.Fatal("rejected enclosing routing changed saved content")
			}
		})
	}
	for _, source := range []string{
		":work;\ngoto later\nlabel later\n:next;",
		"|Other|\n|Lane|\nlabel target\n:first;\nwhile (again)\nlabel target\n:second;\nendwhile\ngoto target",
		"|Other|\n|Lane|\nif (test) then\nlabel target\n:left;\nelse\n:right;\ngoto target\nendif",
	} {
		base := readContent(t, doc.ID)
		commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startuml\n"+source+"\n@enduml\n```"), http.StatusUnprocessableEntity)
		got := readContent(t, doc.ID)
		if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
			t.Fatal("unknown routing changed saved content")
		}
	}
}

func TestDocumentPlantUMLPrivateBinaryRouting(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, count := range []int{1000, 1001} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			source := "@startuml\nif (test) then\nlabel target\n" + strings.Repeat(":work;\n", 498)
			if count == 1001 {
				source += "note right: extra\n"
			}
			body := "```plantuml\n" + source + "else\n:right;\ngoto target\nendif\n@enduml\n```"
			base := readContent(t, doc.ID)
			want := http.StatusOK
			if count > 1000 {
				want = http.StatusRequestEntityTooLarge
			}
			started := time.Now()
			commitContent(t, doc.ID, contentInput(base, body), want)
			t.Logf("actual binary routing %d complete commit: %s", count, time.Since(started))
			got := readContent(t, doc.ID)
			if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
				t.Fatal("accepted binary routing was not persisted exactly")
			}
			if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
				t.Fatal("rejected binary routing changed saved content")
			}
		})
	}
	for _, source := range []string{
		":work;\ngoto later\nlabel later\n:next;",
		"|Other|\n|Lane|\nlabel target\n:first;\nwhile (again)\nlabel target\n:second;\nendwhile\ngoto target",
		"|Other|\n|Lane|\nif (test) then\nlabel target\n:left;\nelse\n:right;\ngoto target\nendif",
	} {
		base := readContent(t, doc.ID)
		commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startuml\n"+source+"\n@enduml\n```"), http.StatusUnprocessableEntity)
		got := readContent(t, doc.ID)
		if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
			t.Fatal("unknown routing changed saved content")
		}
	}
}

func TestDocumentPlantUMLPrivateLoopRouting(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, repeat := range []bool{false, true} {
		name, begin, end, activities := "while", "while (again)\n", "endwhile\n", 498
		if repeat {
			name, begin, end, activities = "repeat", "repeat\n", "repeat while (again)\n", 497
		}
		t.Run(name, func(t *testing.T) {
			for _, count := range []int{1000, 1001} {
				t.Run(strconv.Itoa(count), func(t *testing.T) {
					source := begin + "label target\n" + strings.Repeat(":work;\n", activities) + "note right: boundary\n" + end + "goto target"
					if count == 1001 {
						source = "group extra\n" + source + "\nend group"
					}
					body := "```plantuml\n@startuml\n" + source + "\n@enduml\n```"
					base := readContent(t, doc.ID)
					want := http.StatusOK
					if count > 1000 {
						want = http.StatusRequestEntityTooLarge
					}
					began := time.Now()
					commitContent(t, doc.ID, contentInput(base, body), want)
					t.Logf("actual loop %s %d complete commit: %s", name, count, time.Since(began))
					got := readContent(t, doc.ID)
					if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
						t.Fatal("accepted loop routing was not persisted exactly")
					}
					if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
						t.Fatal("rejected loop routing changed saved content")
					}
				})
			}
			for _, source := range []string{
				begin + ":work;\ngoto target\n" + end + "label target\n:after;",
				"|Other|\n|Lane|\n" + begin + "label target\n:work;\n" + end + ":after;\ngoto target",
				"repeat\nlabel target\nrepeat while (again)\n:after;\ngoto target",
				"label target\n:before;\nrepeat\ngoto target\nrepeat while (again)\n:after;",
			} {
				base := readContent(t, doc.ID)
				commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startuml\n"+source+"\n@enduml\n```"), http.StatusUnprocessableEntity)
				got := readContent(t, doc.ID)
				if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
					t.Fatal("unknown loop routing changed saved content")
				}
			}
		})
	}
}

func TestDocumentPlantUMLPrivateParallelRouting(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, style := range []string{"fork", "merge", "split"} {
		t.Run(style, func(t *testing.T) {
			start := "fork"
			if style == "split" {
				start = "split"
			}
			for _, count := range []int{1000, 1001} {
				t.Run(strconv.Itoa(count), func(t *testing.T) {
					source := "@startuml\n" + start + "\nlabel target\n" + strings.Repeat(":work;\n", 497)
					if count == 1001 {
						source += "note right: extra\n"
					}
					body := "```plantuml\n" + source + start + " again\n:right;\ngoto target\nend " + style + "\n@enduml\n```"
					base := readContent(t, doc.ID)
					want := http.StatusOK
					if count > 1000 {
						want = http.StatusRequestEntityTooLarge
					}
					began := time.Now()
					commitContent(t, doc.ID, contentInput(base, body), want)
					t.Logf("actual parallel %s %d complete commit: %s", style, count, time.Since(began))
					got := readContent(t, doc.ID)
					if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
						t.Fatal("accepted parallel routing was not persisted exactly")
					}
					if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
						t.Fatal("rejected parallel routing changed saved content")
					}
				})
			}
			for _, source := range []string{
				start + "\nlabel target\n" + start + " again\n:right;\ngoto target\nend " + style,
				"label target\n:before;\n" + start + "\ngoto target\n" + start + " again\n:right;\nend " + style,
				start + "\n:left;\ngoto target\n" + start + " again\nlabel target\n:right;\nend " + style,
				"|Other|\n|Lane|\n" + start + "\nlabel target\n:left;\n" + start + " again\n:right;\ngoto target\nend " + style,
			} {
				base := readContent(t, doc.ID)
				commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startuml\n"+source+"\n@enduml\n```"), http.StatusUnprocessableEntity)
				got := readContent(t, doc.ID)
				if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
					t.Fatal("unknown parallel routing changed saved content")
				}
			}
		})
	}
}

func TestDocumentPlantUMLPrivateSwitchRouting(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, title := range []string{"short", "A very very very very very very very very very very very very long decision"} {
		t.Run(title, func(t *testing.T) {
			for _, count := range []int{1000, 1001} {
				t.Run(strconv.Itoa(count), func(t *testing.T) {
					source := "@startuml\nswitch (" + title + ")\ncase (a)\nlabel target\n" + strings.Repeat(":work;\n", 498)
					if count == 1001 {
						source += "note left: extra\n"
					}
					body := "```plantuml\n" + source + "case (b)\n:second;\ngoto target\nendswitch\n@enduml\n```"
					base := readContent(t, doc.ID)
					want := http.StatusOK
					if count > 1000 {
						want = http.StatusRequestEntityTooLarge
					}
					started := time.Now()
					commitContent(t, doc.ID, contentInput(base, body), want)
					t.Logf("actual switch routing %d complete commit: %s", count, time.Since(started))
					got := readContent(t, doc.ID)
					if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
						t.Fatal("accepted switch routing was not persisted exactly")
					}
					if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
						t.Fatal("rejected switch routing changed saved content")
					}
				})
			}
		})
	}
	for _, source := range []string{
		":work;\ngoto later\nlabel later\n:next;",
		"switch (x)\ncase (a)\nlabel target\ncase (b)\n:work;\ngoto target\nendswitch",
		"label target\n:before;\nswitch (x)\ncase (a)\ngoto target\ncase (b)\n:work;\nendswitch",
		"|Other|\n|Lane|\nlabel target\n:first;\nwhile (again)\nlabel target\n:second;\nendwhile\ngoto target",
		"|Other|\n|Lane|\nswitch (test)\ncase (a)\nlabel target\n:left;\ncase (b)\n:right;\ngoto target\nendswitch",
	} {
		base := readContent(t, doc.ID)
		commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startuml\n"+source+"\n@enduml\n```"), http.StatusUnprocessableEntity)
		got := readContent(t, doc.ID)
		if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
			t.Fatal("unknown routing changed saved content")
		}
	}
}

func TestDocumentPlantUMLPrivateElseifRouting(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, vertical := range []string{"true", "false"} {
		t.Run(vertical, func(t *testing.T) {
			for _, count := range []int{1000, 1001} {
				t.Run(strconv.Itoa(count), func(t *testing.T) {
					source := "@startuml\n!pragma useVerticalIf " + vertical + "\nif (a) then\nlabel target\n" + strings.Repeat(":work;\n", 495) + "note right: first\n"
					if count == 1001 {
						source += "note left: extra\n"
					}
					body := "```plantuml\n" + source + "elseif (b) then\n:second;\ngoto target\nelse\n:last;\ngoto target\nendif\n@enduml\n```"
					base := readContent(t, doc.ID)
					want := http.StatusOK
					if count > 1000 {
						want = http.StatusRequestEntityTooLarge
					}
					started := time.Now()
					commitContent(t, doc.ID, contentInput(base, body), want)
					t.Logf("actual elseif routing %d complete commit: %s", count, time.Since(started))
					got := readContent(t, doc.ID)
					if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
						t.Fatal("accepted elseif routing was not persisted exactly")
					}
					if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
						t.Fatal("rejected elseif routing changed saved content")
					}
				})
			}
		})
	}
	for _, source := range []string{
		":work;\ngoto later\nlabel later\n:next;",
		"|Other|\n|Lane|\nlabel target\n:first;\nwhile (again)\nlabel target\n:second;\nendwhile\ngoto target",
		"|Other|\n|Lane|\nif (test) then\nlabel target\n:left;\nelse\n:right;\ngoto target\nendif",
	} {
		base := readContent(t, doc.ID)
		commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startuml\n"+source+"\n@enduml\n```"), http.StatusUnprocessableEntity)
		got := readContent(t, doc.ID)
		if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
			t.Fatal("unknown routing changed saved content")
		}
	}
}

func TestDocumentPlantUMLPrivateFlow(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, kind := range []string{"chain", "relations"} {
		t.Run(kind, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				var rows strings.Builder
				if kind == "chain" {
					nodes := 500
					if count == 1001 {
						nodes = 501
					}
					for i := 0; i < nodes; i++ {
						rows.WriteString("A" + strconv.Itoa(i) + " \"Activity\"\n")
					}
					if count == 1000 {
						rows.WriteString("A499\n")
					}
				} else {
					rows.WriteString("A \"One\"\n" + strings.Repeat("A\n", count-1))
				}
				body := "```plantuml\n@startflow\n" + rows.String() + "@endflow\n```"
				base := readContent(t, doc.ID)
				want := http.StatusOK
				if count > 1000 {
					want = http.StatusRequestEntityTooLarge
				}
				started := time.Now()
				commitContent(t, doc.ID, contentInput(base, body), want)
				t.Logf("actual flow %s %d complete commit: %s", kind, count, time.Since(started))
				got := readContent(t, doc.ID)
				if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
					t.Fatal("accepted flow source was not persisted exactly")
				}
				if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
					t.Fatal("rejected flow source changed saved content")
				}
			}
			base := readContent(t, doc.ID)
			commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startflow\nA \"One\"\nMissing\n@endflow\n```"), http.StatusUnprocessableEntity)
			got := readContent(t, doc.ID)
			if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
				t.Fatal("invalid flow source changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateFiles(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, kind := range []string{"files", "folders"} {
		t.Run(kind, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				var rows strings.Builder
				if kind == "files" {
					rows.WriteString(strings.Repeat("/same\n", count))
				} else {
					rows.WriteString(strings.Repeat("/dir/same\n", count-1))
				}
				body := "```plantuml\n@startfiles\n" + rows.String() + "@endfiles\n```"
				base := readContent(t, doc.ID)
				want := http.StatusOK
				if count > 1000 {
					want = http.StatusRequestEntityTooLarge
				}
				started := time.Now()
				commitContent(t, doc.ID, contentInput(base, body), want)
				t.Logf("actual files %s %d complete commit: %s", kind, count, time.Since(started))
				got := readContent(t, doc.ID)
				if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
					t.Fatal("accepted files source was not persisted exactly")
				}
				if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
					t.Fatal("rejected files source changed saved content")
				}
			}
			base := readContent(t, doc.ID)
			commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startfiles\n/a\n@endfiles\n@startuml\n:work;\ngoto later\nlabel later\n:next;\n@enduml\n```"), http.StatusUnprocessableEntity)
			got := readContent(t, doc.ID)
			if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
				t.Fatal("unknown mixed source changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateBPM(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, kind := range []string{"chain", "relations"} {
		t.Run(kind, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				var rows strings.Builder
				switch kind {
				case "chain":
					if count == 1000 {
						rows.WriteString("root<+>\n" + strings.Repeat(":Task;\n", 498) + "goto root\n")
					} else {
						rows.WriteString(strings.Repeat(":Task;\n", 500))
					}
				case "relations":
					rows.WriteString("root<+>\n" + strings.Repeat("goto root\n", count-3))
				}
				body := "```plantuml\n@startbpm\n" + rows.String() + "@endbpm\n```"
				base := readContent(t, doc.ID)
				want := http.StatusOK
				if count > 1000 {
					want = http.StatusRequestEntityTooLarge
				}
				started := time.Now()
				commitContent(t, doc.ID, contentInput(base, body), want)
				t.Logf("actual bpm %s %d complete commit: %s", kind, count, time.Since(started))
				got := readContent(t, doc.ID)
				if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
					t.Fatal("accepted bpm source was not persisted exactly")
				}
				if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
					t.Fatal("rejected bpm source changed saved content")
				}
			}
			base := readContent(t, doc.ID)
			commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startbpm\ngoto missing\n@endbpm\n```"), http.StatusUnprocessableEntity)
			got := readContent(t, doc.ID)
			if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
				t.Fatal("invalid bpm source changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateChen(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, kind := range []string{"entities", "attributes", "relations"} {
		t.Run(kind, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				var rows strings.Builder
				switch kind {
				case "entities":
					for i := 0; i < count; i++ {
						rows.WriteString("entity E" + strconv.Itoa(i) + " {\n}\n")
					}
				case "attributes":
					n := 499
					if count == 1001 {
						n = 500
					}
					rows.WriteString("entity A {\n")
					for i := 0; i < n; i++ {
						rows.WriteString("a" + strconv.Itoa(i) + "\n")
					}
					rows.WriteString("}\n")
					if count == 1000 {
						rows.WriteString("entity Separate {\n}\n")
					}
				case "relations":
					rows.WriteString("entity A {\n}\nentity B {\n}\n")
					rows.WriteString(strings.Repeat("A -- B\n", count-2))
				}
				body := "```plantuml\n@startchen\n" + rows.String() + "@endchen\n```"
				base := readContent(t, doc.ID)
				want := http.StatusOK
				if count > 1000 {
					want = http.StatusRequestEntityTooLarge
				}
				started := time.Now()
				commitContent(t, doc.ID, contentInput(base, body), want)
				t.Logf("actual chen %s %d complete commit: %s", kind, count, time.Since(started))
				got := readContent(t, doc.ID)
				if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
					t.Fatal("accepted chen source was not persisted exactly")
				}
				if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
					t.Fatal("rejected chen source changed saved content")
				}
			}
			base := readContent(t, doc.ID)
			commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startchen\nentity A {\nx\nx\n}\n@endchen\n```"), http.StatusUnprocessableEntity)
			got := readContent(t, doc.ID)
			if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
				t.Fatal("invalid chen source changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateGit(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, kind := range []string{"disconnected", "compressed"} {
		t.Run(kind, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				var rows strings.Builder
				commits := count
				if kind == "compressed" {
					commits = 500
					if count == 1001 {
						commits = 501
					}
				}
				for i := 0; i < commits; i++ {
					rows.WriteString("* c" + strconv.Itoa(i) + "\n")
					if kind == "disconnected" {
						rows.WriteString("\n")
					}
				}
				if kind == "compressed" && count == 1000 {
					rows.WriteString("\n* separate\n")
				}
				body := "```plantuml\n@startgit\n" + rows.String() + "@endgit\n```"
				base := readContent(t, doc.ID)
				want := http.StatusOK
				if count > 1000 {
					want = http.StatusRequestEntityTooLarge
				}
				started := time.Now()
				commitContent(t, doc.ID, contentInput(base, body), want)
				t.Logf("actual git %s %d complete commit: %s", kind, count, time.Since(started))
				got := readContent(t, doc.ID)
				if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
					t.Fatal("accepted git source was not persisted exactly")
				}
				if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
					t.Fatal("rejected git source changed saved content")
				}
			}
			base := readContent(t, doc.ID)
			commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startgit\n* a\n|\n@endgit\n```"), http.StatusUnprocessableEntity)
			got := readContent(t, doc.ID)
			if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
				t.Fatal("invalid git source changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivatePacket(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, kind := range []string{"automatic", "ranges"} {
		t.Run(kind, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				rows := strings.Repeat("* Field\n", count)
				if kind == "ranges" {
					rows = strings.Repeat("0-31: Field\n", count)
				}
				body := "```plantuml\n@startpacketdiag\n" + rows + "@endpacketdiag\n```"
				base := readContent(t, doc.ID)
				want := http.StatusOK
				if count > 1000 {
					want = http.StatusRequestEntityTooLarge
				}
				started := time.Now()
				commitContent(t, doc.ID, contentInput(base, body), want)
				t.Logf("actual packetdiag %s %d complete commit: %s", kind, count, time.Since(started))
				got := readContent(t, doc.ID)
				if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
					t.Fatal("accepted packetdiag source was not persisted exactly")
				}
				if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
					t.Fatal("rejected packetdiag source changed saved content")
				}
			}
			base := readContent(t, doc.ID)
			commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startpacketdiag\nnot-a-field\n@endpacketdiag\n```"), http.StatusUnprocessableEntity)
			got := readContent(t, doc.ID)
			if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
				t.Fatal("invalid packetdiag source changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateWire(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, kind := range []string{"relations", "points"} {
		t.Run(kind, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				rows := "* A\n* B\n" + strings.Repeat("A -> B\n", count-2)
				if kind == "points" {
					rows = "* A\n" + strings.Repeat("spot A\n", count-1)
				}
				body := "```plantuml\n@startwire\n" + rows + "@endwire\n```"
				base := readContent(t, doc.ID)
				want := http.StatusOK
				if count > 1000 {
					want = http.StatusRequestEntityTooLarge
				}
				started := time.Now()
				commitContent(t, doc.ID, contentInput(base, body), want)
				t.Logf("actual wire %s %d complete commit: %s", kind, count, time.Since(started))
				got := readContent(t, doc.ID)
				if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
					t.Fatal("accepted wire source was not persisted exactly")
				}
				if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
					t.Fatal("rejected wire source changed saved content")
				}
			}
			base := readContent(t, doc.ID)
			commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startwire\n* A\nA -> Missing\n@endwire\n```"), http.StatusUnprocessableEntity)
			got := readContent(t, doc.ID)
			if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
				t.Fatal("invalid wire source changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateBoard(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, kind := range []string{"roots", "stages"} {
		t.Run(kind, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				rows := strings.Repeat("Card\n", count)
				if kind == "stages" {
					rows = "Root\n" + strings.Repeat("+Card\n", count-1)
				}
				body := "```plantuml\n@startboard\n" + rows + "@endboard\n```"
				base := readContent(t, doc.ID)
				want := http.StatusOK
				if count > 1000 {
					want = http.StatusRequestEntityTooLarge
				}
				started := time.Now()
				commitContent(t, doc.ID, contentInput(base, body), want)
				t.Logf("actual board %s %d complete commit: %s", kind, count, time.Since(started))
				got := readContent(t, doc.ID)
				if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
					t.Fatal("accepted board source was not persisted exactly")
				}
				if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
					t.Fatal("rejected board source changed saved content")
				}
			}
			base := readContent(t, doc.ID)
			commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startboard\n+Orphan\n@endboard\n```"), http.StatusUnprocessableEntity)
			got := readContent(t, doc.ID)
			if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
				t.Fatal("invalid board source changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateSaltTree(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, kind := range []string{"roots", "relations"} {
		t.Run(kind, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				rows := strings.Repeat("Root | property\n", count-1)
				if kind == "relations" {
					root := "Root | property\n"
					if count == 1001 {
						root = "Root | [Action]\n"
					}
					rows = root + strings.Repeat("+Child | property\n", 499)
				}
				body := "```plantuml\n@startsalt\n{T\n" + rows + "}\n@endsalt\n```"
				base := readContent(t, doc.ID)
				want := http.StatusOK
				if count > 1000 {
					want = http.StatusRequestEntityTooLarge
				}
				started := time.Now()
				commitContent(t, doc.ID, contentInput(base, body), want)
				t.Logf("actual salt tree %s %d complete commit: %s", kind, count, time.Since(started))
				got := readContent(t, doc.ID)
				if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
					t.Fatal("accepted tree source was not persisted exactly")
				}
				if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
					t.Fatal("rejected tree source changed saved content")
				}
			}
		})
	}
}

func TestDocumentPlantUMLPrivateSaltCompound(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	for _, kind := range []string{"menu", "popup", "tabs"} {
		t.Run(kind, func(t *testing.T) {
			doc := createTestDocument(t, "")
			for _, count := range []int{1000, 1001} {
				header, footer, items := "{ {* ", " } }", count-2
				if kind == "tabs" {
					header = "{ {/ "
				} else if kind == "popup" {
					header, footer, items = "{ {* File\nFile | ", "\n} }", count-3
				}
				body := "```plantuml\n@startsalt\n" + header + strings.Repeat("Same | ", items-1) + "Last" + footer + "\n@endsalt\n```"
				base := readContent(t, doc.ID)
				want := http.StatusOK
				if count > 1000 {
					want = http.StatusRequestEntityTooLarge
				}
				started := time.Now()
				commitContent(t, doc.ID, contentInput(base, body), want)
				t.Logf("actual salt %s %d complete commit: %s", kind, count, time.Since(started))
				got := readContent(t, doc.ID)
				if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
					t.Fatal("accepted compound source was not persisted exactly")
				}
				if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
					t.Fatal("rejected compound source changed saved content")
				}
			}
		})
	}
}

func TestDocumentPlantUMLPrivateSalt(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, count := range []int{1000, 1001} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			body := "```plantuml\n@startsalt\n{\n" + strings.Repeat("[Button]\n", count-1) + "}\n@endsalt\n```"
			base := readContent(t, doc.ID)
			want := http.StatusOK
			if count > 1000 {
				want = http.StatusRequestEntityTooLarge
			}
			started := time.Now()
			commitContent(t, doc.ID, contentInput(base, body), want)
			t.Logf("actual salt %d complete commit: %s", count, time.Since(started))
			got := readContent(t, doc.ID)
			if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
				t.Fatal("accepted salt source was not persisted exactly")
			}
			if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
				t.Fatal("rejected salt source changed saved content")
			}
		})
	}
	for _, source := range []string{
		"@startsalt\n{ <<missing>> }\n@endsalt",
		"@startuml\n:work;\ngoto later\nlabel later\n:next;\n@enduml",
	} {
		base := readContent(t, doc.ID)
		commitContent(t, doc.ID, contentInput(base, "```plantuml\n"+source+"\n```"), http.StatusUnprocessableEntity)
		got := readContent(t, doc.ID)
		if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
			t.Fatal("invalid or unadapted salt source changed saved content")
		}
	}
}

func TestDocumentPlantUMLPrivateDirectNetwork(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, count := range []int{1000, 1001} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			var source strings.Builder
			source.WriteString("@startnwdiag\nnwdiag {\n A;\n")
			for i := 0; i < 499; i++ {
				source.WriteString("A -- S" + strconv.Itoa(i) + ";\n")
			}
			source.WriteString("standalone;\n")
			if count == 1001 {
				source.WriteString("extra;\n")
			}
			body := "```plantuml\n" + source.String() + "}\n@endnwdiag\n```"
			base := readContent(t, doc.ID)
			want := http.StatusOK
			if count > 1000 {
				want = http.StatusRequestEntityTooLarge
			}
			started := time.Now()
			commitContent(t, doc.ID, contentInput(base, body), want)
			t.Logf("actual direct network %d complete commit: %s", count, time.Since(started))
			got := readContent(t, doc.ID)
			if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
				t.Fatal("accepted direct network source was not persisted exactly")
			}
			if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
				t.Fatal("rejected direct network source changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateSingleLaneRouting(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	for _, repeat := range []bool{false, true} {
		name, begin, end, activities := "while", "while (again)\n", "endwhile\n", 498
		if repeat {
			name, begin, end, activities = "repeat", "repeat\n", "repeat while (again)\n", 497
		}
		t.Run(name, func(t *testing.T) {
			for _, count := range []int{1000, 1001} {
				t.Run(strconv.Itoa(count), func(t *testing.T) {
					source := "|Lane|\n" + begin + "label target\n" + strings.Repeat(":work;\n", activities) + end + "goto target"
					if count == 1001 {
						source += "\nnote right: extra"
					}
					body := "```plantuml\n@startuml\n" + source + "\n@enduml\n```"
					base := readContent(t, doc.ID)
					want := http.StatusOK
					if count > 1000 {
						want = http.StatusRequestEntityTooLarge
					}
					began := time.Now()
					commitContent(t, doc.ID, contentInput(base, body), want)
					t.Logf("actual single lane %s %d complete commit: %s", name, count, time.Since(began))
					got := readContent(t, doc.ID)
					if want == http.StatusOK && (got.Body != body || got.Version != base.Version+1) {
						t.Fatal("accepted single lane routing was not persisted exactly")
					}
					if want != http.StatusOK && (got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision) {
						t.Fatal("rejected single lane routing changed saved content")
					}
				})
			}
			for _, source := range []string{
				"|Lane|\n" + begin + ":work;\ngoto target\n" + end + "label target\n:after;",
				"|Other|\n|Lane|\n" + begin + "label target\n:work;\n" + end + ":after;\ngoto target",
				"|Other|\n|Lane|\nlabel target\n:work;\ngoto target",
				"|Lane|\nrepeat\nlabel target\nrepeat while (again)\n:after;\ngoto target",
			} {
				base := readContent(t, doc.ID)
				commitContent(t, doc.ID, contentInput(base, "```plantuml\n@startuml\n"+source+"\n@enduml\n```"), http.StatusUnprocessableEntity)
				got := readContent(t, doc.ID)
				if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
					t.Fatal("unknown single lane routing changed saved content")
				}
			}
		})
	}
}

func TestDocumentPlantUMLPrivatePortRoutes(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)
	doc := createTestDocument(t, "")
	var labels strings.Builder
	for i := 0; i < 12000; i++ {
		labels.WriteString("label L" + strconv.Itoa(i) + "\n")
	}
	chain := "start\n" + labels.String()
	limit := chain + strings.Repeat(":work;\n", 499) + "goto L0"
	for _, tc := range []struct {
		name, source string
		want         int
	}{
		{"1000", limit, http.StatusOK},
		{"1001", limit + "\nnote right: extra", http.StatusRequestEntityTooLarge},
		{"cycle", chain + "goto L0", http.StatusUnprocessableEntity},
		{"detached cycle", "stop\n" + labels.String() + "goto L0", http.StatusUnprocessableEntity},
		{"forward reference", "start\ngoto L\nlabel L\n:work;", http.StatusUnprocessableEntity},
		{"invalid", "not a valid diagram", http.StatusUnprocessableEntity},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := "```plantuml\n@startuml\n" + tc.source + "\n@enduml\n```"
			base := readContent(t, doc.ID)
			began := time.Now()
			commitContent(t, doc.ID, contentInput(base, body), tc.want)
			t.Logf("complete port routing commit: %s", time.Since(began))
			got := readContent(t, doc.ID)
			if tc.want == http.StatusOK {
				if got.Body != body || got.Version != base.Version+1 {
					t.Fatal("accepted route was not persisted exactly")
				}
			} else if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
				t.Fatal("rejected route changed saved content")
			}
		})
	}
}

func TestDocumentPlantUMLPrivateGrammar(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires explicitly supplied private model runtime")
	}
	previous := testHandler.cfg.PlantUMLURL
	testHandler.cfg.PlantUMLURL = endpoint
	t.Cleanup(func() { testHandler.cfg.PlantUMLURL = previous })
	prepareDocumentStatuses(t)

	// The same sources exercise the private compiler's category totals and the write boundary.
	for _, tc := range []struct {
		name, invalid string
	}{
		{"regex", "@startregex\na|\n@endregex"},
		{"ebnf", "@startebnf\nR = a;\nS = a b;\n@endebnf"},
	} {
		fixture := func(limit string) string {
			t.Helper()
			data, err := os.ReadFile("../../../docker/plantuml-model/testdata/" + tc.name + "-" + limit + ".puml")
			if err != nil {
				t.Fatal(err)
			}
			return string(data)
		}
		atLimit, over := fixture("1000"), fixture("1001")
		for _, location := range []string{"root", "column"} {
			t.Run(tc.name+"/"+location, func(t *testing.T) {
				doc := createTestDocument(t, "")
				id, childID, columnID := uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7()), uuidToString(dbid.NewV7())
				for _, test := range []struct {
					name, source string
					want         int
				}{
					{"1000", atLimit, http.StatusOK},
					{"1001", over, http.StatusRequestEntityTooLarge},
					{"invalid", tc.invalid, http.StatusUnprocessableEntity},
					{"unknown", atLimit + "@startregex\na\nb\n@endregex", http.StatusUnprocessableEntity},
				} {
					t.Run(test.name, func(t *testing.T) {
						body := "```plantuml\n" + test.source + "\n```"
						if location == "column" {
							child := documentcontent.Header + "\n\n<!-- multica:block " + childID + " -->\n" + body
							payload, err := json.Marshal(map[string]any{"schemaVersion": 1, "id": id, "columns": []map[string]string{{"id": columnID, "body": child}}})
							if err != nil {
								t.Fatal(err)
							}
							body = documentcontent.Header + "\n\n<!-- multica:block " + id + " -->\n```multica-columns\n" + string(payload) + "\n```\n"
						}
						base := readContent(t, doc.ID)
						began := time.Now()
						commitContent(t, doc.ID, contentInput(base, body), test.want)
						t.Logf("complete grammar commit: %s", time.Since(began))
						got := readContent(t, doc.ID)
						if test.want == http.StatusOK {
							if got.Body != body || got.Version != base.Version+1 {
								t.Fatal("accepted grammar was not persisted exactly")
							}
						} else if got.Body != base.Body || got.Version != base.Version || got.DocumentRevision != base.DocumentRevision {
							t.Fatal("rejected grammar changed saved content")
						}
					})
				}
			})
		}
	}
}
