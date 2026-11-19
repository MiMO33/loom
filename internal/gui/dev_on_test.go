//go:build dev && darwin

package gui

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/yetone/loom/internal/kanban"
)

func TestDevShellProxyPreservesOwnWindowAndZeroLengthBody(t *testing.T) {
	t.Setenv("LOOM_DEV_TOKEN", "test-secret-token")

	backend := httptest.NewServer(wrapDevBackendAPI(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if kanban.IsOwnWindow(r.Context()) {
			_, _ = io.WriteString(w, "own:"+string(body))
			return
		}
		_, _ = io.WriteString(w, "ext:"+string(body))
	})))
	defer backend.Close()

	t.Setenv("LOOM_DEV_BACKEND", strings.TrimPrefix(backend.URL, "http://"))
	proxy := devShellAPIProxy()

	// 1. Wails OwnWindow request with ContentLength == 0 should forward body and OwnWindow mark.
	req := httptest.NewRequest(http.MethodPost, "/api/tasks", strings.NewReader(`{"title":"demo"}`))
	req.ContentLength = 0
	rec := httptest.NewRecorder()
	kanban.OwnWindow(proxy).ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != `own:{"title":"demo"}` {
		t.Fatalf("unexpected own-window proxy response: code=%d body=%q", rec.Code, rec.Body.String())
	}

	// 2. Non-OwnWindow request spoofing the internal header must be stripped.
	spoofReq := httptest.NewRequest(http.MethodPost, "/api/tasks", strings.NewReader(`{"title":"x"}`))
	spoofReq.Header.Set(devOwnWindowHeader, "test-secret-token")
	spoofRec := httptest.NewRecorder()
	proxy.ServeHTTP(spoofRec, spoofReq)
	if spoofRec.Code != http.StatusOK || spoofRec.Body.String() != `ext:{"title":"x"}` {
		t.Fatalf("unexpected spoof proxy response: code=%d body=%q", spoofRec.Code, spoofRec.Body.String())
	}
}
