//go:build dev && darwin

package gui

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"

	"github.com/yetone/loom/internal/kanban"
)

func staticFS() fs.FS {
	_, file, _, _ := runtime.Caller(0)
	return os.DirFS(filepath.Join(filepath.Dir(file), "assets"))
}

func devRole() string { return os.Getenv("LOOM_DEV_ROLE") }

func devToken() string { return os.Getenv("LOOM_DEV_TOKEN") }

var backendClient = &http.Client{Transport: &http.Transport{
	DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		var d net.Dialer
		deadline := time.Now().Add(15 * time.Second)
		for {
			c, err := d.DialContext(ctx, network, addr)
			if err == nil || time.Now().After(deadline) {
				return c, err
			}
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(100 * time.Millisecond):
			}
		}
	},
}}

type devRetryKey struct{}

const devOwnWindowHeader = "X-Loom-Dev-Own-Window"
const devControlTokenHeader = "X-Loom-Dev-Token"

func devShellAPIProxy() http.Handler {
	target := &url.URL{Scheme: "http", Host: os.Getenv("LOOM_DEV_BACKEND")}
	p := httputil.NewSingleHostReverseProxy(target)
	p.Transport = backendClient.Transport
	origDirector := p.Director
	token := devToken()
	p.Director = func(req *http.Request) {
		origDirector(req)
		if token != "" && kanban.IsOwnWindow(req.Context()) {
			req.Header.Set(devOwnWindowHeader, token)
		} else {
			req.Header.Del(devOwnWindowHeader)
		}
	}
	p.ErrorHandler = func(rw http.ResponseWriter, r *http.Request, err error) {
		n, _ := r.Context().Value(devRetryKey{}).(int)
		if (r.Method == http.MethodGet || r.Method == http.MethodHead) && n < 3 && r.Context().Err() == nil {
			p.ServeHTTP(rw, r.WithContext(context.WithValue(r.Context(), devRetryKey{}, n+1)))
			return
		}
		rw.WriteHeader(http.StatusBadGateway)
	}
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		// Wails WebView requests can carry a body with ContentLength == 0;
		// ReverseProxy drops 0-length bodies unless marked unknown (-1).
		if r.ContentLength == 0 && r.Body != nil && r.Body != http.NoBody && r.Method != http.MethodGet && r.Method != http.MethodHead {
			r.ContentLength = -1
		}
		p.ServeHTTP(rw, r)
	})
}

