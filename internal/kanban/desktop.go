package kanban

import (
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

// ImportToClaudeDesktop 通过 claude://resume deep link 把 Claude Code CLI 会话导入 Claude Desktop 侧边栏。
// Desktop 按会话 ID 读取 ~/.claude/projects 下的 transcript，文件不存在时导入会失败，所以先等文件落盘；
// 超时仍未出现（如测试用的 fixture agent）则放弃，不打开 deep link。
func ImportToClaudeDesktop(sessionID string) {
	home, err := os.UserHomeDir()
	if err != nil {
		return
	}
	pattern := filepath.Join(home, ".claude", "projects", "*", sessionID+".jsonl")

	deadline := time.Now().Add(2 * time.Minute)
	for {
		if matches, _ := filepath.Glob(pattern); len(matches) > 0 {
			break
		}
		if time.Now().After(deadline) {
			return
		}
		time.Sleep(time.Second)
	}

	// -g 让 Desktop 留在后台，不抢当前窗口焦点。
	_ = exec.Command("open", "-g", "claude://resume?session="+url.QueryEscape(sessionID)).Run()
}
