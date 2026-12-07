package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/storage"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// CaptureDocumentResources must run in the writer's transaction, after the
// issue write has captured its version and before that transaction commits.
func CaptureDocumentResources(ctx context.Context, q *db.Queries, store storage.Storage, issue db.Issue) error {
	if issue.Kind != "doc" {
		return nil
	}
	version, err := q.GetCurrentDocumentVersion(ctx, db.GetCurrentDocumentVersionParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID})
	if err != nil {
		return err
	}
	_, err = CaptureDocumentVersionResources(ctx, q, store, version, false)
	return err
}

// Missing resources are tolerated only during historical backfill. They never
// receive invented checksums or substitute bytes from another attachment.
func CaptureDocumentVersionResources(ctx context.Context, q *db.Queries, store storage.Storage, version db.DocumentVersion, allowMissing bool) ([]string, error) {
	ids, err := documentcontent.DocumentResourceIDs(version.Body)
	if err != nil {
		return nil, err
	}
	missing := []string{}
	source, err := documentcontent.Parse(version.Body)
	if err != nil {
		return nil, err
	}
	if err := documentcontent.ValidateDiagrams(source); err != nil {
		return nil, err
	}
	sceneIDs := map[string]bool{}
	for _, id := range documentcontent.SceneAttachmentIDs(source) {
		sceneIDs[id] = true
	}
	for _, id := range ids {
		attachmentID, err := util.ParseUUID(id)
		if err != nil {
			return nil, err
		}
		att, err := q.GetAttachmentForDocumentResource(ctx, db.GetAttachmentForDocumentResourceParams{WorkspaceID: version.WorkspaceID, ID: attachmentID})
		if errors.Is(err, pgx.ErrNoRows) && allowMissing {
			missing = append(missing, id)
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("document resource %s unavailable: %w", id, err)
		}
		if err := documentcontent.ValidateSceneResourceMIME(source, id, att.ContentType); err != nil {
			return nil, err
		}
		if store == nil {
			return nil, errors.New("document resource storage unavailable")
		}
		key := store.KeyFromURL(att.Url)
		if key == "" {
			return nil, errors.New("document resource has no storage key")
		}
		metadata, err := q.FindDocumentResourceMetadata(ctx, db.FindDocumentResourceMetadataParams{WorkspaceID: version.WorkspaceID, AttachmentID: attachmentID})
		hash := ""
		if err == nil {
			if metadata.StorageKey != key || metadata.SizeBytes != att.SizeBytes || metadata.ContentType != att.ContentType || metadata.Filename != att.Filename {
				return nil, errors.New("immutable document resource metadata changed")
			}
			hash = metadata.ContentSha256
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
		if hash == "" || sceneIDs[id] || allowMissing {
			reader, err := store.GetReader(ctx, key)
			if err != nil {
				if allowMissing {
					missing = append(missing, id)
					continue
				}
				return nil, fmt.Errorf("document resource bytes unavailable: %w", err)
			}
			digest := sha256.New()
			limited := io.LimitReader(reader, att.SizeBytes+1)
			prefix := make([]byte, 512)
			prefixSize, prefixErr := io.ReadFull(limited, prefix)
			if prefixErr != nil && prefixErr != io.EOF && prefixErr != io.ErrUnexpectedEOF {
				reader.Close()
				return nil, prefixErr
			}
			if sceneIDs[id] && !documentImageBytesMatch(prefix[:prefixSize], att.ContentType) {
				reader.Close()
				return nil, errors.New("whiteboard image bytes do not match MIME type")
			}
			digest.Write(prefix[:prefixSize])
			n, readErr := io.Copy(digest, limited)
			n += int64(prefixSize)
			closeErr := reader.Close()
			if err := errors.Join(readErr, closeErr); err != nil {
				return nil, err
			}
			if n != att.SizeBytes {
				return nil, errors.New("document resource size does not match stored bytes")
			}
			actualHash := hex.EncodeToString(digest.Sum(nil))
			if hash != "" && hash != actualHash {
				return nil, errors.New("immutable document resource bytes changed")
			}
			hash = actualHash
		} else {
			reader, err := store.GetReader(ctx, key)
			if err != nil {
				return nil, fmt.Errorf("document resource bytes unavailable: %w", err)
			}
			if err := reader.Close(); err != nil {
				return nil, err
			}
		}
		if err := q.CreateDocumentVersionResource(ctx, db.CreateDocumentVersionResourceParams{
			WorkspaceID: version.WorkspaceID, IssueID: version.IssueID, Version: version.Version,
			AttachmentID: attachmentID, StorageKey: key, ContentSha256: hash, Filename: att.Filename, ContentType: att.ContentType, SizeBytes: att.SizeBytes,
		}); err != nil {
			return nil, err
		}
	}
	return missing, nil
}

func documentImageBytesMatch(prefix []byte, mime string) bool {
	if mime != "image/svg+xml" {
		return strings.HasPrefix(mime, "image/") && http.DetectContentType(prefix) == mime
	}
	decoder := xml.NewDecoder(bytes.NewReader(prefix))
	for {
		token, err := decoder.Token()
		if err != nil {
			return false
		}
		if root, ok := token.(xml.StartElement); ok {
			return root.Name.Local == "svg" && (root.Name.Space == "" || root.Name.Space == "http://www.w3.org/2000/svg")
		}
	}
}

// DocumentAttachmentIsReferenced also covers versions created before resource
// backfill. The SQL candidate filter is followed by the same parser as capture.
func DocumentAttachmentIsReferenced(ctx context.Context, q *db.Queries, att db.Attachment) (bool, error) {
	referenced, err := q.DocumentResourceIsReferenced(ctx, db.DocumentResourceIsReferencedParams{WorkspaceID: att.WorkspaceID, AttachmentID: att.ID})
	if err != nil || referenced {
		return referenced, err
	}
	id := util.UUIDToString(att.ID)
	versions, err := q.ListDocumentVersionsForResource(ctx, db.ListDocumentVersionsForResourceParams{WorkspaceID: att.WorkspaceID, AttachmentIDText: id})
	if err != nil {
		return false, err
	}
	for _, version := range versions {
		ids, err := documentcontent.DocumentResourceIDs(version.Body)
		if err != nil {
			return false, err
		}
		for _, candidate := range ids {
			if candidate == id {
				return true, nil
			}
		}
	}
	return false, nil
}
