package documentcontent

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/multica-ai/multica/server/internal/util"
)

func validateExcalidraw(block Block, enforceCapacity bool) error {
	fail := func(message string) error { return &SourceError{BlockID: block.ID, Message: message} }
	var elements []struct {
		ID, Type            string
		X, Y, Width, Height *float64
		IsDeleted           json.RawMessage
		FileID              string
	}
	var app map[string]json.RawMessage
	var files map[string]map[string]json.RawMessage
	if json.Unmarshal(block.Data["elements"], &elements) != nil || elements == nil || json.Unmarshal(block.Data["appState"], &app) != nil || app == nil || json.Unmarshal(block.Data["files"], &files) != nil || files == nil {
		return fail("whiteboard requires elements, appState and attachment references")
	}
	for _, field := range []string{"zoom", "scrollX", "scrollY", "selectedElementIds", "selectedGroupIds", "collaborators", "cursorButton", "activeTool"} {
		if _, ok := app[field]; ok {
			return fail("transient whiteboard state is not document source")
		}
	}
	for _, field := range []string{"gridSize", "gridStep"} {
		if raw, ok := app[field]; ok {
			var value float64
			if json.Unmarshal(raw, &value) != nil || value <= 0 {
				return fail("invalid whiteboard grid")
			}
		}
	}
	if raw, ok := app["viewBackgroundColor"]; ok {
		var value *string
		if json.Unmarshal(raw, &value) != nil || value == nil {
			return fail("invalid whiteboard background")
		}
	}
	if raw, ok := app["gridModeEnabled"]; ok {
		var value *bool
		if json.Unmarshal(raw, &value) != nil || value == nil {
			return fail("invalid whiteboard grid mode")
		}
	}
	for _, file := range files {
		var id string
		if file == nil || json.Unmarshal(file["attachmentId"], &id) != nil {
			return fail("invalid whiteboard attachment")
		}
		if _, err := util.ParseUUID(id); err != nil {
			return fail("invalid whiteboard attachment identity")
		}
		for _, field := range []string{"dataURL", "url"} {
			if _, ok := file[field]; ok {
				return fail("whiteboard files must reference attachments")
			}
		}
		if raw, ok := file["mimeType"]; ok {
			var mime string
			if json.Unmarshal(raw, &mime) != nil || !strings.HasPrefix(mime, "image/") {
				return fail("invalid whiteboard image MIME type")
			}
		}
	}
	ids := make(map[string]bool)
	active := 0
	for _, element := range elements {
		deleted := false
		if len(element.IsDeleted) > 0 {
			var value *bool
			if json.Unmarshal(element.IsDeleted, &value) != nil || value == nil {
				return fail("invalid whiteboard deletion flag")
			}
			deleted = *value
		}
		if !deleted {
			active++
		}
		if element.ID == "" || ids[element.ID] || element.X == nil || element.Y == nil || element.Width == nil || element.Height == nil {
			return fail("invalid whiteboard element identity or geometry")
		}
		ids[element.ID] = true
		switch element.Type {
		case "rectangle", "diamond", "ellipse", "line", "arrow", "freedraw", "text", "image", "frame", "magicframe", "iframe", "embeddable":
		default:
			return fail("unsupported whiteboard element type")
		}
		if element.Type == "image" && !deleted && (element.FileID == "" || files[element.FileID] == nil) {
			return fail("whiteboard image has no attachment")
		}
	}
	if enforceCapacity && active > MaxDiagramElements {
		return &DiagramCapacityError{BlockID: block.ID, Count: active}
	}
	return nil
}

func ValidateSceneResourceMIME(source Source, id, mime string) error {
	for _, block := range source.AllBlocks() {
		var kind string
		_ = json.Unmarshal(block.Data["kind"], &kind)
		if block.Kind != "multica-diagram" || block.ReadOnly || kind != "excalidraw" {
			continue
		}
		var files map[string]struct {
			AttachmentID string
			MIMEType     string
		}
		if err := json.Unmarshal(block.Data["files"], &files); err != nil {
			return err
		}
		for _, file := range files {
			if file.AttachmentID == id && (!strings.HasPrefix(mime, "image/") || file.MIMEType != "" && file.MIMEType != mime) {
				return &SourceError{BlockID: block.ID, Message: "whiteboard image MIME type does not match attachment"}
			}
		}
	}
	return nil
}

// SceneAttachmentIDs includes tombstoned image resources retained for undo and history.
// Call only after ValidateDiagrams; resource permission checks belong to the handler.
func SceneAttachmentIDs(source Source) []string {
	ids := make(map[string]bool)
	var result []string
	for _, block := range source.AllBlocks() {
		var kind string
		_ = json.Unmarshal(block.Data["kind"], &kind)
		if block.Kind != "multica-diagram" || block.ReadOnly || kind != "excalidraw" {
			continue
		}
		var files map[string]struct{ AttachmentID string }
		if err := json.Unmarshal(block.Data["files"], &files); err != nil {
			panic(fmt.Sprintf("unvalidated whiteboard: %v", err))
		}
		for _, file := range files {
			if !ids[file.AttachmentID] {
				ids[file.AttachmentID] = true
				result = append(result, file.AttachmentID)
			}
		}
	}
	return result
}
