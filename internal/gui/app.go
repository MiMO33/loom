//go:build darwin

package gui

import (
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
	main           *application.WebviewWindow
	taskWins       map[string]*application.WebviewWindow
	tray           *application.SystemTray
	manager        *kanban.Manager
	notifier       *notifier
	closing        atomic.Bool
	ready          chan struct{}
	once           sync.Once
	settingsMu     sync.RWMutex
	cachedSettings *kanban.Settings
	panelWidth     int
	panelHeight    int
	panelPage      int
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

func (h *host) anyWindowOpen() bool {
	return application.InvokeSyncWithResult(func() bool {
		if h.main != nil && windowOpen(h.main) {
			return true
		}
		for _, w := range h.taskWins {
			if w != nil && windowOpen(w) {
				return true
			}
		}
		return false
	})
}

func (h *host) ShowMain() {
	application.InvokeSync(func() {
		h.hidePanelSync()
		h.openMain()
	})
}

func (h *host) ShowTask(taskID string) {
	application.InvokeSync(func() {
		h.hidePanelSync()
		if taskID != "" {
			if w := h.taskWins[taskID]; w != nil && windowOpen(w) {
				h.syncDock(true)
				showHere(w)
				return
			}
		}
		h.openMain()
		if h.main != nil && taskID != "" {
			b, _ := json.Marshal(taskID)
			h.main.ExecJS(fmt.Sprintf("window.dispatchEvent(new CustomEvent('loom:open-task', { detail: %s }))", string(b)))
		}
	})
}

func (h *host) openMain() {
	h.closing.Store(false)
	if h.main == nil {
		return
	}
	h.syncDock(true)
	showHere(h.main)
}

func (h *host) reopenMain() {
	if h.main == nil || !windowOpen(h.main) {
		h.openMain()
		return
	}
	h.closing.Store(false)
	activateApp()
}

func (h *host) hideMain() {
	application.InvokeSync(func() {
		if h.main != nil {
			h.main.Hide()
		}
	})
	h.syncDock(h.anyWindowOpen())
}

func (h *host) syncDock(shown bool) {
	dockMode := h.currentSettings().Dock
	full := application.InvokeSyncWithResult(func() bool {
		if h.main != nil && h.main.IsFullscreen() {
			return true
		}
		for _, w := range h.taskWins {
			if w != nil && w.IsFullscreen() {
				return true
			}
		}
		return false
	})
	inDock := dockMode == "always" || (dockMode == "window" && shown) || full
	setDockVisible(inDock, shown)
}

func (h *host) ApplySettings(s kanban.Settings) {
	s = s.Normalized()
	h.setCachedSettings(s)
	setWindowZoom(h.main, s.TextSize)
	setWindowZoom(h.panel, s.TextSize)
	z := zoomFactor(s.TextSize)
	application.InvokeSync(func() {
		if h.panel != nil {
			h.fitPanelSync(h.panelPage, z)
		}
	})
	for _, w := range application.InvokeSyncWithResult(func() []*application.WebviewWindow {
		wins := make([]*application.WebviewWindow, 0, len(h.taskWins))
		for _, w := range h.taskWins {
			if w != nil {
				wins = append(wins, w)
			}
		}
		return wins
	}) {
		setWindowZoom(w, s.TextSize)
	}
	h.syncDock(h.anyWindowOpen())
	if h.notifier != nil && s.NotifyTaskEnd != nil && *s.NotifyTaskEnd {
		go h.notifier.allowed()
	}
}

func (h *host) NotifyProblem() string {
	if h.notifier == nil {
		return ""
	}
	return h.notifier.problem()
}

func (h *host) leaveFullscreenThenHide() {
	h.closing.Store(true)
	application.InvokeSync(func() {
		if h.main != nil {
			h.main.UnFullscreen()
		}
	})
	time.AfterFunc(3*time.Second, func() {
		if h.closing.Swap(false) {
			application.InvokeAsync(h.hideMain)
		}
	})
}

func (h *host) ChooseFolder(title string) (string, error) {
	d := h.app.Dialog.OpenFile().
		CanChooseDirectories(true).
		CanChooseFiles(false).
		CanCreateDirectories(true).
		SetTitle(title)
	if w := application.InvokeSyncWithResult(func() *application.WebviewWindow {
		if cur, ok := h.app.Window.Current().(*application.WebviewWindow); ok && cur != nil {
			return cur
		}
		return h.main
	}); w != nil {
		d.AttachToWindow(w)
	}
	return d.PromptForSingleSelection()
}

func (h *host) OpenTaskWindow(taskID, title string) error {
	if h.app == nil {
		return fmt.Errorf("桌面窗口未初始化")
	}
	winTitle := strings.TrimSpace(title)
	if winTitle == "" {
		winTitle = "Loom · 任务详情"
	} else {
		winTitle = winTitle + " · Loom"
	}
	initCur := h.currentSettings()
	textSize := initCur.TextSize
	theme := initCur.Theme
	application.InvokeSync(func() {
		if h.taskWins == nil {
			h.taskWins = make(map[string]*application.WebviewWindow)
		}
		if existing := h.taskWins[taskID]; existing != nil {
			existing.SetTitle(winTitle)
			h.syncDock(true)
			showHere(existing)
			return
		}
		bg := application.NewRGB(250, 249, 245)
		if theme == "dark" {
			bg = application.NewRGB(24, 24, 23)
		}
		w := h.app.Window.NewWithOptions(application.WebviewWindowOptions{
			Name:             "task-" + taskID,
			Title:            winTitle,
			URL:              "/?task=" + url.QueryEscape(taskID),
			Width:            980,
			Height:           760,
			MinWidth:         680,
			MinHeight:        480,
			Hidden:           true,
			BackgroundColour: bg,
			Mac: application.MacWindow{
				TitleBar:           application.MacTitleBarHiddenInset,
				CollectionBehavior: application.MacWindowCollectionBehaviorMoveToActiveSpace,
			},
		})
		h.taskWins[taskID] = w
		w.RegisterHook(events.Common.WindowClosing, func(*application.WindowEvent) {
			if h.taskWins[taskID] == w {
				delete(h.taskWins, taskID)
			}
			application.InvokeAsync(func() {
				h.syncDock(h.anyWindowOpen())
			})
		})
		plainTitlebar(w)
		setWindowZoom(w, textSize)
		h.syncDock(true)
		showHere(w)
	})
	return nil
}

func (h *host) CloseTaskWindow(taskID string) {
	if h.app == nil {
		return
	}
	application.InvokeSync(func() {
		w := h.taskWins[taskID]
		if w == nil {
			return
		}
		delete(h.taskWins, taskID)
		w.Close()
	})
	h.syncDock(h.anyWindowOpen())
}

func (h *host) OpenFolder(path string) error {
	return h.app.Env.OpenFileManager(path, false)
}

func (h *host) OpenURL(url string) error {
	return h.app.Browser.OpenURL(url)
}

func (h *host) Copy(text string) bool {
	return h.app.Clipboard.SetText(text)
}

func (h *host) makeMain() *application.WebviewWindow {
	w := h.app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name:             "main",
		Title:            "Loom",
		URL:              "/",
		Width:            1320,
		Height:           840,
		MinWidth:         1060,
		MinHeight:        640,
		Hidden:           true,
		BackgroundColour: application.NewRGB(250, 249, 245),
		Mac: application.MacWindow{
			TitleBar: application.MacTitleBarHiddenInset,
			CollectionBehavior: application.MacWindowCollectionBehaviorMoveToActiveSpace |
				application.MacWindowCollectionBehaviorFullScreenPrimary,
		},
	})
	w.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		e.Cancel()
		if w.IsFullscreen() {
			h.leaveFullscreenThenHide()
			return
		}
		h.hideMain()
	})
	w.OnWindowEvent(events.Mac.WindowDidExitFullScreen, func(*application.WindowEvent) {
		if h.closing.Swap(false) {
			h.hideMain()
		}
	})
	return w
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

