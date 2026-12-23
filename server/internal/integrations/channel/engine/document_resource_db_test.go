package engine

import (
	"context"
	"crypto/sha256"
	"fmt"
	"testing"

	"github.com/multica-ai/multica/server/internal/integrations/channel"
	"github.com/multica-ai/multica/server/internal/storage"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestDocumentMediaBindCapturesResourcesAtomically(t *testing.T) {
	pool := sessionPersistenceTestDB(t)
	f := seedSessionPersistenceFixture(t, pool)
	fx := testutil.New(pool, util.UUIDToString(f.workspaceID), util.UUIDToString(f.userID))
	t.Setenv("LOCAL_UPLOAD_DIR", t.TempDir())
	store := storage.NewLocalStorageFromEnv()
	session := NewChatSession(db.New(pool), pool, channel.TypeFeishu, SessionTitles{}, store, "", "")
	ctx := context.Background()
	for _, missing := range []bool{false, true} {
		t.Run(fmt.Sprint("missing=", missing), func(t *testing.T) {
			doc := fx.Issue(t, "Channel document", testutil.Cols{"kind": "doc", "status": "draft", "description": "Before"})
			docID, err := util.ParseUUID(doc)
			if err != nil {
				t.Fatal(err)
			}
			message, err := session.AppendUserMessage(ctx, AppendInput{SessionID: f.sessionID, Sender: f.userID, Body: "file", MediaPendingSeconds: 60})
			if err != nil {
				t.Fatal(err)
			}
			data := []byte("channel document bytes")
			key := "channel-document/" + doc
			url := store.ObjectURL(key)
			if !missing {
				url, err = store.Upload(ctx, key, data, "text/plain", "sample.txt")
				if err != nil {
					t.Fatal(err)
				}
			}
			seedPendingMediaObject(t, pool, f, message.MessageID, key, url, "pending")
			err = session.BindMediaRefs(ctx, BindMediaInput{MessageID: message.MessageID, SessionID: f.sessionID, WorkspaceID: f.workspaceID, Sender: f.userID, IssueID: docID, MediaRefs: []channel.MediaRef{{Type: channel.MsgTypeFile, StorageKey: key, StorageURL: url, Filename: "sample.txt", MimeType: "text/plain", SizeBytes: int64(len(data))}}})
			if missing {
				if err == nil {
					t.Fatal("missing resource accepted")
				}
				var body string
				fx.QueryRow(t, "SELECT description FROM issue WHERE id=$1", doc).Scan(&body)
				if body != "Before" {
					t.Fatal("resource failure committed body")
				}
				var count int
				fx.QueryRow(t, "SELECT count(*) FROM attachment WHERE issue_id=$1", doc).Scan(&count)
				if count != 0 {
					t.Fatal("resource failure committed attachment")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var hash string
			fx.QueryRow(t, "SELECT content_sha256 FROM document_version_resource WHERE issue_id=$1", doc).Scan(&hash)
			if hash != fmt.Sprintf("%x", sha256.Sum256(data)) {
				t.Fatal("channel body version omitted exact resource")
			}
		})
	}
}
