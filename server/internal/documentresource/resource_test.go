package documentresource

import (
	"strings"
	"testing"
)

func TestImageMIMEHandlesLongSVGPrologWithoutGuessingRasterType(t *testing.T) {
	for _, tc := range []struct {
		mime, body string
		valid      bool
	}{
		{"image/svg+xml", "<?xml version=\"1.0\"?><!--" + strings.Repeat("comment ", 2000) + "--><svg xmlns=\"http://www.w3.org/2000/svg\"></svg>", true},
		{"image/svg+xml", "<html><svg/></html>", false},
		{"image/svg+xml", "<svg xmlns=\"https://wrong.example\"/>", false},
		{"image/png", "<svg/>", false},
		{"image/png", "\x89PNG\r\n\x1a\n", true},
	} {
		if got := documentImageBytesMatch(strings.NewReader(tc.body), tc.mime); got != tc.valid {
			t.Errorf("%s validity=%v, want %v", tc.mime, got, tc.valid)
		}
	}
}
