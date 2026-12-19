import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArrowLeft, ArrowUpRight, Globe, LoaderCircle, Send } from 'lucide-react';
import type { CcdSessionNode, CcdSessionPreview, CcdSessionsSnapshot } from '../shared/types';
import { openExternal, post } from './api';
import { Markdown } from './components';
import { localizeSessionRelation, useLang, type Lang } from './i18n';

interface LayoutBox {
  node: CcdSessionNode;
  w: number;
  h: number;
  x: number;
  y: number;
  subH: number;
}

interface EdgePath {
  childId: string;
  d: string;
  label?: string;
  mx: number;
  my: number;
  labelW: number;
}

const GAP_X = 62;
const GAP_Y = 12;

function formatTime(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

interface TreeRowProps {
  root: CcdSessionNode;
  lang: Lang;
  collapsed: Set<string>;
  activeIds: Set<string> | null;
  locatedId: string | null;
  onToggle: (id: string) => void;
  onSelect: (id: string) => void;
  onArchive: (node: CcdSessionNode) => void;
  onHover: (id: string | null, el?: HTMLElement | null) => void;
}

function SessionTreeRow({
  root,
  lang,
  collapsed,
  activeIds,
  locatedId,
  onToggle,
  onSelect,
  onArchive,
  onHover,
}: TreeRowProps) {
  const isEn = lang === 'en';
  const nodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }>>(() => new Map());
  const [edges, setEdges] = useState<EdgePath[]>([]);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 260, h: 100 });

  const visibleNodes = useMemo(() => {
    const list: CcdSessionNode[] = [];
    const walk = (n: CcdSessionNode) => {
      list.push(n);
      if (!collapsed.has(n.id) && n.children?.length) {
        n.children.forEach(walk);
      }
    };
    walk(root);
    return list;
  }, [root, collapsed]);

  const layoutKey = useMemo(
    () => visibleNodes.map(n => `${n.id}:${n.title}:${n.currentGoal}:${n.state}:${n.previews?.length ?? 0}`).join('|'),
    [visibleNodes],
  );

  useLayoutEffect(() => {
    const meta = new Map<string, LayoutBox>();
    const parentOf = new Map<string, CcdSessionNode>();

    const collect = (n: CcdSessionNode, parent: CcdSessionNode | null) => {
      const el = nodeRefs.current.get(n.id);
      const w = el ? el.offsetWidth : 248;
      const h = el ? el.offsetHeight : 96;
      meta.set(n.id, { node: n, w, h, x: 0, y: 0, subH: h });
      if (parent) parentOf.set(n.id, parent);
      if (!collapsed.has(n.id) && n.children?.length) {
        n.children.forEach(c => collect(c, n));
      }
    };
    collect(root, null);

    const computeSubH = (n: CcdSessionNode): number => {
      const m = meta.get(n.id)!;
      if (collapsed.has(n.id) || !n.children?.length) {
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

    const place = (n: CcdSessionNode, x: number, centerY: number) => {
      const m = meta.get(n.id)!;
      m.x = x;
      m.y = centerY - m.h / 2;
      if (collapsed.has(n.id) || !n.children?.length) return;

      let totalH = 0;
      n.children.forEach((c, i) => {
        totalH += meta.get(c.id)!.subH;
        if (i > 0) totalH += GAP_Y;
      });

      let curTop = centerY - totalH / 2;
      const nextX = m.x + m.w + GAP_X;
      n.children.forEach(c => {
        const cm = meta.get(c.id)!;
        place(c, nextX, curTop + cm.subH / 2);
        curTop += cm.subH + GAP_Y;
      });
    };

    const rootBox = meta.get(root.id)!;
    place(root, 0, rootBox.subH / 2);

    const nextPos = new Map<string, { x: number; y: number }>();
    let maxX = 0;
    let maxY = 0;
    for (const [id, m] of meta.entries()) {
      nextPos.set(id, { x: m.x, y: m.y });
      maxX = Math.max(maxX, m.x + m.w + 16);
      maxY = Math.max(maxY, m.y + m.h);
    }

    const nextEdges: EdgePath[] = [];
    for (const [id, m] of meta.entries()) {
      const p = parentOf.get(id);
      if (!p) continue;
      const pm = meta.get(p.id);
      if (!pm) continue;

      const x1 = pm.x + pm.w + 11;
      const y1 = pm.y + pm.h / 2;
      const x2 = m.x;
      const y2 = m.y + m.h / 2;
      const dx = x2 - x1;
      const c1x = x1 + dx * 0.48;
      const c2x = x2 - dx * 0.48;
      const label = m.node.edgeLabel;
      nextEdges.push({
        childId: id,
        d: `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`,
        label,
        mx: (x1 + x2) / 2,
        my: (y1 + y2) / 2,
        labelW: label ? Math.max(30, label.length * 12 + 12) : 0,
      });
    }

    setPositions(nextPos);
    setEdges(nextEdges);
    setStageSize({ w: Math.max(260, maxX), h: Math.max(60, maxY) });
  }, [root, collapsed, layoutKey]);

  return (
    <section className="st-tree-row">
      <div className="st-tree-stage" style={{ width: stageSize.w, height: stageSize.h }}>
        <svg className="st-edges" width={stageSize.w} height={stageSize.h} aria-hidden="true">
          {edges.map(edge => {
            const isActive = activeIds ? activeIds.has(edge.childId) : false;
            const isDimmed = activeIds ? !isActive : false;
            return (
              <g key={edge.childId}>
                <path
                  d={edge.d}
                  className={`st-edge ${isActive ? 'active' : ''} ${isDimmed ? 'dimmed' : ''}`}
                />
                {edge.label && (
                  <>
                    <rect
                      x={edge.mx - edge.labelW / 2}
                      y={edge.my - 9}
                      width={edge.labelW}
                      height={18}
                      rx={9}
                      className={`st-edge-bg ${isDimmed ? 'dimmed' : ''}`}
                    />
                    <text
                      x={edge.mx}
                      y={edge.my}
                      className={`st-edge-label ${isActive ? 'active' : ''} ${isDimmed ? 'dimmed' : ''}`}
                    >
                      {edge.label}
                    </text>
                  </>
                )}
              </g>
            );
          })}
        </svg>

        {visibleNodes.map(node => {
          const pos = positions.get(node.id) || { x: 0, y: 0 };
          const isRelated = activeIds ? activeIds.has(node.id) : true;
          const isDimmed = Boolean(activeIds) && !isRelated;
          const hasChildren = Boolean(node.children?.length);
          const isCollapsed = collapsed.has(node.id);

          return (
            <div
              key={node.id}
              data-session-id={node.id}
              ref={el => {
                if (el) nodeRefs.current.set(node.id, el);
                else nodeRefs.current.delete(node.id);
              }}
              className={`st-node ${isDimmed ? 'dimmed' : ''} ${locatedId === node.id ? 'is-located' : ''}`}
              style={{ left: pos.x, top: pos.y }}
              tabIndex={0}
              role="button"
              onClick={e => {
                e.stopPropagation();
                onSelect(node.id);
              }}
              onMouseEnter={e => onHover(node.id, e.currentTarget)}
              onMouseLeave={() => onHover(null)}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelect(node.id);
                }
              }}
            >
              <div className="st-node-top">
                <span className="st-state">
                  <i className={`st-dot ${node.state === 'working' ? 'working' : 'idle'}`} />
                  {node.state === 'working' ? (isEn ? 'Running' : '运行中') : (isEn ? 'Idle' : '空闲')}
                </span>
                <span className="st-node-top-right">
                  <span className="st-time">{formatTime(node.updatedAt)}</span>
                  <button
                    type="button"
                    className="st-node-archive"
                    title={isEn ? 'Archive session' : '归档会话'}
                    aria-label={isEn ? `Archive ${node.title}` : `归档 ${node.title}`}
                    onClick={e => {
                      e.stopPropagation();
                      onArchive(node);
                    }}
                  >
                    <Archive size={12} />
                  </button>
                </span>
              </div>
              <div className="st-node-title">{node.title}</div>
              <div className="st-node-goal">{node.currentGoal}</div>
              {(node.previews?.length ?? 0) > 0 && (
                <div className="st-node-previews-badge">
                  <Globe size={11.5} />
                  <span>
                    {isEn
                      ? `${node.previews!.length} ${node.previews!.length === 1 ? 'preview' : 'previews'}`
                      : `${node.previews!.length} 个预览网页`}
                  </span>
                </div>
              )}

              {hasChildren && (
                <button
                  type="button"
                  className={`st-toggle ${isCollapsed ? 'collapsed' : ''}`}
                  aria-label={isCollapsed ? '展开子节点' : '收起子节点'}
                  onClick={e => {
                    e.stopPropagation();
                    onToggle(node.id);
                  }}
                >
                  {isCollapsed ? `+${node.children.length}` : '−'}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export interface SessionReturnTask {
  id: string;
  title: string;
}

interface SessionsForestProps {
  snapshot: CcdSessionsSnapshot | null;
  loaded: boolean;
  refresh: () => Promise<void>;
  focusSessionId?: string | null;
  returnTask?: SessionReturnTask | null;
  onReturnTask?: () => void;
  onClearReturnTask?: () => void;
  onConsumedFocus?: () => void;
}

export function SessionsForest({
  snapshot,
  loaded,
  refresh,
  focusSessionId,
  returnTask,
  onReturnTask,
  onClearReturnTask,
  onConsumedFocus,
}: SessionsForestProps) {
  const [lang] = useLang();
  const isEn = lang === 'en';
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [locatedId, setLocatedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [popover, setPopover] = useState<{
    nodeId: string;
    left: number;
    top: number;
    above: boolean;
  } | null>(null);
  const [deletingPreviewId, setDeletingPreviewId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [actionError, setActionError] = useState('');
  const [undoArchived, setUndoArchived] = useState<{ id: string; title: string } | null>(null);
  const undoTimerRef = useRef<number | undefined>(undefined);
  const popoverHideRef = useRef<number | undefined>(undefined);
  const locateTimerRef = useRef<number | undefined>(undefined);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const trees = snapshot?.trees ?? [];

  const { nodeIndex, parentIndex } = useMemo(() => {
    const nMap = new Map<string, CcdSessionNode>();
    const pMap = new Map<string, CcdSessionNode>();
    const walk = (n: CcdSessionNode, p: CcdSessionNode | null) => {
      nMap.set(n.id, n);
      if (p) pMap.set(n.id, p);
      (n.children || []).forEach(c => walk(c, n));
    };
    trees.forEach(r => walk(r, null));
    return { nodeIndex: nMap, parentIndex: pMap };
  }, [trees]);

  useEffect(() => {
    if (selectedId && !nodeIndex.has(selectedId)) {
      setSelectedId(null);
    }
  }, [selectedId, nodeIndex]);

  useEffect(() => {
    setActionError('');
    setReplyText('');
  }, [selectedId]);

  useEffect(() => {
    if (!focusSessionId || !nodeIndex.has(focusSessionId)) return;
    setPopover(null);
    setSelectedId(focusSessionId);
    onConsumedFocus?.();
  }, [focusSessionId, nodeIndex, onConsumedFocus]);

  const backToGraph = useCallback(() => {
    const targetId = selectedId;
    setSelectedId(null);
    onClearReturnTask?.();
    if (!targetId || !nodeIndex.has(targetId)) return;

    // 展开所有祖先节点，确保主/子会话在关系图中可见。
    const ancestors: string[] = [];
    let cur = parentIndex.get(targetId);
    while (cur) {
      ancestors.push(cur.id);
      cur = parentIndex.get(cur.id);
    }
    if (ancestors.length > 0) {
      setCollapsed(prev => {
        const next = new Set(prev);
        ancestors.forEach(aid => next.delete(aid));
        return next;
      });
    }

    setLocatedId(targetId);
    if (locateTimerRef.current !== undefined) window.clearTimeout(locateTimerRef.current);
    locateTimerRef.current = window.setTimeout(() => setLocatedId(null), 2000);

    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const el = document.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(targetId)}"]`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
      });
    });
  }, [selectedId, nodeIndex, parentIndex, onClearReturnTask]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selectedId) {
        const active = document.activeElement as HTMLElement | null;
        if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
          active.blur();
          return;
        }
        backToGraph();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedId, backToGraph]);

  useEffect(() => () => {
    if (undoTimerRef.current !== undefined) window.clearTimeout(undoTimerRef.current);
    if (popoverHideRef.current !== undefined) window.clearTimeout(popoverHideRef.current);
    if (locateTimerRef.current !== undefined) window.clearTimeout(locateTimerRef.current);
  }, []);

  const cancelPopoverHide = useCallback(() => {
    if (popoverHideRef.current !== undefined) {
      window.clearTimeout(popoverHideRef.current);
      popoverHideRef.current = undefined;
    }
  }, []);

  const schedulePopoverHide = useCallback(() => {
    cancelPopoverHide();
    popoverHideRef.current = window.setTimeout(() => {
      setPopover(null);
      setHoveredId(null);
    }, 180);
  }, [cancelPopoverHide]);

  const handleNodeHover = useCallback(
    (id: string | null, el?: HTMLElement | null) => {
      if (!id) {
        schedulePopoverHide();
        return;
      }
      cancelPopoverHide();
      setHoveredId(id);
      const node = nodeIndex.get(id);
      if (node && node.previews && node.previews.length > 0 && el) {
        const rect = el.getBoundingClientRect();
        const estHeight = Math.min(240, node.previews.length * 52 + 16);
        const spaceBelow = window.innerHeight - rect.bottom;
        const above = spaceBelow < estHeight + 16 && rect.top > estHeight + 16;
        const popW = 340;
        const left = Math.max(12, Math.min(rect.left, window.innerWidth - popW - 12));
        const top = above ? rect.top - 6 : rect.bottom + 6;
        setPopover({ nodeId: id, left, top, above });
      } else {
        setPopover(null);
      }
    },
    [nodeIndex, cancelPopoverHide, schedulePopoverHide],
  );

  const deletePreview = useCallback(
    async (preview: CcdSessionPreview) => {
      if (!preview.id || deletingPreviewId) return;
      setDeletingPreviewId(preview.id);
      setActionError('');
      try {
        await post('/preview-hub/delete', { id: preview.id });
        await refresh();
      } catch (err) {
        setActionError((err as Error).message || '删除网页失败');
      } finally {
        setDeletingPreviewId(null);
      }
    },
    [deletingPreviewId, refresh],
  );

  const activeIds = useMemo(() => {
    if (!hoveredId || !nodeIndex.has(hoveredId)) return null;
    const set = new Set<string>();
    let cur: string | undefined = hoveredId;
    while (cur) {
      set.add(cur);
      cur = parentIndex.get(cur)?.id;
    }
    const addDesc = (n: CcdSessionNode) => {
      set.add(n.id);
      (n.children || []).forEach(addDesc);
    };
    const target = nodeIndex.get(hoveredId);
    if (target) addDesc(target);
    return set;
  }, [hoveredId, nodeIndex, parentIndex]);

  const toggleNode = useCallback((id: string) => {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const archiveNode = useCallback(
    async (node: CcdSessionNode) => {
      setArchiving(true);
      setActionError('');
      try {
        await post(`/ccd-sessions/${encodeURIComponent(node.id)}/archive`, { archived: true });
        if (selectedId === node.id) setSelectedId(null);
        await refresh();
        setUndoArchived({ id: node.id, title: node.title });
        if (undoTimerRef.current !== undefined) window.clearTimeout(undoTimerRef.current);
        undoTimerRef.current = window.setTimeout(() => setUndoArchived(null), 6000);
      } catch (err) {
        setActionError((err as Error).message || '归档失败');
      } finally {
        setArchiving(false);
      }
    },
    [selectedId, refresh],
  );

  const restoreArchived = useCallback(async () => {
    if (!undoArchived) return;
    const target = undoArchived;
    setUndoArchived(null);
    if (undoTimerRef.current !== undefined) window.clearTimeout(undoTimerRef.current);
    try {
      await post(`/ccd-sessions/${encodeURIComponent(target.id)}/archive`, { archived: false });
      await refresh();
    } catch {
      // ignore
    }
  }, [undoArchived, refresh]);

  const selectedNode = selectedId ? nodeIndex.get(selectedId) || null : null;

  const sendContinue = useCallback(async () => {
    if (!selectedNode) return;
    const msg = replyText.trim();
    if (!msg || sending || selectedNode.state === 'working') return;
    setSending(true);
    setActionError('');
    try {
      await post(`/ccd-sessions/${encodeURIComponent(selectedNode.id)}/chat`, { message: msg });
      setReplyText('');
      await refresh();
    } catch (err) {
      setActionError((err as Error).message || '发送失败');
    } finally {
      setSending(false);
    }
  }, [selectedNode, replyText, sending, refresh]);

  // 大画幅全屏阅览与继续执行视图（替代窄抽屉）
  if (selectedNode) {
    const isWorking = selectedNode.state === 'working';
    return (
      <div className="st-reader-shell">
        <div className="st-reader-topbar">
          <div className="st-reader-bar-left">
            {returnTask && onReturnTask && (
              <>
                <button
                  type="button"
                  className="st-back-btn st-return-task-btn"
                  title={isEn ? `Back to task: ${returnTask.title}` : `返回任务：${returnTask.title}`}
                  onClick={onReturnTask}
                >
                  <ArrowLeft size={15} />
                  <span>{isEn ? 'Back to task' : '返回任务'}</span>
                </button>
                <span className="st-bar-sep" aria-hidden="true" />
              </>
            )}
            <button
              type="button"
              className="st-back-btn"
              onClick={backToGraph}
            >
              <ArrowLeft size={15} />
              <span>{isEn ? 'Back to graph' : '返回关系图'}</span>
            </button>
            <span className="st-bar-sep" aria-hidden="true" />
            <span className="st-state">
              <i className={`st-dot ${isWorking ? 'working' : 'idle'}`} />
              {isWorking ? (isEn ? 'Running' : '运行中') : (isEn ? 'Idle' : '空闲')}
            </span>
            <span className="st-bar-muted">{localizeSessionRelation(selectedNode.relation, lang)}</span>
          </div>
          <div className="st-reader-bar-right">
            <a
              className="st-bar-link"
              href={selectedNode.link}
              onClick={e => {
                e.preventDefault();
                void openExternal(selectedNode.link).catch(() => {
                  window.location.href = selectedNode.link;
                });
              }}
            >
              <span>{isEn ? 'Open in Claude' : '在 Claude 打开'}</span>
              <ArrowUpRight size={14} />
            </a>
            <button
              type="button"
              className="st-archive-btn"
              disabled={archiving}
              onClick={() => void archiveNode(selectedNode)}
            >
              <Archive size={14} />
              <span>{archiving ? (isEn ? 'Archiving…' : '归档中…') : (isEn ? 'Archive' : '归档')}</span>
            </button>
          </div>
        </div>

        <div className="st-reader-scroll">
          <article className="st-reader-content">
            <header className="st-reader-header">
              <h2 className="st-reader-title">{selectedNode.title}</h2>
              <div className="st-reader-meta">
                {selectedNode.repo && <span>{selectedNode.repo}</span>}
                <span>{formatTime(selectedNode.updatedAt)}</span>
              </div>
            </header>

            {(actionError || selectedNode.lastError) && (
              <div className="st-reader-error" role="alert">
                {actionError || selectedNode.lastError}
              </div>
            )}

            {(selectedNode.previews?.length ?? 0) > 0 && (
              <section className="st-reader-previews" aria-label="附着网页">
                {selectedNode.previews!.map(pv => (
                  <div key={pv.id} className="st-preview-row">
                    <span className="st-preview-dot" aria-hidden="true" />
                    <a
                      className="st-preview-main"
                      href={pv.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={e => {
                        e.preventDefault();
                        void openExternal(pv.url).catch(() => window.open(pv.url, '_blank', 'noopener'));
                      }}
                    >
                      <span className="st-preview-title">{pv.title}</span>
                      <span className="st-preview-url">{pv.url}</span>
                    </a>
                    <button
                      type="button"
                      className="st-preview-del"
                      disabled={deletingPreviewId === pv.id}
                      onClick={() => void deletePreview(pv)}
                    >
                      删除
                    </button>
                  </div>
                ))}
              </section>
            )}

            <div className="st-goals-grid">
              <section className="st-goal-card">
                <div className="st-section-label">{isEn ? 'Overall Goal' : '总目标'}</div>
                <div className="st-section-text">{selectedNode.overallGoal}</div>
              </section>
              <section className="st-goal-card">
                <div className="st-section-label">{isEn ? 'Current Goal' : '当前目标'}</div>
                <div className="st-section-text">{selectedNode.currentGoal}</div>
              </section>
            </div>

            <section className="st-reply-card">
              <div className="st-reply-head">
                <span className="st-section-label">{isEn ? 'Latest Reply' : '最后的回复'}</span>
                {isWorking && (
                  <span className="st-working-hint">
                    <LoaderCircle size={13} className="spin" />
                    {isEn ? 'Running in background, updates automatically' : '后台执行中，完成后自动更新'}
                  </span>
                )}
              </div>
              <div className="st-reply-body">
                {selectedNode.lastReply ? (
                  <Markdown text={selectedNode.lastReply} />
                ) : (
                  <p className="st-empty-reply">{isEn ? 'No reply yet' : '暂无回复'}</p>
                )}
              </div>
            </section>
          </article>
        </div>

        <div className="st-composer-dock">
          <div className="st-composer-inner">
            <textarea
              ref={inputRef}
              className="st-composer-input"
              rows={3}
              placeholder={
                isWorking
                  ? (isEn ? 'Session is running in background…' : '该会话正在后台运行，等待本轮结束后可继续发送…')
                  : (isEn ? 'Send a follow-up prompt (⌘ + Enter to resume in background)' : '继续给该会话发指令（⌘ + Enter 发送，后台自动续跑）')
              }
              value={replyText}
              disabled={sending || isWorking}
              onChange={e => setReplyText(e.target.value)}
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void sendContinue();
                }
              }}
            />
            <div className="st-composer-actions">
              <span className="st-composer-hint">{isEn ? '⌘ + Enter to send' : '⌘ + Enter 发送'}</span>
              <button
                type="button"
                className="st-send-btn"
                disabled={sending || isWorking || !replyText.trim()}
                onClick={() => void sendContinue()}
              >
                {sending ? <LoaderCircle size={14} className="spin" /> : <Send size={14} />}
                <span>{sending ? (isEn ? 'Sending…' : '派发中…') : (isEn ? 'Send & continue' : '发送并继续')}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const popoverNode = popover ? nodeIndex.get(popover.nodeId) || null : null;
  const popoverPreviews = popoverNode?.previews ?? [];

  return (
    <div
      className="st-viewport"
      onScroll={() => setPopover(null)}
    >
      <main className="st-forest" aria-label="未归档会话关系列表">
        {actionError && (
          <div className="st-reader-error" role="alert">
            {actionError}
          </div>
        )}
        {!loaded ? null : trees.length === 0 ? (
          <div className="st-empty">{isEn ? 'No active sessions' : '暂无未归档会话'}</div>
        ) : (
          trees.map(root => (
            <SessionTreeRow
              key={root.id}
              root={root}
              lang={lang}
              collapsed={collapsed}
              activeIds={activeIds}
              locatedId={locatedId}
              onToggle={toggleNode}
              onSelect={id => {
                setPopover(null);
                setSelectedId(id);
              }}
              onArchive={node => void archiveNode(node)}
              onHover={handleNodeHover}
            />
          ))
        )}
      </main>

      {popover && popoverPreviews.length > 0 && (
        <div
          className={`st-preview-popover ${popover.above ? 'is-above' : ''}`}
          style={{ left: popover.left, top: popover.top }}
          onMouseEnter={cancelPopoverHide}
          onMouseLeave={schedulePopoverHide}
          onClick={e => e.stopPropagation()}
        >
          {popoverPreviews.map(pv => (
            <div key={pv.id} className="st-preview-row">
              <span className="st-preview-dot" aria-hidden="true" />
              <a
                className="st-preview-main"
                href={pv.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={e => {
                  e.preventDefault();
                  void openExternal(pv.url).catch(() => window.open(pv.url, '_blank', 'noopener'));
                }}
              >
                <span className="st-preview-title" title={pv.title}>{pv.title}</span>
                <span className="st-preview-url" title={pv.url}>{pv.url}</span>
              </a>
              <button
                type="button"
                className="st-preview-del"
                disabled={deletingPreviewId === pv.id}
                onClick={e => {
                  e.stopPropagation();
                  void deletePreview(pv);
                }}
              >
                删除
              </button>
            </div>
          ))}
        </div>
      )}

      {undoArchived && (
        <div className="st-undo-toast" role="status">
          <span>已归档「{undoArchived.title.slice(0, 26)}」</span>
          <button type="button" onClick={() => void restoreArchived()}>
            撤销
          </button>
        </div>
      )}
    </div>
  );
}
