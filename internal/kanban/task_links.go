package kanban

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	taskLinksCacheFile      = "task-links-cache.json"
	taskLinksMaxCacheEntry  = 200
	taskLinksDefaultMagpie  = "http://127.0.0.1:3425"
	taskLinksHTTPTimeout    = 30 * time.Second
	taskLinksFailureBackoff = 2 * time.Minute
)

var reBracketTaskCode = regexp.MustCompile(`\[(\d{3,5})\]`)

type TaskSessionMatch struct {
	SessionID string `json:"sessionId"`
	Source    string `json:"source"` // "code" | "llm"
}

type TaskSessionLinksSnapshot struct {
	Links     map[string][]TaskSessionMatch `json:"links"`
	Pending   bool                          `json:"pending"`
	Model     string                        `json:"model,omitempty"`
	UpdatedAt string                        `json:"updatedAt,omitempty"`
}

type llmTaskBrief struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Parent   string `json:"parent,omitempty"`
	Category string `json:"category,omitempty"`
}

type llmSessionBrief struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Goal  string `json:"goal,omitempty"`
	Repo  string `json:"repo,omitempty"`
}

type llmClassifyResult struct {
	Matches      map[string]string // sessionID -> taskID ("" means none)
	Model        string
	InputTokens  int64
	OutputTokens int64
}

type llmClassifierFunc func(ctx context.Context, tasks []llmTaskBrief, sessions []llmSessionBrief) (llmClassifyResult, error)

type taskLinkCacheEntry struct {
	SessionSig string `json:"sessionSig"`
	TaskID     string `json:"taskId"`
	UpdatedAt  string `json:"updatedAt"`
}

type taskLinkDiskCache struct {
	TaskDigest string                        `json:"taskDigest"`
	Model      string                        `json:"model,omitempty"`
	Entries    map[string]taskLinkCacheEntry `json:"entries"`
}

type TaskLinksService struct {
	dataDir    string
	classifier llmClassifierFunc
	usage      *UsageStats
	events     *EventBroker
	now        func() time.Time

	mu           sync.Mutex
	taskDigest   string
	model        string
	updatedAt    string
	entries      map[string]taskLinkCacheEntry
	inflight     bool
	lastFailedAt time.Time
	dirty        bool

	modelMu       sync.Mutex
	resolvedModel string
	modelChecked  time.Time
}

func NewTaskLinksService(dataDir string, usage *UsageStats, events *EventBroker) *TaskLinksService {
	svc := &TaskLinksService{
		dataDir: dataDir,
		usage:   usage,
		events:  events,
		now:     time.Now,
		entries: make(map[string]taskLinkCacheEntry),
	}
	svc.classifier = svc.classifyViaMagpie
	svc.loadCache()
	return svc
}

func (s *TaskLinksService) cachePath() string {
	return filepath.Join(s.dataDir, taskLinksCacheFile)
}

func (s *TaskLinksService) loadCache() {
	if s.dataDir == "" {
		return
	}
	b, err := os.ReadFile(s.cachePath())
	if err != nil {
		return
	}
	var dc taskLinkDiskCache
	if err := json.Unmarshal(b, &dc); err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.taskDigest = dc.TaskDigest
	s.model = dc.Model
	if dc.Entries != nil {
		s.entries = dc.Entries
	}
}

func (s *TaskLinksService) Flush() {
	s.flushWithActive(nil)
}

func (s *TaskLinksService) flushWithActive(activeIDs map[string]struct{}) {
	if s == nil || s.dataDir == "" {
		return
	}
	s.mu.Lock()
	if !s.dirty {
		s.mu.Unlock()
		return
	}
	s.pruneEntriesLocked(activeIDs)
	dc := taskLinkDiskCache{
		TaskDigest: s.taskDigest,
		Model:      s.model,
		Entries:    make(map[string]taskLinkCacheEntry, len(s.entries)),
	}
	for k, v := range s.entries {
		dc.Entries[k] = v
	}
	s.dirty = false
	s.mu.Unlock()

	b, err := json.MarshalIndent(dc, "", "  ")
	if err != nil {
		return
	}
	if err := os.MkdirAll(s.dataDir, 0o700); err != nil {
		return
	}
	tmp := s.cachePath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return
	}
	if err := os.Rename(tmp, s.cachePath()); err != nil {
		_ = os.Remove(tmp)
	}
}

