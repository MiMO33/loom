package kanban

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

type CcdSessionNode struct {
	ID          string            `json:"id"`
	Title       string            `json:"title"`
	State       string            `json:"state"` // "working" | "idle"
	EdgeLabel   string            `json:"edgeLabel,omitempty"`
	Relation    string            `json:"relation"`
	Repo        string            `json:"repo"`
	Cwd         string            `json:"cwd,omitempty"`
	UpdatedAt   int64             `json:"updatedAt"`
	Link        string            `json:"link"`
	OverallGoal string            `json:"overallGoal"`
	CurrentGoal string            `json:"currentGoal"`
	LastReply   string            `json:"lastReply"`
	LastError   string            `json:"lastError,omitempty"`
	Children    []*CcdSessionNode `json:"children"`
}

type CcdSessionsSnapshot struct {
	UpdatedAt string            `json:"updatedAt"`
	Count     int               `json:"count"`
	Trees     []*CcdSessionNode `json:"trees"`
}

type ccdSessionRecord struct {
	SessionID           string `json:"sessionId"`
	CliSessionID        string `json:"cliSessionId"`
	Title               string `json:"title"`
	Cwd                 string `json:"cwd"`
	OriginCwd           string `json:"originCwd"`
	WorktreeName        string `json:"worktreeName"`
	Model               string `json:"model"`
	PermissionMode      string `json:"permissionMode"`
	IsArchived          bool   `json:"isArchived"`
	LastActivityAt      int64  `json:"lastActivityAt"`
	LastTurnEdgeAt      int64  `json:"lastTurnEdgeAt"`
	TurnOpenAt          int64  `json:"turnOpenAt"`
	ForkedFromSessionID string `json:"forkedFromSessionId"`
	ParentSessionID     string `json:"parentSessionId"`
	StartedBy           string `json:"startedBy"`
	NestedUnder         string `json:"nestedUnder"`
	StartChain          *struct {
		FirstSessionID string `json:"firstSessionId"`
		Depth          int    `json:"depth"`
	} `json:"startChain"`
	TurnWrapUp *struct {
		Description string `json:"description"`
	} `json:"turnWrapUp"`
	LastTurnReport  string `json:"lastTurnReport"`
	PostTurnSummary *struct {
		StatusDetail string `json:"status_detail"`
	} `json:"postTurnSummary"`
}

type cachedTranscript struct {
	path        string
	modTimeNano int64
	size        int64
	overallGoal string
	currentGoal string
	activePlan  string
	lastReply   string
}

type ccdActiveRun struct {
	running   bool
	prompt    string
	startedAt int64
	lastError string
}

var (
	ccdCacheMu        sync.Mutex
	ccdTranscriptPath = map[string]string{}
	ccdTranscriptData = map[string]cachedTranscript{}

	ccdRunMu   sync.Mutex
	ccdRuns    = map[string]*ccdActiveRun{}
	ccdFileMu  sync.Mutex

	reValidCcdID     = regexp.MustCompile(`^local_[a-zA-Z0-9_-]{4,80}$`)
	reSystemReminder = regexp.MustCompile(`(?s)<system-reminder>.*?</system-reminder>`)
	reTaskNotif      = regexp.MustCompile(`(?s)<task-notification>.*?</task-notification>`)
	rePastedOpen     = regexp.MustCompile(`<pasted_content[^>]*>`)
	rePastedClose    = regexp.MustCompile(`</pasted_content[^>]*>`)
)

// ReadCcdSessions scans Claude Desktop local unarchived sessions and builds their relationship trees.
func ReadCcdSessions() CcdSessionsSnapshot {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return CcdSessionsSnapshot{UpdatedAt: NowISO(), Trees: []*CcdSessionNode{}}
	}
	sessionsRoot := filepath.Join(home, "Library", "Application Support", "Claude-3p", "claude-code-sessions")
	projectsRoot := filepath.Join(home, ".claude", "projects")
	return readCcdSessionsFrom(sessionsRoot, projectsRoot)
}

