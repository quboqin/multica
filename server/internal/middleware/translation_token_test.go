package middleware

import (
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTranslationTokenRejectsWrites(t *testing.T) {
	for _, method := range []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"} {
		t.Run(method, func(t *testing.T) {
			handler := Auth(db.New(&fakeTaskTokenDB{t: t, translation: true}), nil, nil, nil)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
			request := httptest.NewRequest(method, "/api/issues", nil)
			request.Header.Set("Authorization", "Bearer "+ttTestToken)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			want := 403
			if method == "GET" || method == "HEAD" {
				want = 204
			}
			if response.Code != want {
				t.Fatalf("status %d, want %d", response.Code, want)
			}
		})
	}
}
