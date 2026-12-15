package kanban

import (
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	ValidThemes    = []string{"system", "light", "dark"}
	ValidTextSizes = []int{100, 110, 125, 150}
	ValidDocks     = []string{"always", "window", "never"}
	validBundleID  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$`)
)

type Settings struct {
	Theme              string          `json:"theme,omitempty"`
	TextSize           int             `json:"textSize,omitempty"`
	Dock               string          `json:"dock,omitempty"`
	KeepAwake          bool            `json:"keepAwake,omitempty"`
	KeepAwakeDisplay   bool            `json:"keepAwakeDisplay,omitempty"`
	NotifyTaskEnd      *bool           `json:"notifyTaskEnd,omitempty"`
	SessionTerminal    string          `json:"sessionTerminal,omitempty"`
	DefaultTool        Tool            `json:"defaultTool,omitempty"`
	DefaultMode        Mode            `json:"defaultMode,omitempty"`
	DefaultOneShot     *bool           `json:"defaultOneShot,omitempty"`
	DefaultArchivePath string          `json:"defaultArchivePath,omitempty"`
	Executables        map[Tool]string `json:"executables,omitempty"`
}

func (s Settings) Normalized() Settings {
	if !slices.Contains(ValidThemes, s.Theme) {
		s.Theme = "system"
	}
	if !slices.Contains(ValidTextSizes, s.TextSize) {
		s.TextSize = 100
	}
	if !slices.Contains(ValidDocks, s.Dock) {
		s.Dock = "always"
	}
	if s.NotifyTaskEnd == nil {
		b := true
		s.NotifyTaskEnd = &b
	}
	if s.SessionTerminal == "system" {
		s.SessionTerminal = ""
	}
	if !validateTool(s.DefaultTool) {
		s.DefaultTool = ToolClaude
	}
	if !validateModeValue(s.DefaultMode) {
		s.DefaultMode = ModeHeadless
	}
	if s.DefaultOneShot == nil {
		b := true
		s.DefaultOneShot = &b
	}
	if *s.DefaultOneShot {
		s.DefaultMode = ModeHeadless
	}
	s.DefaultArchivePath = strings.TrimSpace(s.DefaultArchivePath)
	if s.DefaultArchivePath == "" {
		s.DefaultArchivePath = DefaultArchivePath
	}
	cleanExec := make(map[Tool]string)
	for _, t := range ValidTools {
		if v := strings.TrimSpace(s.Executables[t]); v != "" {
			cleanExec[t] = v
		}
	}
	if len(cleanExec) > 0 {
		s.Executables = cleanExec
	} else {
		s.Executables = nil
	}
	return s
}

func ValidateSettings(s Settings) (Settings, error) {
	if s.Theme != "" && !slices.Contains(ValidThemes, s.Theme) {
		return Settings{}, Fail(fmt.Sprintf("外观主题必须是 %v 之一", ValidThemes), 400)
	}
	if s.TextSize != 0 && !slices.Contains(ValidTextSizes, s.TextSize) {
		return Settings{}, Fail(fmt.Sprintf("文字大小必须是 %v 之一", ValidTextSizes), 400)
	}
	if s.Dock != "" && !slices.Contains(ValidDocks, s.Dock) {
		return Settings{}, Fail(fmt.Sprintf("Dock 显示选项无效：%s", s.Dock), 400)
	}
	if s.SessionTerminal != "" && s.SessionTerminal != "system" && !validBundleID.MatchString(s.SessionTerminal) {
		return Settings{}, Fail("终端应用标识格式无效", 400)
	}
	if s.DefaultTool != "" && !validateTool(s.DefaultTool) {
		return Settings{}, Fail("默认 Agent 工具无效", 400)
	}
	if s.DefaultMode != "" && !validateModeValue(s.DefaultMode) {
		return Settings{}, Fail("默认运行模式无效", 400)
	}
	if s.DefaultOneShot != nil && *s.DefaultOneShot && s.DefaultMode == ModeTmux {
		return Settings{}, Fail("一次性任务默认使用 headless 模式", 400)
	}
	return s.Normalized(), nil
}

type TerminalChoice struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Path string `json:"path,omitempty"`
}

type SettingsView struct {
	Settings
	Login           bool             `json:"login"`
	NotifyProblem   string           `json:"notifyProblem,omitempty"`
	Version         string           `json:"version"`
	DataDir         string           `json:"dataDir"`
	URL             string           `json:"url"`
	TerminalApps    []TerminalChoice `json:"terminalApps"`
	TerminalDefault string           `json:"terminalDefault"`
}

func ShortFolderName(p string) string {
	p = strings.TrimRight(strings.TrimSpace(p), `/\`)
	if p == "" {
		return ""
	}
	return filepath.Base(p)
}

const (
	launchAgentLabel       = "com.qitianyuan.loom"
	legacyLaunchAgentLabel = "com.yetone.loom"
)

func launchAgentPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Library", "LaunchAgents", launchAgentLabel+".plist")
}

func legacyLaunchAgentPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Library", "LaunchAgents", legacyLaunchAgentLabel+".plist")
}

func IsLoginEnabled() bool {
	if b, err := os.ReadFile(launchAgentPath()); err == nil && strings.Contains(string(b), "<string>"+launchAgentLabel+"</string>") {
		return true
	}
	return false
}

func xmlEscape(s string) string {
	var buf bytes.Buffer
	_ = xml.EscapeText(&buf, []byte(s))
	return buf.String()
}

// preferredLoginExecutable 优先返回同目录/同项目下的 loom.app/Contents/MacOS/loom，
// 以确保开机自启的进程具备 macOS Bundle 身份（支持系统通知与原生权限），不存在时回退 SelfBin。
func preferredLoginExecutable() string {
	exe := SelfBin()
	slash := filepath.ToSlash(exe)
	if strings.HasSuffix(slash, ".app/Contents/MacOS/loom") {
		return exe
	}
	dir := filepath.Dir(exe)
	candidates := []string{
		filepath.Join(dir, "loom.app", "Contents", "MacOS", "loom"),
		filepath.Join(filepath.Dir(dir), "loom.app", "Contents", "MacOS", "loom"),
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			if resolved, err := filepath.EvalSymlinks(c); err == nil {
				return resolved
			}
			return c
		}
	}
	return exe
}

func buildLoginPlist(exe, workDir, logDir string) string {
	// KeepAlive 仅在非 0 异常退出时重启，确保点击菜单栏「退出 Loom」（exit 0）后绝不复活。
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>%s</string>
	<key>ProgramArguments</key>
	<array><string>%s</string><string>tray</string></array>
	<key>WorkingDirectory</key><string>%s</string>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key><false/>
	</dict>
	<key>LimitLoadToSessionType</key><string>Aqua</string>
	<key>ProcessType</key><string>Interactive</string>
	<key>AbandonProcessGroup</key><true/>
	<key>StandardOutPath</key><string>%s</string>
	<key>StandardErrorPath</key><string>%s</string>
</dict>
</plist>
`,
		xmlEscape(launchAgentLabel),
		xmlEscape(exe),
		xmlEscape(workDir),
		xmlEscape(filepath.Join(logDir, "daemon.log")),
		xmlEscape(filepath.Join(logDir, "daemon.err.log")),
	)
}