func readCcdSessionsFrom(sessionsRoot, projectsRoot string) CcdSessionsSnapshot {
	matches, _ := filepath.Glob(filepath.Join(sessionsRoot, "*", "*", "local_*.json"))
	if len(matches) == 0 {
		return CcdSessionsSnapshot{UpdatedAt: NowISO(), Trees: []*CcdSessionNode{}}
	}

	records := make(map[string]*ccdSessionRecord, len(matches))
	for _, path := range matches {
		b, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var rec ccdSessionRecord
		if err := json.Unmarshal(b, &rec); err != nil {
			continue
		}
		if rec.SessionID == "" || rec.IsArchived {
			continue
		}
		if existing, ok := records[rec.SessionID]; !ok || rec.LastActivityAt > existing.LastActivityAt {
			copyRec := rec
			records[rec.SessionID] = &copyRec
		}
	}

	if len(records) == 0 {
		return CcdSessionsSnapshot{UpdatedAt: NowISO(), Trees: []*CcdSessionNode{}}
	}

	// Build nodes and parent edges.
	nodes := make(map[string]*CcdSessionNode, len(records))
	parentOf := make(map[string]string, len(records))
	edgeLabelOf := make(map[string]string, len(records))

	for id, rec := range records {
		pid, edgeLabel := resolveParent(rec, records)
		if pid != "" {
			parentOf[id] = pid
			edgeLabelOf[id] = edgeLabel
		}
	}

	// Prevent accidental cycles before linking children.
	for id := range records {
		if hasCycle(id, parentOf) {
			delete(parentOf, id)
			delete(edgeLabelOf, id)
		}
	}

	for id, rec := range records {
		isFork := edgeLabelOf[id] == "fork"
		state := "idle"
		if rec.TurnOpenAt > 0 && rec.TurnOpenAt >= rec.LastTurnEdgeAt {
			state = "working"
		}

		var runPrompt, lastErr string
		var runStartedAt int64
		ccdRunMu.Lock()
		if run, ok := ccdRuns[id]; ok {
			if run.running {
				state = "working"
				runPrompt = run.prompt
				runStartedAt = run.startedAt
			}
			lastErr = run.lastError
		}
		ccdRunMu.Unlock()

		summary := loadTranscriptSummary(projectsRoot, rec, isFork)

		title := strings.TrimSpace(rec.Title)
		if title == "" {
			title = id
		}

		overall := summary.overallGoal
		if overall == "" {
			overall = title
		}

		current := summary.currentGoal
		if runPrompt != "" {
			current = truncateRunes(runPrompt, 180)
		} else if state == "working" && summary.activePlan != "" && current != "" {
			current = truncateRunes(current, 120) + "（" + summary.activePlan + "）"
		} else if state == "working" && summary.activePlan != "" {
			current = summary.activePlan
		}
		if current == "" {
			if rec.TurnWrapUp != nil && strings.TrimSpace(rec.TurnWrapUp.Description) != "" {
				current = strings.TrimSpace(rec.TurnWrapUp.Description)
			} else {
				current = overall
			}
		}

		lastReply := summary.lastReply
		if lastReply == "" {
			lastReply = fallbackReply(rec)
		}

		updatedAt := rec.LastActivityAt
		if runStartedAt > updatedAt {
			updatedAt = runStartedAt
		}

		nodes[id] = &CcdSessionNode{
			ID:          id,
			Title:       title,
			State:       state,
			EdgeLabel:   edgeLabelOf[id],
			Repo:        formatRepoLabel(rec.Cwd, rec.WorktreeName),
			Cwd:         rec.Cwd,
			UpdatedAt:   updatedAt,
			Link:        "claude://claude.ai/epitaxy/" + id,
			OverallGoal: overall,
			CurrentGoal: current,
			LastReply:   lastReply,
			LastError:   lastErr,
			Children:    []*CcdSessionNode{},
		}
	}

	var roots []*CcdSessionNode
	for id, node := range nodes {
		if pid, ok := parentOf[id]; ok {
			if parentNode, exists := nodes[pid]; exists {
				if node.EdgeLabel == "派发" && parentOf[pid] != "" {
					node.EdgeLabel = "子任务"
				}
				parentNode.Children = append(parentNode.Children, node)
				continue
			}
		}
		roots = append(roots, node)
	}

	// Fill human-readable relation descriptions and sort children & roots by latest activity.
	for id, node := range nodes {
		if pid, ok := parentOf[id]; ok {
			if p := nodes[pid]; p != nil {
				switch node.EdgeLabel {
				case "fork":
					node.Relation = "fork 自「" + truncateRunes(p.Title, 28) + "」"
				case "子任务":
					node.Relation = "由「" + truncateRunes(p.Title, 28) + "」派发子任务"
				default:
					node.Relation = "由「" + truncateRunes(p.Title, 28) + "」派发"
				}
			}
		} else if len(node.Children) > 0 {
			node.Relation = "主会话"
		} else {
			node.Relation = "独立会话"
		}
	}

	var sortSubtree func(n *CcdSessionNode) int64
	sortSubtree = func(n *CcdSessionNode) int64 {
		best := n.UpdatedAt
		if len(n.Children) > 0 {
			maxMap := make(map[string]int64, len(n.Children))
			for _, c := range n.Children {
				cm := sortSubtree(c)
				maxMap[c.ID] = cm
				if cm > best {
					best = cm
				}
			}
			sort.Slice(n.Children, func(i, j int) bool {
				mi, mj := maxMap[n.Children[i].ID], maxMap[n.Children[j].ID]
				if mi != mj {
					return mi > mj
				}
				return n.Children[i].ID < n.Children[j].ID
			})
		}
		return best
	}

	rootMax := make(map[string]int64, len(roots))
	for _, r := range roots {
		rootMax[r.ID] = sortSubtree(r)
	}
	sort.Slice(roots, func(i, j int) bool {
		mi, mj := rootMax[roots[i].ID], rootMax[roots[j].ID]
		if mi != mj {
			return mi > mj
		}
		return roots[i].ID < roots[j].ID
	})

	return CcdSessionsSnapshot{
		UpdatedAt: NowISO(),
		Count:     len(nodes),
		Trees:     roots,
	}
}

