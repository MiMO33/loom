package kanban

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	feishuTasksConfigFile  = "feishu-tasks.json"
	feishuTasksCacheFile   = "feishu-tasks-cache.json"
	feishuTasksCacheTTL    = 2 * time.Minute
	feishuTasksPollPeriod   = 5 * time.Minute
	feishuTasksFetchTimeout = 25 * time.Second
)

var (
	feishuMarkdownLinkRe = regexp.MustCompile(`\]\((https?://[^\s\)]+)\)`)
	feishuPlainURLRe     = regexp.MustCompile(`https?://[^\s\)\]>\"']+`)
)

type FeishuTasksConfig struct {
	BaseToken      string `json:"baseToken"`
	TrackerTableID string `json:"trackerTableId"`
	TodoTableID    string `json:"todoTableId"`
	BaseURL        string `json:"baseUrl,omitempty"`
}

func (c FeishuTasksConfig) Configured() bool {
	return c.BaseToken != "" && (c.TrackerTableID != "" || c.TodoTableID != "")
}

type FeishuTrackerTask struct {
	ID            string              `json:"id"`
	Title         string              `json:"title"`
	Status        string              `json:"status"`
	Priority      string              `json:"priority,omitempty"`
	Category      string              `json:"category,omitempty"`
	DueDate       string              `json:"dueDate,omitempty"`
	DocURL        string              `json:"docUrl,omitempty"`
	TotalChildren int                 `json:"totalChildren,omitempty"`
	DoneChildren  int                 `json:"doneChildren,omitempty"`
	Children      []FeishuTrackerTask `json:"children,omitempty"`
}

type FeishuTodoTask struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Status   string `json:"status"`
	DueDate  string `json:"dueDate,omitempty"`
	PlanDate string `json:"planDate,omitempty"`
}

type FeishuTasksSnapshot struct {
	Configured bool                `json:"configured"`
	Loading    bool                `json:"loading"`
	UpdatedAt  string              `json:"updatedAt,omitempty"`
	BaseURL    string              `json:"baseUrl,omitempty"`
	Error      string              `json:"error,omitempty"`
	Tracker    []FeishuTrackerTask `json:"tracker"`
	Todos      []FeishuTodoTask    `json:"todos"`
}

type feishuDiskCache struct {
	UpdatedAt string              `json:"updatedAt"`
	Tracker   []FeishuTrackerTask `json:"tracker"`
	Todos     []FeishuTodoTask    `json:"todos"`
}

type feishuTableFetcher func(ctx context.Context, baseToken, tableID string) ([]byte, error)
type feishuRecordCreator func(ctx context.Context, baseToken, tableID string, fields map[string]any) (string, error)

type FeishuTaskCreateInput struct {
	Target   string `json:"target"` // "todo" | "tracker"
	Title    string `json:"title"`
	Category string `json:"category,omitempty"`
	Priority string `json:"priority,omitempty"`
	DueDate  string `json:"dueDate,omitempty"`
}

type FeishuTasksService struct {
	dataDir string
	fetch   feishuTableFetcher
	create  feishuRecordCreator
	now     func() time.Time

	mu           sync.Mutex
	tracker      []FeishuTrackerTask
	todos        []FeishuTodoTask
	updatedAt    time.Time
	lastError    string
	refreshing   bool
	refreshDone  chan struct{}
	cancelActive context.CancelFunc
}

func NewFeishuTasksService(dataDir string) *FeishuTasksService {
	svc := &FeishuTasksService{
		dataDir: dataDir,
		fetch:   runLarkRecordList,
		create:  runLarkRecordCreate,
		now:     time.Now,
	}
	svc.loadDiskCache()
	return svc
}

func (s *FeishuTasksService) configPath() string {
	return filepath.Join(s.dataDir, feishuTasksConfigFile)
}

func (s *FeishuTasksService) cachePath() string {
	return filepath.Join(s.dataDir, feishuTasksCacheFile)
}

