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