func resolveParent(rec *ccdSessionRecord, all map[string]*ccdSessionRecord) (string, string) {
	if rec.ForkedFromSessionID != "" && rec.ForkedFromSessionID != rec.SessionID {
		if _, ok := all[rec.ForkedFromSessionID]; ok {
			return rec.ForkedFromSessionID, "fork"
		}
	}
	candidates := []string{rec.ParentSessionID, rec.StartedBy, rec.NestedUnder}
	if rec.StartChain != nil {
		candidates = append(candidates, rec.StartChain.FirstSessionID)
	}
	for _, pid := range candidates {
		if pid != "" && pid != rec.SessionID {
			if _, ok := all[pid]; ok {
				return pid, "派发"
			}
		}
	}
	return "", ""
}

func hasCycle(start string, parentOf map[string]string) bool {
	seen := map[string]bool{start: true}
	cur := parentOf[start]
	for cur != "" {
		if seen[cur] {
			return true
		}
		seen[cur] = true
		cur = parentOf[cur]
	}
	return false
}

func formatRepoLabel(cwd, worktreeName string) string {
	if worktreeName != "" {
		return "worktree · " + worktreeName
	}
	if cwd == "" {
		return ""
	}
	return filepath.Base(strings.TrimRight(cwd, "/"))
}

func fallbackReply(rec *ccdSessionRecord) string {
	if rec.TurnWrapUp != nil && strings.TrimSpace(rec.TurnWrapUp.Description) != "" {
		return strings.TrimSpace(rec.TurnWrapUp.Description)
	}
	if s := strings.TrimSpace(rec.LastTurnReport); s != "" {
		return strings.ReplaceAll(s, " ⏎ ", "\n")
	}
	if rec.PostTurnSummary != nil && strings.TrimSpace(rec.PostTurnSummary.StatusDetail) != "" {
		return strings.TrimSpace(rec.PostTurnSummary.StatusDetail)
	}
	if rec.TurnOpenAt > 0 && rec.TurnOpenAt >= rec.LastTurnEdgeAt {
		return "本轮正在执行中，尚未输出最终回复。"
	}
	return ""
}

func locateTranscript(projectsRoot string, rec *ccdSessionRecord) string {
	if rec.CliSessionID == "" {
		return ""
	}
	key := projectsRoot + "|" + rec.CliSessionID
	ccdCacheMu.Lock()
	cached := ccdTranscriptPath[key]
	ccdCacheMu.Unlock()
	if cached != "" {
		if _, err := os.Stat(cached); err == nil {
			return cached
		}
	}

	// Fast path: encode cwd into Claude projects folder name.
	if rec.Cwd != "" {
		enc := encodeClaudeProjectDir(rec.Cwd)
		candidate := filepath.Join(projectsRoot, enc, rec.CliSessionID+".jsonl")
		if _, err := os.Stat(candidate); err == nil {
			ccdCacheMu.Lock()
			ccdTranscriptPath[key] = candidate
			ccdCacheMu.Unlock()
			return candidate
		}
	}

	matches, _ := filepath.Glob(filepath.Join(projectsRoot, "*", rec.CliSessionID+".jsonl"))
	if len(matches) > 0 {
		ccdCacheMu.Lock()
		ccdTranscriptPath[key] = matches[0]
		ccdCacheMu.Unlock()
		return matches[0]
	}
	return ""
}

