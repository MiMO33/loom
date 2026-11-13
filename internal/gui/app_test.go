//go:build darwin

package gui

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCombinedHandlerDevServerProxy(t *testing.T) {
	devSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript")
		_, _ = io.WriteString(w, "/* vite:"+r.URL.Path+" */")
	}))
	defer devSrv.Close()

	t.Setenv("FRONTEND_DEVSERVER_URL", devSrv.URL)

	apiHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "api-ok:"+r.URL.Path)
	})
	handler := CombinedHandler(apiHandler)

	// Non-API module requests (such as /src/main.tsx or /@vite/client) should be proxied to Vite dev server.
	req := httptest.NewRequest(http.MethodGet, "/src/main.tsx", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != "/* vite:/src/main.tsx */" {
		t.Fatalf("unexpected dev proxy response: status=%d body=%q", rec.Code, rec.Body.String())
	}

	// API requests must still route to the backend API handler.
	apiReq := httptest.NewRequest(http.MethodGet, "/api/state", nil)
	apiRec := httptest.NewRecorder()
	handler.ServeHTTP(apiRec, apiReq)
	if apiRec.Code != http.StatusOK || apiRec.Body.String() != "api-ok:/api/state" {
		t.Fatalf("unexpected api response: status=%d body=%q", apiRec.Code, apiRec.Body.String())
	}
}
