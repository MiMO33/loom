//go:build darwin

package gui

import (
	"bytes"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"

	"github.com/yetone/loom/internal/kanban"
)

//go:embed tray.png
var trayIcon []byte

//go:embed icon-1024.png
var appIconLarge []byte

//go:embed assets
var assets embed.FS

func appIconFor() []byte {
	if exe, err := os.Executable(); err == nil {
		if _, err := os.Stat(filepath.Join(filepath.Dir(exe), "..", "Resources", "Assets.car")); err == nil {
			return nil
		}
	}
	return appIconLarge
}

type host struct {
	app            *application.App
	panel          *application.WebviewWindow
	tray           *application.SystemTray
	manager        *kanban.Manager
	notifier       *notifier
	baseURL        string
	ready          chan struct{}
	once           sync.Once
	settingsMu     sync.RWMutex
	cachedSettings *kanban.Settings
	panelWidth     int
	panelHeight    int
	panelPage      int
	panelHiddenAt  atomic.Int64
}

func (h *host) currentSettings() kanban.Settings {
	if h.manager != nil {
		h.manager.Lock()
		s := h.manager.Store.Data.Settings.Normalized()
		h.manager.Unlock()
		return s
	}
	h.settingsMu.RLock()
	defer h.settingsMu.RUnlock()
	if h.cachedSettings != nil {
		return *h.cachedSettings
	}
	return (kanban.Settings{}).Normalized()
}

func (h *host) setCachedSettings(s kanban.Settings) {
	norm := s.Normalized()
	h.settingsMu.Lock()
	h.cachedSettings = &norm
	h.settingsMu.Unlock()
}

func (h *host) whenReady(fn func()) {
	go func() {
		<-h.ready
		fn()
	}()
}

func (h *host) webURL(pathAndQuery string) string {
	base := strings.TrimRight(h.baseURL, "/")
	if base == "" {
		base = "http://127.0.0.1:4310"
	}
	if pathAndQuery == "" || pathAndQuery == "/" {
		return base + "/"
	}
	if !strings.HasPrefix(pathAndQuery, "/") {
		pathAndQuery = "/" + pathAndQuery
	}
	return base + pathAndQuery
}

func (h *host) ShowMain() {
	h.ShowMainView("")
}

func (h *host) ShowTask(taskID string) {
	h.HidePanel()
	target := "/"
	if id := strings.TrimSpace(taskID); id != "" {
		target = "/?view=inbox&open=" + url.QueryEscape(id)
	}
	_ = h.OpenURL(h.webURL(target))
}

func formatTrayBadge(doing, waiting int) string {
	switch {
	case doing > 0 && waiting > 0:
		return fmt.Sprintf("⋯%d·%d", doing, waiting)
	case doing > 0:
		return fmt.Sprintf("⋯%d", doing)
	case waiting > 0:
		return strconv.Itoa(waiting)
	default:
		return ""
	}
}

func truncateTrayTitle(title string, maxWidth int) string {
	clean := strings.Join(strings.Fields(strings.TrimSpace(title)), " ")
	if clean == "" || maxWidth <= 0 {
		return ""
	}
	width := 0
	var b strings.Builder
	for i, r := range clean {
		w := 1
		if r > 0x7f {
			w = 2
		}
		if width+w > maxWidth {
			if i == 0 {
				return string(r) + "…"
			}
			return strings.TrimRight(b.String(), " ") + "…"
		}
		b.WriteRune(r)
		width += w
	}
	return b.String()
}

func formatTrayLabel(doing, waiting int, taskTitle string) string {
	badge := formatTrayBadge(doing, waiting)
	shortTitle := truncateTrayTitle(taskTitle, 24)
	switch {
	case badge != "" && shortTitle != "":
		return badge + " " + shortTitle
	case badge != "":
		return badge
	case shortTitle != "":
		return shortTitle
	default:
		return ""
	}
}

