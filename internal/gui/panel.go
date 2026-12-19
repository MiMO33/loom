//go:build darwin

package gui

import (
	"encoding/json"
	"math"
	"net/url"
	"strings"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

const (
	panelWidth = 460
	panelMin   = 180
	panelMax   = 540
	panelStart = 360
)

// OpenPanel controls whether Run opens the tray panel right after startup (used by `loom panel`).
var OpenPanel bool

// OpenPanelTab optionally selects the initial tab when OpenPanel is true (e.g. "preview").
var OpenPanelTab string

func zoomFactor(percent int) float64 {
	if percent < 100 || percent > 200 {
		return 1.0
	}
	return float64(percent) / 100.0
}

func zoomed(n int, z float64) int {
	return int(math.Round(float64(n) * z))
}

func panelFrame(page int, z float64, room int) (w, h int) {
	top := zoomed(panelMax, z)
	if room > 0 && top > room {
		top = room
	}
	lo := zoomed(panelMin, z)
	if top < lo {
		lo = top
	}
	h = min(top, max(lo, zoomed(page, z)))
	return zoomed(panelWidth, z), h
}

func panelOptions(initialTab string) application.WebviewWindowOptions {
	panelURL := "/?mode=panel"
	if initialTab != "" {
		panelURL += "&tab=" + url.QueryEscape(initialTab)
	}
	return application.WebviewWindowOptions{
		Name:            "panel",
		Title:           "Loom",
		URL:             panelURL,
		Width:           panelWidth,
		Height:          panelStart,
		Hidden:          true,
		Frameless:       true,
		AlwaysOnTop:     true,
		DisableResize:   true,
		// 关闭原生 HideOnEscape，交由前端统一分层处理 Esc（先收起展开的快捷批复，再隐藏面板）。
		HideOnEscape:    false,
		HideOnFocusLost: true,
		BackgroundType:  application.BackgroundTypeTranslucent,
		Mac: application.MacWindow{
			Backdrop:     application.MacBackdropTranslucent,
			CornerRadius: 12,
			// 与 macOS 菜单栏附加面板一致：跨全屏/桌面 Space 弹出，且不激活主应用切走当前 Space。
			CollectionBehavior: application.MacWindowCollectionBehaviorCanJoinAllSpaces |
				application.MacWindowCollectionBehaviorFullScreenAuxiliary,
			WindowClass:      application.MacWindowClassPanel,
			PanelPreferences: application.MacPanelPreferences{NonActivating: true},
		},
	}
}

func (h *host) panelRoom() int {
	if h.panel == nil {
		return 0
	}
	s, err := h.panel.GetScreen()
	if err != nil || s == nil || s.WorkArea.Height <= 0 {
		return 0
	}
	return s.WorkArea.Height - 16
}

func normalizePanelTab(tab string) string {
	switch strings.TrimSpace(tab) {
	case "inbox", "board", "tasks", "preview", "compose":
		return strings.TrimSpace(tab)
	default:
		return ""
	}
}

func (h *host) makePanel() *application.WebviewWindow {
	w := h.app.Window.NewWithOptions(panelOptions(OpenPanelTab))
	w.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		e.Cancel()
		w.Hide()
	})
	w.OnWindowEvent(events.Mac.WindowHide, func(*application.WindowEvent) {
		h.panelHiddenAt.Store(time.Now().UnixMilli())
		w.ExecJS("window.dispatchEvent(new CustomEvent('loom:panel-hidden'))")
	})
	return w
}

func (h *host) hidePanelSync() {
	if h.panel != nil && windowOpen(h.panel) {
		h.panelHiddenAt.Store(time.Now().UnixMilli())
		h.panel.ExecJS("window.dispatchEvent(new CustomEvent('loom:panel-hidden'))")
		h.panel.Hide()
	}
}

func (h *host) HidePanel() {
	application.InvokeSync(func() {
		h.hidePanelSync()
	})
}

func (h *host) showPanelSync(tab string) {
	if h.panel == nil {
		return
	}
	if !windowOpen(h.panel) {
		if h.tray != nil {
			_ = h.tray.PositionWindow(h.panel, 6)
		}
		h.panel.Show().Focus()
		h.panel.ExecJS("window.dispatchEvent(new CustomEvent('loom:panel-shown'))")
	} else {
		h.panel.Focus()
	}
	if normalized := normalizePanelTab(tab); normalized != "" {
		payload, _ := json.Marshal(map[string]string{"tab": normalized})
		h.panel.ExecJS("window.dispatchEvent(new CustomEvent('loom:panel-tab', { detail: " + string(payload) + " }))")
	}
}

func (h *host) ShowPanel(tab string) {
	application.InvokeSync(func() {
		h.showPanelSync(tab)
	})
}

func (h *host) togglePanel() {
	application.InvokeSync(func() {
		if h.panel == nil {
			return
		}
		if windowOpen(h.panel) {
			h.hidePanelSync()
			return
		}
		// 防止单击菜单栏图标关闭面板时，HideOnFocusLost 先隐藏面板随后 OnClick 又立即重开。
		if hiddenAt := h.panelHiddenAt.Load(); hiddenAt > 0 && time.Since(time.UnixMilli(hiddenAt)) < 220*time.Millisecond {
			return
		}
		h.showPanelSync("")
	})
}

func (h *host) FitPanel(height int) {
	// 必须在切入主线程前读取设置，避免主线程等待 manager.Lock() 时与持锁调用 InvokeSync 的 goroutine 死锁。
	z := zoomFactor(h.currentSettings().TextSize)
	application.InvokeSync(func() {
		h.fitPanelSync(height, z)
	})
}

func (h *host) fitPanelSync(page int, z float64) {
	if page <= 0 {
		page = panelStart
	}
	h.panelPage = page
	w, ht := panelFrame(page, z, h.panelRoom())
	if h.panelWidth == w && h.panelHeight == ht {
		return
	}
	h.panelWidth = w
	h.panelHeight = ht
	if h.panel == nil {
		return
	}
	h.panel.SetSize(w, ht)
	if windowOpen(h.panel) && h.tray != nil {
		_ = h.tray.PositionWindow(h.panel, 6)
	}
}

func (h *host) ShowMainView(view string) {
	h.HidePanel()
	target := "/"
	if id, ok := strings.CutPrefix(view, "board:"); ok && strings.TrimSpace(id) != "" {
		target = "/?view=board&open=" + url.QueryEscape(strings.TrimSpace(id))
	} else {
		switch view {
		case "settings":
			target = "/?view=settings"
		case "new-task":
			target = "/?view=board&create=1"
		case "board":
			target = "/?view=board"
		case "tasks":
			target = "/?view=tasks"
		case "inbox":
			target = "/?view=inbox"
		case "":
			target = "/"
		}
	}
	_ = h.OpenURL(h.webURL(target))
}