func (s *TaskLinksService) pruneEntriesLocked(activeIDs map[string]struct{}) {
	if len(s.entries) <= taskLinksMaxCacheEntry {
		return
	}
	type pair struct {
		id string
		at string
	}
	inactive := make([]pair, 0, len(s.entries))
	for id, e := range s.entries {
		if _, isActive := activeIDs[id]; isActive {
			continue
		}
		inactive = append(inactive, pair{id: id, at: e.UpdatedAt})
	}
	sort.Slice(inactive, func(i, j int) bool { return inactive[i].at < inactive[j].at })
	excess := len(s.entries) - taskLinksMaxCacheEntry
	for i := 0; i < len(inactive) && i < excess; i++ {
		delete(s.entries, inactive[i].id)
	}
}

func extractTaskCodes(title string) []string {
	matches := reBracketTaskCode.FindAllStringSubmatch(title, -1)
	if len(matches) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(matches))
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		code := m[1]
		if _, ok := seen[code]; !ok {
			seen[code] = struct{}{}
			out = append(out, code)
		}
	}
	return out
}

func shortHash(parts ...string) string {
	h := sha256.New()
	for _, p := range parts {
		h.Write([]byte(p))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

func flattenFeishuTasks(roots []FeishuTrackerTask) []llmTaskBrief {
	out := make([]llmTaskBrief, 0, len(roots)*2)
	var walk func(items []FeishuTrackerTask, parentTitle string)
	walk = func(items []FeishuTrackerTask, parentTitle string) {
		for _, item := range items {
			if item.ID != "" {
				out = append(out, llmTaskBrief{
					ID:       item.ID,
					Title:    item.Title,
					Parent:   parentTitle,
					Category: item.Category,
				})
			}
			if len(item.Children) > 0 {
				walk(item.Children, item.Title)
			}
		}
	}
	walk(roots, "")
	return out
}

func computeTaskDigest(tasks []llmTaskBrief) string {
	sorted := make([]llmTaskBrief, len(tasks))
	copy(sorted, tasks)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].ID < sorted[j].ID })
	parts := make([]string, 0, len(sorted)*4)
	for _, t := range sorted {
		parts = append(parts, t.ID, t.Title, t.Parent, t.Category)
	}
	return shortHash(parts...)
}

func sessionSignature(node *CcdSessionNode) string {
	return shortHash(node.Title, truncateRunes(node.OverallGoal, 160), node.Repo)
}

func appendUniqueMatch(dst map[string][]TaskSessionMatch, taskID string, m TaskSessionMatch) {
	if taskID == "" || m.SessionID == "" {
		return
	}
	for _, existing := range dst[taskID] {
		if existing.SessionID == m.SessionID {
			return
		}
	}
	dst[taskID] = append(dst[taskID], m)
}

