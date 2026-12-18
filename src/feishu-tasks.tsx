import { useMemo, useState } from 'react';
import { ArrowUpRight, ExternalLink, LoaderCircle, Plus, RefreshCw } from 'lucide-react';
import type { FeishuTasksSnapshot, FeishuTrackerTask } from '../shared/types';
import { openExternal, post } from './api';

type TrackerCategory = '🏠 日常' | '💼 ASA' | '📚 学习';

const STATUS_GROUPS: { key: string; label: string; dotClass: string }[] = [
  { key: '进行中', label: '进行中', dotClass: 'stage-doing' },
  { key: '审阅中', label: '审阅中', dotClass: 'stage-waiting' },
  { key: '未开始', label: '未开始', dotClass: 'stage-todo' },
];

function todayISO(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function shortDate(iso?: string): string {
  if (!iso || iso.length < 10) return '';
  return `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;
}

function dotClassFor(status: string): string {
  if (status === '进行中') return 'stage-doing';
  if (status === '审阅中') return 'stage-waiting';
  return 'stage-todo';
}

function matchesQuery(task: FeishuTrackerTask, needle: string): boolean {
  if (!needle) return true;
  if (task.title.toLowerCase().includes(needle)) return true;
  if ((task.category || '').toLowerCase().includes(needle)) return true;
  return (task.children ?? []).some(child => child.title.toLowerCase().includes(needle));
}

export interface FeishuTasksViewProps {
  snapshot: FeishuTasksSnapshot | null;
  loaded: boolean;
  query: string;
  onRefresh: (force?: boolean) => Promise<void>;
  onUpdated: (next: FeishuTasksSnapshot) => void;
  notify: (message: string) => void;
}

export function FeishuTasksView({
  snapshot,
  loaded,
  query,
  onRefresh,
  onUpdated,
  notify,
}: FeishuTasksViewProps) {
  const [newTitle, setNewTitle] = useState('');
  const [newCategory, setNewCategory] = useState<TrackerCategory>('💼 ASA');
  const [adding, setAdding] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const today = todayISO();
  const needle = query.trim().toLowerCase();
  const tracker = snapshot?.tracker ?? [];

  const filtered = useMemo(
    () => tracker.filter(item => matchesQuery(item, needle)),
    [tracker, needle],
  );

  const grouped = useMemo(() => {
    const knownKeys = new Set(STATUS_GROUPS.map(g => g.key));
    const sections = STATUS_GROUPS.map(g => ({
      ...g,
      items: filtered.filter(item => (item.status || '未开始') === g.key),
    })).filter(s => s.items.length > 0);

    const others = filtered.filter(item => item.status && !knownKeys.has(item.status));
    if (others.length > 0) {
      sections.push({ key: '其他', label: '其他', dotClass: 'stage-todo', items: others });
    }
    return sections;
  }, [filtered]);

  function openLink(url?: string) {
    const target = url || snapshot?.baseUrl;
    if (!target) return;
    void openExternal(target).catch(error => notify((error as Error).message || '无法打开飞书链接'));
  }

  const isBusyLoading = refreshing || Boolean(snapshot?.loading);

  async function handleRefresh() {
    if (refreshing || adding) return;
    setRefreshing(true);
    try {
      await onRefresh(true);
    } finally {
      setTimeout(() => setRefreshing(false), 260);
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title || adding || isBusyLoading || !snapshot?.configured) return;
    setAdding(true);
    try {
      const next = await post<FeishuTasksSnapshot>('/feishu-tasks', {
        title,
        category: newCategory,
      });
      onUpdated(next);
      setNewTitle('');
      notify('已添加到飞书 Tracker');
    } catch (error) {
      notify((error as Error).message || '添加任务失败');
    } finally {
      setAdding(false);
    }
  }

  return (
    <main className="feishu-tasks-page" aria-label="个人任务">
      <div className="feishu-tasks-wrap">
        <div className="feishu-tasks-bar">
          <form className="feishu-tasks-add" onSubmit={e => void handleCreate(e)}>
            <input
              type="text"
              className="feishu-tasks-input"
              placeholder="添加飞书 Tracker 任务…"
              aria-label="添加飞书 Tracker 任务"
              maxLength={200}
              value={newTitle}
              disabled={adding || isBusyLoading || !snapshot?.configured}
              onChange={e => setNewTitle(e.target.value)}
            />
            <select
              className="feishu-tasks-cat"
              aria-label="任务类别"
              value={newCategory}
              disabled={adding || isBusyLoading || !snapshot?.configured}
              onChange={e => setNewCategory(e.target.value as TrackerCategory)}
            >
              <option value="💼 ASA">💼 ASA</option>
              <option value="📚 学习">📚 学习</option>
              <option value="🏠 日常">🏠 日常</option>
            </select>
            <button
              type="submit"
              className="button primary small"
              disabled={adding || isBusyLoading || !newTitle.trim() || !snapshot?.configured}
            >
              {adding ? <LoaderCircle size={13} className="spin" /> : <Plus size={13} />}
              <span>添加</span>
            </button>
          </form>

          <div className="feishu-tasks-tools">
            <button
              type="button"
              className="button small"
              disabled={refreshing || adding}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw size={12.5} className={isBusyLoading ? 'spin' : ''} />
              <span>刷新</span>
            </button>
            {snapshot?.baseUrl && (
              <button
                type="button"
                className="button small"
                onClick={() => openLink(snapshot.baseUrl)}
              >
                <span>飞书原表</span>
                <ExternalLink size={12} />
              </button>
            )}
          </div>
        </div>

        {snapshot?.error && (
          <div className="feishu-tasks-error" role="alert">
            <span>{snapshot.error}</span>
            <button type="button" className="text-button" onClick={() => void handleRefresh()}>
              重试
            </button>
          </div>
        )}

        {!loaded || (snapshot?.loading && tracker.length === 0) ? (
          <div className="feishu-tasks-empty">
            <LoaderCircle size={18} className="spin" />
            <span>正在拉取飞书任务…</span>
          </div>
        ) : !snapshot?.configured ? (
          <div className="feishu-tasks-empty">
            <span>尚未配置飞书个人任务数据源（~/.loom/feishu-tasks.json）</span>
          </div>
        ) : grouped.length === 0 ? (
          snapshot.error && !snapshot.updatedAt ? null : (
            <div className="feishu-tasks-empty">
              <span>{needle ? '没有匹配的个人任务' : '当前没有未完成的个人任务'}</span>
            </div>
          )
        ) : (
          <div className="feishu-tasks-groups">
            {grouped.map(group => (
              <section key={group.key} className="feishu-tasks-group" aria-label={group.label}>
                <div className="feishu-tasks-group-head">
                  <i className={`panel-dot ${group.dotClass}`} aria-hidden="true" />
                  <h2>{group.label}</h2>
                  <span className="feishu-tasks-count">{group.items.length}</span>
                </div>

                <div className="feishu-tasks-grid">
                  {group.items.map(item => {
                    const overdue = Boolean(item.dueDate && item.dueDate < today);
                    const children = item.children ?? [];
                    const targetUrl = item.docUrl || snapshot.baseUrl;
                    const childSummary =
                      (item.totalChildren ?? 0) > 0
                        ? item.doneChildren
                          ? `${item.doneChildren}/${item.totalChildren} 完成`
                          : `${item.totalChildren} 子项`
                        : '';

                    return (
                      <article key={item.id || item.title} className="feishu-task-card">
                        <div className="feishu-task-head">
                          <div className="feishu-task-title-row">
                            <i className={`panel-dot ${dotClassFor(item.status)}`} aria-hidden="true" />
                            <h3 className="feishu-task-title">{item.title}</h3>
                          </div>
                          {targetUrl && (
                            <button
                              type="button"
                              className="icon-button feishu-task-open"
                              title="打开飞书任务文档"
                              aria-label={`打开 ${item.title} 飞书文档`}
                              onClick={() => openLink(targetUrl)}
                            >
                              <ArrowUpRight size={14} />
                            </button>
                          )}
                        </div>

                        <div className="feishu-task-meta">
                          {item.priority === '高' && <span className="feishu-task-prio">高优</span>}
                          {item.category && <span>{item.category}</span>}
                          {item.dueDate && (
                            <span className={`feishu-task-due ${overdue ? 'is-overdue' : ''}`}>
                              截止 {shortDate(item.dueDate)}
                            </span>
                          )}
                          {childSummary && <span>{childSummary}</span>}
                        </div>

                        {children.length > 0 && (
                          <ul className="feishu-subtask-list">
                            {children.map(child => {
                              const childOverdue = Boolean(child.dueDate && child.dueDate < today);
                              const childUrl = child.docUrl || targetUrl;
                              const content = (
                                <>
                                  <i className={`panel-dot ${dotClassFor(child.status)}`} aria-hidden="true" />
                                  <span className="feishu-subtask-name">{child.title}</span>
                                  {child.status && child.status !== '未开始' && (
                                    <span className="feishu-subtask-state">{child.status}</span>
                                  )}
                                  {child.dueDate && (
                                    <span className={`feishu-task-due ${childOverdue ? 'is-overdue' : ''}`}>
                                      {shortDate(child.dueDate)}
                                    </span>
                                  )}
                                  {childUrl && <ArrowUpRight size={12} className="feishu-subtask-arrow" />}
                                </>
                              );
                              return (
                                <li key={child.id || child.title} className="feishu-subtask-item">
                                  {childUrl ? (
                                    <button
                                      type="button"
                                      className="feishu-subtask-btn"
                                      onClick={() => openLink(childUrl)}
                                    >
                                      {content}
                                    </button>
                                  ) : (
                                    <div className="feishu-subtask-row">{content}</div>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </article>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}
