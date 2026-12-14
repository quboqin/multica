package documentresource

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/documentcontent"
	"github.com/multica-ai/multica/server/internal/storage"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

var ErrPersistence = errors.New("document resource persistence failed")

// CaptureDocumentResources must run in the writer's transaction, after the
// issue write has captured its version and before that transaction commits.
func CaptureDocumentResources(ctx context.Context, q *db.Queries, store storage.Storage, issue db.Issue) error {
	if issue.Kind != "doc" {
		return nil
	}
	version, err := q.GetCurrentDocumentVersion(ctx, db.GetCurrentDocumentVersionParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID})
	if err != nil {
		return fmt.Errorf("%w: %w", ErrPersistence, err)
	}
	_, err = CaptureDocumentVersionResources(ctx, q, store, version, false)
	return err
}

// Missing resources are tolerated only during historical backfill. They never
// receive invented checksums or substitute bytes from another attachment.
func CaptureDocumentVersionResources(ctx context.Context, q *db.Queries, store storage.Storage, version db.DocumentVersion, allowMissing bool) ([]string, error) {
	return captureDocumentVersionResources(ctx, q, store, version, allowMissing, nil)
}

type resourceValidation struct {
	attachmentID string
	storageKey   string
	contentType  string
	contentHash  string
	sizeBytes    int64
}

type lockedResource struct {
	attachment db.Attachment
	hash       string
}

type backfillCache struct {
	validated map[resourceValidation]bool
	locked    map[string]lockedResource
}

