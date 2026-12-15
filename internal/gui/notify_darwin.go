//go:build darwin

package gui

import (
	"context"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"

	"github.com/yetone/loom/internal/kanban"
)

type notifier struct {
	once sync.Once
	ns   *notifications.NotificationService
	err  error
	h    *host
}

func (n *notifier) start() error {
	n.once.Do(func() {
		ns := notifications.New()
		if err := application.InvokeSyncWithError(func() error {
			return ns.ServiceStartup(context.Background(), application.ServiceOptions{})
		}); err != nil {
			n.err = err
			log.Println("notifications:", err)
			return
		}
		ns.OnNotificationResponse(func(r notifications.NotificationResult) {
			taskID, _ := r.Response.UserInfo["taskId"].(string)
			n.h.whenReady(func() {
				application.InvokeAsync(func() {
					n.h.ShowTask(taskID)
				})
			})
		})
		n.ns = ns
	})
	return n.err
}

func (n *notifier) allowed() bool {
	if n.start() != nil {
		return false
	}
	if ok, err := n.ns.CheckNotificationAuthorization(); err == nil && ok {
		return true
	}
	ok, err := n.ns.RequestNotificationAuthorization()
	return err == nil && ok
}

// ensureAuthorized 触发一次授权检查/请求，最多等待 timeout，避免阻塞设置接口同时尽快同步最新权限状态。
func (n *notifier) ensureAuthorized(timeout time.Duration) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = n.allowed()
	}()
	select {
	case <-done:
	case <-time.After(timeout):
	}
}

func (n *notifier) problem() string {
	select {
	case <-n.h.ready:
	default:
		return ""
	}
	if n.start() != nil {
		return "unavailable"
	}
	// 直接根据系统实时授权状态判断，避免内存状态与系统设置不同步。
	if ok, err := n.ns.CheckNotificationAuthorization(); err == nil && !ok {
		return "denied"
	}
	return ""
}

func (n *notifier) sendTaskEnd(ev kanban.TaskNotifyEvent) {
	if !n.allowed() {
		return
	}
	title, body := formatTaskNotification(ev)
	opts := notifications.NotificationOptions{
		ID:    fmt.Sprintf("loom-task-%s-%d", ev.TaskID, time.Now().UnixNano()),
		Title: title,
		Body:  body,
		Data:  map[string]any{"taskId": ev.TaskID},
	}
	if err := n.ns.SendNotification(opts); err != nil {
		log.Println("notifications:", err)
	}
}

func formatTaskNotification(ev kanban.TaskNotifyEvent) (title, body string) {
	switch {
	case ev.Status == kanban.StatusDone:
		title = "任务已完成"
	case ev.Error != "":
		title = "任务执行异常"
	default:
		title = "任务等待确认"
	}
	if ev.Title != "" {
		title += " · " + ev.Title
	}

	var parts []string
	if toolName := kanban.ToolDisplayName(ev.Tool); toolName != "" {
		parts = append(parts, toolName)
	}
	if ev.ActiveMs > 0 {
		parts = append(parts, "用时 "+formatNotifyDuration(ev.ActiveMs))
	}
	if ev.ProjectDir != "" {
		if base := kanban.ShortFolderName(ev.ProjectDir); base != "" {
			parts = append(parts, base)
		}
	}
	body = joinMiddleDot(parts)
	if ev.Error != "" {
		if body != "" {
			body += " · " + ev.Error
		} else {
			body = ev.Error
		}
	}
	if body == "" {
		body = ev.Title
	}
	return title, body
}

func formatNotifyDuration(ms int64) string {
	s := int((time.Duration(ms) * time.Millisecond).Round(time.Second) / time.Second)
	if s < 0 {
		s = 0
	}
	h, m, sec := s/3600, s/60%60, s%60
	switch {
	case h > 0:
		return fmt.Sprintf("%d 小时 %d 分", h, m)
	case m > 0:
		return fmt.Sprintf("%d 分 %d 秒", m, sec)
	default:
		return fmt.Sprintf("%d 秒", sec)
	}
}

func joinMiddleDot(parts []string) string {
	out := ""
	for _, p := range parts {
		if p == "" {
			continue
		}
		if out != "" {
			out += " · "
		}
		out += p
	}
	return out
}