// Compute returns immediate [NNNN] code matches merged with cached LLM matches,
// and triggers an asynchronous background LLM classification only for uncached unnumbered root sessions.
func (s *TaskLinksService) Compute(tasks []FeishuTrackerTask, sessions CcdSessionsSnapshot, force bool) TaskSessionLinksSnapshot {
	flatTasks := flattenFeishuTasks(tasks)
	links := make(map[string][]TaskSessionMatch)
	if len(flatTasks) == 0 || len(sessions.Trees) == 0 {
		return TaskSessionLinksSnapshot{Links: links}
	}

	validTaskIDs := make(map[string]struct{}, len(flatTasks))
	tasksByCode := make(map[string][]string)
	for _, t := range flatTasks {
		validTaskIDs[t.ID] = struct{}{}
		for _, code := range extractTaskCodes(t.Title) {
			tasksByCode[code] = append(tasksByCode[code], t.ID)
		}
	}

	// Step 1: exact [NNNN] matching across active session trees.
	rootCodeTouched := make(map[string]bool, len(sessions.Trees))
	for _, root := range sessions.Trees {
		if len(extractTaskCodes(root.Title)) > 0 {
			// A session explicitly numbered with [NNNN] belongs to that code; do not force-map it to another task via LLM.
			rootCodeTouched[root.ID] = true
		}

		var walk func(n *CcdSessionNode, matchedTaskIDs map[string]bool)
		walk = func(n *CcdSessionNode, matchedTaskIDs map[string]bool) {
			localMatched := matchedTaskIDs
			codes := extractTaskCodes(n.Title)
			if len(codes) > 0 {
				nextMap := make(map[string]bool, len(matchedTaskIDs)+len(codes))
				for k, v := range matchedTaskIDs {
					nextMap[k] = v
				}
				for _, code := range codes {
					for _, tid := range tasksByCode[code] {
						rootCodeTouched[root.ID] = true
						if !nextMap[tid] {
							appendUniqueMatch(links, tid, TaskSessionMatch{SessionID: n.ID, Source: "code"})
							nextMap[tid] = true
						}
					}
				}
				localMatched = nextMap
			}
			for _, c := range n.Children {
				walk(c, localMatched)
			}
		}
		walk(root, nil)
	}

	// Step 2: collect unnumbered active root sessions for lightweight LLM classification.
	candidates := make([]llmSessionBrief, 0, len(sessions.Trees))
	sigs := make(map[string]string, len(sessions.Trees))
	for _, root := range sessions.Trees {
		if rootCodeTouched[root.ID] {
			continue
		}
		sig := sessionSignature(root)
		sigs[root.ID] = sig
		candidates = append(candidates, llmSessionBrief{
			ID:    root.ID,
			Title: truncateRunes(root.Title, 120),
			Goal:  truncateRunes(root.OverallGoal, 160),
			Repo:  root.Repo,
		})
	}

	taskDigest := computeTaskDigest(flatTasks)
	now := s.now()

	s.mu.Lock()
	if s.taskDigest != taskDigest {
		s.taskDigest = taskDigest
		s.entries = make(map[string]taskLinkCacheEntry)
		s.lastFailedAt = time.Time{}
		s.dirty = true
	}

	var uncached []llmSessionBrief
	for _, cand := range candidates {
		entry, ok := s.entries[cand.ID]
		if !force && ok && entry.SessionSig == sigs[cand.ID] {
			if entry.TaskID != "" {
				if _, valid := validTaskIDs[entry.TaskID]; valid {
					appendUniqueMatch(links, entry.TaskID, TaskSessionMatch{SessionID: cand.ID, Source: "llm"})
				}
			}
			continue
		}
		uncached = append(uncached, cand)
	}

	shouldRun := len(uncached) > 0 && !s.inflight && (force || s.lastFailedAt.IsZero() || now.Sub(s.lastFailedAt) >= taskLinksFailureBackoff)
	if shouldRun {
		s.inflight = true
		tasksCopy := append([]llmTaskBrief(nil), flatTasks...)
		uncachedCopy := append([]llmSessionBrief(nil), uncached...)
		sigsCopy := make(map[string]string, len(uncachedCopy))
		for _, c := range uncachedCopy {
			sigsCopy[c.ID] = sigs[c.ID]
		}
		activeIDs := make(map[string]struct{}, len(candidates))
		for _, c := range candidates {
			activeIDs[c.ID] = struct{}{}
		}
		digestCopy := taskDigest
		go s.runClassifyAsync(digestCopy, tasksCopy, uncachedCopy, sigsCopy, validTaskIDs, activeIDs)
	}

	snap := TaskSessionLinksSnapshot{
		Links:     links,
		Pending:   s.inflight,
		Model:     s.model,
		UpdatedAt: s.updatedAt,
	}
	s.mu.Unlock()

	return snap
}

