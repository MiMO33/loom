package kanban

import (
	"testing"
)

func TestParseMailReport_StandardAndFenced(t *testing.T) {
	raw := "前面有一句过渡语\n<loom-mail>\n```json\n" + `{
  "mail_type": "decision",
  "subject": "BAU 44 题评测完成 · 请拍板",
  "overall_goal": "双 Agent 替换现有 quiz 工作流",
  "short_term_context": "阶段 3/4：完成四路对比",
  "body_md": "双 Agent 合格率 **79.5%**。",
  "options": [
    {"key": "A", "label": "进入留出集验证", "detail": "直接跑留出集", "recommended": true},
    {"key": "B", "label": "先修语感未过题", "detail": "调 Prompt 后重跑", "recommended": false}
  ]
}` + "\n```\n</loom-mail>"

	report, cleaned := ParseMailReport(raw)
	if report == nil {
		t.Fatalf("expected MailReport, got nil")
	}
	if report.MailType != "decision" {
		t.Fatalf("unexpected mail_type: %q", report.MailType)
	}
	if report.Subject != "BAU 44 题评测完成 · 请拍板" {
		t.Fatalf("unexpected subject: %q", report.Subject)
	}
	if report.OverallGoal != "双 Agent 替换现有 quiz 工作流" {
		t.Fatalf("unexpected overall_goal: %q", report.OverallGoal)
	}
	if len(report.Options) != 2 || !report.Options[0].Recommended {
		t.Fatalf("unexpected options: %+v", report.Options)
	}
	if cleaned != "双 Agent 合格率 **79.5%**。" {
		t.Fatalf("unexpected cleaned text: %q", cleaned)
	}
}

func TestParseMailReport_PlainFallback(t *testing.T) {
	raw := "普通 Markdown 回复，不含邮件标签。"
	report, cleaned := ParseMailReport(raw)
	if report != nil {
		t.Fatalf("expected nil report for plain text, got %+v", report)
	}
	if cleaned != raw {
		t.Fatalf("expected raw text preserved, got %q", cleaned)
	}
}

func TestAggregate_OneShotStopsOnDecisionMail(t *testing.T) {
	zero := 0
	decisionSession := &Session{
		ID:       "s1",
		Kind:     "work",
		Status:   SessionEnded,
		ExitCode: &zero,
		Messages: []Message{
			{
				ID:   "m1",
				Role: "assistant",
				Text: "请拍板",
				Mail: &MailReport{
					MailType: "decision",
					Subject:  "请拍板下一步",
				},
			},
		},
	}
	if got := Aggregate(StatusDoing, true, []*Session{decisionSession}); got != StatusWaiting {
		t.Fatalf("expected StatusWaiting for oneShot decision mail, got %s", got)
	}

	deliverySession := &Session{
		ID:       "s2",
		Kind:     "work",
		Status:   SessionEnded,
		ExitCode: &zero,
		Messages: []Message{
			{
				ID:   "m2",
				Role: "assistant",
				Text: "已完成",
				Mail: &MailReport{
					MailType: "delivery",
					Subject:  "全部完成",
				},
			},
		},
	}
	if got := Aggregate(StatusDoing, true, []*Session{deliverySession}); got != StatusDone {
		t.Fatalf("expected StatusDone for oneShot delivery mail, got %s", got)
	}
}