func resolveAppDir(cwd string) string {
	if cwd != "" && cwd != "/" {
		return cwd
	}
	if exe, err := os.Executable(); err == nil {
		if resolved, err := filepath.EvalSymlinks(exe); err == nil {
			exe = resolved
		}
		if strings.Contains(filepath.ToSlash(exe), ".app/Contents/MacOS/") {
			return filepath.Dir(filepath.Dir(filepath.Dir(filepath.Dir(exe))))
		}
		return filepath.Dir(exe)
	}
	return cwd
}

func registerPreviewHubAsync(baseURL, cwd string) {
	dir := resolveAppDir(cwd)
	go func() {
		payload, err := json.Marshal(map[string]string{
			"id":    "loom",
			"title": "Loom",
			"url":   baseURL,
			"cwd":   dir,
		})
		if err != nil {
			return
		}
		client := &http.Client{Timeout: 2 * time.Second}
		resp, err := client.Post("http://127.0.0.1:9000/api/register", "application/json", bytes.NewReader(payload))
		if err != nil {
			return
		}
		_ = resp.Body.Close()
	}()
}

func (h *host) ApplySettings(s kanban.Settings) {
	s = s.Normalized()
	h.setCachedSettings(s)
	setWindowZoom(h.panel, s.TextSize)
	z := zoomFactor(s.TextSize)
	payload, _ := json.Marshal(map[string]any{
		"theme":    s.Theme,
		"textSize": s.TextSize,
	})
	js := "window.dispatchEvent(new CustomEvent('loom:settings-changed', { detail: " + string(payload) + " }))"
	application.InvokeSync(func() {
		if h.panel != nil {
			h.fitPanelSync(h.panelPage, z)
			h.panel.ExecJS(js)
		}
	})
	if h.notifier != nil && s.NotifyTaskEnd != nil && *s.NotifyTaskEnd {
		h.notifier.ensureAuthorized(600 * time.Millisecond)
	}
}

func (h *host) NotifyProblem() string {
	if h.notifier == nil {
		return ""
	}
	return h.notifier.problem()
}

func (h *host) ChooseFolder(title string) (string, error) {
	application.InvokeSync(activateApp)
	d := h.app.Dialog.OpenFile().
		CanChooseDirectories(true).
		CanChooseFiles(false).
		CanCreateDirectories(true).
		SetTitle(title)
	return d.PromptForSingleSelection()
}

func (h *host) OpenFolder(path string) error {
	return h.app.Env.OpenFileManager(path, false)
}

func (h *host) OpenURL(u string) error {
	return h.app.Browser.OpenURL(u)
}

func (h *host) Copy(text string) bool {
	return h.app.Clipboard.SetText(text)
}

func CombinedHandler(apiHandler http.Handler) http.Handler {
	sub := staticFS()
	fileServer := application.AssetFileServerFS(sub)
	devProxy := os.Getenv("FRONTEND_DEVSERVER_URL") != ""
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/api" {
			apiHandler.ServeHTTP(w, r)
			return
		}
		if devProxy {
			fileServer.ServeHTTP(w, r)
			return
		}
		cleanPath := strings.TrimPrefix(filepath.Clean(r.URL.Path), "/")
		if cleanPath == "" || cleanPath == "." {
			cleanPath = "index.html"
		}
		if _, err := fs.Stat(sub, cleanPath); err == nil {
			fileServer.ServeHTTP(w, r)
			return
		}
		if b, err := fs.ReadFile(sub, "index.html"); err == nil {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write(b)
			return
		}
		http.NotFound(w, r)
	})
}

func listenLoopback() (net.Listener, int, error) {
	if p := os.Getenv("PORT"); p != "" {
		port, err := strconv.Atoi(p)
		if err != nil || port < 1024 || port > 65535 {
			return nil, 0, fmt.Errorf("PORT 必须是 1024–65535 的整数")
		}
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err != nil {
			return nil, 0, err
		}
		return ln, port, nil
	}
	if ln, err := net.Listen("tcp", "127.0.0.1:4310"); err == nil {
		return ln, 4310, nil
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, 0, err
	}
	return ln, ln.Addr().(*net.TCPAddr).Port, nil
}

