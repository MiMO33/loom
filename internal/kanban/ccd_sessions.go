package kanban

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
)

type CcdSessionNode struct {
	ID          string            `json:"id"`
	Title       string            `json:"title"`
	State       string            `json:"state"` // "working" | "idle"
	EdgeLabel   string            `json:"edgeLabel,omitempty"`
	Relation    string            `json:"relation"`
	Repo        string            `json:"repo"`
	UpdatedAt   int64             `json:"updatedAt"`
	Link        string            `json:"link"`
	OverallGoal string            `json:"overallGoal"`
	CurrentGoal string            `json:"currentGoal"`
	LastReply   string            `json:"lastReply"`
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
	WorktreeName        string `json:"worktreeName"`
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

var (
	ccdCacheMu        sync.Mutex
	ccdTranscriptPath = map[string]string{}
	ccdTranscriptData = map[string]cachedTranscript{}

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
		if state == "working" && summary.activePlan != "" && current != "" {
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

		nodes[id] = &CcdSessionNode{
			ID:          id,
			Title:       title,
			State:       state,
			EdgeLabel:   edgeLabelOf[id],
			Repo:        formatRepoLabel(rec.Cwd, rec.WorktreeName),
			UpdatedAt:   rec.LastActivityAt,
			Link:        "claude://claude.ai/epitaxy/" + id,
			OverallGoal: overall,
			CurrentGoal: current,
			LastReply:   lastReply,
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
	lastReply = truncateRunes(latestAssistant, 1800)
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
