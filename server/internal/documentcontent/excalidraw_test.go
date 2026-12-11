package documentcontent

import (
	"strings"
	"testing"
)

func TestExcalidrawValidation(t *testing.T) {
	id := "00000000-0000-4000-8000-000000000001"
	raw := `{"schemaVersion":1,"id":"` + id + `","kind":"excalidraw","elements":[{"id":"image","type":"image","x":0,"y":0,"width":100,"height":100,"fileId":"file"}],"appState":{"viewBackgroundColor":"#fff","gridSize":20},"files":{"file":{"attachmentId":"` + id + `"}},"future":900719925474099312345}`
	parse := func(raw string) Source {
		t.Helper()
		source, err := Parse(Header + "\n\n<!-- multica:block " + id + " -->\n" + Fence("multica-diagram", raw))
		if err != nil {
			t.Fatal(err)
		}
		return source
	}
	source := parse(raw)
	if err := ValidateDiagrams(source); err != nil {
		t.Fatal(err)
	}
	if ids := SceneAttachmentIDs(source); len(ids) != 1 || ids[0] != id {
		t.Fatal(ids)
	}
	if !strings.Contains(source.Encode(), "900719925474099312345") {
		t.Fatal("lost unknown bytes")
	}
	for name, change := range map[string][2]string{
		"missing attachment": {`"fileId":"file"`, `"fileId":"missing"`},
		"embedded bytes":     {`"files":{"file":{`, `"files":{"file":{"dataURL":"data:image/png;base64,eA==",`},
		"viewport":           {`"appState":{`, `"appState":{"zoom":2,`},
		"geometry":           {`"width":100`, `"width":null`},
		"invalid tombstone":  {`"width":100`, `"width":100,"isDeleted":null`},
		"future type":        {`"type":"image"`, `"type":"future"`},
		"invalid grid":       {`"gridSize":20`, `"gridSize":0`},
	} {
		t.Run(name, func(t *testing.T) {
			if ValidateDiagrams(parse(strings.Replace(raw, change[0], change[1], 1))) == nil {
				t.Fatal("accepted invalid scene")
			}
		})
	}
}
