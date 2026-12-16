package kanban

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

const sampleTrackerJSON = `{
  "ok": true,
  "data": {
    "fields": ["任务名", "类别", "描述", "父记录", "截止日期", "状态", "文档", "优先级"],
    "record_id_list": ["recP1", "recC1", "recC2", "recP2", "recP3", "recDone"],
    "data": [
      ["[0032] Training Studio", ["💼 ASA"], "", null, null, ["进行中"], "[https://example.feishu.cn/docx/docP1](https://example.feishu.cn/docx/docP1)", ["中"]],
      ["子项1 已完成", ["💼 ASA"], "", [{"id": "recP1"}], null, ["已完成"], null, ["中"]],
      ["子项2 进行中", ["💼 ASA"], "", [{"id": "recP1"}], "2026-12-20T00:00:00.000+08:00", ["进行中"], "https://example.feishu.cn/docx/docC2", ["高"]],
      ["[0039] 氢气实验", ["💼 ASA"], "", null, "2026-12-09T00:00:00.000+08:00", ["进行中"], "[https://example.feishu.cn/docx/docP2](https://example.feishu.cn/docx/docP2)", ["高"]],
      ["[0043] VOC 场景", ["💼 ASA"], "", null, "2026-12-17T00:00:00.000+08:00", ["未开始"], null, ["中"]],
      ["已完结顶层", ["📚 学习"], "", null, null, ["已完成"], null, ["低"]]
    ]
  }
}`

const sampleTodoJSON = `{
  "ok": true,
  "data": {
    "fields": ["任务", "截止日期", "计划日期", "状态"],
    "record_id_list": ["recT1", "recT2", "recT3", "recT4"],
    "data": [
      ["已完成碎事", null, null, ["已完成"]],
      ["无日期待办", null, null, ["待办"]],
      ["较晚计划", null, "2026-12-20T00:00:00.000+08:00", ["待办"]],
      ["较早截止", "2026-12-10T00:00:00.000+08:00", null, ["待办"]]
    ]
  }
}`

func TestParseTrackerAndTodoRecords(t *testing.T) {
	tracker, err := parseTrackerRecords([]byte(sampleTrackerJSON))
	if err != nil {
		t.Fatalf("parseTrackerRecords failed: %v", err)
	}
	if len(tracker) != 3 {
		t.Fatalf("expected 3 top-level unfinished tracker tasks, got %d: %+v", len(tracker), tracker)
	}
	// 排序：进行中+高优先 -> 进行中+中优先 -> 未开始
	if tracker[0].ID != "recP2" || tracker[0].DueDate != "2026-12-09" || tracker[0].DocURL != "https://example.feishu.cn/docx/docP2" {
		t.Fatalf("unexpected tracker[0]: %+v", tracker[0])
	}
	if tracker[1].ID != "recP1" || tracker[1].TotalChildren != 2 || tracker[1].DoneChildren != 1 || len(tracker[1].Children) != 1 {
		t.Fatalf("unexpected tracker[1] children summary: %+v", tracker[1])
	}
	if tracker[1].Children[0].ID != "recC2" || tracker[1].Children[0].DocURL != "https://example.feishu.cn/docx/docC2" {
		t.Fatalf("unexpected child: %+v", tracker[1].Children[0])
	}
	if tracker[2].ID != "recP3" || tracker[2].Status != "未开始" {
		t.Fatalf("unexpected tracker[2]: %+v", tracker[2])
	}

	todos, err := parseTodoRecords([]byte(sampleTodoJSON))
	if err != nil {
		t.Fatalf("parseTodoRecords failed: %v", err)
	}
	if len(todos) != 3 {
		t.Fatalf("expected 3 active todos, got %d: %+v", len(todos), todos)
	}
	if todos[0].ID != "recT4" || todos[0].DueDate != "2026-12-10" {
		t.Fatalf("expected earliest due todo first, got %+v", todos[0])
	}
	if todos[1].ID != "recT3" || todos[1].PlanDate != "2026-12-20" {
		t.Fatalf("expected planned todo second, got %+v", todos[1])
	}
	if todos[2].ID != "recT2" {
		t.Fatalf("expected undated todo last, got %+v", todos[2])
	}
}

