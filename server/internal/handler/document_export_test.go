package handler

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/storage"
	"github.com/multica-ai/multica/server/internal/testutil"
)

type documentExportCountingStorage struct {
	storage.Storage
	reads map[string]int
}

func (s *documentExportCountingStorage) GetReader(ctx context.Context, key string) (io.ReadCloser, error) {
	s.reads[key]++
	return s.Storage.GetReader(ctx, key)
}

func TestDocumentExportResourceDoesNotRereadOtherAssets(t *testing.T) {
	store := documentResourceStorage(t)
	doc := createTestDocument(t, "")
	first := documentResourceUpload(t, store, doc.ID, "first")
	second := documentResourceUpload(t, store, doc.ID, "second")
	body := "[first](/api/attachments/" + first + "/download)\n\n[second](/api/attachments/" + second + "/download)"
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), body), 200)
	counted := &documentExportCountingStorage{Storage: store, reads: map[string]int{}}
	testHandler.Storage = counted
	request := withURLParams(newRequest("GET", fmt.Sprintf("/api/documents/%s/exports/resources/%s?version=%d&source_hash=%s", doc.ID, first, saved.Version, saved.SourceHash), nil), "id", doc.ID, "attachmentId", first)
	response := testutil.Call(t, testHandler.GetDocumentExportResource, request).Want(200)
	if response.Body.String() != "first" || counted.reads["document-resource/"+first] != 1 || counted.reads["document-resource/"+second] != 0 {
		t.Fatal("asset download re-read unrelated resource bytes", counted.reads)
	}
}