func runLaunchctl(args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/launchctl", args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if msg != "" {
			return fmt.Errorf("launchctl %s: %s", strings.Join(args, " "), msg)
		}
		return err
	}
	return nil
}

func SetLoginEnabled(on bool) error {
	p := launchAgentPath()
	domain := fmt.Sprintf("gui/%d", os.Getuid())

	// 无论开启或关闭，先 best-effort 卸载旧标签与当前标签，忽略未加载错误。
	_ = runLaunchctl("bootout", domain+"/"+legacyLaunchAgentLabel)
	_ = runLaunchctl("bootout", domain+"/"+launchAgentLabel)
	_ = os.Remove(legacyLaunchAgentPath())

	if !on {
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}

	exe := preferredLoginExecutable()
	home, _ := os.UserHomeDir()
	logDir := filepath.Join(home, ".local", "share", "loom")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(logDir, 0o755); err != nil {
		return err
	}
	workDir := filepath.Dir(exe)
	if strings.Contains(filepath.ToSlash(exe), ".app/Contents/MacOS/") {
		workDir = filepath.Dir(filepath.Dir(filepath.Dir(filepath.Dir(exe))))
	}

	plist := buildLoginPlist(exe, workDir, logDir)
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, []byte(plist), 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}

	// 将新 plist 注册到当前 GUI launchd 域，使设置立刻生效。
	if err := runLaunchctl("bootstrap", domain, p); err != nil {
		return err
	}
	return nil
}

