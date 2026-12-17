package service

import (
	"context"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

func TestAtomicDocumentCreateRepairsCounterAndRollsBackWithCaller(t *testing.T) {
	pool := newResolveOriginatorPool(t)
	ctx := context.Background()
	fixture := testutil.New(pool, "", "")
	suffix := util.UUIDToString(dbid.NewV7())
	user := fixture.Insert(t, "user", testutil.Cols{"name": "copy owner", "email": suffix + "@example.test"})
	workspace := fixture.Insert(t, "workspace", testutil.Cols{"name": "copy workspace", "slug": suffix})
	fixture = testutil.New(pool, workspace, user)
	fixture.InsertNoID(t, "member", testutil.Cols{"workspace_id": workspace, "user_id": user, "role": "owner"}, "workspace_id=$1 AND user_id=$2", workspace, user)
	fixture.Issue(t, "occupied number", testutil.Cols{"number": 5})
	fixture.Exec(t, "UPDATE workspace SET issue_counter=4 WHERE id=$1", workspace)
	queries := db.New(pool)
	svc := NewIssueService(queries, pool, nil, nil, nil)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	created, err := svc.CreateDocumentInTransaction(ctx, tx, IssueCreateParams{Kind: "doc", WorkspaceID: util.MustParseUUID(workspace), DocumentOwnerID: util.MustParseUUID(user), Title: "Private copy", Status: "draft", Priority: "none", CreatorType: "member", CreatorID: util.MustParseUUID(user)})
	if err != nil {
		t.Fatal(err)
	}
	if created.Issue.Number != 6 {
		t.Fatalf("counter repair allocated %d", created.Issue.Number)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	var count, counter int
	fixture.QueryRow(t, "SELECT count(*) FROM issue WHERE id=$1", created.Issue.ID).Scan(&count)
	fixture.QueryRow(t, "SELECT issue_counter FROM workspace WHERE id=$1", workspace).Scan(&counter)
	if count != 0 || counter != 4 {
		t.Fatalf("outer rollback leaked issue/counter: %d/%d", count, counter)
	}
}
