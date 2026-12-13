package main

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDashboardBoundary(t *testing.T) {
	const parent = "https://coding.test.ts.net"
	const origin = parent + ":8798"
	app := new(Module).handler("owner", parent, origin)
	for _, tc := range []struct {
		login, source string
		code          int
	}{
		{"", origin, 403}, {"other", origin, 403}, {"owner", parent, 403}, {"owner", origin, 400},
	} {
		req := httptest.NewRequest("POST", "/api/key", strings.NewReader("{}"))
		req.Header.Set("Tailscale-User-Login", tc.login)
		req.Header.Set("Origin", tc.source)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		app.ServeHTTP(rec, req)
		if rec.Code != tc.code {
			t.Fatalf("%+v got %d", tc, rec.Code)
		}
		if tc.login == "owner" && rec.Header().Get("Content-Security-Policy") != "frame-ancestors "+parent {
			t.Fatal("incorrect embedding policy")
		}
	}
}