var terminalAppsOnce sync.Once
var cachedTerminals []TerminalChoice
var cachedDefaultTerminal string

func DiscoverTerminalApps() ([]TerminalChoice, string) {
	terminalAppsOnce.Do(func() {
		candidates := []struct {
			ID    string
			Name  string
			Paths []string
		}{
			{ID: "com.apple.Terminal", Name: "Terminal", Paths: []string{"/System/Applications/Utilities/Terminal.app", "/Applications/Utilities/Terminal.app"}},
			{ID: "com.googlecode.iterm2", Name: "iTerm", Paths: []string{"/Applications/iTerm.app", filepath.Join(os.Getenv("HOME"), "Applications/iTerm.app")}},
			{ID: "com.mitchellh.ghostty", Name: "Ghostty", Paths: []string{"/Applications/Ghostty.app", filepath.Join(os.Getenv("HOME"), "Applications/Ghostty.app")}},
			{ID: "dev.warp.Warp-Stable", Name: "Warp", Paths: []string{"/Applications/Warp.app", filepath.Join(os.Getenv("HOME"), "Applications/Warp.app")}},
			{ID: "net.kovidgoyal.kitty", Name: "kitty", Paths: []string{"/Applications/kitty.app", filepath.Join(os.Getenv("HOME"), "Applications/kitty.app")}},
			{ID: "org.alacritty", Name: "Alacritty", Paths: []string{"/Applications/Alacritty.app", filepath.Join(os.Getenv("HOME"), "Applications/Alacritty.app")}},
			{ID: "com.github.wez.wezterm", Name: "WezTerm", Paths: []string{"/Applications/WezTerm.app", filepath.Join(os.Getenv("HOME"), "Applications/WezTerm.app")}},
			{ID: "co.zeit.hyper", Name: "Hyper", Paths: []string{"/Applications/Hyper.app", filepath.Join(os.Getenv("HOME"), "Applications/Hyper.app")}},
		}
		for _, c := range candidates {
			for _, p := range c.Paths {
				if st, err := os.Stat(p); err == nil && st.IsDir() {
					cachedTerminals = append(cachedTerminals, TerminalChoice{
						ID:   c.ID,
						Name: c.Name,
						Path: p,
					})
					break
				}
			}
		}
		if len(cachedTerminals) == 0 {
			cachedTerminals = []TerminalChoice{{ID: "com.apple.Terminal", Name: "Terminal", Path: "/System/Applications/Utilities/Terminal.app"}}
		}
		cachedDefaultTerminal = "com.apple.Terminal"
	})
	return cachedTerminals, cachedDefaultTerminal
}

func TerminalOpenArgs(choice string) []string {
	apps, _ := DiscoverTerminalApps()
	if choice == "" || choice == "system" || choice == "com.apple.Terminal" {
		return []string{"-a", "Terminal"}
	}
	for _, app := range apps {
		if app.ID == choice && app.Path != "" {
			return []string{"-a", app.Path}
		}
	}
	return []string{"-b", choice}
}

type CLIShell struct {
	Name    string `json:"name"`
	Default bool   `json:"default,omitempty"`
	Known   bool   `json:"known"`
	Command string `json:"command,omitempty"`
	Ours    bool   `json:"ours"`
	Profile string `json:"profile,omitempty"`
	HasDir  bool   `json:"hasDir,omitempty"`
}

type CLIStatus struct {
	Exe     string     `json:"exe"`
	Command string     `json:"command,omitempty"`
	Ours    bool       `json:"ours"`
	Dir     string     `json:"dir,omitempty"`
	Shells  []CLIShell `json:"shells"`
}

func tildePath(p string) string {
	home, _ := os.UserHomeDir()
	if home != "" && (p == home || strings.HasPrefix(p, home+"/")) {
		return "~" + strings.TrimPrefix(p, home)
	}
	return p
}

// loomProjectRoot 提取同一项目仓库下 ./loom 或 loom.app/Contents/MacOS/loom 的根目录。
func loomProjectRoot(p string) (string, bool) {
	resolved, err := filepath.EvalSymlinks(p)
	if err != nil {
		resolved, err = filepath.Abs(p)
		if err != nil {
			return "", false
		}
	}
	slash := filepath.ToSlash(filepath.Clean(resolved))
	const bundleSuffix = "/loom.app/Contents/MacOS/loom"
	if strings.HasSuffix(slash, bundleSuffix) {
		return strings.TrimSuffix(slash, bundleSuffix), true
	}
	if filepath.Base(resolved) == "loom" {
		return filepath.ToSlash(filepath.Dir(resolved)), true
	}
	return "", false
}

