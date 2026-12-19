package kanban

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	usageStatsFile          = "usage-stats.json"
	usageStatsMaxKeys       = 64
	usageStatsMaxDays       = 30
	usageStatsFlushInterval = 60 * time.Second
)

// EventSubscriber coalesces pending topics per subscriber so high-frequency topics
// (e.g. repeated "board" saves) can never evict a pending "links" or "feishu" event.
type EventSubscriber struct {
	broker   *EventBroker
	asClient bool
	mu       sync.Mutex
	pending  map[string]struct{}
	notifyCh chan struct{}
}

func (s *EventSubscriber) Notify() <-chan struct{} {
	return s.notifyCh
}

func (s *EventSubscriber) Drain() []string {
	s.mu.Lock()
	if len(s.pending) == 0 {
		s.mu.Unlock()
		return nil
	}
	out := make([]string, 0, len(s.pending))
	for t := range s.pending {
		out = append(out, t)
	}
	clear(s.pending)
	s.mu.Unlock()
	sort.Strings(out)
	return out
}

func (s *EventSubscriber) Close() {
	s.broker.unsubscribe(s)
}

// EventBroker fans out lightweight invalidation topics ("board", "ccd", "feishu", "links")
// to connected SSE clients and internal listeners without polling.
type EventBroker struct {
	mu          sync.Mutex
	subs        map[*EventSubscriber]struct{}
	clientCount int
	subWakeCh   chan struct{}
	lastPublish map[string]time.Time
}

func NewEventBroker() *EventBroker {
	return &EventBroker{
		subs:        make(map[*EventSubscriber]struct{}),
		subWakeCh:   make(chan struct{}, 1),
		lastPublish: make(map[string]time.Time),
	}
}

func (b *EventBroker) subscribe(asClient bool) *EventSubscriber {
	sub := &EventSubscriber{
		broker:   b,
		asClient: asClient,
		pending:  make(map[string]struct{}, 4),
		notifyCh: make(chan struct{}, 1),
	}
	b.mu.Lock()
	b.subs[sub] = struct{}{}
	if asClient {
		b.clientCount++
	}
	b.mu.Unlock()
	if asClient {
		select {
		case b.subWakeCh <- struct{}{}:
		default:
		}
	}
	return sub
}

func (b *EventBroker) unsubscribe(sub *EventSubscriber) {
	b.mu.Lock()
	if _, ok := b.subs[sub]; ok {
		delete(b.subs, sub)
		if sub.asClient && b.clientCount > 0 {
			b.clientCount--
		}
	}
	b.mu.Unlock()
}

func (b *EventBroker) Subscribe() *EventSubscriber {
	return b.subscribe(true)
}

func (b *EventBroker) SubscribeInternal() *EventSubscriber {
	return b.subscribe(false)
}

func (b *EventBroker) SubscriberCount() int {
	b.mu.Lock()
	n := b.clientCount
	b.mu.Unlock()
	return n
}

func (b *EventBroker) WaitForSubscriber(stopCh <-chan struct{}) bool {
	if b.SubscriberCount() > 0 {
		return true
	}
	for {
		select {
		case <-stopCh:
			return false
		case <-b.subWakeCh:
			if b.SubscriberCount() > 0 {
				return true
			}
		}
	}
}

func (b *EventBroker) Publish(topic string) {
	if b == nil || topic == "" {
		return
	}
	b.mu.Lock()
	b.lastPublish[topic] = time.Now()
	subs := make([]*EventSubscriber, 0, len(b.subs))
	for s := range b.subs {
		subs = append(subs, s)
	}
	b.mu.Unlock()

	for _, s := range subs {
		s.mu.Lock()
		s.pending[topic] = struct{}{}
		s.mu.Unlock()
		select {
		case s.notifyCh <- struct{}{}:
		default:
		}
	}
}

// UsageSnapshot is a compact, fixed-bound summary of Loom feature usage and LLM tokens.
type UsageSnapshot struct {
	UpdatedAt       string           `json:"updatedAt,omitempty"`
	Counts          map[string]int64 `json:"counts"`
	Daily           map[string]int64 `json:"daily"`
	LLMCalls        int64            `json:"llmCalls"`
	LLMInputTokens  int64            `json:"llmInputTokens"`
	LLMOutputTokens int64            `json:"llmOutputTokens"`
}

// UsageStats tracks aggregated counters in memory and flushes a tiny (<5 KB) JSON file at low frequency.
type UsageStats struct {
	dataDir string
	now     func() time.Time

	mu        sync.Mutex
	counts    map[string]int64
	daily     map[string]int64
	llmCalls  int64
	llmIn     int64
	llmOut    int64
	updatedAt string
	dirty     bool
	lastFlush time.Time
}

