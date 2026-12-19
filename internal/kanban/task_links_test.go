package kanban

import (
	"context"
	"sync/atomic"
	"testing"
	"time"
)

func TestTaskLinksCodeMatchingAndDedupe(t *testing.T) {
	svc := NewTaskLinksService(t.TempDir(), nil, nil)
	var llmCalls atomic.Int32
	svc.classifier = func(ctx context.Context, tasks []llmTaskBrief, sessions []llmSessionBrief) (llmClassifyResult, error) {
		llmCalls.Add(1)
		return llmClassifyResult{Matches: map[string]string{}}, nil
	}

	tasks := []FeishuTrackerTask{
		{ID: "t44", Title: "[0044] 阶段性成果汇报"},
		{
			ID:    "t42",
			Title: "[0042] 技术学习",
			Children: []FeishuTrackerTask{
				{ID: "t27", Title: "[0027] 阅读 ASA Planning 模块"},
			},
		},
	}
	sessions := CcdSessionsSnapshot{
		Trees: []*CcdSessionNode{
			{
				ID:    "local_root44",
				Title: "[0044] 落地 Video Studio 多模态 RAG",
				Children: []*CcdSessionNode{
					{ID: "local_child44", Title: "[0044] 子会话重复编号"},
					{ID: "local_fork_no_code", Title: "btw: 给我一个渐进式披露网页"},
				},
			},
			{
				ID:    "local_parent_nocode",
				Title: "日常排障",
				Children: []*CcdSessionNode{
					{ID: "local_child27", Title: "[0027] 核对 Planning 代码"},
				},
			},
		},
	}

	snap := svc.Compute(tasks, sessions, false)
	if len(snap.Links["t44"]) != 1 || snap.Links["t44"][0].SessionID != "local_root44" || snap.Links["t44"][0].Source != "code" {
		t.Fatalf("expected t44 to match only root session local_root44, got %+v", snap.Links["t44"])
	}
	if len(snap.Links["t27"]) != 1 || snap.Links["t27"][0].SessionID != "local_child27" {
		t.Fatalf("expected t27 to match child session local_child27, got %+v", snap.Links["t27"])
	}
	if len(snap.Links["t42"]) != 0 {
		t.Fatalf("expected parent t42 not to aggregate child t27 sessions, got %+v", snap.Links["t42"])
	}
	if llmCalls.Load() != 0 {
		t.Fatalf("expected 0 llm calls when all roots are code-touched, got %d", llmCalls.Load())
	}
}

func TestTaskLinksLLMAsyncAndCache(t *testing.T) {
	dir := t.TempDir()
	usage := NewUsageStats(dir)
	events := NewEventBroker()
	sub := events.Subscribe()
	defer sub.Close()

	svc := NewTaskLinksService(dir, usage, events)
	var llmCalls atomic.Int32
	svc.classifier = func(ctx context.Context, tasks []llmTaskBrief, sessions []llmSessionBrief) (llmClassifyResult, error) {
		llmCalls.Add(1)
		return llmClassifyResult{
			Matches: map[string]string{
				"local_unnumbered": "t32_child",
				"local_irrelevant": "",
			},
			Model:        "alicloud-asa/claude-haiku-4-5",
			InputTokens:  320,
			OutputTokens: 28,
		}, nil
	}

	tasks := []FeishuTrackerTask{
		{
			ID:    "t32",
			Title: "[0032] Training Studio 工程化",
			Children: []FeishuTrackerTask{
				{ID: "t32_child", Title: "本地 Mock 跑通现有代码并验证 Google Omni 接口"},
			},
		},
	}
	sessions := CcdSessionsSnapshot{
		Trees: []*CcdSessionNode{
			{ID: "local_unnumbered", Title: "验证 Google Omni 接口 mock", OverallGoal: "跑通本地 mock"},
			{ID: "local_irrelevant", Title: "今天吃什么", OverallGoal: "随便聊聊"},
		},
	}

	snap1 := svc.Compute(tasks, sessions, false)
	if !snap1.Pending {
		t.Fatalf("expected initial Compute to kick off async LLM classification")
	}

	select {
	case <-sub.Notify():
		topics := sub.Drain()
		if len(topics) != 1 || topics[0] != "links" {
			t.Fatalf("expected links event, got %v", topics)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for async LLM classification")
	}

	snap2 := svc.Compute(tasks, sessions, false)
	if snap2.Pending {
		t.Fatalf("expected cached Compute not to be pending")
	}
	if len(snap2.Links["t32_child"]) != 1 || snap2.Links["t32_child"][0].SessionID != "local_unnumbered" || snap2.Links["t32_child"][0].Source != "llm" {
		t.Fatalf("expected t32_child matched via llm, got %+v", snap2.Links["t32_child"])
	}
	if llmCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 LLM call (cached on second call), got %d", llmCalls.Load())
	}

	// Reload from disk cache in a fresh service instance: should still make 0 LLM calls.
	svc2 := NewTaskLinksService(dir, usage, events)
	svc2.classifier = svc.classifier
	snap3 := svc2.Compute(tasks, sessions, false)
	if len(snap3.Links["t32_child"]) != 1 {
		t.Fatalf("expected disk cache hit on reload, got %+v", snap3.Links["t32_child"])
	}
	if llmCalls.Load() != 1 {
		t.Fatalf("expected 0 extra LLM calls after reload, got %d", llmCalls.Load())
	}

	uSnap := usage.Snapshot()
	if uSnap.LLMCalls != 1 || uSnap.LLMInputTokens != 320 || uSnap.LLMOutputTokens != 28 {
		t.Fatalf("unexpected usage stats: %+v", uSnap)
	}
}

func TestRankLightweightModels(t *testing.T) {
	got := rankLightweightModels([]string{
		"alicloud-asa/claude-opus-5-5",
		"auto/gemini-4-neon:latest",
		"auto/gemini-4-carbon:latest",
		"alicloud-asa/claude-haiku-4-5",
	})
	if len(got) < 3 || got[0] != "auto/gemini-4-carbon:latest" || got[1] != "alicloud-asa/claude-haiku-4-5" {
		t.Fatalf("unexpected model ranking: %v", got)
	}
}
