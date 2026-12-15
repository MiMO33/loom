//go:build darwin

package gui

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

var heldInstance *os.File

func instanceLock(dir string) string {
	// 同一数据目录下的 loom.app 与 CLI 二进制共享单实例锁，确保 `loom panel` 等跨入口命令交接给运行中实例。
	sum := sha256.Sum256([]byte(filepath.Clean(dir)))
	return filepath.Join(dir, "app-"+hex.EncodeToString(sum[:6])+".lock")
}

func instanceURLFile(dir string) string {
	return filepath.Join(dir, "server.url")
}

func writeInstanceURL(dir, u string) {
	_ = os.MkdirAll(dir, 0o700)
	_ = os.WriteFile(instanceURLFile(dir), []byte(strings.TrimSpace(u)+"\n"), 0o600)
}

func clearInstanceURL(dir string) {
	_ = os.Remove(instanceURLFile(dir))
}

func readInstanceURL(dir string) string {
	b, err := os.ReadFile(instanceURLFile(dir))
	if err != nil {
		return "http://127.0.0.1:4310"
	}
	u := strings.TrimSpace(string(b))
	if u == "" {
		return "http://127.0.0.1:4310"
	}
	return u
}

func holdInstance(path string) (bool, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return false, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return false, err
	}
	err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) {
		_ = f.Close()
		return false, nil
	}
	if err != nil {
		_ = f.Close()
		return false, err
	}
	heldInstance = f
	return true, nil
}

func notifyRunningPanel(baseURL, tab string) {
	payload, err := json.Marshal(map[string]string{"tab": tab})
	if err != nil {
		return
	}
	target := strings.TrimRight(baseURL, "/") + "/api/panel/show"
	req, err := http.NewRequest(http.MethodPost, target, bytes.NewReader(payload))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Agent-Kanban", "1")
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		log.Println("loom panel handover:", err)
		return
	}
	_ = resp.Body.Close()
}

func runningAlready(dataDir string, openWeb bool) bool {
	lock := instanceLock(dataDir)
	held, err := holdInstance(lock)
	if err != nil {
		log.Println("loom instance lock:", err)
		return false
	}
	if held {
		return false
	}
	log.Println("loom is running already; handing over to it")
	if OpenPanel {
		notifyRunningPanel(readInstanceURL(dataDir), OpenPanelTab)
	} else if openWeb {
		_ = exec.Command("open", readInstanceURL(dataDir)).Run()
	}
	return true
}