func sameExecutable(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	ra, err1 := filepath.EvalSymlinks(a)
	rb, err2 := filepath.EvalSymlinks(b)
	if err1 == nil && err2 == nil && ra == rb {
		return true
	}
	ia, errA := os.Stat(a)
	ib, errB := os.Stat(b)
	if errA != nil || errB != nil || ia.IsDir() || ib.IsDir() {
		return false
	}
	if os.SameFile(ia, ib) {
		return true
	}

	// 同仓构建产物 ./loom 与 loom.app/Contents/MacOS/loom 视为同一应用，避免从 .app 运行时误报 CLI 副本冲突。
	rootA, okA := loomProjectRoot(a)
	rootB, okB := loomProjectRoot(b)
	return okA && okB && rootA != "" && rootA == rootB
}

func probeShell(name, bin string) (foundCmd string, pathDirs []string, known bool) {
	runProbe := func(flags, script string) (string, []string, bool) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, bin, flags, script)
		cmd.Stdin = nil
		out, err := cmd.Output()
		if err != nil {
			return "", nil, false
		}
		text := string(out)
		startIdx := strings.LastIndex(text, "__LOOM_CMD__\n")
		pathIdx := strings.LastIndex(text, "\n__LOOM_PATH__\n")
		endIdx := strings.LastIndex(text, "\n__LOOM_END__")
		if startIdx < 0 || pathIdx < startIdx || endIdx < pathIdx {
			return "", nil, false
		}
		cmdPart := strings.TrimSpace(text[startIdx+len("__LOOM_CMD__\n") : pathIdx])
		pathPart := strings.TrimSpace(text[pathIdx+len("\n__LOOM_PATH__\n") : endIdx])
		var dirs []string
		if pathPart != "" {
			dirs = filepath.SplitList(pathPart)
		}
		return cmdPart, dirs, true
	}

	if name == "fish" {
		fishScript := `printf '\n__LOOM_CMD__\n'; command -v loom 2>/dev/null; or true; printf '\n__LOOM_PATH__\n%s\n__LOOM_END__\n' (string join : $PATH)`
		return runProbe("-lc", fishScript)
	}

	posixScript := `printf '\n__LOOM_CMD__\n'; command -v loom 2>/dev/null || true; printf '\n__LOOM_PATH__\n%s\n__LOOM_END__\n' "$PATH"`
	// zsh / bash 优先以交互式登录 Shell (-ilc) 探查，确保读取 ~/.zshrc / ~/.bashrc 中追加的 PATH。
	if c, d, ok := runProbe("-ilc", posixScript); ok {
		return c, d, true
	}
	return runProbe("-lc", posixScript)
}

func ReadCLIStatus() *CLIStatus {
	exe := SelfBin()
	status := &CLIStatus{Exe: exe, Shells: []CLIShell{}}
	home, _ := os.UserHomeDir()
	defaultShell := filepath.Base(os.Getenv("SHELL"))
	if defaultShell == "" || defaultShell == "." {
		defaultShell = "zsh"
	}

	shellDefs := []struct {
		name    string
		bin     string
		profile string
	}{
		{"zsh", "/bin/zsh", filepath.Join(home, ".zshrc")},
		{"bash", "/bin/bash", filepath.Join(home, ".zshrc")},
		{"fish", "/opt/homebrew/bin/fish", filepath.Join(home, ".config/fish/config.fish")},
	}
	if _, err := os.Stat(filepath.Join(home, ".bashrc")); err == nil {
		shellDefs[1].profile = filepath.Join(home, ".bashrc")
	} else {
		shellDefs[1].profile = filepath.Join(home, ".bash_profile")
	}
	if _, err := os.Stat(shellDefs[2].bin); err != nil {
		if p, err := exec.LookPath("fish"); err == nil {
			shellDefs[2].bin = p
		}
	}

	localBin := filepath.Join(home, ".local", "bin")
	status.Dir = tildePath(localBin)

	for _, sd := range shellDefs {
		if _, err := os.Stat(sd.bin); err != nil {
			continue
		}
		isDef := sd.name == defaultShell
		foundCmd, pathDirs, known := probeShell(sd.name, sd.bin)
		ours := foundCmd != "" && sameExecutable(foundCmd, exe)
		hasDir := slices.Contains(pathDirs, localBin)
		sh := CLIShell{
			Name:    sd.name,
			Default: isDef,
			Known:   known,
			Command: foundCmd,
			Ours:    ours,
			Profile: tildePath(sd.profile),
			HasDir:  hasDir,
		}
		if isDef {
			status.Command = foundCmd
			status.Ours = ours
		}
		status.Shells = append(status.Shells, sh)
	}
	if status.Command == "" && len(status.Shells) > 0 {
		status.Command = status.Shells[0].Command
		status.Ours = status.Shells[0].Ours
	}
	return status
}