func encodeClaudeProjectDir(cwd string) string {
	var b strings.Builder
	b.Grow(len(cwd))
	for _, r := range cwd {
		if r == '/' || r == '.' || r == ' ' {
			b.WriteByte('-')
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func loadTranscriptSummary(projectsRoot string, rec *ccdSessionRecord, isFork bool) cachedTranscript {
	path := locateTranscript(projectsRoot, rec)
	if path == "" {
		return cachedTranscript{}
	}
	st, err := os.Stat(path)
	if err != nil {
		return cachedTranscript{}
	}

	ccdCacheMu.Lock()
	if c, ok := ccdTranscriptData[path]; ok && c.modTimeNano == st.ModTime().UnixNano() && c.size == st.Size() {
		ccdCacheMu.Unlock()
		return c
	}
	ccdCacheMu.Unlock()

	overall, current, activePlan, reply := parseTranscriptSummary(path, st.Size(), isFork)
	out := cachedTranscript{
		path:        path,
		modTimeNano: st.ModTime().UnixNano(),
		size:        st.Size(),
		overallGoal: overall,
		currentGoal: current,
		activePlan:  activePlan,
		lastReply:   reply,
	}

	ccdCacheMu.Lock()
	ccdTranscriptData[path] = out
	ccdCacheMu.Unlock()
	return out
}

func parseTranscriptSummary(path string, fileSize int64, isFork bool) (overallGoal, currentGoal, activePlan, lastReply string) {
	f, err := os.Open(path)
	if err != nil {
		return "", "", "", ""
	}
	defer f.Close()

	// 1. Scan head (up to 512 KB) for overallGoal (first real user prompt).
	if !isFork {
		overallGoal = scanFirstUserGoal(f, 512*1024)
	}

	// 2. Scan tail (last 512 KB) for currentGoal, active plan step, fork prompt, and last assistant reply.
	const tailWindow int64 = 512 * 1024
	offset := int64(0)
	if fileSize > tailWindow {
		offset = fileSize - tailWindow
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return overallGoal, "", "", ""
	}
	tailBytes, err := io.ReadAll(f)
	if err != nil {
		return overallGoal, "", "", ""
	}
	tailStr := string(tailBytes)
	if offset > 0 {
		if nl := strings.IndexByte(tailStr, '\n'); nl >= 0 {
			tailStr = tailStr[nl+1:]
		}
	}

	var (
		lastUserPrompt  string
		forkFirstPrompt string
		activePlanStep  string
		latestAssistant string
		sawForkMarker   bool
	)

	for _, line := range strings.Split(tailStr, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			continue
		}
		entryType, _ := entry["type"].(string)
		msg, _ := entry["message"].(map[string]any)
		if msg == nil {
			continue
		}
		role, _ := msg["role"].(string)

		if entryType == "user" || role == "user" {
			raw := extractUserText(msg["content"])
			if strings.Contains(raw, "This conversation was forked from another session") {
				sawForkMarker = true
			}
			cleaned := cleanUserPrompt(raw)
			if cleaned != "" {
				lastUserPrompt = cleaned
				if sawForkMarker && forkFirstPrompt == "" {
					forkFirstPrompt = cleaned
				}
			}
		}

		if entryType == "assistant" || role == "assistant" {
			if txt := extractAssistantText(msg["content"]); txt != "" {
				latestAssistant = txt
			}
			if step := extractInProgressPlan(msg["content"]); step != "" {
				activePlanStep = step
			}
		}
	}

	if isFork && forkFirstPrompt != "" {
		overallGoal = extractTaskGoal(forkFirstPrompt)
	}
	if overallGoal == "" && lastUserPrompt != "" {
		overallGoal = extractTaskGoal(lastUserPrompt)
	}

	if lastUserPrompt != "" {
		currentGoal = truncateRunes(lastUserPrompt, 180)
	}
	activePlan = activePlanStep
	lastReply = truncateRunes(latestAssistant, 12000)
	return overallGoal, currentGoal, activePlan, lastReply
}

func scanFirstUserGoal(f *os.File, maxBytes int64) string {
	_, _ = f.Seek(0, io.SeekStart)
	reader := bufio.NewReaderSize(io.LimitReader(f, maxBytes), 64*1024)
	for {
		line, err := reader.ReadString('\n')
		if len(line) > 0 {
			var entry map[string]any
			if json.Unmarshal([]byte(line), &entry) == nil {
				entryType, _ := entry["type"].(string)
				if msg, ok := entry["message"].(map[string]any); ok {
					role, _ := msg["role"].(string)
					if entryType == "user" || role == "user" {
						cleaned := cleanUserPrompt(extractUserText(msg["content"]))
						if cleaned != "" {
							return extractTaskGoal(cleaned)
						}
					}
				}
			}
		}
		if err != nil {
			break
		}
	}
	return ""
}

func extractUserText(content any) string {
	switch v := content.(type) {
	case string:
		return v
	case []any:
		var parts []string
		for _, item := range v {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if m["type"] == "text" {
				if t, ok := m["text"].(string); ok && strings.TrimSpace(t) != "" {
					parts = append(parts, t)
				}
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

func extractAssistantText(content any) string {
	switch v := content.(type) {
	case string:
		return strings.TrimSpace(v)
	case []any:
		var parts []string
		for _, item := range v {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if m["type"] == "text" {
				if t, ok := m["text"].(string); ok && strings.TrimSpace(t) != "" {
					parts = append(parts, strings.TrimSpace(t))
				}
			}
		}
		return strings.Join(parts, "\n\n")
	}
	return ""
}

func extractInProgressPlan(content any) string {
	arr, ok := content.([]any)
	if !ok {
		return ""
	}
	for _, item := range arr {
		m, ok := item.(map[string]any)
		if !ok || m["type"] != "tool_use" {
			continue
		}
		name, _ := m["name"].(string)
		if name != "mcp__ccd_turn__update_plan" {
			continue
		}
		input, _ := m["input"].(map[string]any)
		items, _ := input["items"].([]any)
		for _, it := range items {
			im, _ := it.(map[string]any)
			if im["status"] == "in_progress" {
				if c, _ := im["content"].(string); c != "" {
					return c
				}
			}
		}
	}
	return ""
}

func cleanUserPrompt(raw string) string {
	s := reSystemReminder.ReplaceAllString(raw, "")
	s = reTaskNotif.ReplaceAllString(s, "")
	s = rePastedOpen.ReplaceAllString(s, "")
	s = rePastedClose.ReplaceAllString(s, "")
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	// Skip non-user harness injections (skill prompts, screenshot callbacks, interrupts, bare retries).
	skipPrefixes := []string{
		"Base directory for this skill:",
		"[From the result of ",
		"[Request interrupted by user]",
		"<side-sessions-event>",
		"<ci-monitor-event>",
	}
	for _, p := range skipPrefixes {
		if strings.HasPrefix(s, p) {
			return ""
		}
	}
	if s == "Try again" {
		return ""
	}
	return s
}

func extractTaskGoal(prompt string) string {
	// Sub-sessions spawned via start_session carry "Background: ...\n\nTask:\n..."
	if idx := strings.Index(prompt, "\nTask:\n"); idx >= 0 {
		taskPart := strings.TrimSpace(prompt[idx+len("\nTask:\n"):])
		if firstLine, _, _ := strings.Cut(taskPart, "\n"); strings.TrimSpace(firstLine) != "" {
			return truncateRunes(strings.TrimSpace(firstLine), 200)
		}
	}
	// Collapse excessive whitespace while preserving sentence readability.
	lines := strings.Split(prompt, "\n")
	var kept []string
	for _, l := range lines {
		t := strings.TrimSpace(l)
		if t != "" {
			kept = append(kept, t)
		}
		if len(kept) >= 3 {
			break
		}
	}
	return truncateRunes(strings.Join(kept, " "), 200)
}

func truncateRunes(s string, max int) string {
	runes := []rune(strings.TrimSpace(s))
	if len(runes) <= max {
		return string(runes)
	}
	return strings.TrimSpace(string(runes[:max])) + "…"
}

func defaultCcdSessionsRoot() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "", Fail("无法定位用户目录", http.StatusInternalServerError)
	}
	return filepath.Join(home, "Library", "Application Support", "Claude-3p", "claude-code-sessions"), nil
}

func findCcdSessionFile(sessionsRoot, sessionID string) (string, error) {
	if !reValidCcdID.MatchString(sessionID) {
		return "", Fail("无效的会话 ID", http.StatusBadRequest)
	}
	matches, _ := filepath.Glob(filepath.Join(sessionsRoot, "*", "*", sessionID+".json"))
	if len(matches) == 0 {
		return "", Fail("未找到该会话记录", http.StatusNotFound)
	}
	return matches[0], nil
}

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	tmp := path + ".loom.tmp"
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// ArchiveCcdSession marks a Claude Desktop session as archived (or unarchived) and syncs archived-sessions.idx.
func ArchiveCcdSession(sessionID string, archived bool) error {
	root, err := defaultCcdSessionsRoot()
	if err != nil {
		return err
	}
	return archiveCcdSessionIn(root, sessionID, archived)
}

func archiveCcdSessionIn(sessionsRoot, sessionID string, archived bool) error {
	ccdFileMu.Lock()
	defer ccdFileMu.Unlock()

	path, err := findCcdSessionFile(sessionsRoot, sessionID)
	if err != nil {
		return err
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return err
	}

	nowMs := time.Now().UnixMilli()
	doc["isArchived"] = archived
	if archived {
		doc["archiveSetAtMs"] = nowMs
	} else {
		delete(doc, "archiveSetAtMs")
	}

	updated, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	if err := atomicWriteFile(path, updated, 0o600); err != nil {
		return err
	}

	// Keep archived-sessions.idx in sync when present in the same profile directory.
	idxPath := filepath.Join(filepath.Dir(path), "archived-sessions.idx")
	if idxBytes, err := os.ReadFile(idxPath); err == nil {
		var idx struct {
			V        int      `json:"v"`
			Archived []string `json:"archived"`
		}
		if json.Unmarshal(idxBytes, &idx) == nil && idx.V > 0 {
			filtered := make([]string, 0, len(idx.Archived)+1)
			for _, id := range idx.Archived {
				if id != sessionID {
					filtered = append(filtered, id)
				}
			}
			if archived {
				filtered = append(filtered, sessionID)
			}
			idx.Archived = filtered
			if out, err := json.Marshal(idx); err == nil {
				_ = atomicWriteFile(idxPath, out, 0o600)
			}
		}
	}

	return nil
}

func touchCcdSessionActivity(path string, completed bool) {
	ccdFileMu.Lock()
	defer ccdFileMu.Unlock()

	raw, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil {
		return
	}
	nowMs := time.Now().UnixMilli()
	doc["lastActivityAt"] = nowMs
	if completed {
		doc["lastTurnEdgeAt"] = nowMs
		delete(doc, "turnOpenAt")
	} else {
		doc["turnOpenAt"] = nowMs
	}
	if out, err := json.Marshal(doc); err == nil {
		_ = atomicWriteFile(path, out, 0o600)
	}
}

func loadClaudeSettingsEnv() (apiKey, baseURL string) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "", ""
	}
	raw, err := os.ReadFile(filepath.Join(home, ".claude", "settings.json"))
	if err != nil {
		return "", ""
	}
	var cfg struct {
		Env map[string]string `json:"env"`
	}
	if json.Unmarshal(raw, &cfg) != nil || cfg.Env == nil {
		return "", ""
	}
	apiKey = strings.TrimSpace(cfg.Env["ANTHROPIC_API_KEY"])
	if apiKey == "" {
		apiKey = strings.TrimSpace(cfg.Env["ANTHROPIC_AUTH_TOKEN"])
	}
	baseURL = strings.TrimSpace(cfg.Env["ANTHROPIC_BASE_URL"])
	return apiKey, baseURL
}

// ChatCcdSession sends a follow-up prompt to a Claude Desktop session in the background via `claude --resume`.
func ChatCcdSession(sessionID, message, claudeExecutable string) error {
	msg := strings.TrimSpace(message)
	if msg == "" {
		return Fail("请输入要发送的内容", http.StatusBadRequest)
	}
	root, err := defaultCcdSessionsRoot()
	if err != nil {
		return err
	}
	path, err := findCcdSessionFile(root, sessionID)
	if err != nil {
		return err
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var rec ccdSessionRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return err
	}
	if rec.IsArchived {
		return Fail("该会话已归档，请先取消归档再继续。", http.StatusConflict)
	}
	if rec.CliSessionID == "" {
		return Fail("未找到该会话对应的 Claude CLI session ID。", http.StatusBadRequest)
	}
	if rec.TurnOpenAt > 0 && rec.TurnOpenAt >= rec.LastTurnEdgeAt {
		return Fail("该会话正在 Claude 中运行，请等待本轮结束。", http.StatusConflict)
	}

	ccdRunMu.Lock()
	if existing, ok := ccdRuns[sessionID]; ok && existing.running {
		ccdRunMu.Unlock()
		return Fail("该会话已在后台执行中，请稍候。", http.StatusConflict)
	}
	nowMs := time.Now().UnixMilli()
	ccdRuns[sessionID] = &ccdActiveRun{
		running:   true,
		prompt:    msg,
		startedAt: nowMs,
	}
	ccdRunMu.Unlock()

	cwd := rec.Cwd
	if cwd == "" {
		cwd = rec.OriginCwd
	}
	if cwd != "" {
		if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
			cwd = rec.OriginCwd
		}
	}
	if cwd == "" {
		cwd, _ = os.UserHomeDir()
	}

	bin := strings.TrimSpace(claudeExecutable)
	if bin == "" {
		bin = DefaultCommandForTool(ToolClaude)
	}

	permMode := strings.TrimSpace(rec.PermissionMode)
	switch permMode {
	case "bypassPermissions", "auto", "acceptEdits", "plan", "dontAsk":
	default:
		permMode = "auto"
	}

	args := []string{
		"--print",
		"--output-format", "json",
		"--resume", rec.CliSessionID,
		"--permission-mode", permMode,
	}
	if strings.TrimSpace(rec.Model) != "" {
		args = append(args, "--model", strings.TrimSpace(rec.Model))
	}
	args = append(args, msg)

	go func() {
		touchCcdSessionActivity(path, false)

		cmd := exec.Command(bin, args...)
		cmd.Dir = cwd

		env := make([]string, 0, len(os.Environ())+2)
		hasKey := false
		hasURL := false
		for _, kv := range os.Environ() {
			if strings.HasPrefix(kv, "CLAUDECODE=") {
				continue
			}
			if strings.HasPrefix(kv, "ANTHROPIC_API_KEY=") && len(kv) > len("ANTHROPIC_API_KEY=") {
				hasKey = true
			}
			if strings.HasPrefix(kv, "ANTHROPIC_BASE_URL=") && len(kv) > len("ANTHROPIC_BASE_URL=") {
				hasURL = true
			}
			env = append(env, kv)
		}
		cfgKey, cfgURL := loadClaudeSettingsEnv()
		if !hasKey && cfgKey != "" {
			env = append(env, "ANTHROPIC_API_KEY="+cfgKey)
		}
		if !hasURL && cfgURL != "" {
			env = append(env, "ANTHROPIC_BASE_URL="+cfgURL)
		}
		cmd.Env = env

		out, runErr := cmd.CombinedOutput()
		var errText string
		if parsedErr := extractClaudeJSONError(string(out)); parsedErr != "" {
			errText = parsedErr
		} else if runErr != nil {
			var exitErr *exec.ExitError
			if errors.As(runErr, &exitErr) {
				errText = fmt.Sprintf("执行失败（退出码 %d）：%s", exitErr.ExitCode(), truncateRunes(string(out), 300))
			} else {
				errText = runErr.Error()
			}
		}

		touchCcdSessionActivity(path, true)

		ccdRunMu.Lock()
		if cur, ok := ccdRuns[sessionID]; ok {
			cur.running = false
			cur.lastError = errText
		}
		ccdRunMu.Unlock()
	}()

	return nil
}

func extractClaudeJSONError(output string) string {
	lines := strings.Split(strings.TrimSpace(output), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if !strings.HasPrefix(line, "{") || !strings.HasSuffix(line, "}") {
			continue
		}
		var res struct {
			IsError bool   `json:"is_error"`
			Result  string `json:"result"`
		}
		if json.Unmarshal([]byte(line), &res) == nil {
			if res.IsError {
				if strings.TrimSpace(res.Result) != "" {
					return truncateRunes(res.Result, 300)
				}
				return "Claude 返回执行错误"
			}
			return ""
		}
	}
	return ""
}