func (s *TaskLinksService) runClassifyAsync(
	digest string,
	tasks []llmTaskBrief,
	sessions []llmSessionBrief,
	sigs map[string]string,
	validTaskIDs map[string]struct{},
	activeIDs map[string]struct{},
) {
	ctx, cancel := context.WithTimeout(context.Background(), taskLinksHTTPTimeout)
	defer cancel()

	res, err := s.classifier(ctx, tasks, sessions)
	now := s.now()

	s.mu.Lock()
	s.inflight = false
	if err != nil {
		s.lastFailedAt = now
		s.mu.Unlock()
		if s.events != nil {
			s.events.Publish("links")
		}
		return
	}

	incomplete := false
	if res.Model != "" {
		s.model = res.Model
	}
	s.updatedAt = now.UTC().Format(time.RFC3339)
	if s.taskDigest == digest {
		for _, sess := range sessions {
			rawVal, present := res.Matches[sess.ID]
			if !present {
				// 模型漏掉该 session，不把缺省值永久缓存为无匹配，交由退避后重试。
				incomplete = true
				continue
			}
			tid := strings.TrimSpace(rawVal)
			if tid != "" {
				if _, ok := validTaskIDs[tid]; !ok {
					// 模型幻觉出无效 taskId，不永久缓存，进入退避。
					incomplete = true
					continue
				}
			}
			s.entries[sess.ID] = taskLinkCacheEntry{
				SessionSig: sigs[sess.ID],
				TaskID:     tid,
				UpdatedAt:  s.updatedAt,
			}
			s.dirty = true
		}
	}
	if incomplete {
		s.lastFailedAt = now
	} else {
		s.lastFailedAt = time.Time{}
	}
	s.mu.Unlock()

	if s.usage != nil {
		s.usage.RecordLLM(res.InputTokens, res.OutputTokens)
	}
	s.flushWithActive(activeIDs)
	if s.events != nil {
		s.events.Publish("links")
	}
}

func magpieBaseURL() string {
	if v := strings.TrimSpace(os.Getenv("LOOM_MAGPIE_URL")); v != "" {
		return strings.TrimRight(v, "/")
	}
	return taskLinksDefaultMagpie
}

func (s *TaskLinksService) resolveMagpieModels(ctx context.Context, baseURL string) []string {
	if v := strings.TrimSpace(os.Getenv("LOOM_MAGPIE_MODEL")); v != "" {
		return []string{v}
	}
	s.modelMu.Lock()
	cached := s.resolvedModel
	fresh := cached != "" && time.Since(s.modelChecked) < 10*time.Minute
	s.modelMu.Unlock()

	var ids []string
	if !fresh {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/v1/models", nil)
		if err == nil {
			client := &http.Client{Timeout: 3 * time.Second}
			if resp, err := client.Do(req); err == nil {
				defer resp.Body.Close()
				if resp.StatusCode == http.StatusOK {
					var body struct {
						Data []struct {
							ID string `json:"id"`
						} `json:"data"`
					}
					if json.NewDecoder(io.LimitReader(resp.Body, 512*1024)).Decode(&body) == nil {
						for _, item := range body.Data {
							if id := strings.TrimSpace(item.ID); id != "" {
								ids = append(ids, id)
							}
						}
					}
				}
			}
		}
	}

	candidates := rankLightweightModels(ids)
	if len(candidates) == 0 {
		candidates = []string{"auto/gemini-4-carbon:latest", "alicloud-asa/claude-haiku-4-5", "auto/gemini-4-hydrogen:latest", "auto/gemini-4-neon:latest"}
	}
	if fresh && cached != "" {
		// Put last known working model first, keep others as fallbacks.
		ordered := []string{cached}
		for _, c := range candidates {
			if c != cached {
				ordered = append(ordered, c)
			}
		}
		return ordered
	}
	return candidates
}

func rankLightweightModels(ids []string) []string {
	if len(ids) == 0 {
		return nil
	}
	// 优先选择无额外思考 token、速度快、消耗极低的轻量模型。
	priorities := []string{
		"auto/gemini-4-carbon",
		"gemini-4-carbon",
		"claude-haiku",
		"auto/gemini-4-hydrogen",
		"auto/gemini-4-neon",
		"mini",
		"flash",
		"haiku",
	}
	seen := make(map[string]struct{}, len(ids))
	out := make([]string, 0, 4)
	for _, kw := range priorities {
		for _, id := range ids {
			if _, ok := seen[id]; ok {
				continue
			}
			if strings.Contains(strings.ToLower(id), kw) {
				seen[id] = struct{}{}
				out = append(out, id)
				if len(out) >= 4 {
					return out
				}
			}
		}
	}
	if len(out) == 0 {
		out = append(out, ids[0])
	}
	return out
}