func (s *FeishuTasksService) LoadConfig() FeishuTasksConfig {
	var cfg FeishuTasksConfig
	if b, err := os.ReadFile(s.configPath()); err == nil {
		_ = json.Unmarshal(b, &cfg)
	}
	if v := os.Getenv("LOOM_FEISHU_BASE_TOKEN"); v != "" {
		cfg.BaseToken = v
	}
	if v := os.Getenv("LOOM_FEISHU_TRACKER_TABLE_ID"); v != "" {
		cfg.TrackerTableID = v
	}
	if v := os.Getenv("LOOM_FEISHU_TODO_TABLE_ID"); v != "" {
		cfg.TodoTableID = v
	}
	if v := os.Getenv("LOOM_FEISHU_BASE_URL"); v != "" {
		cfg.BaseURL = v
	}
	cfg.BaseToken = strings.TrimSpace(cfg.BaseToken)
	cfg.TrackerTableID = strings.TrimSpace(cfg.TrackerTableID)
	cfg.TodoTableID = strings.TrimSpace(cfg.TodoTableID)
	cfg.BaseURL = strings.TrimSpace(cfg.BaseURL)
	return cfg
}

func (s *FeishuTasksService) loadDiskCache() {
	b, err := os.ReadFile(s.cachePath())
	if err != nil {
		return
	}
	var dc feishuDiskCache
	if err := json.Unmarshal(b, &dc); err != nil {
		return
	}
	var ts time.Time
	if dc.UpdatedAt != "" {
		if parsed, err := time.Parse(time.RFC3339Nano, dc.UpdatedAt); err == nil {
			ts = parsed
		}
	}
	s.mu.Lock()
	s.tracker = dc.Tracker
	s.todos = dc.Todos
	s.updatedAt = ts
	s.mu.Unlock()
}

