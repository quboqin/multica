package diagramanalysis

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestPlantUMLProtocolKind(t *testing.T) {
	for _, kind := range []string{"sequence", "cuca", "activity", "mindmap", "wbs", "json", "yaml", "hcl", "timing", "gantt", "nwdiag", "salt", "board", "wire", "packet", "git", "chen", "bpm", "files", "flow", "regex", "ebnf", "mixed", "unknown"} {
		t.Run(kind, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				count := int64(0)
				result := Result{Contract: Contract, Parser: PlantUMLParser, SourceHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", Kind: &kind, Status: "counted", Count: &count, Categories: map[string]int64{"nodes": 0, "edges": 0, "containers": 0, "notes": 0, "activations": 0, "destructions": 0, "branches": 0, "events": 0, "dataItems": 0, "series": 0}}
				_ = json.NewEncoder(w).Encode(result)
			}))
			defer server.Close()
			_, err := AnalyzePlantUML(context.Background(), server.URL, nil)
			if kind == "unknown" && !errors.Is(err, ErrProtocol) || kind != "unknown" && err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestPrivatePlantUML(t *testing.T) {
	endpoint := os.Getenv("MULTICA_PLANTUML_ANALYSIS_TEST_URL")
	if endpoint == "" {
		t.Skip("requires an explicitly supplied private model runtime")
	}
	for _, tc := range []struct {
		source, kind, status string
		count                int64
	}{
		{"\uFEFF@startregex\r\n中文|[ab]\r\n@endregex", "regex", "counted", 5},
		{"\uFEFF@startebnf\r\nR = [ \"中文\" ];\r\n@endebnf", "ebnf", "counted", 5},
		{"@startregex\na\nb\n@endregex", "", "unsupported", 0},
		{"@startebnf\nR = a b;\n@endebnf", "", "invalid", 0},
		{"@startebnf\nR = ;\n@endebnf\n@startregex\na+\n@endregex", "mixed", "counted", 4},
		{"\uFEFF@startuml\r\nAlice -> Bob: 中文\r\n@enduml", "sequence", "counted", 3},
		{"@startuml\nclass A\nA --> B\n@enduml", "cuca", "counted", 3},
		{"\uFEFF@startuml\r\nwhile (again)\r\nlabel target\r\n:中文;\r\nendwhile\r\n:after;\r\ngoto target\r\n@enduml", "activity", "counted", 7},
		{"\uFEFF@startuml\r\n|Lane|\r\n|Lane|\r\nwhile (again)\r\nlabel target\r\n:中文;\r\nendwhile\r\n:after;\r\ngoto target\r\n@enduml", "activity", "counted", 8},
		{"@startuml\n|A|\n|B|\nlabel target\n:work;\ngoto target\n@enduml", "activity", "unsupported", 0},
		{"\uFEFF@startuml\r\nrepeat\r\nlabel target\r\n:中文;\r\nrepeat while (again)\r\n:after;\r\ngoto target\r\n@enduml", "activity", "counted", 9},
		{"\uFEFF@startuml\r\nfork\r\nlabel target\r\n:第一;\r\nfork again\r\n:第二;\r\ngoto target\r\nend fork\r\n@enduml", "activity", "counted", 8},
		{"\uFEFF@startuml\r\nfork\r\nlabel target\r\n:第一;\r\nfork again\r\n:第二;\r\ngoto target\r\nend merge\r\n@enduml", "activity", "counted", 8},
		{"\uFEFF@startuml\r\nsplit\r\nlabel target\r\n:第一;\r\nsplit again\r\n:第二;\r\ngoto target\r\nend split\r\n@enduml", "activity", "counted", 8},
		{"\uFEFF@startuml\r\nswitch (中文)\r\ncase (a)\r\nlabel target\r\n:第一;\r\ncase (b)\r\n:第二;\r\ngoto target\r\nendswitch\r\n@enduml", "activity", "counted", 6},
		{"\uFEFF@startuml\r\n!pragma useVerticalIf true\r\nif (a) then\r\nlabel target\r\n:中文;\r\nelseif (b) then\r\n:second;\r\ngoto target\r\nelse\r\n:last;\r\nendif\r\n@enduml", "activity", "counted", 13},
		{"\uFEFF@startuml\r\n!pragma useVerticalIf false\r\nif (a) then\r\nlabel target\r\n:中文;\r\nelseif (b) then\r\n:second;\r\ngoto target\r\nelse\r\n:last;\r\nendif\r\n@enduml", "activity", "counted", 13},
		{"@startuml\nstart\n:work;\nstop\n@enduml", "activity", "counted", 5},
		{"\uFEFF@startuml\r\nlabel target\r\n:中文;\r\nwhile (again)\r\n:work;\r\ngoto target\r\nendwhile\r\nstop\r\n@enduml", "activity", "counted", 8},
		{"@startuml\nstart\nwhile (again)\n:work;\nbreak\nendwhile\nkill\n@enduml", "activity", "counted", 6},
		{"@startuml\nstart\nwhile (again)\n:work;\nbreak\nendwhile\nkill\n:separate;\nstop\n@enduml", "activity", "counted", 9},
		{"@startuml\nstart\nrepeat\n:work;\nbreak\nrepeat while (again)\nkill\n@enduml", "activity", "counted", 10},
		{"@startuml\nstart\nrepeat\n:work;\nbreak\nrepeat while (again)\nkill\n:separate;\n@enduml", "activity", "counted", 11},
		{"@startuml\ngroup Scope\nlabel target\n:work;\ngoto target\nend group\n@enduml", "activity", "counted", 3},
		{"@startuml\nstart\nif (test) then\nlabel target\n:work;\ngoto target\nelse\n:other;\nendif\nstop\n@enduml", "activity", "counted", 10},
		{"\uFEFF@startuml\r\nif (test) then\r\nlabel target\r\n:中文;\r\nelse\r\n:right;\r\ngoto target\r\nendif\r\n@enduml", "activity", "counted", 6},
		{"@startuml\n|Lane|\nif (test) then\nlabel target\n:left;\nelse\n:right;\ngoto target\nendif\n@enduml", "activity", "counted", 7},
		{"@startuml\nA -> B\n@enduml\n@startuml\nclass C\n@enduml", "mixed", "counted", 4},
		{"@startuml\ninvalid !!!\n@enduml", "", "invalid", 0},
		{"@startmindmap\n* Root\n** Child\n@endmindmap", "mindmap", "counted", 3},
		{"@startwbs\n* Root\n** Child\n@endwbs", "wbs", "counted", 3},
		{"\uFEFF@startjson\r\n{\"中文\": [{}]}\r\n@endjson", "json", "counted", 5},
		{"@startyaml\na:\n  b: value\n@endyaml", "yaml", "counted", 3},
		{"@starthcl\na { call = fn({ x = \"中文\" }) }\nb {}\n@endhcl", "hcl", "counted", 4},
		{"@startjson\n{broken\n@endjson", "", "invalid", 0},
		{"@starthcl\na { x = }\n@endhcl", "", "invalid", 0},
		{"\uFEFF@startuml\r\nrobust A\r\n@0\r\nA is 空闲\r\n@enduml", "timing", "counted", 2},
		{"\uFEFF@startgantt\r\n[中文] on {R} lasts 1 day\r\n@endgantt", "gantt", "counted", 3},
		{"\uFEFF@startnwdiag\r\nnwdiag {\r\n network N {\r\n A;\r\n }\r\n}\r\n@endnwdiag", "nwdiag", "counted", 3},
		{"@startnwdiag\nnwdiag {\n A;\n}\n@endnwdiag", "nwdiag", "counted", 1},
		{"@startnwdiag\nnwdiag {\n A -- B;\n}\n@endnwdiag", "nwdiag", "counted", 3},
		{"@startnwdiag\nnwdiag {\n A -- B;\n B -- C;\n B -- C;\n}\n@endnwdiag", "nwdiag", "counted", 5},
		{"\uFEFF@startsalt\r\n{ 中文 | [OK] }\r\n@endsalt", "salt", "counted", 3},
		{"@startsalt\n{ [One] | * }\n@endsalt", "salt", "counted", 2},
		{"\uFEFF@startsalt\r\n{T\r\n根 | 属性\r\n+子 | [按钮]\r\n}\r\n@endsalt", "salt", "counted", 5},
		{"@startsalt\n{ {* File\nFile | Open | - | Close\n} | {/ A | A } }\n@endsalt", "salt", "counted", 8},
		{"@startuml\n:work;\ngoto later\nlabel later\n:next;\n@enduml", "", "unsupported", 0},
		{"\uFEFF@startpacketdiag\r\n0-31: 中文\r\n* 字段\r\n@endpacketdiag", "packet", "counted", 2},
		{"\uFEFF@startgit\r\n* 中文 (说明)\r\n* 父\r\n@endgit", "git", "counted", 3},
		{"\uFEFF@startchen\r\nentity 用户 {\r\n姓名\r\n}\r\n@endchen", "chen", "counted", 3},
		{"\uFEFF@startbpm\r\n:中文;\r\n@endbpm", "bpm", "counted", 3},
		{"@startbpm\nroot<+>\ngoto root\ngoto root\n@endbpm", "bpm", "counted", 5},
		{"\uFEFF@startfiles\r\n/目录/文件\r\n/目录/文件\r\n<note>\r\n说明\r\n</note>\r\n@endfiles", "files", "counted", 4},
		{"\uFEFF@startflow\r\nA \"中文\"\r\ne B \"后续\"\r\nw A\r\nw A\r\n@endflow", "flow", "counted", 5},
		{"@startflow\nA \"One\"\nMissing\n@endflow", "", "invalid", 0},
		{"@startbpm\ngoto missing\n@endbpm", "", "invalid", 0},
		{"@startchen\nentity A {\nx\nx\n}\n@endchen", "", "invalid", 0},
		{"@startgit\n* a\n|\n@endgit", "", "invalid", 0},
		{"@startpacketdiag\nnot-a-field\n@endpacketdiag", "", "invalid", 0},
		{"\uFEFF@startwire\r\n* A\r\n* B\r\nA -> B\r\nprint(\"中文\")\r\n@endwire", "wire", "counted", 4},
		{"@startwire\n* A\nA -> Missing\n@endwire", "", "invalid", 0},
		{"\uFEFF@startboard\r\n计划\r\n+开发\r\n++测试\r\n@endboard", "board", "counted", 3},
		{"@startboard\n+Orphan\n@endboard", "", "invalid", 0},
		{"@startsalt\n{ <<missing>> }\n@endsalt", "", "invalid", 0},
		{"@startuml\n!include /etc/passwd\n@enduml", "", "invalid", 0},
	} {
		result, err := AnalyzePlantUML(context.Background(), endpoint, []byte(tc.source))
		if err != nil || result.Status != tc.status {
			t.Fatalf("status=%s err=%v", result.Status, err)
		}
		if tc.status == "counted" && (result.Count == nil || *result.Count != tc.count || result.Kind == nil || *result.Kind != tc.kind) {
			t.Fatalf("counted result=%+v", result)
		}
		if tc.status != "counted" && result.Count != nil {
			t.Fatal("unknown count was populated")
		}
	}
	for _, count := range []int64{1000, 1001} {
		source := "@startuml\n" + strings.Repeat("A -> B\n", int(count-2)) + "@enduml"
		result, err := AnalyzePlantUML(context.Background(), endpoint, []byte(source))
		if err != nil || result.Count == nil || *result.Count != count {
			t.Fatalf("boundary %d: %+v %v", count, result, err)
		}
	}
}
