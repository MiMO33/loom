import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { CcdSessionNode, CcdSessionsSnapshot } from '../shared/types';
import { openExternal } from './api';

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
  collapsed: Set<string>;
  selectedId: string | null;
  hoveredId: string | null;
  activeIds: Set<string> | null;
  onToggle: (id: string) => void;
  onSelect: (id: string) => void;
  onHover: (id: string | null) => void;
}

function SessionTreeRow({
  root,
  collapsed,
  selectedId,
  activeIds,
  onToggle,
  onSelect,
  onHover,
}: TreeRowProps) {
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
    () => visibleNodes.map(n => `${n.id}:${n.title}:${n.currentGoal}:${n.state}`).join('|'),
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
          const isSelected = selectedId === node.id;
          const isRelated = activeIds ? activeIds.has(node.id) : true;
          const isDimmed = Boolean(activeIds) && !isRelated;
          const hasChildren = Boolean(node.children?.length);
          const isCollapsed = collapsed.has(node.id);

          return (
            <div
              key={node.id}
              ref={el => {
                if (el) nodeRefs.current.set(node.id, el);
                else nodeRefs.current.delete(node.id);
              }}
              className={`st-node ${isSelected ? 'selected' : ''} ${isDimmed ? 'dimmed' : ''}`}
              style={{ left: pos.x, top: pos.y }}
              tabIndex={0}
              role="button"
              onClick={e => {
                e.stopPropagation();
                onSelect(node.id);
              }}
              onMouseEnter={() => onHover(node.id)}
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
                  {node.state === 'working' ? '运行中' : '空闲'}
                </span>
                <span className="st-time">{formatTime(node.updatedAt)}</span>
              </div>
              <div className="st-node-title">{node.title}</div>
              <div className="st-node-goal">{node.currentGoal}</div>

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

interface SessionsForestProps {
  snapshot: CcdSessionsSnapshot | null;
  loaded: boolean;
}

export function SessionsForest({ snapshot, loaded }: SessionsForestProps) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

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

  // If the selected session gets archived, close the drawer cleanly.
  useEffect(() => {
    if (selectedId && !nodeIndex.has(selectedId)) {
      setSelectedId(null);
    }
  }, [selectedId, nodeIndex]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedId(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const activeIds = useMemo(() => {
    const focusId = hoveredId || selectedId;
    if (!focusId || !nodeIndex.has(focusId)) return null;
    const set = new Set<string>();

    let cur: string | undefined = focusId;
    while (cur) {
      set.add(cur);
      cur = parentIndex.get(cur)?.id;
    }

    const addDesc = (n: CcdSessionNode) => {
      set.add(n.id);
      (n.children || []).forEach(addDesc);
    };
    const target = nodeIndex.get(focusId);
    if (target) addDesc(target);
    return set;
  }, [hoveredId, selectedId, nodeIndex, parentIndex]);

  const toggleNode = useCallback((id: string) => {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const selectedNode = selectedId ? nodeIndex.get(selectedId) || null : null;

  return (
    <div
      className="st-viewport"
      onClick={e => {
        const el = e.target as HTMLElement;
        if (!el.closest('.st-node') && !el.closest('.st-drawer')) {
          setSelectedId(null);
        }
      }}
    >
      <main className="st-forest" aria-label="未归档会话关系列表">
        {!loaded ? null : trees.length === 0 ? (
          <div className="st-empty">暂无未归档会话</div>
        ) : (
          trees.map(root => (
            <SessionTreeRow
              key={root.id}
              root={root}
              collapsed={collapsed}
              selectedId={selectedId}
              hoveredId={hoveredId}
              activeIds={activeIds}
              onToggle={toggleNode}
              onSelect={setSelectedId}
              onHover={setHoveredId}
            />
          ))
        )}
      </main>

      <aside className={`st-drawer ${selectedNode ? 'open' : ''}`} aria-label="会话详情">
        {selectedNode && (
          <>
            <div className="st-drawer-head">
              <div className="st-drawer-head-main">
                <div className="st-drawer-meta">
                  <span className="st-state">
                    <i className={`st-dot ${selectedNode.state === 'working' ? 'working' : 'idle'}`} />
                    {selectedNode.state === 'working' ? '运行中' : '空闲'}
                  </span>
                  <span>{selectedNode.relation}</span>
                </div>
                <h2 className="st-drawer-title">{selectedNode.title}</h2>
              </div>
              <button
                type="button"
                className="st-drawer-close"
                aria-label="关闭"
                onClick={() => setSelectedId(null)}
              >
                <X size={14} />
              </button>
            </div>

            <div className="st-drawer-body">
              <section className="st-section">
                <div className="st-section-label">总目标</div>
                <div className="st-section-text">{selectedNode.overallGoal}</div>
              </section>
              <section className="st-section">
                <div className="st-section-label">当前目标</div>
                <div className="st-section-text">{selectedNode.currentGoal}</div>
              </section>
              <section className="st-section">
                <div className="st-section-label">最后的回复</div>
                <div className="st-section-reply">{selectedNode.lastReply || '暂无回复'}</div>
              </section>
            </div>

            <div className="st-drawer-foot">
              <span className="st-foot-meta">
                {selectedNode.repo ? `${selectedNode.repo} · ` : ''}
                {formatTime(selectedNode.updatedAt)}
              </span>
              <a
                className="st-open-link"
                href={selectedNode.link}
                onClick={e => {
                  e.preventDefault();
                  void openExternal(selectedNode.link).catch(() => {
                    window.location.href = selectedNode.link;
                  });
                }}
              >
                打开会话 ↗
              </a>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}
