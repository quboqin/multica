package fields

import (
	"testing"
)

func TestDateReminderValidation(t *testing.T) {
	rule := DateReminder{DaysBefore: 1, Time: "09:00", Timezone: "America/New_York"}
	if err := ValidateDateReminder("date", &rule); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []DateReminder{{DaysBefore: -1, Time: "09:00", Timezone: "UTC"}, {Time: "25:00", Timezone: "UTC"}, {Time: "09:00", Timezone: "Local"}, {Time: "09:00", Timezone: "missing/zone"}} {
		if ValidateDateReminder("date", &bad) == nil {
			t.Fatal(bad)
		}
	}
	if ValidateDateReminder("number", &rule) == nil {
		t.Fatal("numeric reminder accepted")
	}
}
