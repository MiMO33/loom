package kanban

import (
	"os"
	"path/filepath"
	"testing"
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
			`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"生产密钥已写入并验证通过。"}]}}`+"\n",
	)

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
	if rootA.LastReply != "生产密钥已写入并验证通过。" {
		t.Fatalf("unexpected lastReply: %q", rootA.LastReply)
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
