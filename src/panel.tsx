import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, ExternalLink, Folder, LoaderCircle, Play, Plus, RefreshCw, Settings } from 'lucide-react';
import type { Board, Task, TaskStatus } from '../shared/types';
import { toolLabels } from '../shared/types';
import { api, applyThemeAndZoom, fitPanel, openMainFromPanel, post, shortPath } from './api';
import { ToolMark } from './components';
import { getMailBadge, latestAssistantMessage } from './mail';

type PanelTab = 'inbox' | 'board' | 'preview';

const PREVIEW_HUB_ORIGIN = 'http://127.0.0.1:9000';
const PANEL_PREVIEW_FALLBACK_HEIGHT = 280;

const STATUS_GROUPS: { status: TaskStatus; label: string }[] = [
  { status: 'doing', label: '执行中' },
  { status: 'waiting', label: '待确认' },
  { status: 'todo', label: '待运行' },
  { status: 'done', label: '已完成' },
];

function cleanSnippet(text?: string): string {
  if (!text) return '';
  return text
    .replace(/!\[.*?\]\(.*?\)/g, '[图片]')
    .replace(/[#*`>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function initialPanelTab(): PanelTab {
  const param = new URLSearchParams(window.location.search).get('tab');
  if (param === 'inbox' || param === 'board' || param === 'preview') {
    return param;
  }
  try {
    const saved = localStorage.getItem('loom.panelTab');
    if (saved === 'inbox' || saved === 'board' || saved === 'preview') {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return 'inbox';
}

export function TrayPanel() {
  const [board, setBoard] = useState<Board>({ tasks: [], revision: -1 });
  const [loaded, setLoaded] = useState(false);
  const [tab, setTab] = useState<PanelTab>(initialPanelTab);
  const [spinning, setSpinning] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<string>();
  const [previewKey, setPreviewKey] = useState(0);
  const [previewContentHeight, setPreviewContentHeight] = useState<number>();
  const [toast, setToast] = useState('');

  const topRef = useRef<HTMLElement>(null);
  const tabsRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.body.classList.add('is-panel');
    return () => {
      document.body.classList.remove('is-panel');
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const data = await api<Board>('/board');
      setBoard(prev => (prev.revision === data.revision ? prev : data));
      if (data.settings) {
        applyThemeAndZoom(data.settings.theme, data.settings.textSize);
      }
      setLoaded(true);
    } catch {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const poll = setInterval(() => void refresh(), 2500);
    const onShown = () => {
      void refresh();
      setPreviewKey(k => k + 1);
    };
    const onDevReload = () => void refresh();
    window.addEventListener('loom:panel-shown', onShown);
    window.addEventListener('loom:dev-reload', onDevReload);
    return () => {
      clearInterval(poll);
      window.removeEventListener('loom:panel-shown', onShown);
      window.removeEventListener('loom:dev-reload', onDevReload);
    };
  }, [refresh]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 3000);
    return () => clearTimeout(t);
  }, [toast]);

  const selectTab = useCallback((next: PanelTab) => {
    setTab(next);
    try {
      localStorage.setItem('loom.panelTab', next);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === ',') {
        event.preventDefault();
        void openMainFromPanel({ view: 'settings' });
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey) {
        if (event.key === '1') selectTab('inbox');
        else if (event.key === '2') selectTab('board');
        else if (event.key === '3') selectTab('preview');
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectTab]);

  const activeProjectDir = board.lastProjectDir || board.projectDirs?.[0] || '';

  const inboxTasks = useMemo(() => {
    const waiting = board.tasks.filter(t => t.status === 'waiting');
    const doing = board.tasks.filter(t => t.status === 'doing');
    return [...waiting, ...doing];
  }, [board.tasks]);

  const waitingCount = useMemo(
    () => board.tasks.filter(t => t.status === 'waiting').length,
    [board.tasks],
  );

  const visibleBoardTasks = useMemo(
    () => board.tasks.filter(t => !(t.status === 'done' && t.archived)),
    [board.tasks],
  );

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.origin !== PREVIEW_HUB_ORIGIN) return;
      const data = event.data as { type?: string; height?: number } | null;
      if (data?.type === 'preview-hub:height' && typeof data.height === 'number' && data.height > 0) {
        setPreviewContentHeight(data.height);
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const reportHeight = useCallback(() => {
    const topH = topRef.current?.offsetHeight ?? 44;
    const tabsH = (tabsRef.current?.offsetHeight ?? 30) + 10;
    if (tab === 'preview') {
      const bodyH = previewContentHeight ?? PANEL_PREVIEW_FALLBACK_HEIGHT;
      const total = Math.max(180, Math.min(540, topH + tabsH + bodyH + 14));
      void fitPanel(total).catch(() => undefined);
      return;
    }
    const bodyH = contentRef.current?.offsetHeight ?? 140;
    const total = Math.max(180, Math.min(540, topH + tabsH + bodyH + 16));
    void fitPanel(total).catch(() => undefined);
  }, [tab, previewContentHeight]);

  useLayoutEffect(() => {
    reportHeight();
    if (tab === 'preview' || !contentRef.current) return;
    const ro = new ResizeObserver(() => reportHeight());
    ro.observe(contentRef.current);
    return () => ro.disconnect();
  }, [reportHeight, tab, inboxTasks.length, visibleBoardTasks.length, loaded, previewContentHeight]);

  async function handleRefresh() {
    setSpinning(true);
    try {
      if (tab === 'preview') {
        setPreviewKey(k => k + 1);
      } else {
        await refresh();
      }
    } finally {
      setTimeout(() => setSpinning(false), 320);
    }
  }

  async function runTask(task: Task) {
    setBusyTaskId(task.id);
    try {
      await post(`/tasks/${task.id}/run`, { projectDir: task.projectDir || activeProjectDir });
      await refresh();
    } catch (error) {
      setToast((error as Error).message);
    } finally {
      setBusyTaskId(undefined);
    }
  }

  return (
    <div className="panel-shell">
      <header className="panel-top" ref={topRef}>
        <div className="panel-brand">
          <img className="panel-brand-logo" src="/logo.png" alt="" aria-hidden="true" draggable={false} />
          <span>Loom</span>
        </div>
        <div className="panel-actions">
          <button
            type="button"
            className={`panel-icon-btn ${spinning ? 'is-spinning' : ''}`}
            title={tab === 'preview' ? '刷新 Preview Hub' : '刷新任务'}
            aria-label={tab === 'preview' ? '刷新 Preview Hub' : '刷新任务'}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={13.5} />
          </button>
          <button
            type="button"
            className="panel-icon-btn"
            title="在浏览器中打开 Loom"
            aria-label="在浏览器中打开 Loom"
            onClick={() => void openMainFromPanel({ view: tab === 'board' ? 'board' : 'inbox' })}
          >
            <ExternalLink size={13.5} />
          </button>
          <button
            type="button"
            className="panel-icon-btn"
            title="设置 (⌘,)"
            aria-label="设置"
            onClick={() => void openMainFromPanel({ view: 'settings' })}
          >
            <Settings size={13.5} />
          </button>
        </div>
      </header>

      <nav className="ptabs" ref={tabsRef} role="tablist" aria-label="状态栏分栏">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'inbox'}
          className={tab === 'inbox' ? 'on' : ''}
          onClick={() => selectTab('inbox')}
        >
          <span>收件箱</span>
          {waitingCount > 0 && <em>{waitingCount}</em>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'board'}
          className={tab === 'board' ? 'on' : ''}
          onClick={() => selectTab('board')}
        >
          <span>看板</span>
          {visibleBoardTasks.length > 0 && <em>{visibleBoardTasks.length}</em>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'preview'}
          className={tab === 'preview' ? 'on' : ''}
          onClick={() => selectTab('preview')}
        >
          <span>预览</span>
        </button>
      </nav>

      <main className={`panel-body ${tab === 'preview' ? 'is-preview' : ''}`}>
        {tab === 'inbox' && (
          <div className="panel-scroll">
            <div className="panel-measure" ref={contentRef}>
              {!loaded ? (
                <div className="panel-empty">
                  <LoaderCircle size={16} className="spin" />
                  <span>加载中…</span>
                </div>
              ) : inboxTasks.length === 0 ? (
                <div className="panel-card panel-empty-card">
                  <p>当前没有待确认或执行中的任务</p>
                  <button
                    type="button"
                    className="panel-link-btn"
                    onClick={() => void openMainFromPanel({ view: 'inbox' })}
                  >
                    打开收件箱
                    <ArrowUpRight size={12.5} />
                  </button>
                </div>
              ) : (
                <div className="panel-card panel-list">
                  {inboxTasks.map(task => {
                    const latest = latestAssistantMessage(task).message;
                    const badge = getMailBadge(task, latest?.mail);
                    const snippet = cleanSnippet(
                      latest?.mail?.subject || latest?.mail?.short_term_context || latest?.mail?.body_md || latest?.text || task.description,
                    );
                    const project = task.projectDir || activeProjectDir;
                    return (
                      <button
                        key={task.id}
                        type="button"
                        className="panel-row panel-inbox-row"
                        onClick={() => void openMainFromPanel({ taskId: task.id })}
                      >
                        <div className="panel-row-main">
                          <div className="panel-row-head">
                            <span className={`mail-pill ${badge.cls}`}>{badge.text}</span>
                            <strong className="panel-row-title">{task.title}</strong>
                          </div>
                          {snippet && <p className="panel-row-snippet">{snippet}</p>}
                          {project && (
                            <span className="panel-row-meta">
                              <Folder size={10.5} />
                              <span>{shortPath(project)}</span>
                            </span>
                          )}
                        </div>
                        <ArrowUpRight size={13} className="panel-row-arrow" />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === 'board' && (
          <div className="panel-scroll">
            <div className="panel-measure" ref={contentRef}>
              {!loaded ? (
                <div className="panel-empty">
                  <LoaderCircle size={16} className="spin" />
                  <span>加载中…</span>
                </div>
              ) : visibleBoardTasks.length === 0 ? (
                <div className="panel-card panel-empty-card">
                  <p>暂无任务</p>
                  <button
                    type="button"
                    className="panel-link-btn"
                    onClick={() => void openMainFromPanel({ view: 'new-task' })}
                  >
                    <Plus size={12.5} />
                    新建任务
                  </button>
                </div>
              ) : (
                <>
                  <div className="panel-groups">
                    {STATUS_GROUPS.map(group => {
                      const items = visibleBoardTasks.filter(t => t.status === group.status);
                      if (items.length === 0) return null;
                      return (
                        <section key={group.status} className="panel-group">
                          <div className="panel-group-head">
                            <i className={`panel-dot stage-${group.status}`} />
                            <span>{group.label}</span>
                            <em>{items.length}</em>
                          </div>
                          <div className="panel-card panel-list">
                            {items.map(task => {
                              const project = task.projectDir || activeProjectDir;
                              return (
                                <div
                                  key={task.id}
                                  className="panel-row panel-board-row"
                                  role="button"
                                  tabIndex={0}
                                  onClick={() => void openMainFromPanel({ taskId: task.id })}
                                  onKeyDown={e => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault();
                                      void openMainFromPanel({ taskId: task.id });
                                    }
                                  }}
                                >
                                  <div className="panel-row-main">
                                    <strong className="panel-row-title">{task.title}</strong>
                                    <div className="panel-row-sub">
                                      <ToolMark tool={task.tool} />
                                      <span>{toolLabels[task.tool]}</span>
                                      {project && (
                                        <>
                                          <span className="panel-sep">·</span>
                                          <span className="panel-row-project">{shortPath(project)}</span>
                                        </>
                                      )}
                                    </div>
                                  </div>
                                  {task.status === 'todo' ? (
                                    <button
                                      type="button"
                                      className="panel-run-btn"
                                      disabled={busyTaskId === task.id}
                                      onClick={e => {
                                        e.stopPropagation();
                                        void runTask(task);
                                      }}
                                    >
                                      {busyTaskId === task.id ? (
                                        <LoaderCircle size={11.5} className="spin" />
                                      ) : (
                                        <Play size={11} />
                                      )}
                                      <span>运行</span>
                                    </button>
                                  ) : (
                                    <ArrowUpRight size={13} className="panel-row-arrow" />
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </section>
                      );
                    })}
                  </div>
                  <div className="panel-foot-actions">
                    <button
                      type="button"
                      className="panel-foot-btn"
                      onClick={() => void openMainFromPanel({ view: 'new-task' })}
                    >
                      <Plus size={12.5} />
                      <span>新建任务</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        <div className="panel-preview-wrap" hidden={tab !== 'preview'}>
          <iframe
            key={previewKey}
            src={`${PREVIEW_HUB_ORIGIN}/?embed=1${board.settings?.theme && board.settings.theme !== 'system' ? `&theme=${board.settings.theme}` : ''}`}
            title="Preview Hub"
            className="panel-preview-frame"
          />
        </div>
      </main>

      {toast && (
        <div className="panel-toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}
