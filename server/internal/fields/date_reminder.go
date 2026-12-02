package fields

import (
	"fmt"
	"regexp"
	"time"
)

// DateReminder is shared by every nonempty cell in a date column.
// Identity and start time are assigned by the collection handler, never clients.
type DateReminder struct {
	DaysBefore int    `json:"days_before"`
	Time       string `json:"time"`
	Timezone   string `json:"timezone"`
	Key        string `json:"key,omitempty"`
	StartsAt   string `json:"starts_at,omitempty"`
}

func ValidateDateReminder(kind string, rule *DateReminder) error {
	if rule == nil {
		return nil
	}
	if kind != "date" {
		return fmt.Errorf("only date fields accept reminders")
	}
	if rule.DaysBefore < 0 || rule.DaysBefore > 365 {
		return fmt.Errorf("days_before must be 0 to 365")
	}
	if !regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`).MatchString(rule.Time) {
		return fmt.Errorf("reminder time must be HH:mm")
	}
	if rule.Timezone == "" || rule.Timezone == "Local" {
		return fmt.Errorf("an explicit timezone is required")
	}
	if _, err := time.LoadLocation(rule.Timezone); err != nil {
		return fmt.Errorf("invalid reminder timezone")
	}
	return nil
}