func (s *TaskLinksService) classifyViaMagpie(ctx context.Context, tasks []llmTaskBrief, sessions []llmSessionBrief) (llmClassifyResult, error) {
	baseURL := magpieBaseURL()
	models := s.resolveMagpieModels(ctx, baseURL)

	payloadObj := map[string]any{
		"tasks":    tasks,
		"sessions": sessions,
	}
	userJSON, err := json.Marshal(payloadObj)
	if err != nil {
		return llmClassifyResult{}, err
	}

	sysPrompt := `你是任务归类器。给定飞书任务列表 tasks 与未编号的 Claude 会话列表 sessions，判断每条 session 是否明确属于某条 task。
规则：
1. 仅当会话主题、目标或仓库与某条任务高度明确相关时，返回该任务的 id；若同时符合某子任务，优先填子任务 id。
2. 不相关、泛泛闲聊或不确定时，必须返回 null（宁缺毋滥）。
3. 严格只输出 JSON，不要解释文字，格式为：{"matches":{"<sessionId>":"<taskId或null>"}}`

	var lastErr error
	for _, model := range models {
		res, err := s.callMagpieModel(ctx, baseURL, model, sysPrompt, string(userJSON))
		if err == nil {
			s.modelMu.Lock()
			s.resolvedModel = model
			s.modelChecked = time.Now()
			s.modelMu.Unlock()
			return res, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = errors.New("no magpie model available")
	}
	return llmClassifyResult{}, lastErr
}

func (s *TaskLinksService) callMagpieModel(ctx context.Context, baseURL, model, sysPrompt, userJSON string) (llmClassifyResult, error) {
	reqBody := map[string]any{
		"model":            model,
		"temperature":      0,
		"max_tokens":       1024,
		"reasoning_effort": "low",
		"messages": []map[string]string{
			{"role": "system", "content": sysPrompt},
			{"role": "user", "content": userJSON},
		},
	}
	rawReq, err := json.Marshal(reqBody)
	if err != nil {
		return llmClassifyResult{}, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/v1/chat/completions", bytes.NewReader(rawReq))
	if err != nil {
		return llmClassifyResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")

	client := &http.Client{Timeout: taskLinksHTTPTimeout}
	resp, err := client.Do(req)
	if err != nil {
		return llmClassifyResult{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return llmClassifyResult{}, fmt.Errorf("magpie status %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}

	var apiResp struct {
		Model   string `json:"model"`
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Usage struct {
			PromptTokens     int64 `json:"prompt_tokens"`
			CompletionTokens int64 `json:"completion_tokens"`
		} `json:"usage"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&apiResp); err != nil {
		return llmClassifyResult{}, err
	}
	if len(apiResp.Choices) == 0 {
		return llmClassifyResult{}, errors.New("empty choices from magpie")
	}

	content := stripJSONCodeFence(apiResp.Choices[0].Message.Content)
	parsed, err := parseMatchesJSON(content)
	if err != nil {
		return llmClassifyResult{}, err
	}

	usedModel := strings.TrimSpace(apiResp.Model)
	if usedModel == "" {
		usedModel = model
	}

	return llmClassifyResult{
		Matches:      parsed,
		Model:        usedModel,
		InputTokens:  apiResp.Usage.PromptTokens,
		OutputTokens: apiResp.Usage.CompletionTokens,
	}, nil
}

func stripJSONCodeFence(s string) string {
	s = strings.TrimSpace(s)
	if strings.HasPrefix(s, "```") {
		if idx := strings.IndexByte(s, '\n'); idx >= 0 {
			s = s[idx+1:]
		}
		if end := strings.LastIndex(s, "```"); end >= 0 {
			s = s[:end]
		}
	}
	s = strings.TrimSpace(s)
	if start := strings.IndexByte(s, '{'); start >= 0 {
		if end := strings.LastIndexByte(s, '}'); end > start {
			s = s[start : end+1]
		}
	}
	return strings.TrimSpace(s)
}

func parseMatchesJSON(raw string) (map[string]string, error) {
	var wrapped struct {
		Matches map[string]*string `json:"matches"`
	}
	if err := json.Unmarshal([]byte(raw), &wrapped); err == nil && wrapped.Matches != nil {
		out := make(map[string]string, len(wrapped.Matches))
		for k, v := range wrapped.Matches {
			if v != nil {
				out[k] = strings.TrimSpace(*v)
			} else {
				out[k] = ""
			}
		}
		return out, nil
	}

	var flat map[string]*string
	if err := json.Unmarshal([]byte(raw), &flat); err != nil {
		return nil, err
	}
	out := make(map[string]string, len(flat))
	for k, v := range flat {
		if v != nil {
			out[k] = strings.TrimSpace(*v)
		} else {
			out[k] = ""
		}
	}
	return out, nil
}
