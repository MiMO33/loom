import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, ExternalLink, LoaderCircle, Plus, RefreshCw } from 'lucide-react';
import type {
  CcdSessionNode,
  CcdSessionsSnapshot,
  FeishuTasksSnapshot,
  FeishuTrackerTask,
  TaskSessionLinksSnapshot,
} from '../shared/types';
import { openExternal, post, trackUsage } from './api';
import { localizeTaskCategory, localizeTaskPriority, localizeTaskStatus, localizeSessionRelation, useLang, type Lang } from './i18n';

type TrackerCategory = '🏠 日常' | '💼 ASA' | '📚 学习';

interface TaskTreeNode {
  key: string;
  task: FeishuTrackerTask;
  targetUrl?: string;
  children: TaskTreeNode[];
}

interface LayoutBox {
  node: TaskTreeNode;
  w: number;
  h: number;
  x: number;
  y: number;
  subH: number;
}

interface EdgePath {
  childKey: string;
  d: string;
}

interface LinkedSessionEntry {
  node: CcdSessionNode;
  source: 'code' | 'llm';
}

interface TaskSessionBadge {
  count: number;
  working: boolean;
}

const GAP_X = 62;
const GAP_Y = 12;

const STATUS_GROUPS: { key: string; label: string; dotClass: string }[] = [
  { key: '进行中', label: '进行中', dotClass: 'doing' },
  { key: '审阅中', label: '审阅中', dotClass: 'waiting' },
  { key: '未开始', label: '未开始', dotClass: 'todo' },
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

function formatSessionTime(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function dotClassFor(status?: string): string {
  if (status === '进行中') return 'doing';
  if (status === '审阅中') return 'waiting';
  return 'todo';
}

function filterTaskTree(task: FeishuTrackerTask, needle: string, lang: Lang): FeishuTrackerTask | null {
  if (!needle) return task;
  const selfHit =
    task.title.toLowerCase().includes(needle) ||
    (task.category || '').toLowerCase().includes(needle) ||
    localizeTaskCategory(task.category, lang).toLowerCase().includes(needle) ||
    (task.status || '').toLowerCase().includes(needle) ||
    localizeTaskStatus(task.status, lang).toLowerCase().includes(needle);
  if (selfHit) return task;

  const matchedChildren = (task.children ?? [])
    .map(child => filterTaskTree(child, needle, lang))
    .filter((child): child is FeishuTrackerTask => child !== null);

  if (matchedChildren.length === 0) return null;
  return { ...task, children: matchedChildren };
}

function buildTreeNode(
  task: FeishuTrackerTask,
  fallbackUrl: string | undefined,
  path: string,
): TaskTreeNode {
  const targetUrl = task.docUrl || fallbackUrl;
  const key = task.id || `task:${path}:${task.title}`;
  return {
    key,
    task,
    targetUrl,
    children: (task.children ?? []).map((child, idx) =>
      buildTreeNode(child, targetUrl, `${path}.${idx}`),
    ),
  };
}

function childSummaryText(task: FeishuTrackerTask, lang: Lang): string {
  const total = task.totalChildren ?? 0;
  if (total <= 0) return '';
  if (lang === 'en') {
    return task.doneChildren ? `${task.doneChildren}/${total} done` : `${total} sub-tasks`;
  }
  return task.doneChildren ? `${task.doneChildren}/${total} 完成` : `${total} 子项`;
}

function sessionCountText(count: number, lang: Lang): string {
  if (lang === 'en') return count === 1 ? '1 session' : `${count} sessions`;
  return `${count} 会话`;
}

function countSubtreeSessions(node: CcdSessionNode): { count: number; working: boolean } {
  let count = 1;
  let working = node.state === 'working';
  for (const child of node.children || []) {
    const sub = countSubtreeSessions(child);
    count += sub.count;
    if (sub.working) working = true;
  }
  return { count, working };
}

interface TaskTreeRowProps {
  root: TaskTreeNode;
  lang: Lang;
  today: string;
  expanded: Set<string>;
  activeKeys: Set<string> | null;
  sessionBadges: Map<string, TaskSessionBadge>;
  onToggle: (key: string) => void;
  onHover: (key: string | null) => void;
  onSelect: (taskId: string) => void;
  onOpenExternal: (url?: string) => void;
}

function TaskTreeRow({
  root,
  lang,
  today,
  expanded,
  activeKeys,
  sessionBadges,
  onToggle,
  onHover,
  onSelect,
  onOpenExternal,
}: TaskTreeRowProps) {
  const nodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }>>(() => new Map());
  const [edges, setEdges] = useState<EdgePath[]>([]);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 260, h: 88 });

  const visibleNodes = useMemo(() => {
    const list: TaskTreeNode[] = [];
    const walk = (n: TaskTreeNode) => {
      list.push(n);
      if (expanded.has(n.key) && n.children.length > 0) {
        n.children.forEach(walk);
      }
    };
    walk(root);
    return list;
  }, [root, expanded]);

  const layoutKey = useMemo(
    () =>
      visibleNodes
        .map(n => {
          const badge = sessionBadges.get(n.task.id);
          return `${n.key}:${n.task.title}:${n.task.status}:${n.task.priority ?? ''}:${n.task.category ?? ''}:${n.task.dueDate ?? ''}:${n.task.doneChildren ?? 0}/${n.task.totalChildren ?? 0}:${n.children.length}:${badge?.count ?? 0}:${badge?.working ? 1 : 0}`;
        })
        .join('|'),
    [visibleNodes, sessionBadges],
  );

  useLayoutEffect(() => {
    const meta = new Map<string, LayoutBox>();
    const parentOf = new Map<string, TaskTreeNode>();

    const collect = (n: TaskTreeNode, parent: TaskTreeNode | null) => {
      const el = nodeRefs.current.get(n.key);
      const w = el ? el.offsetWidth : 248;
      const h = el ? el.offsetHeight : 82;
      meta.set(n.key, { node: n, w, h, x: 0, y: 0, subH: h });
      if (parent) parentOf.set(n.key, parent);
      if (expanded.has(n.key) && n.children.length > 0) {
        n.children.forEach(c => collect(c, n));
      }
    };
    collect(root, null);

    const computeSubH = (n: TaskTreeNode): number => {
      const m = meta.get(n.key)!;
      if (!expanded.has(n.key) || n.children.length === 0) {
        m.subH = m.h;
        return m.subH;
      }
      let sum = 0;
      n.children.forEach((c, i) => {
        sum += computeSubH(c);
        if (i > 0) sum += GAP_Y;
      });
      m.subH = Math.max(m.h, sum);
      return m.subH;
    };
    computeSubH(root);

    const place = (n: TaskTreeNode, x: number, centerY: number) => {
      const m = meta.get(n.key)!;
      m.x = x;
      m.y = centerY - m.h / 2;
      if (!expanded.has(n.key) || n.children.length === 0) return;

      let totalH = 0;
      n.children.forEach((c, i) => {
        totalH += meta.get(c.key)!.subH;
        if (i > 0) totalH += GAP_Y;
      });

      let curTop = centerY - totalH / 2;
      const nextX = m.x + m.w + GAP_X;
      n.children.forEach(c => {
        const cm = meta.get(c.key)!;
        place(c, nextX, curTop + cm.subH / 2);
        curTop += cm.subH + GAP_Y;
      });
    };

    const rootBox = meta.get(root.key)!;
    place(root, 0, rootBox.subH / 2);

    const nextPos = new Map<string, { x: number; y: number }>();
    let maxX = 0;
    let maxY = 0;
    for (const [key, m] of meta.entries()) {
      nextPos.set(key, { x: m.x, y: m.y });
      maxX = Math.max(maxX, m.x + m.w + 16);
      maxY = Math.max(maxY, m.y + m.h);
    }

    const nextEdges: EdgePath[] = [];
    for (const [key, m] of meta.entries()) {
      const p = parentOf.get(key);
      if (!p) continue;
      const pm = meta.get(p.key);
      if (!pm) continue;

      const x1 = pm.x + pm.w + 11;
      const y1 = pm.y + pm.h / 2;
      const x2 = m.x;
      const y2 = m.y + m.h / 2;
      const dx = x2 - x1;
      const c1x = x1 + dx * 0.48;
      const c2x = x2 - dx * 0.48;
      nextEdges.push({
        childKey: key,
        d: `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`,
      });
    }

    setPositions(nextPos);
    setEdges(nextEdges);
    setStageSize({ w: Math.max(260, maxX), h: Math.max(60, maxY) });
  }, [root, expanded, layoutKey]);

  return (
    <section className="st-tree-row">
      <div className="st-tree-stage" style={{ width: stageSize.w, height: stageSize.h }}>
        <svg className="st-edges" width={stageSize.w} height={stageSize.h} aria-hidden="true">
          {edges.map(edge => {
            const isActive = activeKeys ? activeKeys.has(edge.childKey) : false;
            const isDimmed = activeKeys ? !isActive : false;
            return (
              <path
                key={edge.childKey}
                d={edge.d}
                className={`st-edge ${isActive ? 'active' : ''} ${isDimmed ? 'dimmed' : ''}`}
              />
            );
          })}
        </svg>

        {visibleNodes.map(node => {
          const { task, targetUrl } = node;
          const pos = positions.get(node.key) || { x: 0, y: 0 };
          const isRelated = activeKeys ? activeKeys.has(node.key) : true;
          const isDimmed = Boolean(activeKeys) && !isRelated;
          const hasChildren = node.children.length > 0;
          const isExpanded = expanded.has(node.key);
          const overdue = Boolean(task.dueDate && task.dueDate < today);
          const summary = childSummaryText(task, lang);
          const badge = sessionBadges.get(task.id);
          const hasMeta = Boolean(task.category || summary || (badge && badge.count > 0));
          const isEn = lang === 'en';

          return (
            <div
              key={node.key}
              ref={el => {
                if (el) nodeRefs.current.set(node.key, el);
                else nodeRefs.current.delete(node.key);
              }}
              className={`st-node st-task-node ${isDimmed ? 'dimmed' : ''}`}
              style={{ left: pos.x, top: pos.y }}
              tabIndex={0}
              role="button"
              aria-label={isEn ? `Open task: ${task.title}` : `查看任务详情：${task.title}`}
              onClick={e => {
                e.stopPropagation();
                onSelect(task.id || node.key);
              }}
              onMouseEnter={() => onHover(node.key)}
              onMouseLeave={() => onHover(null)}
              onKeyDown={e => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  onSelect(task.id || node.key);
                }
              }}
            >
              <div className="st-node-top">
                <span className="st-state">
                  <i className={`st-dot ${dotClassFor(task.status)}`} />
                  {localizeTaskStatus(task.status, lang)}
                </span>
                <span className="st-node-top-right">
                  {task.priority === '高' && <span className="st-task-prio">{isEn ? 'High' : '高优'}</span>}
                  {task.dueDate && (
                    <span className={`st-time ${overdue ? 'is-overdue' : ''}`}>
                      {shortDate(task.dueDate)}
                    </span>
                  )}
                  {targetUrl && (
                    <button
                      type="button"
                      className="st-task-ext-btn"
                      title={isEn ? 'Open source doc' : '在飞书打开'}
                      aria-label={isEn ? `Open source doc: ${task.title}` : `在飞书打开：${task.title}`}
                      onClick={e => {
                        e.stopPropagation();
                        onOpenExternal(targetUrl);
                      }}
                    >
                      <ArrowUpRight size={12} />
                    </button>
                  )}
                </span>
              </div>

              <div className="st-node-title" title={task.title}>
                {task.title}
              </div>

              {hasMeta && (
                <div className="st-task-meta">
                  {task.category && <span>{localizeTaskCategory(task.category, lang)}</span>}
                  {summary && <span>{summary}</span>}
                  {badge && badge.count > 0 && (
                    <span className={`st-task-sess-badge ${badge.working ? 'is-working' : ''}`}>
                      {badge.working && <i className="st-dot working" aria-hidden="true" />}
                      {sessionCountText(badge.count, lang)}
                    </span>
                  )}
                </div>
              )}

              {hasChildren && (
                <button
                  type="button"
                  className={`st-toggle ${isExpanded ? '' : 'collapsed'}`}
                  aria-label={isExpanded ? (isEn ? 'Collapse sub-tasks' : '收起子任务') : (isEn ? 'Expand sub-tasks' : '展开子任务')}
                  onClick={e => {
                    e.stopPropagation();
                    onToggle(node.key);
                  }}
                >
                  {isExpanded ? '−' : `+${node.children.length}`}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

interface SessionCardTreeProps {
  node: CcdSessionNode;
  lang: Lang;
  depth: number;
  source?: 'code' | 'llm';
  onJump: (sessionId: string) => void;
  onOpenClaude: (link: string) => void;
}

function LinkedSessionCardTree({ node, lang, depth, source, onJump, onOpenClaude }: SessionCardTreeProps) {
  const isWorking = node.state === 'working';
  const isEn = lang === 'en';
  return (
    <div className={`st-linked-tree ${depth > 0 ? 'is-child' : ''}`}>
      <div
        className="st-linked-card"
        role="button"
        tabIndex={0}
        onClick={() => onJump(node.id)}
        onKeyDown={e => {
          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            onJump(node.id);
          }
        }}
      >
        <div className="st-linked-top">
          <span className="st-state">
            <i className={`st-dot ${isWorking ? 'working' : 'idle'}`} />
            {isWorking ? (isEn ? 'Running' : '运行中') : (isEn ? 'Idle' : '空闲')}
          </span>
          <span className="st-linked-rel">
            {depth === 0
              ? localizeSessionRelation(node.relation, lang)
              : (isEn ? (node.edgeLabel === 'fork' ? 'fork' : 'sub-session') : (node.edgeLabel || '子会话'))}
          </span>
          {depth === 0 && source && (
            <span className="st-linked-source">{source === 'code' ? (isEn ? 'ID' : '编号') : 'AI'}</span>
          )}
          <span className="st-linked-right">
            {node.repo && <span className="st-linked-repo">{node.repo}</span>}
            <span className="st-time">{formatSessionTime(node.updatedAt)}</span>
            <button
              type="button"
              className="st-task-ext-btn"
              title={isEn ? 'Open in Claude' : '在 Claude 打开'}
              aria-label={isEn ? `Open in Claude: ${node.title}` : `在 Claude 打开：${node.title}`}
              onClick={e => {
                e.stopPropagation();
                onOpenClaude(node.link);
              }}
            >
              <ArrowUpRight size={12} />
            </button>
          </span>
        </div>
        <div className="st-linked-title">{node.title}</div>
        {node.currentGoal && <div className="st-linked-goal">{node.currentGoal}</div>}
      </div>

      {node.children && node.children.length > 0 && (
        <div className="st-linked-children">
          {node.children.map(child => (
            <LinkedSessionCardTree
              key={child.id}
              node={child}
              lang={lang}
              depth={depth + 1}
              onJump={onJump}
              onOpenClaude={onOpenClaude}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export interface FeishuTasksViewProps {
  snapshot: FeishuTasksSnapshot | null;
  loaded: boolean;
  query: string;
  ccdSessions: CcdSessionsSnapshot | null;
  taskLinks: TaskSessionLinksSnapshot | null;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
  onJumpSession: (sessionId: string, fromTask: { id: string; title: string }) => void;
  onRefresh: (force?: boolean) => Promise<void>;
  onRefreshLinks: (force?: boolean) => Promise<void>;
  onUpdated: (next: FeishuTasksSnapshot) => void;
  notify: (message: string) => void;
}

export function FeishuTasksView({
  snapshot,
  loaded,
  query,
  ccdSessions,
  taskLinks,
  selectedTaskId,
  onSelectTask,
  onJumpSession,
  onRefresh,
  onRefreshLinks,
  onUpdated,
  notify,
}: FeishuTasksViewProps) {
  const [lang] = useLang();
  const isEn = lang === 'en';
  const [newTitle, setNewTitle] = useState('');
  const [newCategory, setNewCategory] = useState<TrackerCategory>('💼 ASA');
  const [adding, setAdding] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshingLinks, setRefreshingLinks] = useState(false);
  // 默认所有任务均处于压缩态（空集合），仅点 +N 才展开对应子树。
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  const today = todayISO();
  const needle = query.trim().toLowerCase();
  const tracker = snapshot?.tracker ?? [];

  // 索引全量飞书任务（用于子页面详情与返回父任务），不受搜索过滤影响。
  const { taskById, taskParentById } = useMemo(() => {
    const byId = new Map<string, FeishuTrackerTask>();
    const parentById = new Map<string, FeishuTrackerTask>();
    const walk = (items: FeishuTrackerTask[], parent: FeishuTrackerTask | null) => {
      for (const item of items) {
        if (item.id) {
          byId.set(item.id, item);
          if (parent) parentById.set(item.id, parent);
        }
        if (item.children?.length) {
          walk(item.children, item);
        }
      }
    };
    walk(tracker, null);
    return { taskById: byId, taskParentById: parentById };
  }, [tracker]);

  // 索引全量活跃 Claude Session（含主会话与子会话）。
  const sessionById = useMemo(() => {
    const map = new Map<string, CcdSessionNode>();
    const walk = (n: CcdSessionNode) => {
      map.set(n.id, n);
      for (const c of n.children || []) walk(c);
    };
    for (const root of ccdSessions?.trees ?? []) walk(root);
    return map;
  }, [ccdSessions]);

  // 按任务 ID 组装直接关联的 Claude Session 列表与卡片徽标计数。
  const { linkedByTask, sessionBadges } = useMemo(() => {
    const byTask = new Map<string, LinkedSessionEntry[]>();
    const badges = new Map<string, TaskSessionBadge>();
    const rawLinks = taskLinks?.links ?? {};
    for (const [taskId, matches] of Object.entries(rawLinks)) {
      const entries: LinkedSessionEntry[] = [];
      let total = 0;
      let working = false;
      for (const m of matches || []) {
        const node = sessionById.get(m.sessionId);
        if (!node) continue;
        entries.push({ node, source: m.source });
        const stats = countSubtreeSessions(node);
        total += stats.count;
        if (stats.working) working = true;
      }
      if (entries.length > 0) {
        byTask.set(taskId, entries);
        badges.set(taskId, { count: total, working });
      }
    }
    return { linkedByTask: byTask, sessionBadges: badges };
  }, [taskLinks, sessionById]);

  const selectedTask = selectedTaskId ? taskById.get(selectedTaskId) || null : null;
  const selectedParent = selectedTaskId ? taskParentById.get(selectedTaskId) || null : null;

  useEffect(() => {
    if (selectedTaskId && loaded && !taskById.has(selectedTaskId)) {
      onSelectTask(null);
    }
  }, [selectedTaskId, loaded, taskById, onSelectTask]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selectedTask) {
        const active = document.activeElement as HTMLElement | null;
        if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
          active.blur();
          return;
        }
        onSelectTask(selectedParent ? selectedParent.id : null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedTask, selectedParent, onSelectTask]);

  const filtered = useMemo(
    () =>
      tracker
        .map(item => filterTaskTree(item, needle, lang))
        .filter((item): item is FeishuTrackerTask => item !== null),
    [tracker, needle, lang],
  );

  const grouped = useMemo(() => {
    const knownKeys = new Set(STATUS_GROUPS.map(g => g.key));
    const baseUrl = snapshot?.baseUrl;

    const toNodes = (items: FeishuTrackerTask[], prefix: string) =>
      items.map((item, idx) => buildTreeNode(item, baseUrl, `${prefix}-${idx}`));

    const sections = STATUS_GROUPS.map(g => {
      const items = filtered.filter(item => (item.status || '未开始') === g.key);
      return { ...g, roots: toNodes(items, g.key) };
    }).filter(s => s.roots.length > 0);

    const others = filtered.filter(item => item.status && !knownKeys.has(item.status));
    if (others.length > 0) {
      sections.push({
        key: '其他',
        label: '其他',
        dotClass: 'todo',
        roots: toNodes(others, 'other'),
      });
    }
    return sections;
  }, [filtered, snapshot?.baseUrl]);

  const { nodeIndex, parentIndex } = useMemo(() => {
    const nMap = new Map<string, TaskTreeNode>();
    const pMap = new Map<string, TaskTreeNode>();
    const walk = (n: TaskTreeNode, p: TaskTreeNode | null) => {
      nMap.set(n.key, n);
      if (p) pMap.set(n.key, p);
      n.children.forEach(c => walk(c, n));
    };
    grouped.forEach(sec => sec.roots.forEach(root => walk(root, null)));
    return { nodeIndex: nMap, parentIndex: pMap };
  }, [grouped]);

  const activeKeys = useMemo(() => {
    if (!hoveredKey || !nodeIndex.has(hoveredKey)) return null;
    const set = new Set<string>();
    let cur: string | undefined = hoveredKey;
    while (cur) {
      set.add(cur);
      cur = parentIndex.get(cur)?.key;
    }
    const addDesc = (n: TaskTreeNode) => {
      set.add(n.key);
      n.children.forEach(addDesc);
    };
    const target = nodeIndex.get(hoveredKey);
    if (target) addDesc(target);
    return set;
  }, [hoveredKey, nodeIndex, parentIndex]);

  const toggleNode = useCallback((key: string) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const openLink = useCallback(
    (url?: string) => {
      const target = url || snapshot?.baseUrl;
      if (!target) return;
      void openExternal(target).catch(error => notify((error as Error).message || '无法打开飞书链接'));
    },
    [snapshot?.baseUrl, notify],
  );

  const openClaudeLink = useCallback(
    (link: string) => {
      void openExternal(link).catch(() => {
        window.location.href = link;
      });
    },
    [],
  );

  const handleOpenTask = useCallback(
    (taskId: string) => {
      trackUsage('task.open');
      onSelectTask(taskId);
    },
    [onSelectTask],
  );

  const isBusyLoading = refreshing || Boolean(snapshot?.loading);

  async function handleRefresh() {
    if (refreshing || adding) return;
    trackUsage('feishu.refresh');
    setRefreshing(true);
    try {
      await onRefresh(true);
      await onRefreshLinks(true);
    } finally {
      setTimeout(() => setRefreshing(false), 260);
    }
  }

  async function handleRefreshLinks() {
    if (refreshingLinks) return;
    setRefreshingLinks(true);
    try {
      await onRefreshLinks(true);
    } finally {
      setTimeout(() => setRefreshingLinks(false), 260);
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

  // 任务全屏子页面（与最左「会话」全屏阅览页视觉一致）
  if (selectedTask) {
    const overdue = Boolean(selectedTask.dueDate && selectedTask.dueDate < today);
    const taskUrl = selectedTask.docUrl || selectedParent?.docUrl || snapshot?.baseUrl;
    const directSessions = linkedByTask.get(selectedTask.id) ?? [];
    const childTasks = selectedTask.children ?? [];

    return (
      <div className="st-reader-shell st-task-detail-shell">
        <div className="st-reader-topbar">
          <div className="st-reader-bar-left">
            <button
              type="button"
              className="st-back-btn"
              onClick={() => onSelectTask(null)}
            >
              <ArrowLeft size={15} />
              <span>{isEn ? 'Back to Tasks' : '返回任务列表'}</span>
            </button>
            {selectedParent && (
              <>
                <span className="st-bar-sep" aria-hidden="true" />
                <button
                  type="button"
                  className="st-back-btn"
                  title={selectedParent.title}
                  onClick={() => onSelectTask(selectedParent.id)}
                >
                  <span>{isEn ? `Parent: ${selectedParent.title}` : `父任务：${selectedParent.title}`}</span>
                </button>
              </>
            )}
            <span className="st-bar-sep" aria-hidden="true" />
            <span className="st-state">
              <i className={`st-dot ${dotClassFor(selectedTask.status)}`} />
              {localizeTaskStatus(selectedTask.status, lang)}
            </span>
          </div>

          <div className="st-reader-bar-right">
            <button
              type="button"
              className="st-archive-btn"
              disabled={refreshingLinks || Boolean(taskLinks?.pending)}
              onClick={() => void handleRefreshLinks()}
            >
              <RefreshCw size={13.5} className={refreshingLinks || taskLinks?.pending ? 'spin' : ''} />
              <span>{isEn ? 'Refresh links' : '刷新关联'}</span>
            </button>
            {taskUrl && (
              <a
                className="st-bar-link"
                href={taskUrl}
                onClick={e => {
                  e.preventDefault();
                  openLink(taskUrl);
                }}
              >
                <span>{isEn ? 'Open source doc' : '在飞书打开'}</span>
                <ArrowUpRight size={14} />
              </a>
            )}
          </div>
        </div>

        <div className="st-reader-scroll">
          <article className="st-reader-content">
            <header className="st-reader-header">
              <h2 className="st-reader-title">{selectedTask.title}</h2>
              <div className="st-reader-meta">
                {selectedTask.category && <span>{localizeTaskCategory(selectedTask.category, lang)}</span>}
                {selectedTask.priority && (
                  <span>
                    {isEn
                      ? `Priority: ${localizeTaskPriority(selectedTask.priority, lang)}`
                      : `优先级：${selectedTask.priority}`}
                  </span>
                )}
                {selectedTask.dueDate && (
                  <span className={overdue ? 'is-overdue-text' : ''}>
                    {isEn ? `Due ${selectedTask.dueDate}` : `截止 ${selectedTask.dueDate}`}
                  </span>
                )}
              </div>
            </header>

            {childTasks.length > 0 && (
              <section className="st-detail-section" aria-label={isEn ? 'Sub-tasks' : '子任务'}>
                <div className="st-detail-section-head">
                  <span className="st-section-label">{isEn ? 'Sub-tasks' : '子任务'}</span>
                  <span className="st-detail-count">
                    {childSummaryText(selectedTask, lang) || (isEn ? `${childTasks.length} items` : `${childTasks.length} 项`)}
                  </span>
                </div>
                <div className="st-subtask-list">
                  {childTasks.map(child => {
                    const childBadge = sessionBadges.get(child.id);
                    const childOverdue = Boolean(child.dueDate && child.dueDate < today);
                    return (
                      <button
                        key={child.id || child.title}
                        type="button"
                        className="st-subtask-row"
                        onClick={() => handleOpenTask(child.id)}
                      >
                        <i className={`st-dot ${dotClassFor(child.status)}`} aria-hidden="true" />
                        <span className="st-subtask-title">{child.title}</span>
                        <span className="st-subtask-right">
                          {childBadge && childBadge.count > 0 && (
                            <span className={`st-task-sess-badge ${childBadge.working ? 'is-working' : ''}`}>
                              {childBadge.working && <i className="st-dot working" aria-hidden="true" />}
                              {sessionCountText(childBadge.count, lang)}
                            </span>
                          )}
                          {child.dueDate && (
                            <span className={`st-time ${childOverdue ? 'is-overdue' : ''}`}>
                              {shortDate(child.dueDate)}
                            </span>
                          )}
                          <span className="st-subtask-status">{localizeTaskStatus(child.status, lang)}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            <section className="st-detail-section" aria-label={isEn ? 'Linked Claude sessions' : '关联 Claude 会话'}>
              <div className="st-detail-section-head">
                <span className="st-section-label">{isEn ? 'Linked Claude Sessions' : '关联 Claude 会话'}</span>
                {taskLinks?.pending ? (
                  <span className="st-working-hint">
                    <LoaderCircle size={12.5} className="spin" />
                    {isEn ? 'Matching unnumbered sessions…' : '正在自动匹配未编号会话…'}
                  </span>
                ) : directSessions.length > 0 ? (
                  <span className="st-detail-count">
                    {isEn ? 'Click any root or child session to jump to Sessions' : '点击任意主/子会话直达最左「会话」页'}
                  </span>
                ) : null}
              </div>

              {directSessions.length > 0 ? (
                <div className="st-linked-list">
                  {directSessions.map(entry => (
                    <LinkedSessionCardTree
                      key={entry.node.id}
                      node={entry.node}
                      lang={lang}
                      depth={0}
                      source={entry.source}
                      onJump={sessionId => {
                        trackUsage('session.jump');
                        onJumpSession(sessionId, { id: selectedTask.id, title: selectedTask.title });
                      }}
                      onOpenClaude={openClaudeLink}
                    />
                  ))}
                </div>
              ) : (
                <div className="st-linked-empty">
                  {taskLinks?.pending
                    ? (isEn ? 'Classifying related sessions with local lightweight model…' : '正在通过本地轻量模型判定关联会话…')
                    : (isEn ? 'No active Claude sessions linked yet' : '暂无关联的活跃 Claude 会话')}
                </div>
              )}
            </section>
          </article>
        </div>
      </div>
    );
  }

  return (
    <div className="st-tasks-shell">
      <div className="st-tasks-bar">
        <form className="st-tasks-add" onSubmit={e => void handleCreate(e)}>
          <input
            type="text"
            className="st-tasks-input"
            placeholder={isEn ? 'Add a new tracker task…' : '添加个人任务…'}
            aria-label={isEn ? 'Add a new tracker task' : '添加个人任务'}
            maxLength={200}
            value={newTitle}
            disabled={adding || isBusyLoading || !snapshot?.configured}
            onChange={e => setNewTitle(e.target.value)}
          />
          <select
            className="st-tasks-cat"
            aria-label={isEn ? 'Task category' : '任务类别'}
            value={newCategory}
            disabled={adding || isBusyLoading || !snapshot?.configured}
            onChange={e => setNewCategory(e.target.value as TrackerCategory)}
          >
            <option value="💼 ASA">{isEn ? '💼 Work' : '💼 工作'}</option>
            <option value="📚 学习">{isEn ? '📚 Study' : '📚 学习'}</option>
            <option value="🏠 日常">{isEn ? '🏠 Life' : '🏠 日常'}</option>
          </select>
          <button
            type="submit"
            className="button primary small"
            disabled={adding || isBusyLoading || !newTitle.trim() || !snapshot?.configured}
          >
            {adding ? <LoaderCircle size={13} className="spin" /> : <Plus size={13} />}
            <span>{isEn ? 'Add' : '添加'}</span>
          </button>
        </form>

        <div className="st-tasks-tools">
          <button
            type="button"
            className="button small"
            disabled={refreshing || adding}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={12.5} className={isBusyLoading ? 'spin' : ''} />
            <span>{isEn ? 'Refresh' : '刷新'}</span>
          </button>
          {snapshot?.baseUrl && (
            <button
              type="button"
              className="button small"
              onClick={() => openLink(snapshot.baseUrl)}
            >
              <span>{isEn ? 'Source Table' : '任务原表'}</span>
              <ExternalLink size={12} />
            </button>
          )}
        </div>
      </div>

      <div className="st-viewport st-tasks-viewport">
        <main className="st-forest" aria-label={isEn ? 'Personal task mind-map' : '个人任务思维导图'}>
          {snapshot?.error && (
            <div className="st-reader-error st-tasks-error" role="alert">
              <span>{snapshot.error}</span>
              <button type="button" className="text-button" onClick={() => void handleRefresh()}>
                {isEn ? 'Retry' : '重试'}
              </button>
            </div>
          )}

          {!loaded || (snapshot?.loading && tracker.length === 0) ? (
            <div className="st-empty st-tasks-empty">
              <LoaderCircle size={18} className="spin" />
              <span>{isEn ? 'Syncing tracker tasks…' : '正在拉取任务…'}</span>
            </div>
          ) : !snapshot?.configured ? (
            <div className="st-empty">
              {isEn
                ? 'Task tracker not configured (~/.loom/feishu-tasks.json)'
                : '尚未配置个人任务数据源（~/.loom/feishu-tasks.json）'}
            </div>
          ) : grouped.length === 0 ? (
            snapshot.error && !snapshot.updatedAt ? null : (
              <div className="st-empty">
                {needle
                  ? (isEn ? 'No matching tasks' : '没有匹配的个人任务')
                  : (isEn ? 'No open tasks right now' : '当前没有未完成的个人任务')}
              </div>
            )
          ) : (
            grouped.map(group => (
              <div key={group.key} className="st-task-group" aria-label={localizeTaskStatus(group.label, lang)}>
                <div className="st-task-group-head">
                  <i className={`st-dot ${group.dotClass}`} aria-hidden="true" />
                  <span>{localizeTaskStatus(group.label, lang)}</span>
                  <em>{group.roots.length}</em>
                </div>
                <div className="st-task-group-trees">
                  {group.roots.map(root => (
                    <TaskTreeRow
                      key={root.key}
                      root={root}
                      lang={lang}
                      today={today}
                      expanded={expanded}
                      activeKeys={activeKeys}
                      sessionBadges={sessionBadges}
                      onToggle={toggleNode}
                      onHover={setHoveredKey}
                      onSelect={handleOpenTask}
                      onOpenExternal={openLink}
                    />
                  ))}
                </div>
              </div>
            ))
          )}
        </main>
      </div>
    </div>
  );
}
