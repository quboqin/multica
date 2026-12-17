package documentcontent

import (
	"strings"
	"testing"
)

func TestDocumentResourcesRewriteOnlyParsedReferences(t *testing.T) {
	old := "11111111-1111-4111-8111-111111111111"
	next := "22222222-2222-4222-8222-222222222222"
	url := "/api/attachments/" + old + "/download"
	for _, body := range []string{
		"![picture](" + url + " \"title\")\n\n`" + url + "`\n\n~~~\n" + url + "\n~~~\n",
		"> [nested **link**](<" + url + ">)\n\n!file[file](" + url + ")\n",
		"[ref][image]\n\n[image]: " + url + " \"title\"\n",
		"| Image |\n| --- |\n| ![a](" + url + ") |\n",
	} {
		ids, err := DocumentResourceIDs(body)
		if err != nil || len(ids) != 1 || ids[0] != old {
			t.Fatalf("inventory: %v %v", ids, err)
		}
		copied, err := RewriteDocumentResources(body, map[string]string{old: next})
		if err != nil || !strings.Contains(copied, next) {
			t.Fatalf("rewrite: %q %v", copied, err)
		}
		if strings.Contains(body, "`") && !strings.Contains(copied, "`"+url+"`") {
			t.Fatal("rewrote code")
		}
		if strings.Contains(body, "~~~") && !strings.Contains(copied, "~~~\n"+url+"\n~~~") {
			t.Fatal("rewrote fenced code")
		}
	}
}

func TestDocumentSceneCopyPreservesUnknownBytes(t *testing.T) {
	id := "11111111-1111-4111-8111-111111111111"
	old := "22222222-2222-4222-8222-222222222222"
	next := "33333333-3333-4333-8333-333333333333"
	raw := `{"schemaVersion":1,"id":"` + id + `","kind":"excalidraw","elements":[],"files": { "one": {"attachmentId" : "` + old + `","future":900719925474099312345}},"future":"` + old + `","appState":{}}`
	body := Header + "\n\n<!-- multica:block " + id + " -->\n" + Fence("multica-diagram", raw)
	copied, err := RewriteDocumentResources(body, map[string]string{old: next})
	want := strings.Replace(body, `"attachmentId" : "`+old+`"`, `"attachmentId" : "`+next+`"`, 1)
	if err != nil || copied != want {
		t.Fatalf("copy changed unrelated source: %v\n%s", err, copied)
	}
	if _, err := RewriteDocumentResources(body, map[string]string{}); err == nil {
		t.Fatal("allowed missing resource")
	}
}

func TestDocumentResourcesAutolinksAndHTML(t *testing.T) {
	old := "11111111-1111-4111-8111-111111111111"
	next := "22222222-2222-4222-8222-222222222222"
	url := "https://example.test/api/attachments/" + old + "/download"
	path := "/api/attachments/" + next + "/download"
	for _, tc := range []struct{ body, want string }{
		{url, "[" + url + "](" + path + ")"},
		{"<" + url + ">", "[" + url + "](" + path + ")"},
		{"<div>\n<IMG alt='a > b' SRC=\"" + url + "\">\n</div>", "<div>\n<IMG alt='a > b' SRC=\"" + path + "\">\n</div>"},
		{"text <a href='" + url + "' title='keep'>open</a>", "text <a href='" + path + "' title='keep'>open</a>"},
		{"<img src=" + url + ">", "<img src=" + path + ">"},
		{"<img data-src='" + url + "' src='" + url + "'>", "<img data-src='" + url + "' src='" + path + "'>"},
		{"<img src='" + strings.Replace(url, "/api/", "&#47;api/", 1) + "'>", "<img src='" + path + "'>"},
		{"<div data-href='" + url + "' data-type='fileCard' data-filename='notes.txt'></div>", "<div data-href='" + path + "' data-type='fileCard' data-filename='notes.txt'></div>"},
		{"<DIV DATA-TYPE='fileCard' DATA-HREF='" + url + "' data-href='ignored'></DIV>", "<DIV DATA-TYPE='fileCard' DATA-HREF='" + path + "' data-href='ignored'></DIV>"},
	} {
		ids, err := DocumentResourceIDs(tc.body)
		if err != nil || len(ids) != 1 || ids[0] != old {
			t.Fatalf("inventory %q: %v %v", tc.body, ids, err)
		}
		got, err := RewriteDocumentResources(tc.body, map[string]string{old: next})
		if err != nil || got != tc.want {
			t.Fatalf("rewrite %q: got %q, want %q (%v)", tc.body, got, tc.want, err)
		}
	}
	for _, body := range []string{"`" + url + "`", "```html\n<img src='" + url + "'>\n```", "<!-- <img src='" + url + "'> -->", "<script>const a = \"<img src='" + url + "'>\";</script>", "<div data-type='other' data-type='fileCard' data-href='" + url + "'></div>", "```html\n<div data-type='fileCard' data-href='" + url + "'></div>\n```"} {
		ids, err := DocumentResourceIDs(body)
		if err != nil || len(ids) != 0 {
			t.Fatalf("inventoried code %q: %v %v", body, ids, err)
		}
	}
}

func TestDocumentResourcesMixedFileCards(t *testing.T) {
	old := "11111111-1111-4111-8111-111111111111"
	next := "22222222-2222-4222-8222-222222222222"
	card := "!file[预算__甲__.txt](/api/attachments/" + old + "/download)"
	for _, newline := range []string{"\n", "\r\n"} {
		visible := strings.Join([]string{"Intro", card, "After", "", "> Quote", "> " + card, "> Tail", "", "- Item", "  " + card, "  Tail"}, newline)
		examples := strings.Join([]string{"", "", "~~~text", card, "~~~", "", "    " + card, "", "`open", card, "close`"}, newline)
		ids, err := DocumentResourceIDs(examples)
		if err != nil || len(ids) != 0 {
			t.Fatalf("code references: %v %v", ids, err)
		}
		copied, err := RewriteDocumentResources(visible+examples, map[string]string{old: next})
		if err != nil || copied != strings.ReplaceAll(visible, old, next)+examples {
			t.Fatalf("rewrite: %q %v", copied, err)
		}
	}
}