func (s *FeishuTasksService) saveDiskCache(updatedAt time.Time, tracker []FeishuTrackerTask, todos []FeishuTodoTask) {
	if s.dataDir == "" {
		return
	}
	dc := feishuDiskCache{
		UpdatedAt: updatedAt.UTC().Format(time.RFC3339Nano),
		Tracker:   tracker,
		Todos:     todos,
	}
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

func cloneFeishuTrackerList(in []FeishuTrackerTask) []FeishuTrackerTask {
	if len(in) == 0 {
		return []FeishuTrackerTask{}
	}
	out := make([]FeishuTrackerTask, len(in))
	for i, item := range in {
		if len(item.Children) > 0 {
			item.Children = cloneFeishuTrackerList(item.Children)
		} else {
			item.Children = nil
		}
		out[i] = item
	}
	return out
}

func cloneFeishuTodoList(in []FeishuTodoTask) []FeishuTodoTask {
	if len(in) == 0 {
		return []FeishuTodoTask{}
	}
	out := make([]FeishuTodoTask, len(in))
	copy(out, in)
	return out
}

func (s *FeishuTasksService) snapshotLocked(cfg FeishuTasksConfig) FeishuTasksSnapshot {
	snap := FeishuTasksSnapshot{
		Configured: cfg.Configured(),
		Loading:    s.refreshing,
		BaseURL:    cfg.BaseURL,
		Error:      s.lastError,
		Tracker:    cloneFeishuTrackerList(s.tracker),
		Todos:      cloneFeishuTodoList(s.todos),
	}
	if !s.updatedAt.IsZero() {
		snap.UpdatedAt = s.updatedAt.UTC().Format(time.RFC3339)
	}
	return snap
}

// Get 返回当前飞书个人任务快照。
// 当 forceRefresh 为 false 且缓存已过期时，立即返回已有快照并在后台刷新。
// 当 forceRefresh 为 true 时，同步等待本次拉取完成后返回最新快照。
func (s *FeishuTasksService) Get(ctx context.Context, forceRefresh bool) FeishuTasksSnapshot {
	cfg := s.LoadConfig()
	if !cfg.Configured() {
		return FeishuTasksSnapshot{
			Configured: false,
			Tracker:    []FeishuTrackerTask{},
			Todos:      []FeishuTodoTask{},
		}
	}

	s.mu.Lock()
	stale := s.updatedAt.IsZero() || s.now().Sub(s.updatedAt) >= feishuTasksCacheTTL
	var waitCh chan struct{}
	if forceRefresh || stale {
		if s.refreshing {
			waitCh = s.refreshDone
		} else {
			waitCh = s.startRefreshLocked(cfg)
		}
	}
	if !forceRefresh {
		snap := s.snapshotLocked(cfg)
		s.mu.Unlock()
		return snap
	}
	s.mu.Unlock()

	if waitCh != nil {
		select {
		case <-waitCh:
		case <-ctx.Done():
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	return s.snapshotLocked(cfg)
}

func (s *FeishuTasksService) TriggerRefreshIfConfigured() {
	cfg := s.LoadConfig()
	if !cfg.Configured() {
		return
	}
	s.mu.Lock()
	if !s.refreshing {
		_ = s.startRefreshLocked(cfg)
	}
	s.mu.Unlock()
}

func (s *FeishuTasksService) StartBackgroundLoop(stopCh <-chan struct{}, wg *sync.WaitGroup) {
	wg.Add(1)
	go func() {
		defer wg.Done()

		// 启动后若缓存缺失或已超过 30 秒则静默预热，保证首次打开面板即可直出任务。
		cfg := s.LoadConfig()
		if cfg.Configured() {
			s.mu.Lock()
			needsWarmup := s.updatedAt.IsZero() || s.now().Sub(s.updatedAt) >= 30*time.Second
			if needsWarmup && !s.refreshing {
				_ = s.startRefreshLocked(cfg)
			}
			s.mu.Unlock()
		}

		ticker := time.NewTicker(feishuTasksPollPeriod)
		defer ticker.Stop()

		for {
			select {
			case <-stopCh:
				s.cancelInFlight()
				return
			case <-ticker.C:
				s.TriggerRefreshIfConfigured()
			}
		}
	}()
}

func (s *FeishuTasksService) cancelInFlight() {
	s.mu.Lock()
	cancel := s.cancelActive
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (s *FeishuTasksService) startRefreshLocked(cfg FeishuTasksConfig) chan struct{} {
	done := make(chan struct{})
	ctx, cancel := context.WithTimeout(context.Background(), feishuTasksFetchTimeout)
	s.refreshing = true
	s.refreshDone = done
	s.cancelActive = cancel

	go func() {
		defer cancel()
		tracker, todos, err := s.fetchAll(ctx, cfg)
		fetchedAt := s.now()
		if err == nil {
			s.saveDiskCache(fetchedAt, tracker, todos)
		}

		s.mu.Lock()
		if err != nil {
			s.lastError = err.Error()
		} else {
			s.tracker = tracker
			s.todos = todos
			s.updatedAt = fetchedAt
			s.lastError = ""
		}
		s.refreshing = false
		s.cancelActive = nil
		close(done)
		s.mu.Unlock()
	}()

	return done
}

func (s *FeishuTasksService) fetchAll(ctx context.Context, cfg FeishuTasksConfig) ([]FeishuTrackerTask, []FeishuTodoTask, error) {
	var (
		wg         sync.WaitGroup
		tracker    []FeishuTrackerTask
		todos      []FeishuTodoTask
		trackerErr error
		todoErr    error
	)

	if cfg.TrackerTableID != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			raw, err := s.fetch(ctx, cfg.BaseToken, cfg.TrackerTableID)
			if err != nil {
				trackerErr = fmt.Errorf("Tracker 拉取失败：%w", err)
				return
			}
			tracker, err = parseTrackerRecords(raw)
			if err != nil {
				trackerErr = fmt.Errorf("Tracker 解析失败：%w", err)
			}
		}()
	}

	if cfg.TodoTableID != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			raw, err := s.fetch(ctx, cfg.BaseToken, cfg.TodoTableID)
			if err != nil {
				todoErr = fmt.Errorf("每日待办拉取失败：%w", err)
				return
			}
			todos, err = parseTodoRecords(raw)
			if err != nil {
				todoErr = fmt.Errorf("每日待办解析失败：%w", err)
			}
		}()
	}

	wg.Wait()

	if trackerErr != nil && todoErr != nil {
		return nil, nil, errors.New(trackerErr.Error() + "；" + todoErr.Error())
	}
	if trackerErr != nil {
		return nil, nil, trackerErr
	}
	if todoErr != nil {
		return nil, nil, todoErr
	}
	return tracker, todos, nil
}

func runLarkRecordList(ctx context.Context, baseToken, tableID string) ([]byte, error) {
	bin, err := exec.LookPath("lark-cli")
	if err != nil {
		return nil, errors.New("未找到 lark-cli，请确认已安装并在 PATH 中")
	}

	cmd := exec.CommandContext(
		ctx,
		bin,
		"base", "+record-list",
		"--base-token", baseToken,
		"--table-id", tableID,
		"--json",
		"--limit", "200",
	)
	// 在临时目录执行，避免任何临时产物落入仓库目录。
	cmd.Dir = os.TempDir()

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if msg != "" {
			if len(msg) > 180 {
				msg = msg[:180] + "…"
			}
			return nil, fmt.Errorf("%s", msg)
		}
		return nil, err
	}
	return stdout.Bytes(), nil
}

