package kanban

import "testing"

func TestTitleFromDescription(t *testing.T) {
	cases := []struct{ in, want string }{
		{"", ""},
		{"\n\n![shot](attachment:1)\n", ""},
		{"## 修复登录页按钮错位\n\n细节...", "修复登录页按钮错位"},
		{"```go\ncode\n```\n- [ ] 支持 **暗色** 模式。其余说明", "支持 暗色 模式"},
		{"> 参考 [文档](https://x.y) 调整接口", "参考 文档 调整接口"},
		{"---\n1. 第一步", "第一步"},
		{"这是一段很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长的描述", "这是一段很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长…"},
	}
	for _, c := range cases {
		if got := TitleFromDescription(c.in); got != c.want {
			t.Errorf("TitleFromDescription(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestAPIDerivesTitleFromDescription(t *testing.T) {
	e := setupTest(t, false)

	st, created := e.request("POST", "/tasks", map[string]any{"title": "", "description": "# 支持标题留空\n正文"})
	if st != 201 || created["title"] != "支持标题留空" {
		t.Fatalf("create: status=%d title=%v", st, created["title"])
	}
	id := created["id"].(string)

	_, patched := e.request("PATCH", "/tasks/"+id, map[string]any{"title": " ", "description": "- 改为新标题"})
	if patched["title"] != "改为新标题" {
		t.Fatalf("patch with description: title=%v", patched["title"])
	}

	_, patched = e.request("PATCH", "/tasks/"+id, map[string]any{"title": ""})
	if patched["title"] != "改为新标题" {
		t.Fatalf("patch title only: title=%v", patched["title"])
	}

	if st, _ := e.request("POST", "/tasks", map[string]any{"title": "", "description": "![a](attachment:x)"}); st != 400 {
		t.Fatalf("empty derived title should fail, got %d", st)
	}
}