func TestFeishuTasksServiceCachingAndFallback(t *testing.T) {
	dir := t.TempDir()
	svc := NewFeishuTasksService(dir)

	// 未配置时直接返回 configured=false，不触发拉取。
	snap := svc.Get(context.Background(), true)
	if snap.Configured || len(snap.Tracker) != 0 || len(snap.Todos) != 0 {
		t.Fatalf("expected unconfigured empty snapshot, got %+v", snap)
	}

	cfgBytes, _ := json.Marshal(FeishuTasksConfig{
		BaseToken:      "base_test",
		TrackerTableID: "tbl_tracker",
		TodoTableID:    "tbl_todo",
		BaseURL:        "https://example.feishu.cn/base/base_test",
	})
	if err := os.WriteFile(filepath.Join(dir, feishuTasksConfigFile), cfgBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	failFetch := false
	svc.fetch = func(ctx context.Context, baseToken, tableID string) ([]byte, error) {
		if failFetch {
			return nil, errors.New("network timeout")
		}
		switch tableID {
		case "tbl_tracker":
			return []byte(sampleTrackerJSON), nil
		case "tbl_todo":
			return []byte(sampleTodoJSON), nil
		default:
			return nil, errors.New("unknown table")
		}
	}

	now := time.Date(2026, 12, 16, 15, 0, 0, 0, time.UTC)
	svc.now = func() time.Time { return now }

	snap = svc.Get(context.Background(), true)
	if !snap.Configured || snap.Error != "" || len(snap.Tracker) != 3 || len(snap.Todos) != 3 {
		t.Fatalf("unexpected fresh snapshot: %+v", snap)
	}
	if snap.BaseURL != "https://example.feishu.cn/base/base_test" {
		t.Fatalf("unexpected baseUrl: %q", snap.BaseURL)
	}

	// 新建服务实例应自动从磁盘缓存恢复数据。
	svc2 := NewFeishuTasksService(dir)
	svc2.now = func() time.Time { return now.Add(30 * time.Second) }
	svc2.fetch = func(ctx context.Context, baseToken, tableID string) ([]byte, error) {
		t.Fatalf("should use fresh disk cache without refetching")
		return nil, nil
	}
	cached := svc2.Get(context.Background(), false)
	if len(cached.Tracker) != 3 || len(cached.Todos) != 3 || cached.Loading {
		t.Fatalf("expected disk cache hit, got %+v", cached)
	}

	// 拉取失败时保留旧缓存并返回错误信息。
	failFetch = true
	errSnap := svc.Get(context.Background(), true)
	if errSnap.Error == "" || len(errSnap.Tracker) != 3 || len(errSnap.Todos) != 3 {
		t.Fatalf("expected stale cache preserved on error, got %+v", errSnap)
	}

	// 默认返回首个进行中的顶层 Tracker 任务。
	id, title := svc.CurrentMenuBarTask()
	if id != "recP2" || title != "[0039] 氢气实验" {
		t.Fatalf("unexpected default menu bar task: id=%q title=%q", id, title)
	}

	// 置顶子任务并校验持久化与 onChange 通知。
	notified := 0
	svc.SetOnChange(func() { notified++ })
	pinned := svc.SetPinnedID("recC2")
	if pinned.PinnedID != "recC2" || notified != 1 {
		t.Fatalf("unexpected pin result: pinnedId=%q notified=%d", pinned.PinnedID, notified)
	}
	if id, title := svc.CurrentMenuBarTask(); id != "recC2" || title != "子项2 进行中" {
		t.Fatalf("expected pinned child task, got id=%q title=%q", id, title)
	}

	// 重建实例应恢复置顶任务。
	svc3 := NewFeishuTasksService(dir)
	if id, title := svc3.CurrentMenuBarTask(); id != "recC2" || title != "子项2 进行中" {
		t.Fatalf("expected restored pinned task, got id=%q title=%q", id, title)
	}

	// 置顶每日待办生效，取消置顶回退默认任务。
	svc.SetPinnedID("recT4")
	if id, title := svc.CurrentMenuBarTask(); id != "recT4" || title != "较早截止" {
		t.Fatalf("expected pinned todo, got id=%q title=%q", id, title)
	}
	svc.SetPinnedID("")
	if id, title := svc.CurrentMenuBarTask(); id != "recP2" || title != "[0039] 氢气实验" {
		t.Fatalf("expected default after unpin, got id=%q title=%q", id, title)
	}
}

func TestFeishuTasksAPIHandler(t *testing.T) {
	dir := t.TempDir()
	mgr, err := NewManager(ManagerOptions{DataDir: dir, URL: "http://127.0.0.1:4310"})
	if err != nil {
		t.Fatal(err)
	}
	h := NewAPIHandler(mgr, nil)

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:4310/api/feishu-tasks", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	var snap FeishuTasksSnapshot
	if err := json.NewDecoder(rec.Body).Decode(&snap); err != nil {
		t.Fatal(err)
	}
	if snap.Configured {
		t.Fatalf("expected unconfigured snapshot in temp dir, got %+v", snap)
	}
}