func captureDocumentVersionResources(ctx context.Context, q *db.Queries, store storage.Storage, version db.DocumentVersion, allowMissing bool, cache *backfillCache) ([]string, error) {
	ids, err := documentcontent.DocumentResourceIDs(version.Body)
	if err != nil {
		return nil, err
	}
	missing := []string{}
	source, err := documentcontent.Parse(version.Body)
	if err != nil {
		return nil, err
	}
	if allowMissing {
		err = documentcontent.ValidateStoredDiagrams(source)
	} else {
		err = documentcontent.ValidateDiagrams(source)
	}
	if err != nil {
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
		cacheKey := util.UUIDToString(version.WorkspaceID) + "/" + id
		var cached lockedResource
		var cachedLive bool
		if cache != nil {
			cached, cachedLive = cache.locked[cacheKey]
		}
		att := cached.attachment
		if !cachedLive {
			att, err = q.GetAttachmentForDocumentResource(ctx, db.GetAttachmentForDocumentResourceParams{WorkspaceID: version.WorkspaceID, ID: attachmentID})
		}
		live := err == nil
		if errors.Is(err, pgx.ErrNoRows) && store != nil {
			retained, retainedErr := q.FindDocumentResourceInIssue(ctx, db.FindDocumentResourceInIssueParams{WorkspaceID: version.WorkspaceID, IssueID: version.IssueID, AttachmentID: attachmentID})
			if retainedErr == nil {
				att, err = SnapshotAttachment(retained, store), nil
			} else if !errors.Is(retainedErr, pgx.ErrNoRows) {
				return nil, fmt.Errorf("%w: %w", ErrPersistence, retainedErr)
			}
		}
		if errors.Is(err, pgx.ErrNoRows) && allowMissing {
			missing = append(missing, id)
			continue
		}
		if err != nil {
			if !errors.Is(err, pgx.ErrNoRows) {
				return nil, fmt.Errorf("%w: %w", ErrPersistence, err)
			}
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
		hash := cached.hash
		if !cachedLive {
			hash, err = PinnedSHA256(ctx, q, att, key)
			if err != nil {
				return nil, err
			}
		}
		validation := resourceValidation{id, key, att.ContentType, hash, att.SizeBytes}
		var imageValidated, alreadyValidated bool
		if cache != nil {
			imageValidated, alreadyValidated = cache.validated[validation]
		}
		if !alreadyValidated || (sceneIDs[id] && !imageValidated) {
			// A restore must verify the historical bytes before publishing a new version.
			if hash == "" || sceneIDs[id] || allowMissing || version.RestoredFrom.Valid {
				reader, err := store.GetReader(ctx, key)
				if err != nil {
					if allowMissing {
						missing = append(missing, id)
						continue
					}
					return nil, fmt.Errorf("document resource bytes unavailable: %w", err)
				}
				digest := sha256.New()
				limited := &io.LimitedReader{R: reader, N: att.SizeBytes + 1}
				if sceneIDs[id] && !documentImageBytesMatch(io.TeeReader(limited, digest), att.ContentType) {
					reader.Close()
					return nil, errors.New("whiteboard image bytes do not match MIME type")
				}
				_, readErr := io.Copy(digest, limited)
				n := att.SizeBytes + 1 - limited.N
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
			if cache != nil {
				validation.contentHash = hash
				cache.validated[validation] = imageValidated || sceneIDs[id]
			}
		}
		if err := q.CreateDocumentVersionResource(ctx, db.CreateDocumentVersionResourceParams{
			WorkspaceID: version.WorkspaceID, IssueID: version.IssueID, Version: version.Version,
			AttachmentID: attachmentID, StorageKey: key, ContentSha256: hash, Filename: att.Filename, ContentType: att.ContentType, SizeBytes: att.SizeBytes,
		}); err != nil {
			return nil, fmt.Errorf("%w: %w", ErrPersistence, err)
		}
		// Only live rows are protected by our transaction's SHARE lock. A
		// retained snapshot must still be resolved within each referring issue.
		if cache != nil && live {
			cache.locked[cacheKey] = lockedResource{att, hash}
		}
	}
	return missing, nil
}

// PinnedSHA256 checks the immutable metadata for an already authorized attachment.
// An upload that has never been referenced by a saved version has no digest yet.
func PinnedSHA256(ctx context.Context, q *db.Queries, att db.Attachment, key string) (string, error) {
	metadata, err := q.FindDocumentResourceMetadata(ctx, db.FindDocumentResourceMetadataParams{WorkspaceID: att.WorkspaceID, AttachmentID: att.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("%w: %w", ErrPersistence, err)
	}
	if metadata.StorageKey != key || metadata.SizeBytes != att.SizeBytes || metadata.ContentType != att.ContentType || metadata.Filename != att.Filename {
		return "", errors.New("immutable document resource metadata changed")
	}
	return metadata.ContentSha256, nil
}

// SnapshotAttachment resolves an already-authorized document resource without
// recreating upload ownership or changing the persisted source identity.
func SnapshotAttachment(resource db.DocumentVersionResource, store storage.Storage) db.Attachment {
	return db.Attachment{ID: resource.AttachmentID, WorkspaceID: resource.WorkspaceID,
		IssueID: resource.IssueID, Filename: resource.Filename, ContentType: resource.ContentType,
		SizeBytes: resource.SizeBytes, Url: store.ObjectURL(resource.StorageKey),
		CreatedAt: resource.CreatedAt, UploaderType: "system"}
}

// BackfillBeforeAttachmentDeletion runs inside the owner deletion transaction,
// while attachment metadata and bytes are still available. Missing legacy bytes
// stay missing; no replacement object or checksum is fabricated.
func BackfillBeforeAttachmentDeletion(ctx context.Context, q *db.Queries, store storage.Storage, attachments []db.Attachment) error {
	versions := map[string]db.DocumentVersion{}
	for _, att := range attachments {
		rows, err := q.ListDocumentVersionsForResource(ctx, db.ListDocumentVersionsForResourceParams{WorkspaceID: att.WorkspaceID, AttachmentIDText: util.UUIDToString(att.ID)})
		if err != nil {
			return err
		}
		for _, row := range rows {
			versions[util.UUIDToString(row.IssueID)+fmt.Sprint(row.Version)] = row
		}
	}
	keys := make([]string, 0, len(versions))
	for key := range versions {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	// Attachment objects are immutable. Reuse successful byte validation only
	// within this deletion transaction; scene validation can strengthen it later.
	cache := &backfillCache{validated: map[resourceValidation]bool{}, locked: map[string]lockedResource{}}
	for _, key := range keys {
		if _, err := captureDocumentVersionResources(ctx, q, store, versions[key], true, cache); err != nil {
			return err
		}
	}
	return nil
}

func documentImageBytesMatch(reader io.Reader, mime string) bool {
	if mime != "image/svg+xml" {
		prefix := make([]byte, 512)
		n, err := io.ReadFull(reader, prefix)
		return (err == nil || err == io.EOF || err == io.ErrUnexpectedEOF) && strings.HasPrefix(mime, "image/") && http.DetectContentType(prefix[:n]) == mime
	}
	decoder := xml.NewDecoder(reader)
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