func documentExportDOCX(t *testing.T) string {
	t.Helper()
	var data bytes.Buffer
	archive := zip.NewWriter(&data)
	for name, content := range map[string]string{
		"[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
		"_rels/.rels":         `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
		"word/document.xml":   `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>MAGI-77 fixed snapshot / 完整正文</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`,
	} {
		file, err := archive.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = file.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return data.String()
}

func documentExportRequest(t *testing.T, user, id string, version int64, hash, docx string) *http.Request {
	t.Helper()
	var payload bytes.Buffer
	writer := multipart.NewWriter(&payload)
	writer.WriteField("format", "pdf")
	writer.WriteField("version", fmt.Sprint(version))
	writer.WriteField("source_hash", hash)
	part, err := writer.CreateFormFile("file", "document.docx")
	if err != nil {
		t.Fatal(err)
	}
	part.Write([]byte(docx))
	writer.Close()
	req := withURLParam(newRequestAs(user, "POST", "/api/documents/"+id+"/exports", nil), "id", id)
	req.Body = io.NopCloser(&payload)
	req.ContentLength = int64(payload.Len())
	req.Header.Set("Content-Type", writer.FormDataContentType())
	return req
}
func exportSnapshot(t *testing.T, user, id string, version int64, hash string, status int) documentExportSnapshot {
	t.Helper()
	req := withURLParam(newRequestAs(user, "GET", fmt.Sprintf("/api/documents/%s/exports/snapshot?version=%d&source_hash=%s", id, version, hash), nil), "id", id)
	response := testutil.Call(t, testHandler.GetDocumentExportSnapshot, req).Want(status)
	var snapshot documentExportSnapshot
	if status == 200 {
		response.JSON(&snapshot)
	}
	return snapshot
}
func TestDocumentExportFixedSnapshotAndPrivatePDF(t *testing.T) {
	documentResourceStorage(t)
	doc := createTestDocument(t, "")
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "# Export\n\n完整正文"), 200)
	viewer := newWorkspaceMember(t, "export-viewer")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	snapshot := exportSnapshot(t, viewer, doc.ID, saved.Version, saved.SourceHash, 200)
	if snapshot.Body != saved.Body || len(snapshot.Resources) != 0 {
		t.Fatal("wrong fixed snapshot")
	}
	exportSnapshot(t, viewer, doc.ID, saved.Version, strings.Repeat("0", 64), 409)
	exportSnapshot(t, viewer, doc.ID, saved.Version-1, documentcontent.Hash("Original body"), 403)
	previous := testHandler.cfg.OfficePreviewURL
	t.Cleanup(func() { testHandler.cfg.OfficePreviewURL = previous })
	converter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.URL.Path != "/forms/libreoffice/convert" {
			t.Error("converter received credentials or wrong route")
		}
		file, header, err := r.FormFile("files")
		if err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		defer file.Close()
		data, _ := io.ReadAll(file)
		if header.Filename != "document.docx" || !validDocumentDOCX(data) {
			t.Errorf("incorrect conversion input %s", header.Filename)
		}
		io.WriteString(w, "%PDF-1.7\nfixed export")
	}))
	defer converter.Close()
	testHandler.cfg.OfficePreviewURL = converter.URL
	result := testutil.Call(t, testHandler.ExportDocument, documentExportRequest(t, viewer, doc.ID, saved.Version, saved.SourceHash, documentExportDOCX(t))).Want(200)
	if result.Header().Get("Content-Type") != "application/pdf" || !strings.Contains(result.Body.String(), "fixed export") {
		t.Fatal("not a PDF response")
	}
	testutil.Call(t, testHandler.ExportDocument, documentExportRequest(t, viewer, doc.ID, saved.Version, saved.SourceHash, "not docx")).Want(422)
	testHandler.cfg.OfficePreviewURL = ""
	testutil.Call(t, testHandler.ExportDocument, documentExportRequest(t, viewer, doc.ID, saved.Version, saved.SourceHash, documentExportDOCX(t))).Want(503)
	if current := readContent(t, doc.ID); current.Version != saved.Version || current.Body != saved.Body {
		t.Fatal("export changed source")
	}
}
func TestDocumentExportRechecksPermissionAfterConversion(t *testing.T) {
	documentResourceStorage(t)
	doc := createTestDocument(t, "")
	current := readContent(t, doc.ID)
	viewer := newWorkspaceMember(t, "export-revoked")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	previous := testHandler.cfg.OfficePreviewURL
	t.Cleanup(func() { testHandler.cfg.OfficePreviewURL = previous })
	converter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
		io.WriteString(w, "%PDF-1.7\nprivate")
	}))
	defer converter.Close()
	testHandler.cfg.OfficePreviewURL = converter.URL
	response := testutil.Call(t, testHandler.ExportDocument, documentExportRequest(t, viewer, doc.ID, current.Version, current.SourceHash, documentExportDOCX(t))).Want(404)
	if strings.Contains(response.Body.String(), "%PDF") {
		t.Fatal("revoked viewer received PDF")
	}
}
func TestDocumentExportBackfillMissingAndChangedBytes(t *testing.T) {
	store := documentResourceStorage(t)
	doc := createTestDocument(t, "")
	id := documentResourceUpload(t, store, doc.ID, "before")
	body := "[resource](/api/attachments/" + id + "/download)"
	dbfx.Exec(t, "INSERT INTO document_version(workspace_id,issue_id,version,title,body,actor_type,action) VALUES($1,$2,90,'legacy',$3,'system','baseline')", testWorkspaceID, doc.ID, body)
	snapshot := exportSnapshot(t, testUserID, doc.ID, 90, documentcontent.Hash(body), 200)
	if len(snapshot.Resources) != 1 || snapshot.Resources[0].SizeBytes != 6 {
		t.Fatal("legacy resource not backfilled")
	}
	exportSnapshot(t, testUserID, doc.ID, 90, documentcontent.Hash(body), 200)
	var count int
	dbfx.QueryRow(t, "SELECT count(*) FROM document_version_resource WHERE issue_id=$1 AND version=90", doc.ID).Scan(&count)
	if count != 1 {
		t.Fatal("backfill is not idempotent")
	}
	store.Upload(context.Background(), "document-resource/"+id, []byte("change"), "image/png", "sample.png")
	exportSnapshot(t, testUserID, doc.ID, 90, documentcontent.Hash(body), 422)
	store.Delete(context.Background(), "document-resource/"+id)
	missing := exportSnapshot(t, testUserID, doc.ID, 90, documentcontent.Hash(body), 200)
	if len(missing.MissingResources) != 1 || missing.MissingResources[0] != id || len(missing.Resources) != 0 {
		t.Fatal("missing bytes were reported as complete")
	}
	testutil.Call(t, testHandler.ExportDocument, documentExportRequest(t, testUserID, doc.ID, 90, documentcontent.Hash(body), documentExportDOCX(t))).Want(422)
}

func TestDocumentExportPrivateConverter(t *testing.T) {
	url := os.Getenv("OFFICE_PREVIEW_URL")
	if url == "" {
		t.Skip("OFFICE_PREVIEW_URL is required for the private converter integration")
	}
	documentResourceStorage(t)
	doc := createTestDocument(t, "")
	snapshot := readContent(t, doc.ID)
	previous := testHandler.cfg.OfficePreviewURL
	testHandler.cfg.OfficePreviewURL = url
	t.Cleanup(func() { testHandler.cfg.OfficePreviewURL = previous })
	response := testutil.Call(t, testHandler.ExportDocument, documentExportRequest(t, testUserID, doc.ID, snapshot.Version, snapshot.SourceHash, documentExportDOCX(t))).Want(200)
	if !bytes.HasPrefix(response.Body.Bytes(), []byte("%PDF-")) || response.Body.Len() < 1000 {
		t.Fatal("private converter did not produce a PDF")
	}
	if evidence := os.Getenv("DOCUMENT_EXPORT_TEST_PDF"); evidence != "" {
		if err := os.WriteFile(evidence, response.Body.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDocumentExportResourceFixedBytesAndScope(t *testing.T) {
	store := documentResourceStorage(t)
	doc := createTestDocument(t, "")
	id := documentResourceUpload(t, store, doc.ID, "portable resource bytes")
	saved := commitContent(t, doc.ID, contentInput(readContent(t, doc.ID), "[resource](/api/attachments/"+id+"/download)"), 200)
	viewer := newWorkspaceMember(t, "resource-export-viewer")
	shareDocument(t, doc.ID, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	request := func(user, resource string) *http.Request {
		return withURLParams(newRequestAs(user, "GET", fmt.Sprintf("/api/documents/%s/exports/resources/%s?version=%d&source_hash=%s", doc.ID, resource, saved.Version, saved.SourceHash), nil), "id", doc.ID, "attachmentId", resource)
	}
	response := testutil.Call(t, testHandler.GetDocumentExportResource, request(viewer, id)).Want(200)
	if response.Body.String() != "portable resource bytes" || response.Header().Get("Cache-Control") != "no-store" || response.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatal("export did not return the fixed resource bytes safely")
	}
	other := documentResourceUpload(t, store, doc.ID, "not in snapshot")
	testutil.Call(t, testHandler.GetDocumentExportResource, request(viewer, other)).Want(404)
	commitContent(t, doc.ID, contentInput(saved, "new version"), 200)
	testutil.Call(t, testHandler.GetDocumentExportResource, request(viewer, id)).Want(403)
	testutil.Call(t, testHandler.GetDocumentExportResource, request(testUserID, id)).Want(200)
	shareDocument(t, doc.ID, "private", "view", nil, nil, 2, 200)
	testutil.Call(t, testHandler.GetDocumentExportResource, request(viewer, id)).Want(404)
}