func NewUsageStats(dataDir string) *UsageStats {
	u := &UsageStats{
		dataDir: dataDir,
		now:     time.Now,
		counts:  make(map[string]int64),
		daily:   make(map[string]int64),
	}
	u.load()
	return u
}

func (u *UsageStats) filePath() string {
	return filepath.Join(u.dataDir, usageStatsFile)
}

func (u *UsageStats) load() {
	if u.dataDir == "" {
		return
	}
	b, err := os.ReadFile(u.filePath())
	if err != nil {
		return
	}
	var snap UsageSnapshot
	if err := json.Unmarshal(b, &snap); err != nil {
		return
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if snap.Counts != nil {
		u.counts = snap.Counts
	}
	if snap.Daily != nil {
		u.daily = snap.Daily
	}
	u.llmCalls = snap.LLMCalls
	u.llmIn = snap.LLMInputTokens
	u.llmOut = snap.LLMOutputTokens
	u.updatedAt = snap.UpdatedAt
}

func sanitizeUsageKey(raw string) string {
	k := strings.TrimSpace(raw)
	if k == "" || len(k) > 48 {
		return ""
	}
	for _, r := range k {
		ok := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-'
		if !ok {
			return ""
		}
	}
	return k
}

func (u *UsageStats) Record(event string) {
	if u == nil {
		return
	}
	key := sanitizeUsageKey(event)
	if key == "" {
		return
	}
	now := u.now()
	day := now.Format("2006-01-02")

	u.mu.Lock()
	if _, exists := u.counts[key]; !exists && len(u.counts) >= usageStatsMaxKeys {
		u.mu.Unlock()
		return
	}
	u.counts[key]++
	u.daily[day]++
	u.pruneDailyLocked()
	u.updatedAt = now.UTC().Format(time.RFC3339)
	u.dirty = true
	shouldFlush := now.Sub(u.lastFlush) >= usageStatsFlushInterval
	u.mu.Unlock()

	if shouldFlush {
		u.Flush()
	}
}

func (u *UsageStats) RecordLLM(inputTokens, outputTokens int64) {
	if u == nil {
		return
	}
	now := u.now()
	day := now.Format("2006-01-02")

	u.mu.Lock()
	u.llmCalls++
	if inputTokens > 0 {
		u.llmIn += inputTokens
	}
	if outputTokens > 0 {
		u.llmOut += outputTokens
	}
	u.counts["llm.classify"]++
	u.daily[day]++
	u.pruneDailyLocked()
	u.updatedAt = now.UTC().Format(time.RFC3339)
	u.dirty = true
	u.mu.Unlock()

	u.Flush()
}

func (u *UsageStats) pruneDailyLocked() {
	if len(u.daily) <= usageStatsMaxDays {
		return
	}
	days := make([]string, 0, len(u.daily))
	for d := range u.daily {
		days = append(days, d)
	}
	sort.Strings(days)
	for len(days) > usageStatsMaxDays {
		delete(u.daily, days[0])
		days = days[1:]
	}
}

func (u *UsageStats) Snapshot() UsageSnapshot {
	if u == nil {
		return UsageSnapshot{Counts: map[string]int64{}, Daily: map[string]int64{}}
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	counts := make(map[string]int64, len(u.counts))
	for k, v := range u.counts {
		counts[k] = v
	}
	daily := make(map[string]int64, len(u.daily))
	for k, v := range u.daily {
		daily[k] = v
	}
	return UsageSnapshot{
		UpdatedAt:       u.updatedAt,
		Counts:          counts,
		Daily:           daily,
		LLMCalls:        u.llmCalls,
		LLMInputTokens:  u.llmIn,
		LLMOutputTokens: u.llmOut,
	}
}

func (u *UsageStats) Flush() {
	if u == nil || u.dataDir == "" {
		return
	}
	u.mu.Lock()
	if !u.dirty {
		u.mu.Unlock()
		return
	}
	snap := UsageSnapshot{
		UpdatedAt:       u.updatedAt,
		Counts:          make(map[string]int64, len(u.counts)),
		Daily:           make(map[string]int64, len(u.daily)),
		LLMCalls:        u.llmCalls,
		LLMInputTokens:  u.llmIn,
		LLMOutputTokens: u.llmOut,
	}
	for k, v := range u.counts {
		snap.Counts[k] = v
	}
	for k, v := range u.daily {
		snap.Daily[k] = v
	}
	u.dirty = false
	u.lastFlush = u.now()
	u.mu.Unlock()

	b, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		return
	}
	if err := os.MkdirAll(u.dataDir, 0o700); err != nil {
		return
	}
	tmp := u.filePath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return
	}
	if err := os.Rename(tmp, u.filePath()); err != nil {
		_ = os.Remove(tmp)
	}
}
