package kanban

import (
	"encoding/json"
	"fmt"
	"strings"
)

type MailOption struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Detail      string `json:"detail,omitempty"`
	Recommended bool   `json:"recommended,omitempty"`
}

type MailReport struct {
	MailType         string       `json:"mail_type"` // "decision" | "delivery" | "error"
	Subject          string       `json:"subject"`
	OverallGoal      string       `json:"overall_goal"`
	ShortTermContext string       `json:"short_term_context"`
	BodyMd           string       `json:"body_md"`
	Options          []MailOption `json:"options,omitempty"`
}

const MailProtocolInstruction = `本轮执行完毕或遇到需要用户拍板的事项时，回复末尾必须输出一个 <loom-mail>...</loom-mail> 标签块（不要用 Markdown 代码围栏包裹标签），内部为合法 JSON：
<loom-mail>
{
  "mail_type": "decision" | "delivery" | "error",
  "subject": "一句话概括本轮结果或拍板主题（≤36字）",
  "overall_goal": "本任务的整体最终目标（一句话，保持稳定锚点）",
  "short_term_context": "本轮短期目标、刚完成哪一步、处于整体进度的哪里",
  "body_md": "实际结果、验证情况、关键决策或拍板背景（支持 Markdown）",
  "options": [
    {"key": "A", "label": "简短选项名", "detail": "一句话说明依据或后果", "recommended": true}
  ]
}
</loom-mail>
约束：
- 需要用户做选择、确认方案或授权才能继续时，mail_type 填 "decision"，提供 2~4 个互斥 options（推荐项设 recommended: true）。
- 本阶段已交付、无需拍板即可确认完成时，mail_type 填 "delivery"，options 填 []。
- 发生阻塞性失败时，mail_type 填 "error"，说明原因与建议处理方式。
- 全程使用简体中文，结论先行；产物文件路径继续通过上方 loom output 命令回报。`

// WrapChatPrompt wraps a user follow-up reply with the stable goal anchor and mail output contract.
func WrapChatPrompt(overallGoal, message string) string {
	goal := strings.TrimSpace(overallGoal)
	if goal == "" {
		goal = "完成当前任务"
	}
	return fmt.Sprintf(
		"【整体目标提醒】%s\n\n【用户批复】\n%s\n\n完成后请继续在回复末尾按 <loom-mail>{...}</loom-mail> 输出本轮结构化汇报 JSON（mail_type: decision | delivery | error）。",
		goal,
		strings.TrimSpace(message),
	)
}

// ParseMailReport extracts the trailing <loom-mail>...</loom-mail> JSON block.
// It returns (report, cleanedText). If no valid mail block exists, report is nil and cleanedText is text.
func ParseMailReport(text string) (*MailReport, string) {
	const openTag = "<loom-mail>"
	const closeTag = "</loom-mail>"
	start := strings.LastIndex(text, openTag)
	if start < 0 {
		return nil, text
	}
	after := text[start+len(openTag):]
	end := strings.Index(after, closeTag)
	if end < 0 {
		return nil, text
	}

	inner := stripCodeFence(strings.TrimSpace(after[:end]))

	var report MailReport
	if err := json.Unmarshal([]byte(inner), &report); err != nil {
		return nil, text
	}

	switch report.MailType {
	case "decision", "delivery", "error":
	default:
		if len(report.Options) > 0 {
			report.MailType = "decision"
		} else {
			report.MailType = "delivery"
		}
	}

	report.Subject = strings.TrimSpace(report.Subject)
	report.OverallGoal = strings.TrimSpace(report.OverallGoal)
	report.ShortTermContext = strings.TrimSpace(report.ShortTermContext)
	report.BodyMd = strings.TrimSpace(report.BodyMd)

	outside := strings.TrimSpace(text[:start] + "\n" + after[end+len(closeTag):])
	if report.BodyMd == "" && outside != "" {
		report.BodyMd = outside
	}

	cleaned := report.BodyMd
	if cleaned == "" {
		cleaned = report.Subject
	}
	if cleaned == "" {
		cleaned = strings.TrimSpace(text)
	}
	return &report, cleaned
}

func stripCodeFence(s string) string {
	trimmed := strings.TrimSpace(s)
	if strings.HasPrefix(trimmed, "```") {
		if nl := strings.IndexByte(trimmed, '\n'); nl >= 0 {
			trimmed = trimmed[nl+1:]
		}
		trimmed = strings.TrimSpace(trimmed)
		trimmed = strings.TrimSuffix(trimmed, "```")
		trimmed = strings.TrimSpace(trimmed)
	}
	return trimmed
}

// LatestMailReport returns the most recent parsed MailReport from work sessions.
func LatestMailReport(sessions []*Session) *MailReport {
	for i := len(sessions) - 1; i >= 0; i-- {
		s := sessions[i]
		if s.Kind != "work" {
			continue
		}
		for j := len(s.Messages) - 1; j >= 0; j-- {
			m := s.Messages[j]
			if m.Role == "assistant" && m.Mail != nil {
				return m.Mail
			}
		}
	}
	return nil
}