func InstallCLI(shellName string) (*CLIStatus, error) {
	exe := SelfBin()
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return nil, Fail("无法读取用户主目录", 500)
	}
	localBin := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(localBin, 0o755); err != nil {
		return nil, err
	}
	linkPath := filepath.Join(localBin, "loom")

	// 若 ~/.local/bin/loom 已指向同源有效可执行文件（如仓库根目录 ./loom），保留不破坏。
	if !sameExecutable(linkPath, exe) {
		_ = os.Remove(linkPath)
		if err := os.Symlink(exe, linkPath); err != nil {
			return nil, err
		}
	}

	if shellName != "" {
		var profile string
		var line string
		switch shellName {
		case "zsh":
			profile = filepath.Join(home, ".zshrc")
			line = `export PATH="$HOME/.local/bin:$PATH"`
		case "bash":
			profile = filepath.Join(home, ".bash_profile")
			if _, err := os.Stat(filepath.Join(home, ".bashrc")); err == nil {
				profile = filepath.Join(home, ".bashrc")
			}
			line = `export PATH="$HOME/.local/bin:$PATH"`
		case "fish":
			profile = filepath.Join(home, ".config/fish/config.fish")
			line = `fish_add_path -g ~/.local/bin`
		default:
			return nil, Fail("不支持的 Shell："+shellName, 400)
		}
		if err := os.MkdirAll(filepath.Dir(profile), 0o755); err != nil {
			return nil, err
		}
		existing, _ := os.ReadFile(profile)
		if !strings.Contains(string(existing), ".local/bin") {
			content := string(existing)
			if content != "" && !strings.HasSuffix(content, "\n") {
				content += "\n"
			}
			content += "\n# Added by Loom\n" + line + "\n"
			if err := os.WriteFile(profile, []byte(content), 0o644); err != nil {
				return nil, err
			}
		}
	}
	return ReadCLIStatus(), nil
}

func (m *Manager) syncAwakeLocked() {
	if m.closed {
		if m.awakeCancel != nil {
			m.awakeCancel()
			m.awakeCancel = nil
			m.awakeMode = 0
		}
		return
	}
	s := m.Store.Data.Settings.Normalized()
	hasRunning := false
	for _, t := range m.Store.Data.Tasks {
		for _, sess := range t.Sessions {
			if sess.Status == SessionRunning {
				hasRunning = true
				break
			}
		}
		if hasRunning {
			break
		}
	}
	wantMode := 0 // 0=off, 1=system, 2=display
	if s.KeepAwake && hasRunning {
		wantMode = 1
		if s.KeepAwakeDisplay {
			wantMode = 2
		}
	}
	if m.awakeMode == wantMode {
		return
	}
	if m.awakeCancel != nil {
		m.awakeCancel()
		m.awakeCancel = nil
		m.awakeMode = 0
	}
	if wantMode > 0 {
		args := []string{"-i"}
		if wantMode == 2 {
			args = append(args, "-d")
		}
		args = append(args, "-w", strconv.Itoa(os.Getpid()))
		cmd := exec.Command("/usr/bin/caffeinate", args...)
		if err := cmd.Start(); err == nil {
			m.awakeMode = wantMode
			m.awakeCancel = func() {
				_ = cmd.Process.Kill()
				_ = cmd.Wait()
			}
		}
	}
}

func (m *Manager) ExecutableFor(tool Tool) string {
	if custom := strings.TrimSpace(m.Options.Executables[tool]); custom != "" {
		return Expand(custom)
	}
	if custom := strings.TrimSpace(m.Store.Data.Settings.Executables[tool]); custom != "" {
		return Expand(custom)
	}
	return DefaultCommandForTool(tool)
}
