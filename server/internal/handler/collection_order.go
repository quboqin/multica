package handler

import (
	"net/http"
	"slices"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// MoveCollectionRecord changes sibling order without changing parent links.
func (h *Handler) MoveCollectionRecord(w http.ResponseWriter, r *http.Request) {
	collection, ok := h.loadCollection(w, r)
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "recordID"), "record_id")
	if !ok {
		return
	}
	var req struct {
		TargetID  string `json:"target_id"`
		Placement string `json:"placement"`
	}
	if !decodeCollectionBody(w, r, &req) {
		return
	}
	target, ok := parseUUIDOrBadRequest(w, req.TargetID, "target_id")
	if !ok {
		return
	}
	if target == id || (req.Placement != "before" && req.Placement != "after") {
		writeError(w, 400, "choose another sibling and before or after")
		return
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, 500, "failed to move record")
		return
	}
	defer tx.Rollback(r.Context())
	q := h.Queries.WithTx(tx)
	if _, err = q.LockCollection(r.Context(), db.LockCollectionParams{WorkspaceID: collection.WorkspaceID, ID: collection.ID}); err != nil {
		writeError(w, 404, "collection not found")
		return
	}
	var parent pgtype.UUID
	if err = tx.QueryRow(r.Context(), "SELECT parent_id FROM record WHERE workspace_id=$1 AND collection_id=$2 AND id=$3 AND deleted_at IS NULL", collection.WorkspaceID, collection.ID, id).Scan(&parent); err != nil {
		writeError(w, 404, "record not found")
		return
	}
	rows, err := tx.Query(r.Context(), "SELECT id FROM record WHERE workspace_id=$1 AND collection_id=$2 AND parent_id IS NOT DISTINCT FROM $3::uuid AND deleted_at IS NULL ORDER BY position,created_at DESC,id DESC", collection.WorkspaceID, collection.ID, parent)
	if err != nil {
		writeError(w, 500, "failed to read siblings")
		return
	}
	order := []pgtype.UUID{}
	for rows.Next() {
		var sibling pgtype.UUID
		if err = rows.Scan(&sibling); err != nil {
			rows.Close()
			writeError(w, 500, "failed to read sibling")
			return
		}
		if sibling != id {
			order = append(order, sibling)
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		writeError(w, 500, "failed to read siblings")
		return
	}
	at := slices.Index(order, target)
	if at < 0 {
		writeError(w, 400, "target must be a live sibling in this collection")
		return
	}
	if req.Placement == "after" {
		at++
	}
	order = slices.Insert(order, at, id)
	// Renumber in one transaction so repeated moves never exhaust fractional gaps.
	if _, err = tx.Exec(r.Context(), `UPDATE record r SET position=s.ordinality,revision=r.revision+1,updated_at=now()
		FROM unnest($3::uuid[]) WITH ORDINALITY AS s(id,ordinality)
		WHERE r.workspace_id=$1 AND r.collection_id=$2 AND r.id=s.id AND r.position IS DISTINCT FROM s.ordinality::double precision`, collection.WorkspaceID, collection.ID, order); err != nil {
		writeError(w, 500, "failed to save order")
		return
	}
	record, err := q.GetCollectionRecord(r.Context(), db.GetCollectionRecordParams{WorkspaceID: collection.WorkspaceID, CollectionID: collection.ID, ID: id})
	if err != nil {
		writeError(w, 500, "failed to read moved record")
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		writeError(w, 500, "failed to commit order")
		return
	}
	h.respondCollectionRecord(w, r, record, 200)
}
