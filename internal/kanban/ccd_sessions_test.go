package kanban

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestReadCcdSessionsFrom_BuildsMultiTreeForest(t *testing.T) {
	tmp := t.TempDir()
	sessDir := filepath.Join(tmp, "sessions", "org", "profile")
	projDir := filepath.Join(tmp, "projects", "-tmp-repo")
	if err := os.MkdirAll(sessDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}

	writeFile := func(path, content string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Root session A
	writeFile(filepath.Join(sessDir, "local_root_a.json"), `{
		"sessionId": "local_root_a",
		"cliSessionId": "cli-root-a",
		"title": "主会话 A",
		"cwd": "/tmp/repo",
		"isArchived": false,
		"lastActivityAt": 2000,
		"lastTurnEdgeAt": 2000
	}`)
	// Child spawned by A
	writeFile(filepath.Join(sessDir, "local_child_a1.json"), `{
		"sessionId": "local_child_a1",
		"cliSessionId": "cli-child-a1",
		"title": "派发子会话 A1",
		"cwd": "/tmp/repo",
		"worktreeName": "wt-a1",
		"isArchived": false,
		"lastActivityAt": 3000,
		"lastTurnEdgeAt": 2900,
		"turnOpenAt": 3000,
		"startChain": {"firstSessionId": "local_root_a", "depth": 1}
	}`)
	// Fork from A1
	writeFile(filepath.Join(sessDir, "local_fork_a2.json"), `{
		"sessionId": "local_fork_a2",
		"cliSessionId": "cli-fork-a2",
		"title": "分叉会话 A2",
		"cwd": "/tmp/repo",
		"isArchived": false,
		"lastActivityAt": 3100,
		"lastTurnEdgeAt": 3100,
		"forkedFromSessionId": "local_child_a1",
		"turnWrapUp": {"description": "分叉已完成"}
	}`)
	// Standalone session B
	writeFile(filepath.Join(sessDir, "local_solo_b.json"), `{
		"sessionId": "local_solo_b",
		"cliSessionId": "cli-solo-b",
		"title": "独立会话 B",
		"cwd": "/tmp/repo",
		"isArchived": false,
		"lastActivityAt": 1000,
		"lastTurnEdgeAt": 1000
	}`)
	// Archived session should be ignored
	writeFile(filepath.Join(sessDir, "local_archived.json"), `{
		"sessionId": "local_archived",
		"title": "已归档",
		"cwd": "/tmp/repo",
		"isArchived": true,
		"lastActivityAt": 9999
	}`)

	// Transcript for root A
	writeFile(filepath.Join(projDir, "cli-root-a.jsonl"),
		`{"type":"user","message":{"role":"user","content":"<system-reminder>ignore</system-reminder>\n梳理多模态架构并拆子任务"}}`+"\n"+
			`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"已完成架构梳理并派发子会话。"}]}}`+"\n"+
			`{"type":"user","message":{"role":"user","content":"确认上线配置"}}`+"\n"+
			`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"生产密钥已写入并验证通过，预览页 http://127.0.0.1:9016/demo-report.html。"}]}}`+"\n",
	)

	origFetch := previewHubFetchFn
	previewHubFetchFn = func() []previewHubItem {
		return []previewHubItem{
			{ID: "demo-1", Title: "Demo 报告", URL: "http://127.0.0.1:9016/demo-report.html", Cwd: "/tmp/repo", Online: true},
		}
	}
	previewHubMu.Lock()
	previewHubItems = nil
	previewHubFetched = time.Time{}
	previewHubMu.Unlock()
	t.Cleanup(func() {
		previewHubFetchFn = origFetch
		previewHubMu.Lock()
		previewHubItems = nil
		previewHubFetched = time.Time{}
		previewHubMu.Unlock()
	})

	snap := readCcdSessionsFrom(filepath.Join(tmp, "sessions"), filepath.Join(tmp, "projects"))
	if snap.Count != 4 {
		t.Fatalf("expected 4 unarchived sessions, got %d", snap.Count)
	}
	if len(snap.Trees) != 2 {
		t.Fatalf("expected 2 trees, got %d", len(snap.Trees))
	}

	rootA := snap.Trees[0]
	if rootA.ID != "local_root_a" {
		t.Fatalf("expected root_a first (latest subtree activity), got %s", rootA.ID)
	}
	if rootA.OverallGoal != "梳理多模态架构并拆子任务" {
		t.Fatalf("unexpected overallGoal: %q", rootA.OverallGoal)
	}
	if rootA.CurrentGoal != "确认上线配置" {
		t.Fatalf("unexpected currentGoal: %q", rootA.CurrentGoal)
	}
	if rootA.LastReply != "生产密钥已写入并验证通过，预览页 http://127.0.0.1:9016/demo-report.html。" {
		t.Fatalf("unexpected lastReply: %q", rootA.LastReply)
	}
	if len(rootA.Previews) != 1 || rootA.Previews[0].ID != "demo-1" {
		t.Fatalf("expected 1 attached preview on rootA, got %+v", rootA.Previews)
	}
	if len(rootA.Children) != 1 || rootA.Children[0].ID != "local_child_a1" {
		t.Fatalf("expected child_a1 under root_a, got %+v", rootA.Children)
	}
	childA1 := rootA.Children[0]
	if childA1.State != "working" || childA1.EdgeLabel != "派发" {
		t.Fatalf("unexpected child_a1 state/edge: %s / %s", childA1.State, childA1.EdgeLabel)
	}
	if len(childA1.Children) != 1 || childA1.Children[0].ID != "local_fork_a2" || childA1.Children[0].EdgeLabel != "fork" {
		t.Fatalf("expected fork_a2 under child_a1, got %+v", childA1.Children)
	}
	if childA1.Children[0].LastReply != "分叉已完成" {
		t.Fatalf("expected wrapUp fallback reply, got %q", childA1.Children[0].LastReply)
	}
}

func TestArchiveCcdSessionIn_UpdatesRecordAndIndex(t *testing.T) {
	tmp := t.TempDir()
	sessDir := filepath.Join(tmp, "org", "profile")
	if err := os.MkdirAll(sessDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sessFile := filepath.Join(sessDir, "local_demo_1234.json")
	idxFile := filepath.Join(sessDir, "archived-sessions.idx")
	if err := os.WriteFile(sessFile, []byte(`{"sessionId":"local_demo_1234","title":"测试会话","isArchived":false,"customField":"keep"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(idxFile, []byte(`{"v":1,"archived":["local_old_0001"]}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := archiveCcdSessionIn(tmp, "local_demo_1234", true); err != nil {
		t.Fatalf("archive failed: %v", err)
	}
	snap := readCcdSessionsFrom(tmp, filepath.Join(tmp, "projects"))
	if snap.Count != 0 {
		t.Fatalf("expected 0 unarchived after archive, got %d", snap.Count)
	}
	idxRaw, _ := os.ReadFile(idxFile)
	if string(idxRaw) != `{"v":1,"archived":["local_old_0001","local_demo_1234"]}` {
		t.Fatalf("unexpected archived idx: %s", string(idxRaw))
	}

	// Unarchive should restore cleanly and preserve customField.
	if err := archiveCcdSessionIn(tmp, "local_demo_1234", false); err != nil {
		t.Fatalf("unarchive failed: %v", err)
	}
	snap2 := readCcdSessionsFrom(tmp, filepath.Join(tmp, "projects"))
	if snap2.Count != 1 {
		t.Fatalf("expected 1 unarchived after restore, got %d", snap2.Count)
	}
	recRaw, _ := os.ReadFile(sessFile)
	if string(recRaw) == "" || !containsSubstr(string(recRaw), `"customField":"keep"`) {
		t.Fatalf("expected customField preserved, got: %s", string(recRaw))
	}
}

func containsSubstr(s, sub string) bool {
	return len(sub) == 0 || (len(s) >= len(sub) && indexOf(s, sub) >= 0)
}

func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