func runLarkRecordCreate(ctx context.Context, baseToken, tableID string, fields map[string]any) (string, error) {
	bin, err := exec.LookPath("lark-cli")
	if err != nil {
		return "", errors.New("未找到 lark-cli，请确认已安装并在 PATH 中")
	}

	payload, err := json.Marshal(fields)
	if err != nil {
		return "", err
	}

	cmd := exec.CommandContext(
		ctx,
		bin,
		"base", "+record-upsert",
		"--base-token", baseToken,
		"--table-id", tableID,
		"--json", string(payload),
		"--format", "json",
	)
	cmd.Dir = os.TempDir()

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if msg != "" {
			if len(msg) > 180 {
				msg = msg[:180] + "…"
			}
			return "", fmt.Errorf("%s", msg)
		}
		return "", err
	}

	var resp struct {
		OK    bool `json:"ok"`
		Error any  `json:"error,omitempty"`
		Data  struct {
			RecordID string `json:"record_id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &resp); err == nil {
		if !resp.OK && resp.Error != nil {
			return "", fmt.Errorf("飞书写入失败：%v", resp.Error)
		}
		return resp.Data.RecordID, nil
	}
	return "", nil
}

// Create adds a new task to Feishu personal Base (每日待办 or Tracker) and updates local cache immediately.
func (s *FeishuTasksService) Create(ctx context.Context, in FeishuTaskCreateInput) (FeishuTasksSnapshot, error) {
	cfg := s.LoadConfig()
	if !cfg.Configured() {
		return FeishuTasksSnapshot{}, Fail("尚未配置飞书个人任务数据源（~/.loom/feishu-tasks.json）", 400)
	}

	title := strings.TrimSpace(in.Title)
	if title == "" {
		return FeishuTasksSnapshot{}, Fail("请输入任务名称", 400)
	}
	if len([]rune(title)) > 200 {
		return FeishuTasksSnapshot{}, Fail("任务名称过长", 400)
	}

	due := strings.TrimSpace(in.DueDate)
	if due != "" {
		if _, err := time.Parse("2006-01-02", due); err != nil {
			return FeishuTasksSnapshot{}, Fail("截止日期格式应为 YYYY-MM-DD", 400)
		}
	}

	target := strings.TrimSpace(in.Target)
	if target == "" {
		if cfg.TodoTableID != "" {
			target = "todo"
		} else {
			target = "tracker"
		}
	}

	reqCtx, cancel := context.WithTimeout(ctx, feishuTasksFetchTimeout)
	defer cancel()

	switch target {
	case "todo":
		if cfg.TodoTableID == "" {
			return FeishuTasksSnapshot{}, Fail("未配置每日待办表 ID", 400)
		}
		fields := map[string]any{
			"任务": title,
			"状态": []string{"待办"},
		}
		if due != "" {
			fields["截止日期"] = due
		}
		recID, err := s.create(reqCtx, cfg.BaseToken, cfg.TodoTableID, fields)
		if err != nil {
			return FeishuTasksSnapshot{}, fmt.Errorf("写入每日待办失败：%w", err)
		}
		now := s.now()
		s.mu.Lock()
		newTodo := FeishuTodoTask{
			ID:      recID,
			Title:   title,
			Status:  "待办",
			DueDate: due,
		}
		s.todos = append([]FeishuTodoTask{newTodo}, s.todos...)
		s.updatedAt = now
		s.lastError = ""
		trackerCopy := cloneFeishuTrackerList(s.tracker)
		todosCopy := cloneFeishuTodoList(s.todos)
		snap := s.snapshotLocked(cfg)
		s.mu.Unlock()
		s.saveDiskCache(now, trackerCopy, todosCopy)
		return snap, nil

	case "tracker":
		if cfg.TrackerTableID == "" {
			return FeishuTasksSnapshot{}, Fail("未配置 Tracker 表 ID", 400)
		}
		category := strings.TrimSpace(in.Category)
		switch category {
		case "💼 ASA", "📚 学习", "🏠 日常":
		default:
			category = "🏠 日常"
		}
		priority := strings.TrimSpace(in.Priority)
		switch priority {
		case "高", "中", "低":
		default:
			priority = "中"
		}
		fields := map[string]any{
			"任务名": title,
			"状态":  []string{"未开始"},
			"类别":  []string{category},
			"优先级": []string{priority},
		}
		if due != "" {
			fields["截止日期"] = due
		}
		recID, err := s.create(reqCtx, cfg.BaseToken, cfg.TrackerTableID, fields)
		if err != nil {
			return FeishuTasksSnapshot{}, fmt.Errorf("写入 Tracker 失败：%w", err)
		}
		now := s.now()
		s.mu.Lock()
		newTask := FeishuTrackerTask{
			ID:       recID,
			Title:    title,
			Status:   "未开始",
			Priority: priority,
			Category: category,
			DueDate:  due,
		}
		s.tracker = append([]FeishuTrackerTask{newTask}, s.tracker...)
		s.updatedAt = now
		s.lastError = ""
		trackerCopy := cloneFeishuTrackerList(s.tracker)
		todosCopy := cloneFeishuTodoList(s.todos)
		snap := s.snapshotLocked(cfg)
		s.mu.Unlock()
		s.saveDiskCache(now, trackerCopy, todosCopy)
		return snap, nil

	default:
		return FeishuTasksSnapshot{}, Fail("未知的任务目标表", 400)
	}
}

type larkRecordListResp struct {
	OK    bool `json:"ok"`
	Error any  `json:"error,omitempty"`
	Data  struct {
		Fields       []string `json:"fields"`
		RecordIDList []string `json:"record_id_list"`
		Data         [][]any  `json:"data"`
	} `json:"data"`
}

func decodeLarkRecordList(raw []byte) (*larkRecordListResp, error) {
	var resp larkRecordListResp
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, err
	}
	if !resp.OK {
		return nil, fmt.Errorf("飞书接口返回异常：%v", resp.Error)
	}
	return &resp, nil
}

func fieldIndexMap(fields []string) map[string]int {
	idx := make(map[string]int, len(fields))
	for i, name := range fields {
		idx[strings.TrimSpace(name)] = i
	}
	return idx
}

func cellAt(row []any, idx map[string]int, name string) any {
	i, ok := idx[name]
	if !ok || i < 0 || i >= len(row) {
		return nil
	}
	return row[i]
}

func cellString(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case []any:
		parts := make([]string, 0, len(x))
		for _, elem := range x {
			if s := cellString(elem); s != "" {
				parts = append(parts, s)
			}
		}
		return strings.Join(parts, " ")
	default:
		return ""
	}
}

func cellFirstSelect(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case []any:
		for _, elem := range x {
			if s, ok := elem.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func cellLinkIDs(v any) []string {
	arr, ok := v.([]any)
	if !ok || len(arr) == 0 {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, elem := range arr {
		m, ok := elem.(map[string]any)
		if !ok {
			continue
		}
		if id, ok := m["id"].(string); ok && strings.TrimSpace(id) != "" {
			out = append(out, strings.TrimSpace(id))
		}
	}
	return out
}

func extractFeishuURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if m := feishuMarkdownLinkRe.FindStringSubmatch(raw); len(m) > 1 {
		return strings.TrimSpace(m[1])
	}
	if m := feishuPlainURLRe.FindString(raw); m != "" {
		return strings.TrimSpace(m)
	}
	return ""
}

func extractFeishuDate(raw string) string {
	raw = strings.TrimSpace(raw)
	if len(raw) >= 10 && raw[4] == '-' && raw[7] == '-' {
		return raw[:10]
	}
	return ""
}

func trackerStatusRank(status string) int {
	switch status {
	case "进行中":
		return 0
	case "审阅中":
		return 1
	case "未开始":
		return 2
	default:
		return 3
	}
}

func trackerPriorityRank(priority string) int {
	switch priority {
	case "高":
		return 0
	case "中":
		return 1
	case "低":
		return 2
	default:
		return 3
	}
}

func sortTrackerItems(items []FeishuTrackerTask) {
	sort.SliceStable(items, func(i, j int) bool {
		a, b := items[i], items[j]
		if ra, rb := trackerStatusRank(a.Status), trackerStatusRank(b.Status); ra != rb {
			return ra < rb
		}
		if pa, pb := trackerPriorityRank(a.Priority), trackerPriorityRank(b.Priority); pa != pb {
			return pa < pb
		}
		if a.DueDate != b.DueDate {
			if a.DueDate == "" {
				return false
			}
			if b.DueDate == "" {
				return true
			}
			return a.DueDate < b.DueDate
		}
		return a.Title < b.Title
	})
}

func parseTrackerRecords(raw []byte) ([]FeishuTrackerTask, error) {
	resp, err := decodeLarkRecordList(raw)
	if err != nil {
		return nil, err
	}

	idx := fieldIndexMap(resp.Data.Fields)

	type rawEntry struct {
		item      FeishuTrackerTask
		parentIDs []string
	}

	entries := make([]rawEntry, 0, len(resp.Data.Data))
	byID := make(map[string]*FeishuTrackerTask, len(resp.Data.Data))

	for i, row := range resp.Data.Data {
		rid := ""
		if i < len(resp.Data.RecordIDList) {
			rid = strings.TrimSpace(resp.Data.RecordIDList[i])
		}
		title := cellString(cellAt(row, idx, "任务名"))
		if title == "" {
			continue
		}
		item := FeishuTrackerTask{
			ID:       rid,
			Title:    title,
			Status:   cellFirstSelect(cellAt(row, idx, "状态")),
			Priority: cellFirstSelect(cellAt(row, idx, "优先级")),
			Category: cellFirstSelect(cellAt(row, idx, "类别")),
			DueDate:  extractFeishuDate(cellString(cellAt(row, idx, "截止日期"))),
			DocURL:   extractFeishuURL(cellString(cellAt(row, idx, "文档"))),
		}
		entries = append(entries, rawEntry{
			item:      item,
			parentIDs: cellLinkIDs(cellAt(row, idx, "父记录")),
		})
	}

	for i := range entries {
		if entries[i].item.ID != "" {
			byID[entries[i].item.ID] = &entries[i].item
		}
	}

	isChild := make([]bool, len(entries))
	for i := range entries {
		e := &entries[i]
		for _, pid := range e.parentIDs {
			if pid == "" || pid == e.item.ID {
				continue
			}
			parent, ok := byID[pid]
			if !ok {
				continue
			}
			parent.TotalChildren++
			if e.item.Status == "已完成" {
				parent.DoneChildren++
			} else {
				parent.Children = append(parent.Children, e.item)
			}
			isChild[i] = true
			break
		}
	}

	top := make([]FeishuTrackerTask, 0, len(entries))
	for i := range entries {
		if isChild[i] {
			continue
		}
		item := entries[i].item
		if item.Status == "已完成" {
			continue
		}
		if len(item.Children) > 0 {
			sortTrackerItems(item.Children)
		}
		top = append(top, item)
	}

	sortTrackerItems(top)
	return top, nil
}

func parseTodoRecords(raw []byte) ([]FeishuTodoTask, error) {
	resp, err := decodeLarkRecordList(raw)
	if err != nil {
		return nil, err
	}

	idx := fieldIndexMap(resp.Data.Fields)
	todos := make([]FeishuTodoTask, 0, len(resp.Data.Data))

	for i, row := range resp.Data.Data {
		rid := ""
		if i < len(resp.Data.RecordIDList) {
			rid = strings.TrimSpace(resp.Data.RecordIDList[i])
		}
		title := cellString(cellAt(row, idx, "任务"))
		if title == "" {
			continue
		}
		status := cellFirstSelect(cellAt(row, idx, "状态"))
		if status == "已完成" {
			continue
		}
		todos = append(todos, FeishuTodoTask{
			ID:       rid,
			Title:    title,
			Status:   status,
			DueDate:  extractFeishuDate(cellString(cellAt(row, idx, "截止日期"))),
			PlanDate: extractFeishuDate(cellString(cellAt(row, idx, "计划日期"))),
		})
	}

	sort.SliceStable(todos, func(i, j int) bool {
		di := todos[i].DueDate
		if di == "" {
			di = todos[i].PlanDate
		}
		dj := todos[j].DueDate
		if dj == "" {
			dj = todos[j].PlanDate
		}
		if di == dj {
			return false
		}
		if di == "" {
			return false
		}
		if dj == "" {
			return true
		}
		return di < dj
	})

	return todos, nil
}
