package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/multica-ai/multica/server/internal/fields"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestCollectionReminderAllReadersOnce(t *testing.T) {
	c := newCollection(t, t.Name())
	dbfx.Cleanup(t, `DELETE FROM collection_reminder_delivery WHERE collection_id=$1`, c)
	dbfx.Cleanup(t, `DELETE FROM inbox_item WHERE details->>'collection_id'=$1`, c)
	_, outsider, viewer := privateAgentTestFixture(t)
	shareCollection(t, c, "private", "view", nil, []map[string]string{{"user_id": viewer, "role": "view"}}, 1, 200)
	var field struct {
		ID     string
		Config map[string]any
	}
	createField(t, c, map[string]any{"name": "Due", "type": "date"}).Want(201).JSON(&field)
	tomorrow := time.Now().UTC().AddDate(0, 0, 2).Format("2006-01-02")
	r := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": "Renewal", "fields": fmt.Sprintf(`{%q:%q}`, field.ID, tomorrow)})
	neighbor := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": "No reminder", "fields": fmt.Sprintf(`{%q:%q}`, field.ID, tomorrow)})
	ruleInput := &fields.DateReminder{DaysBefore: 1, Time: "09:30", Timezone: "Asia/Kuala_Lumpur", Key: "spoof", StartsAt: "2000-01-01T00:00:00Z"}
	setCellReminder(t, c, r, field.ID, tomorrow, ruleInput, "").Want(200)
	rule := readCellReminder(t, r, field.ID)
	if rule == nil || rule.Key == "spoof" || rule.StartsAt == "2000-01-01T00:00:00Z" {
		t.Fatal("client controlled identity")
	}
	// A future reminder is not sent early.
	if err := testHandler.deliverCollectionReminders(context.Background(), time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	var count int
	dbfx.QueryRow(t, `SELECT count(*) FROM inbox_item WHERE details->>'record_id'=$1`, r).Scan(&count)
	if count != 0 {
		t.Fatalf("sent early: %d", count)
	}
	due, _ := time.Parse(time.RFC3339, tomorrow+"T01:30:00Z")
	due = due.AddDate(0, 0, -1)
	for i := 0; i < 2; i++ {
		if err := testHandler.deliverCollectionReminders(context.Background(), due); err != nil {
			t.Fatal(err)
		}
	}
	for _, person := range []string{testUserID, viewer} {
		dbfx.QueryRow(t, `SELECT count(*) FROM inbox_item WHERE details->>'record_id'=$1 AND recipient_id=$2 AND type='collection_date_reminder' AND issue_id IS NULL`, r, person).Scan(&count)
		if count != 1 {
			t.Fatalf("recipient %s: %d", person, count)
		}
	}
	dbfx.QueryRow(t, `SELECT count(*) FROM inbox_item WHERE details->>'record_id'=$1 AND recipient_id=$2`, r, outsider).Scan(&count)
	if count != 0 {
		t.Fatal("outsider received private record")
	}
	// Renaming preserves receipt identity. Archiving inbox rows must not re-arm.
	patchField(t, c, field.ID, map[string]any{"name": "Renamed"}).Want(200)
	setCellReminder(t, c, r, field.ID, tomorrow, ruleInput, rule.Key).Want(200)
	if readCellReminder(t, r, field.ID).Key != rule.Key {
		t.Fatal("unchanged cell rule rearmed")
	}
	dbfx.QueryRow(t, `SELECT count(*) FROM inbox_item WHERE details->>'record_id'=$1`, neighbor).Scan(&count)
	if count != 0 {
		t.Fatal("reminder leaked to another row")
	}

	dbfx.Exec(t, `UPDATE inbox_item SET archived=true WHERE details->>'record_id'=$1`, r)
	if err := testHandler.deliverCollectionReminders(context.Background(), due.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	dbfx.QueryRow(t, `SELECT count(*) FROM inbox_item WHERE details->>'record_id'=$1`, r).Scan(&count)
	if count != 2 {
		t.Fatalf("repeat fanout: %d", count)
	}
	// Revocation applies to archived lists, item reads, and unread badges.
	var inboxID string
	dbfx.QueryRow(t, `SELECT id::text FROM inbox_item WHERE details->>'record_id'=$1 AND recipient_id=$2`, r, viewer).Scan(&inboxID)
	read := func(handler func(http.ResponseWriter, *http.Request), path string) *testutil.Response {
		req := inboxRequest("GET", path, testWorkspaceID)
		req.Header.Set("X-User-ID", viewer)
		return testutil.Call(t, inboxWorkspaceHandler(handler), req).Want(200)
	}
	if !strings.Contains(read(testHandler.ListArchivedInbox, "/api/inbox/archived").Body.String(), r) {
		t.Fatal("reader could not see reminder")
	}
	shareCollection(t, c, "private", "view", nil, nil, 2, 200)
	for _, handler := range []func(http.ResponseWriter, *http.Request){testHandler.ListArchivedInbox, testHandler.ListArchivedInboxPage} {
		if strings.Contains(read(handler, "/api/inbox/archived").Body.String(), r) {
			t.Fatal("revoked archived reminder remains visible")
		}
	}
	req := inboxRequest("POST", "/api/inbox/"+inboxID+"/unarchive", testWorkspaceID)
	req.Header.Set("X-User-ID", viewer)
	testutil.Call(t, inboxWorkspaceHandler(testHandler.UnarchiveInboxItem), withURLParam(req, "id", inboxID)).Want(404)
	dbfx.Exec(t, `UPDATE inbox_item SET archived=false WHERE id=$1`, inboxID)
	if strings.Contains(read(testHandler.ListInbox, "/api/inbox").Body.String(), r) {
		t.Fatal("revoked active reminder remains visible")
	}
	var unread struct {
		Count int `json:"count"`
	}
	read(testHandler.CountUnreadInbox, "/api/inbox/unread-count").JSON(&unread)
	if unread.Count != 0 {
		t.Fatalf("revoked reminder counted: %d", unread.Count)
	}

}

func TestCollectionReminderSkipsInactiveAndPastRules(t *testing.T) {
	c := newCollection(t, t.Name())
	dbfx.Cleanup(t, `DELETE FROM collection_reminder_delivery WHERE collection_id=$1`, c)
	dbfx.Cleanup(t, `DELETE FROM inbox_item WHERE details->>'collection_id'=$1`, c)
	var field struct{ ID string }
	createField(t, c, map[string]any{"name": "Due", "type": "date"}).Want(201).JSON(&field)
	for _, state := range []string{"past", "deleted", "archived_field", "archived_table", "empty"} {
		t.Run(state, func(t *testing.T) {
			date := time.Now().AddDate(0, 0, 2).Format("2006-01-02")
			if state == "past" {
				date = "2000-01-01"
			}
			if state == "empty" {
				date = ""
			}
			r := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": state, "fields": fmt.Sprintf(`{%q:%q}`, field.ID, date)})
			if date != "" {
				setCellReminder(t, c, r, field.ID, date, &fields.DateReminder{Time: "09:00", Timezone: "UTC"}, "").Want(200)
			}

			defer dbfx.Exec(t, `DELETE FROM record WHERE id=$1`, r)
			switch state {
			case "deleted":
				dbfx.Exec(t, `UPDATE record SET deleted_at=now() WHERE id=$1`, r)
			case "archived_field":
				dbfx.Exec(t, `UPDATE collection_field SET archived_at=now() WHERE id=$1`, field.ID)
				defer dbfx.Exec(t, `UPDATE collection_field SET archived_at=NULL WHERE id=$1`, field.ID)
			case "archived_table":
				dbfx.Exec(t, `UPDATE collection SET archived_at=now() WHERE id=$1`, c)
				defer dbfx.Exec(t, `UPDATE collection SET archived_at=NULL WHERE id=$1`, c)
			}
			if err := testHandler.deliverCollectionReminders(context.Background(), time.Now().AddDate(0, 0, 3)); err != nil {
				t.Fatal(err)
			}
			var n int
			dbfx.QueryRow(t, `SELECT count(*) FROM inbox_item WHERE details->>'record_id'=$1`, r).Scan(&n)
			if n != 0 {
				t.Fatal("inactive/past rule sent")
			}
		})
	}
}

func TestCollectionReminderCalendarBoundaryAndDisabledRule(t *testing.T) {
	c := newCollection(t, t.Name())
	dbfx.Cleanup(t, `DELETE FROM collection_reminder_delivery WHERE collection_id=$1`, c)
	dbfx.Cleanup(t, `DELETE FROM inbox_item WHERE details->>'collection_id'=$1`, c)
	// The previous calendar day is already on summer time in New York.
	config := `{"days_before":1,"time":"09:00","timezone":"America/New_York","key":"boundary","starts_at":"2027-01-01T00:00:00Z"}`
	f := dbfx.Insert(t, "collection_field", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "name": "Due", "type": "date", "config": `{}`})
	r := dbfx.Insert(t, "record", testutil.Cols{"workspace_id": testWorkspaceID, "collection_id": c, "title": "DST", "fields": fmt.Sprintf(`{%q:"2027-03-15"}`, f), "reminders": fmt.Sprintf(`{%q:%s}`, f, config)})
	due, _ := time.Parse(time.RFC3339, "2027-03-14T13:00:00Z")
	count := func() int {
		var n int
		dbfx.QueryRow(t, `SELECT count(*) FROM collection_reminder_delivery WHERE record_id=$1`, r).Scan(&n)
		return n
	}
	if err := testHandler.deliverCollectionReminders(context.Background(), due.Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	if count() != 0 {
		t.Fatal("timezone fired early")
	}
	if err := testHandler.deliverCollectionReminders(context.Background(), due); err != nil {
		t.Fatal(err)
	}
	if count() != 1 {
		t.Fatal("timezone deadline did not fire")
	}
	setCellReminder(t, c, r, f, "2027-03-15", nil, "boundary").Want(200)
	dbfx.Exec(t, `UPDATE record SET fields=jsonb_build_object($1::text,'2027-03-16') WHERE id=$2`, f, r)
	if err := testHandler.deliverCollectionReminders(context.Background(), due.AddDate(0, 0, 2)); err != nil {
		t.Fatal(err)
	}
	if count() != 1 {
		t.Fatal("disabled rule fired")
	}
}

func setCellReminder(t *testing.T, c, r, f, date string, rule *fields.DateReminder, key string) *testutil.Response {
	t.Helper()
	req := withURLParams(newRequest("PUT", "/api/collections/records/fields", map[string]any{"value": date, "reminder": rule, "expected_reminder_key": key}), "collectionID", c, "recordID", r, "fieldID", f)
	return testutil.Call(t, testHandler.SetCollectionRecordField, req)
}
func readCellReminder(t *testing.T, r, f string) *fields.DateReminder {
	t.Helper()
	var raw []byte
	dbfx.QueryRow(t, `SELECT reminders->$1 FROM record WHERE id=$2`, f, r).Scan(&raw)
	if len(raw) == 0 {
		return nil
	}
	var rule fields.DateReminder
	if err := json.Unmarshal(raw, &rule); err != nil {
		t.Fatal(err)
	}
	return &rule
}

func TestCollectionCellReminderUpdatesAndClearsAtomically(t *testing.T) {
	c := newCollection(t, t.Name())
	var f struct{ ID string }
	createField(t, c, map[string]any{"name": "Due", "type": "date"}).Want(201).JSON(&f)
	r := newRecord(t, c, "One date")
	date := time.Now().UTC().AddDate(0, 0, 2).Format("2006-01-02")
	rule := &fields.DateReminder{Time: "09:00", Timezone: "UTC"}
	setCellReminder(t, c, r, f.ID, date, rule, "").Want(200)
	old := readCellReminder(t, r, f.ID)
	rule.DaysBefore = 1
	setCellReminder(t, c, r, f.ID, date, rule, "stale").Want(409)
	if readCellReminder(t, r, f.ID).Key != old.Key {
		t.Fatal("stale edit changed reminder")
	}
	setCellReminder(t, c, r, f.ID, date, rule, old.Key).Want(200)
	if readCellReminder(t, r, f.ID).Key == old.Key {
		t.Fatal("changed rule kept old identity")
	}
	req := withURLParams(newRequest("PUT", "/", map[string]any{"value": nil, "expected_value": date}), "collectionID", c, "recordID", r, "fieldID", f.ID)
	testutil.Call(t, testHandler.SetCollectionRecordField, req).Want(200)
	if readCellReminder(t, r, f.ID) != nil {
		t.Fatal("clearing date retained reminder")
	}
	createField(t, c, map[string]any{"name": "Obsolete column setting", "type": "date", "config": map[string]any{"date_reminder": rule}}).Want(400)
	setCellReminder(t, c, r, f.ID, date, rule, "").Want(200)
	patchField(t, c, f.ID, map[string]any{"type": "text"}).Want(200)
	if readCellReminder(t, r, f.ID) != nil {
		t.Fatal("non-date conversion retained reminder")
	}

}