func wrapDevBackendAPI(next http.Handler) http.Handler {
	token := devToken()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got := r.Header.Get(devOwnWindowHeader)
		r.Header.Del(devOwnWindowHeader)
		if token != "" && subtle.ConstantTimeCompare([]byte(got), []byte(token)) == 1 {
			kanban.OwnWindow(next).ServeHTTP(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

type remoteDesktop struct {
	addr  string
	token string
}

var controlHTTPClient = &http.Client{}

func (c remoteDesktop) callJSON(method, path string, in any, out any) error {
	if c.addr == "" {
		return errors.New("dev control address not configured")
	}
	var body *bytes.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	} else {
		body = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, "http://"+c.addr+path, body)
	if err != nil {
		return err
	}
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.token != "" {
		req.Header.Set(devControlTokenHeader, c.token)
	}
	res, err := controlHTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode >= 400 {
		var errBody struct {
			Error string `json:"error"`
		}
		_ = json.NewDecoder(res.Body).Decode(&errBody)
		if errBody.Error != "" {
			return errors.New(errBody.Error)
		}
		return fmt.Errorf("dev control %s %s: status %d", method, path, res.StatusCode)
	}
	if out != nil {
		return json.NewDecoder(res.Body).Decode(out)
	}
	return nil
}

func (c remoteDesktop) ChooseFolder(title string) (string, error) {
	var res struct {
		Path string `json:"path"`
	}
	err := c.callJSON(http.MethodPost, "/choose-folder", map[string]string{"title": title}, &res)
	return res.Path, err
}

func (c remoteDesktop) OpenFolder(path string) error {
	return c.callJSON(http.MethodPost, "/open-folder", map[string]string{"path": path}, nil)
}

func (c remoteDesktop) OpenURL(u string) error {
	return c.callJSON(http.MethodPost, "/open-url", map[string]string{"url": u}, nil)
}

func (c remoteDesktop) ShowMainView(view string) {
	_ = c.callJSON(http.MethodPost, "/show-main-view", map[string]string{"view": view}, nil)
}

func (c remoteDesktop) ShowTask(taskID string) {
	_ = c.callJSON(http.MethodPost, "/show-task", map[string]string{"taskId": taskID}, nil)
}

func (c remoteDesktop) ShowPanel(tab string) {
	_ = c.callJSON(http.MethodPost, "/show-panel", map[string]string{"tab": tab}, nil)
}

func (c remoteDesktop) HidePanel() {
	_ = c.callJSON(http.MethodPost, "/hide-panel", nil, nil)
}

func (c remoteDesktop) FitPanel(height int) {
	_ = c.callJSON(http.MethodPost, "/fit-panel", map[string]int{"height": height}, nil)
}

func (c remoteDesktop) Copy(text string) bool {
	var res struct {
		Copied bool `json:"copied"`
	}
	if err := c.callJSON(http.MethodPost, "/copy", map[string]string{"text": text}, &res); err != nil {
		return false
	}
	return res.Copied
}

func (c remoteDesktop) ApplySettings(s kanban.Settings) {
	_ = c.callJSON(http.MethodPost, "/apply-settings", s, nil)
}

func (c remoteDesktop) NotifyProblem() string {
	var res struct {
		Problem string `json:"problem"`
	}
	if err := c.callJSON(http.MethodGet, "/notify-problem", nil, &res); err != nil {
		return ""
	}
	return res.Problem
}

func (c remoteDesktop) notifyTaskEnd(ev kanban.TaskNotifyEvent) {
	_ = c.callJSON(http.MethodPost, "/task-end", ev, nil)
}

func (c remoteDesktop) notifyBackendReady() {
	_ = c.callJSON(http.MethodPost, "/backend-ready", nil, nil)
}

func runDevBackend(version string) error {
	addr := os.Getenv("LOOM_DEV_BACKEND")
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	baseURL := os.Getenv("LOOM_DEV_BASE_URL")
	if baseURL == "" {
		baseURL = "http://" + ln.Addr().String()
	}
	dataDir := kanban.DefaultDataDir()
	cwd, _ := os.Getwd()

	manager, err := kanban.NewManager(kanban.ManagerOptions{
		AppRoot: cwd,
		DataDir: dataDir,
		URL:     baseURL,
		Version: version,
	})
	if err != nil {
		_ = ln.Close()
		return err
	}

	desktop := remoteDesktop{
		addr:  os.Getenv("LOOM_DEV_CONTROL"),
		token: devToken(),
	}
	manager.OnTaskEnd = func(ev kanban.TaskNotifyEvent) {
		go desktop.notifyTaskEnd(ev)
	}

	apiHandler := wrapDevBackendAPI(kanban.NewAPIHandler(manager, desktop))
	httpSrv := &http.Server{Handler: CombinedHandler(apiHandler)}

	manager.Start()
	serveErr := make(chan error, 1)
	go func() {
		err := httpSrv.Serve(ln)
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErr <- err
		}
	}()
	go desktop.notifyBackendReady()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	select {
	case err := <-serveErr:
		manager.Close()
		return err
	case <-sigCh:
		manager.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(ctx)
		return nil
	}
}

func writeControlJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func startDevControl(h *host, baseURL string) {
	addr := os.Getenv("LOOM_DEV_CONTROL")
	if addr == "" {
		return
	}
	token := devToken()
	mux := http.NewServeMux()

	mux.HandleFunc("GET /base-url", func(w http.ResponseWriter, r *http.Request) {
		writeControlJSON(w, http.StatusOK, map[string]string{"url": baseURL})
	})

	mux.HandleFunc("POST /choose-folder", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Title string `json:"title"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		p, err := h.ChooseFolder(in.Title)
		if err != nil {
			writeControlJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		writeControlJSON(w, http.StatusOK, map[string]string{"path": p})
	})

	mux.HandleFunc("POST /open-folder", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Path string `json:"path"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		if err := h.OpenFolder(in.Path); err != nil {
			writeControlJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /open-url", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			URL string `json:"url"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		if err := h.OpenURL(in.URL); err != nil {
			writeControlJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /show-main-view", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			View string `json:"view"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		h.ShowMainView(in.View)
		writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /show-task", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			TaskID string `json:"taskId"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		h.ShowTask(in.TaskID)
		writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /show-panel", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Tab string `json:"tab"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		h.ShowPanel(in.Tab)
		writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /hide-panel", func(w http.ResponseWriter, r *http.Request) {
		h.HidePanel()
		writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /fit-panel", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Height int `json:"height"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		h.FitPanel(in.Height)
		writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /copy", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Text string `json:"text"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		writeControlJSON(w, http.StatusOK, map[string]bool{"copied": h.Copy(in.Text)})
	})

	mux.HandleFunc("POST /apply-settings", func(w http.ResponseWriter, r *http.Request) {
		var s kanban.Settings
		if err := json.NewDecoder(r.Body).Decode(&s); err != nil {
			writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		h.whenReady(func() {
			h.ApplySettings(s)
		})
		writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("GET /notify-problem", func(w http.ResponseWriter, r *http.Request) {
		writeControlJSON(w, http.StatusOK, map[string]string{"problem": h.NotifyProblem()})
	})

	mux.HandleFunc("POST /task-end", func(w http.ResponseWriter, r *http.Request) {
		var ev kanban.TaskNotifyEvent
		if err := json.NewDecoder(r.Body).Decode(&ev); err != nil {
			writeControlJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		h.whenReady(func() {
			h.notifier.sendTaskEnd(ev)
		})
		writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /backend-ready", func(w http.ResponseWriter, r *http.Request) {
		h.whenReady(func() {
			application.InvokeAsync(func() {
				const js = "window.dispatchEvent(new CustomEvent('loom:dev-reload'))"
				if h.panel != nil {
					h.panel.ExecJS(js)
				}
			})
		})
		writeControlJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if token != "" && subtle.ConstantTimeCompare([]byte(r.Header.Get(devControlTokenHeader)), []byte(token)) != 1 {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, r)
	})

	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Println("dev control:", err)
		return
	}
	go func() {
		if err := http.Serve(ln, handler); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Println("dev control:", err)
		}
	}()
}

func devBoardSummary() (doing, waiting int, settings *kanban.Settings, ok bool) {
	backend := os.Getenv("LOOM_DEV_BACKEND")
	if backend == "" {
		return 0, 0, nil, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+backend+"/api/board", nil)
	if err != nil {
		return 0, 0, nil, false
	}
	res, err := backendClient.Do(req)
	if err != nil {
		return 0, 0, nil, false
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return 0, 0, nil, false
	}
	var board kanban.Board
	if err := json.NewDecoder(res.Body).Decode(&board); err != nil {
		return 0, 0, nil, false
	}
	for _, t := range board.Tasks {
		switch t.Status {
		case kanban.StatusDoing:
			doing++
		case kanban.StatusWaiting:
			waiting++
		}
	}
	s := board.Settings.Normalized()
	return doing, waiting, &s, true
}

func devFeishuCurrentTask() string {
	backend := os.Getenv("LOOM_DEV_BACKEND")
	if backend == "" {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+backend+"/api/feishu-tasks", nil)
	if err != nil {
		return ""
	}
	res, err := backendClient.Do(req)
	if err != nil {
		return ""
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return ""
	}
	var snap kanban.FeishuTasksSnapshot
	if err := json.NewDecoder(res.Body).Decode(&snap); err != nil || !snap.Configured {
		return ""
	}
	if snap.PinnedID != "" {
		for _, item := range snap.Tracker {
			if item.ID == snap.PinnedID {
				return item.Title
			}
			for _, child := range item.Children {
				if child.ID == snap.PinnedID {
					return child.Title
				}
			}
		}
		for _, todo := range snap.Todos {
			if todo.ID == snap.PinnedID {
				return todo.Title
			}
		}
	}
	for _, item := range snap.Tracker {
		if item.Status == "进行中" || item.Status == "审阅中" {
			return item.Title
		}
	}
	if len(snap.Todos) > 0 {
		return snap.Todos[0].Title
	}
	if len(snap.Tracker) > 0 {
		return snap.Tracker[0].Title
	}
	return ""
}
