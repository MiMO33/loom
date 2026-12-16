//go:build !dev

package gui

import (
	"io/fs"
	"net/http"

	"github.com/yetone/loom/internal/kanban"
)

func staticFS() fs.FS {
	f, _ := fs.Sub(assets, "assets")
	return f
}

func devRole() string { return "" }

func runDevBackend(string) error { return nil }

func devShellAPIProxy() http.Handler { return nil }

func startDevControl(*host, string) {}

func devBoardSummary() (doing, waiting int, settings *kanban.Settings, ok bool) {
	return 0, 0, nil, false
}

func devFeishuCurrentTask() string { return "" }