// Run starts the macOS menu bar application (SystemTray + quick panel + local Web server).
// When openWeb is true, the default browser opens the Loom web page once started.
func Run(version string, openWeb bool) error {
	if devRole() == "backend" {
		return runDevBackend(version)
	}

	dataDir := kanban.DefaultDataDir()
	if runningAlready(dataDir, openWeb) {
		return nil
	}

	ln, port, err := listenLoopback()
	if err != nil {
		return err
	}
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	writeInstanceURL(dataDir, baseURL)
	cwd, _ := os.Getwd()
	registerPreviewHubAsync(baseURL, cwd)

	var manager *kanban.Manager
	var apiHandler http.Handler
	shellMode := devRole() == "shell"
	if shellMode {
		apiHandler = devShellAPIProxy()
	} else {
		manager, err = kanban.NewManager(kanban.ManagerOptions{
			AppRoot: cwd,
			DataDir: dataDir,
			URL:     baseURL,
			Version: version,
		})
		if err != nil {
			_ = ln.Close()
			return err
		}
	}

	h := &host{
		manager: manager,
		baseURL: baseURL,
		ready:   make(chan struct{}),
	}
	h.notifier = &notifier{h: h}
	if manager != nil {
		manager.OnTaskEnd = func(ev kanban.TaskNotifyEvent) {
			h.whenReady(func() {
				h.notifier.sendTaskEnd(ev)
			})
		}
		apiHandler = kanban.NewAPIHandler(manager, h)
	}

	handler := CombinedHandler(apiHandler)
	httpSrv := &http.Server{Handler: handler}
	go func() {
		_ = httpSrv.Serve(ln)
	}()
	if manager != nil {
		manager.Start()
	}
	if shellMode {
		startDevControl(h, baseURL)
	}

	h.app = application.New(application.Options{
		Name:        "Loom",
		Description: "macOS Agent 任务看板",
		Icon:        appIconFor(),
		Assets:      application.AssetOptions{Handler: kanban.OwnWindow(handler)},
		Mac:         application.MacOptions{ActivationPolicy: application.ActivationPolicyAccessory},
		OnShutdown: func() {
			clearInstanceURL(dataDir)
			if manager != nil {
				manager.Close()
			}
			_ = httpSrv.Close()
		},
		ErrorHandler: func(err error) {
			log.Println("loom:", err)
		},
	})

	h.app.Event.RegisterApplicationEventHook(events.Mac.ApplicationShouldHandleReopen, func(e *application.ApplicationEvent) {
		h.ShowMain()
		e.Cancel()
	})

	h.panel = h.makePanel()

	menu := h.app.NewMenu()
	menu.Add("打开 Loom 网页").OnClick(func(*application.Context) { h.ShowMain() })
	menu.Add("派发新任务…").OnClick(func(*application.Context) { h.ShowPanel("compose") })
	menu.Add("设置…").OnClick(func(*application.Context) {
		h.ShowMainView("settings")
	})
	statusItem := menu.Add("状态：空闲").SetEnabled(false)
	menu.AddSeparator()
	menu.Add("版本 " + version).SetEnabled(false)
	menu.Add("退出 Loom").OnClick(func(*application.Context) { h.app.Quit() })

	h.tray = h.app.SystemTray.New()
	h.tray.SetTooltip("Loom · Agent 任务看板")
	h.tray.SetTemplateIcon(trayIcon)
	h.tray.SetMenu(menu)
	h.tray.AttachWindow(h.panel).WindowOffset(6)
	h.tray.OnClick(func() {
		h.togglePanel()
	})

	trayRefreshCh := make(chan struct{}, 1)
	if manager != nil && manager.FeishuTasks != nil {
		manager.FeishuTasks.SetOnChange(func() {
			select {
			case trayRefreshCh <- struct{}{}:
			default:
			}
		})
	}

	go func() {
		<-h.ready
		updateStatus := func(lastKey *string) {
			doing, waiting := 0, 0
			currentTaskTitle := ""
			if manager != nil {
				manager.Lock()
				for _, t := range manager.Store.Data.Tasks {
					switch t.Status {
					case kanban.StatusDoing:
						doing++
					case kanban.StatusWaiting:
						waiting++
					}
				}
				manager.Unlock()
				if manager.FeishuTasks != nil {
					_, currentTaskTitle = manager.FeishuTasks.CurrentMenuBarTask()
				}
			} else if d, w, s, ok := devBoardSummary(); ok {
				doing, waiting = d, w
				if s != nil {
					h.setCachedSettings(*s)
				}
				currentTaskTitle = devFeishuCurrentTask()
			} else {
				return
			}
			label := "状态：空闲"
			tooltipParts := []string{"Loom"}
			if doing > 0 || waiting > 0 {
				label = fmt.Sprintf("执行中 %d · 待确认 %d", doing, waiting)
				tooltipParts = append(tooltipParts, label)
			}
			if currentTaskTitle != "" {
				tooltipParts = append(tooltipParts, currentTaskTitle)
			}
			tooltip := "Loom · Agent 任务看板"
			if len(tooltipParts) > 1 {
				tooltip = strings.Join(tooltipParts, " · ")
			}
			trayText := formatTrayLabel(doing, waiting, currentTaskTitle)
			key := label + "\x00" + tooltip + "\x00" + trayText
			if key != *lastKey {
				*lastKey = key
				l, tip, b := label, tooltip, trayText
				application.InvokeAsync(func() {
					statusItem.SetLabel(l)
					h.tray.SetLabel(b)
					h.tray.SetTooltip(tip)
					menu.Update()
				})
			}
		}
		lastKey := ""
		updateStatus(&lastKey)
		ticker := time.NewTicker(2 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				updateStatus(&lastKey)
			case <-trayRefreshCh:
				updateStatus(&lastKey)
			}
		}
	}()

	h.app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		configurePanelWebView(h.panel)
		var initSettings kanban.Settings
		if manager != nil {
			manager.Lock()
			initSettings = manager.Store.Data.Settings.Normalized()
			manager.Unlock()
		} else if _, _, s, ok := devBoardSummary(); ok && s != nil {
			initSettings = *s
			h.setCachedSettings(initSettings)
		} else {
			initSettings = h.currentSettings()
		}
		setWindowZoom(h.panel, initSettings.TextSize)
		initZoom := zoomFactor(initSettings.TextSize)
		application.InvokeSync(func() {
			if h.panel != nil {
				h.fitPanelSync(panelStart, initZoom)
			}
		})
		h.once.Do(func() { close(h.ready) })
		if initSettings.NotifyTaskEnd != nil && *initSettings.NotifyTaskEnd {
			go h.notifier.allowed()
		}
	})

	if openWeb {
		h.whenReady(func() { h.ShowMain() })
	}
	if OpenPanel {
		h.whenReady(func() { h.ShowPanel(OpenPanelTab) })
	}

	return h.app.Run()
}

// RunServe runs only the loopback HTTP server in the foreground (for headless/CLI server mode).
func RunServe(version string) error {
	dataDir := kanban.DefaultDataDir()
	ln, port, err := listenLoopback()
	if err != nil {
		return err
	}
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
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
	defer manager.Close()
	manager.Start()
	fmt.Printf("Loom：%s\n数据目录：%s\n", baseURL, dataDir)
	handler := CombinedHandler(kanban.NewAPIHandler(manager, nil))
	return http.Serve(ln, handler)
}
