package service

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/util"
)

// CreateDocumentInTransaction shares the ordinary creation guards and numbering,
// while letting a copy commit its attachment bindings and receipt atomically.
// The caller owns commit and must publish only after that commit succeeds.
func (s *IssueService) CreateDocumentInTransaction(ctx context.Context, tx pgx.Tx, p IssueCreateParams) (IssueCreateResult, error) {
	if p.Kind != "doc" || p.AssigneeID.Valid || p.OriginID.Valid || p.SourceContext != nil || len(p.AttachmentIDs) != 0 {
		return IssueCreateResult{}, errors.New("atomic document creation cannot enqueue work or bind uploads after commit")
	}
	for attempt := 0; attempt < 2; attempt++ {
		savepoint, err := tx.Begin(ctx)
		if err != nil {
			return IssueCreateResult{}, err
		}
		result, err := s.createInTransaction(ctx, savepoint, p, IssueCreateOpts{})
		if err == nil {
			return result, savepoint.Commit(ctx)
		}
		if rollbackErr := savepoint.Rollback(ctx); rollbackErr != nil {
			return IssueCreateResult{}, rollbackErr
		}
		// The receipt/resource transaction remains usable after the failed INSERT.
		// Repair the same proven counter drift as Create, before one retry.
		if attempt == 0 && healIssueCounterAfterCollision(ctx, s.Queries.WithTx(tx), p.WorkspaceID, err) {
			continue
		}
		return result, err
	}
	return IssueCreateResult{}, errors.New("document counter retry exhausted")
}

func (s *IssueService) PublishDocumentCreated(result IssueCreateResult, opts IssueCreateOpts) {
	actor := opts.ActorID
	if actor == "" {
		actor = util.UUIDToString(result.Issue.CreatorID)
	}
	s.publishIssueCreated(result.Issue, result.Attachments, result.Labels, result.Issue.CreatorType, actor, opts)
	s.captureCreatedAnalytics(result.Issue, result.Issue.CreatorType, actor, opts)
}
