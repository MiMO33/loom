package kanban

import (
	"regexp"
	"strings"
)

const derivedTitleMaxRunes = 40

var (
	mdImagePattern  = regexp.MustCompile(`!\[[^\]]*\]\([^)]*\)`)
	mdLinkPattern   = regexp.MustCompile(`\[([^\]]*)\]\([^)]*\)`)
	mdPrefixPattern = regexp.MustCompile(`^(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)+`)
	mdInlinePattern = regexp.MustCompile("[`*_~]+")
)

// TitleFromDescription 从 Markdown 正文提取第一行有效文本作为任务标题.
// 跳过代码块、图片和空行, 去掉标题/列表/引用前缀与行内强调符号,
// 优先在首个句末标点处截断, 过长时截断到 derivedTitleMaxRunes 个字符.
func TitleFromDescription(description string) string {
	inFence := false
	for _, line := range strings.Split(description, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}

		text := mdImagePattern.ReplaceAllString(trimmed, "")
		text = mdLinkPattern.ReplaceAllString(text, "$1")
		text = mdPrefixPattern.ReplaceAllString(strings.TrimSpace(text), "")
		text = mdInlinePattern.ReplaceAllString(text, "")
		text = strings.Join(strings.Fields(text), " ")
		if text == "" || strings.Trim(text, "-=|: ") == "" {
			continue
		}

		if i := strings.IndexAny(text, "。！？!?；;"); i > 0 {
			text = strings.TrimSpace(text[:i])
		}
		runes := []rune(text)
		if len(runes) > derivedTitleMaxRunes {
			text = strings.TrimSpace(string(runes[:derivedTitleMaxRunes])) + "…"
		}
		return text
	}
	return ""
}
