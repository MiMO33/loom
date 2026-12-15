package kanban

import (
	"sync"
	"testing"
)

func TestTaskEndNotificationCallback(t *testing.T) {
	e := setupTest(t, false)
	var (
		mu     sync.Mutex
		events []TaskNotifyEvent
	)
	e.manager.OnTaskEnd = func(ev TaskNotifyEvent) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
	}
	getEvents := func() []TaskNotifyEvent {
		mu.Lock()
		defer mu.Unlock()
		return append([]TaskNotifyEvent(nil), events...)
	}

	// 1. OneShot task finishes -> StatusDone notification
	t1 := e.createTask(DraftInput{Title: "通知一次性任务", OneShot: true})
	if _, err := e.manager.Launch(t1, "", "", ""); err != nil {
		t.Fatal(err)
	}
	e.waitTask(t1, StatusDone)
	eventually(t, func() bool { return len(getEvents()) >= 1 })
	evs := getEvents()
	if len(evs) != 1 || evs[0].TaskID != t1.ID || evs[0].Status != StatusDone || evs[0].Error != "" {
		t.Fatalf("expected 1 done notification, got %+v", evs)
	}

	// 2. Non-OneShot task finishes turn -> StatusWaiting notification
	t2 := e.createTask(DraftInput{Title: "通知持续交流任务", OneShot: false})
	if _, err := e.manager.Launch(t2, "", "", ""); err != nil {
		t.Fatal(err)
	}
	e.waitTask(t2, StatusWaiting)
	eventually(t, func() bool { return len(getEvents()) >= 2 })
	evs = getEvents()
	if len(evs) != 2 || evs[1].TaskID != t2.ID || evs[1].Status != StatusWaiting || evs[1].Error != "" {
		t.Fatalf("expected waiting notification, got %+v", evs)
	}

	// 3. Failed task -> StatusWaiting notification with error
	t3 := e.createTask(DraftInput{Title: "通知失败任务 [fail]", OneShot: true})
	if _, err := e.manager.Launch(t3, "", "", ""); err != nil {
		t.Fatal(err)
	}
	e.waitTask(t3, StatusWaiting)
	eventually(t, func() bool { return len(getEvents()) >= 3 })
	evs = getEvents()
	if len(evs) != 3 || evs[2].TaskID != t3.ID || evs[2].Status != StatusWaiting || evs[2].Error == "" {
		t.Fatalf("expected error notification, got %+v", evs)
	}

	// 4. Disable notifyTaskEnd in settings -> no notification emitted
	st, _ := e.request("POST", "/settings", map[string]any{"notifyTaskEnd": false})
	if st != 200 {
		t.Fatalf("expected 200 disabling notifyTaskEnd, got %d", st)
	}
	t4 := e.createTask(DraftInput{Title: "静音任务", OneShot: true})
	if _, err := e.manager.Launch(t4, "", "", ""); err != nil {
		t.Fatal(err)
	}
	e.waitTask(t4, StatusDone)
	if evs := getEvents(); len(evs) != 3 {
		t.Fatalf("expected no new notifications when disabled, got %+v", evs)
	}
}