// Run starts the macOS desktop application (Wails v3 window + menu bar tray + local hook server).
func Run(version string, showMain bool) error {
	if devRole() == "backend" {
		return runDevBackend(version)
	}

	dataDir := kanban.DefaultDataDir()
	if runningAlready(dataDir) {
		return nil
	}

	ln, port, err := listenLoopback()
	if err != nil {
		return err
	}
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	cwd, _ := os.Getwd()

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
		Mac:         application.MacOptions{ActivationPolicy: application.ActivationPolicyRegular},
		OnShutdown: func() {
			if manager != nil {
				manager.Close()
			}
			_ = httpSrv.Close()
		},
		ErrorHandler: func(err error) {
			log.Println("loom:", err)
		},
	})

	appMenu := application.DefaultApplicationMenu()
	h.app.Menu.Set(appMenu)

	h.app.Event.RegisterApplicationEventHook(events.Mac.ApplicationShouldHandleReopen, func(e *application.ApplicationEvent) {
		application.InvokeSync(h.reopenMain)
		e.Cancel()
	})

	h.panel = h.makePanel()
	h.main = h.makeMain()

	menu := h.app.NewMenu()
	menu.Add("打开 Loom").OnClick(func(*application.Context) { h.ShowMain() })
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

	go func() {
		<-h.ready
		ticker := time.NewTicker(2 * time.Second)
		defer ticker.Stop()
		lastLabel := ""
		for range ticker.C {
			doing, waiting := 0, 0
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
			} else if d, w, s, ok := devBoardSummary(); ok {
				doing, waiting = d, w
				if s != nil {
					h.setCachedSettings(*s)
				}
			} else {
				continue
			}
			label := "状态：空闲"
			if doing > 0 || waiting > 0 {
				label = fmt.Sprintf("执行中 %d · 待确认 %d", doing, waiting)
			}
			if label != lastLabel {
				lastLabel = label
				l := label
				application.InvokeAsync(func() {
					statusItem.SetLabel(l)
					menu.Update()
				})
			}
		}
	}()

	h.app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		plainTitlebar(h.main)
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
		setWindowZoom(h.main, initSettings.TextSize)
		setWindowZoom(h.panel, initSettings.TextSize)
		initZoom := zoomFactor(initSettings.TextSize)
		application.InvokeSync(func() {
			if h.panel != nil {
				h.fitPanelSync(panelStart, initZoom)
			}
		})
		h.syncDock(showMain)
		h.once.Do(func() { close(h.ready) })
		if initSettings.NotifyTaskEnd != nil && *initSettings.NotifyTaskEnd {
			go h.notifier.allowed()
		}
	})

	if showMain {
		h.whenReady(func() { h.ShowMain() })
	}
	if OpenPanel {
		h.whenReady(func() { h.togglePanel() })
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
