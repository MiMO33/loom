//go:build darwin

package gui

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wailsapp/wails/v3/pkg/application"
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

func TestPanelOptionsAndFrame(t *testing.T) {
	opts := panelOptions("preview")
	if opts.URL != "/?mode=panel&tab=preview" {
		t.Fatalf("unexpected panel URL: %q", opts.URL)
	}
	if !opts.Frameless || !opts.AlwaysOnTop || opts.HideOnEscape || !opts.HideOnFocusLost {
		t.Fatalf("panel window options unexpected popover flags: %+v", opts)
	}
	if opts.Mac.WindowClass != application.MacWindowClassPanel || !opts.Mac.PanelPreferences.NonActivating {
		t.Fatalf("expected non-activating mac panel, got %+v", opts.Mac)
	}
	wantBehavior := application.MacWindowCollectionBehaviorCanJoinAllSpaces | application.MacWindowCollectionBehaviorFullScreenAuxiliary
	if opts.Mac.CollectionBehavior&wantBehavior != wantBehavior {
		t.Fatalf("panel collection behavior missing space flags: %v", opts.Mac.CollectionBehavior)
	}

	w, h := panelFrame(120, 1.0, 900)
	if w != panelWidth || h != panelMin {
		t.Fatalf("expected clamped min frame (%d,%d), got (%d,%d)", panelWidth, panelMin, w, h)
	}
	w, h = panelFrame(900, 1.0, 900)
	if w != panelWidth || h != panelMax {
		t.Fatalf("expected clamped max frame (%d,%d), got (%d,%d)", panelWidth, panelMax, w, h)
	}

	composeOpts := panelOptions("compose")
	if composeOpts.URL != "/?mode=panel&tab=compose" {
		t.Fatalf("unexpected compose panel URL: %q", composeOpts.URL)
	}
	if got := normalizePanelTab(" compose "); got != "compose" {
		t.Fatalf("normalizePanelTab(compose) = %q, want %q", got, "compose")
	}
	if got := normalizePanelTab("tasks"); got != "tasks" {
		t.Fatalf("normalizePanelTab(tasks) = %q, want %q", got, "tasks")
	}
	if got := normalizePanelTab("unknown"); got != "" {
		t.Fatalf("normalizePanelTab(unknown) = %q, want empty", got)
	}
}

func TestFormatTrayBadge(t *testing.T) {
	cases := []struct {
		doing, waiting int
		want           string
	}{
		{0, 0, ""},
		{0, 2, "2"},
		{1, 0, "⋯1"},
		{2, 3, "⋯2·3"},
	}
	for _, c := range cases {
		if got := formatTrayBadge(c.doing, c.waiting); got != c.want {
			t.Fatalf("formatTrayBadge(%d,%d) = %q, want %q", c.doing, c.waiting, got, c.want)
		}
	}
}

func TestFormatTrayLabel(t *testing.T) {
	cases := []struct {
		doing, waiting int
		title          string
		want           string
	}{
		{0, 0, "", ""},
		{0, 0, "[0042] 技术学习", "[0042] 技术学习"},
		{1, 0, "[0042] 技术学习", "⋯1 [0042] 技术学习"},
		{0, 2, "[0044] 12-24 阶段性成果汇报", "2 [0044] 12-24 阶段性成果…"},
		{0, 0, "  Vendor   的内容要做缓存\n", "Vendor 的内容要做缓存"},
	}
	for _, c := range cases {
		if got := formatTrayLabel(c.doing, c.waiting, c.title); got != c.want {
			t.Fatalf("formatTrayLabel(%d,%d,%q) = %q, want %q", c.doing, c.waiting, c.title, got, c.want)
		}
	}
}

func TestNotifyRunningPanel(t *testing.T) {
	var gotHeader string
	var gotTab string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/panel/show" {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		gotHeader = r.Header.Get("X-Agent-Kanban")
		var in struct {
			Tab string `json:"tab"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		gotTab = in.Tab
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	notifyRunningPanel(srv.URL, "preview")
	if gotHeader != "1" || gotTab != "preview" {
		t.Fatalf("unexpected handover: header=%q tab=%q", gotHeader, gotTab)
	}
}
