import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Check, ChevronDown, ExternalLink, Folder, LoaderCircle, Play, Plus, RefreshCw, RotateCw, Send, Settings as SettingsIcon, Square } from 'lucide-react';
import type { Board, Session, Settings, Task, TaskStatus } from '../shared/types';
import { toolLabels } from '../shared/types';
import { api, applyThemeAndZoom, fitPanel, hidePanel, openExternal, openMainFromPanel, post, shortPath } from './api';
import { ToolMark } from './components';
import { composeOptionReply, getMailBadge, latestAssistantMessage } from './mail';

type PanelTab = 'inbox' | 'board' | 'preview';
type PreviewStatus = 'idle' | 'loading' | 'ready' | 'offline';
type PanelTheme = NonNullable<Settings['theme']>;

const PREVIEW_HUB_ORIGIN = 'http://127.0.0.1:9000';
const PANEL_PREVIEW_FALLBACK_HEIGHT = 220;
const PREVIEW_HANDSHAKE_TIMEOUT_MS = 2500;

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

function activeRunningSession(task: Task): Session | undefined {
  return [...task.sessions].reverse().find(s => s.kind === 'work' && s.status !== 'ended');
}

export function TrayPanel() {
  const [board, setBoard] = useState<Board>({ tasks: [], revision: -1 });
  const [loaded, setLoaded] = useState(false);
  const [connected, setConnected] = useState(true);
  const [tab, setTab] = useState<PanelTab>(initialPanelTab);
  const [spinning, setSpinning] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<string>();
  const [expandedId, setExpandedId] = useState<string>();
  const [selectedOptionKey, setSelectedOptionKey] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [previewKey, setPreviewKey] = useState(0);
  const [previewMounted, setPreviewMounted] = useState(false);
  const [previewStatus, setPreviewStatus] = useState<PreviewStatus>('idle');
  const [previewContentHeight, setPreviewContentHeight] = useState<number>();
  const [toast, setToast] = useState('');

  const topRef = useRef<HTMLElement>(null);
  const tabsRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const previewFrameRef = useRef<HTMLIFrameElement>(null);
  const previewOfflineRef = useRef<HTMLDivElement>(null);
  const quickInputRef = useRef<HTMLTextAreaElement>(null);
  const previewInitialThemeRef = useRef<PanelTheme | undefined>(undefined);
  const previewStatusRef = useRef<PreviewStatus>('idle');
  const previewTimerRef = useRef<number | undefined>(undefined);
  const tabRef = useRef<PanelTab>(tab);
  const themeRef = useRef<PanelTheme>(board.settings?.theme || 'system');

  previewStatusRef.current = previewStatus;
  tabRef.current = tab;
  themeRef.current = board.settings?.theme || 'system';

  const sendPreviewMessage = useCallback((msg: Record<string, unknown>) => {
    previewFrameRef.current?.contentWindow?.postMessage(msg, PREVIEW_HUB_ORIGIN);
  }, []);

  const clearPreviewTimer = useCallback(() => {
    if (previewTimerRef.current !== undefined) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = undefined;
    }
  }, []);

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
      setConnected(true);
      setLoaded(true);
    } catch {
      setConnected(false);
      setLoaded(true);
    }
  }, []);

  const selectTab = useCallback((next: PanelTab) => {
    setTab(next);
    try {
      localStorage.setItem('loom.panelTab', next);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    let poll: number | undefined;

    const startPoll = () => {
      if (poll !== undefined) return;
      poll = window.setInterval(() => {
        if (!document.hidden) void refresh();
      }, 2500);
    };
    const stopPoll = () => {
      if (poll !== undefined) {
        window.clearInterval(poll);
        poll = undefined;
      }
    };

    void refresh();
    if (!document.hidden) startPoll();

    const onVisibility = () => {
      if (document.hidden) {
        stopPoll();
      } else {
        void refresh();
        startPoll();
      }
    };
    const onShown = () => {
      void refresh();
      startPoll();
      if (previewStatusRef.current === 'ready') {
        sendPreviewMessage({ type: 'preview-hub:refresh' });
      } else if (tabRef.current === 'preview' && previewStatusRef.current === 'offline') {
        setPreviewKey(k => k + 1);
      }
    };
    const onDevReload = () => void refresh();
    const onPanelTab = (event: Event) => {
      const next = (event as CustomEvent<{ tab?: string }>).detail?.tab;
      if (next === 'inbox' || next === 'board' || next === 'preview') {
        selectTab(next);
      }
    };
    const onSettingsChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ theme?: PanelTheme; textSize?: Settings['textSize'] }>).detail;
      if (!detail) return;
      applyThemeAndZoom(detail.theme, detail.textSize);
      if (detail.theme) {
        themeRef.current = detail.theme;
        setBoard(prev =>
          prev.settings
            ? { ...prev, settings: { ...prev.settings, theme: detail.theme, textSize: detail.textSize ?? prev.settings.textSize } }
            : prev,
        );
        sendPreviewMessage({ type: 'preview-hub:theme', theme: detail.theme });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('loom:panel-shown', onShown);
    window.addEventListener('loom:dev-reload', onDevReload);
    window.addEventListener('loom:panel-tab', onPanelTab);
    window.addEventListener('loom:settings-changed', onSettingsChanged);
    return () => {
      stopPoll();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('loom:panel-shown', onShown);
      window.removeEventListener('loom:dev-reload', onDevReload);
      window.removeEventListener('loom:panel-tab', onPanelTab);
      window.removeEventListener('loom:settings-changed', onSettingsChanged);
    };
  }, [refresh, selectTab, sendPreviewMessage]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 3000);
    return () => clearTimeout(t);
  }, [toast]);

  // 等拿到主题设置且用户进入预览分栏后再挂载 iframe，避免隐藏挂载测出 0 高度和主题二次重载闪烁。
  useEffect(() => {
    if (loaded && tab === 'preview' && !previewMounted) {
      previewInitialThemeRef.current = board.settings?.theme;
      setPreviewMounted(true);
    }
  }, [loaded, tab, previewMounted, board.settings?.theme]);

  // 每次挂载或手动重试 iframe 时启动 2500ms 握手超时检测。
  useEffect(() => {
    if (!previewMounted) return;
    clearPreviewTimer();
    setPreviewStatus('loading');
    previewTimerRef.current = window.setTimeout(() => {
      previewTimerRef.current = undefined;
      if (previewStatusRef.current !== 'ready') {
        setPreviewStatus('offline');
        setPreviewContentHeight(undefined);
      }
    }, PREVIEW_HANDSHAKE_TIMEOUT_MS);
    return clearPreviewTimer;
  }, [previewMounted, previewKey, clearPreviewTimer]);

  // 切入预览分栏时拉取最新列表并测量高度，若此前离线则尝试重连。
  useEffect(() => {
    if (tab !== 'preview' || !previewMounted) return;
    if (previewStatusRef.current === 'ready') {
      sendPreviewMessage({ type: 'preview-hub:refresh' });
      sendPreviewMessage({ type: 'preview-hub:measure' });
    } else if (previewStatusRef.current === 'offline') {
      setPreviewKey(k => k + 1);
    }
  }, [tab, previewMounted, sendPreviewMessage]);

  // 主题变化时通过 postMessage 实时同步 iframe，不改动 src 避免白屏重载。
  useEffect(() => {
    if (!previewMounted || !board.settings?.theme) return;
    sendPreviewMessage({ type: 'preview-hub:theme', theme: board.settings.theme });
  }, [previewMounted, board.settings?.theme, sendPreviewMessage]);

  // 展开待确认任务时自动聚焦快捷批复输入框。
  useEffect(() => {
    if (!expandedId) return;
    const id = requestAnimationFrame(() => quickInputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [expandedId]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        // 分层 Esc：先收起展开的快捷批复区，无展开项时再隐藏整个状态栏面板。
        if (expandedId) {
          setExpandedId(undefined);
          setSelectedOptionKey(null);
          setReplyText('');
        } else {
          void hidePanel().catch(() => undefined);
        }
        return;
      }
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
  }, [selectTab, expandedId]);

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
      const data = event.data as { type?: string; height?: number; url?: string } | null;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'preview-hub:ready') {
        clearPreviewTimer();
        setPreviewStatus('ready');
        sendPreviewMessage({ type: 'preview-hub:theme', theme: themeRef.current });
        return;
      }

      if (data.type === 'preview-hub:offline') {
        clearPreviewTimer();
        setPreviewStatus('offline');
        setPreviewContentHeight(undefined);
        return;
      }

      if (data.type === 'preview-hub:height' && typeof data.height === 'number' && data.height > 0) {
        clearPreviewTimer();
        setPreviewStatus('ready');
        setPreviewContentHeight(data.height);
        return;
      }

      if (data.type === 'preview-hub:open' && typeof data.url === 'string' && /^https?:\/\//i.test(data.url)) {
        void openExternal(data.url)
          .then(() => hidePanel().catch(() => undefined))
          .catch(error => setToast((error as Error).message || '无法打开预览链接'));
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [clearPreviewTimer, sendPreviewMessage]);

  const reportHeight = useCallback(() => {
    const topH = topRef.current?.offsetHeight ?? 44;
    const tabsH = (tabsRef.current?.offsetHeight ?? 30) + 10;
    if (tab === 'preview') {
      const bodyH =
        previewStatus === 'offline'
          ? (previewOfflineRef.current?.offsetHeight ?? 140)
          : previewStatus === 'ready' && previewContentHeight
            ? previewContentHeight
            : PANEL_PREVIEW_FALLBACK_HEIGHT;
      const total = Math.max(180, Math.min(540, topH + tabsH + bodyH + 14));
      void fitPanel(total).catch(() => undefined);
      return;
    }
    const bodyH = contentRef.current?.offsetHeight ?? 140;
    const total = Math.max(180, Math.min(540, topH + tabsH + bodyH + 16));
    void fitPanel(total).catch(() => undefined);
  }, [tab, previewContentHeight, previewStatus]);

  useLayoutEffect(() => {
    reportHeight();
    const target = tab === 'preview' ? previewOfflineRef.current : contentRef.current;
    if (!target) return;
    const ro = new ResizeObserver(() => reportHeight());
    ro.observe(target);
    return () => ro.disconnect();
  }, [reportHeight, tab, inboxTasks.length, visibleBoardTasks.length, loaded, previewContentHeight, previewStatus, expandedId]);

  function toggleExpand(taskId: string) {
    setExpandedId(prev => (prev === taskId ? undefined : taskId));
    setSelectedOptionKey(null);
    setReplyText('');
  }

  async function handleRefresh() {
    setSpinning(true);
    try {
      if (tab === 'preview') {
        if (previewStatus === 'ready') {
          sendPreviewMessage({ type: 'preview-hub:refresh' });
        } else {
          setPreviewMounted(true);
          setPreviewKey(k => k + 1);
        }
      } else {
        await refresh();
      }
    } finally {
      setTimeout(() => setSpinning(false), 320);
    }
  }

  async function withTaskAction(taskId: string, fn: () => Promise<unknown>) {
    setBusyTaskId(taskId);
    try {
      await fn();
      await refresh();
    } catch (error) {
      setToast((error as Error).message);
    } finally {
      setBusyTaskId(undefined);
    }
  }

  const runTask = (task: Task) =>
    withTaskAction(task.id, () =>
      post(`/tasks/${task.id}/run`, { projectDir: task.projectDir || activeProjectDir }),
    );

  const stopTask = (task: Task, sessionId: string) =>
    withTaskAction(task.id, () =>
      post(`/tasks/${task.id}/sessions/${sessionId}/stop`),
    );

  const completeTask = async (task: Task) => {
    setBusyTaskId(task.id);
    try {
      await post(`/tasks/${task.id}/complete`, {
        action: 'none',
        checkGit: true,
        message: `feat: task ${task.title}`,
      });
      if (expandedId === task.id) setExpandedId(undefined);
      await refresh();
    } catch (error) {
      const msg = (error as Error).message;
      setToast(msg);
      if (msg.includes('查看 diff')) {
        void openMainFromPanel({ view: 'board', taskId: task.id });
      }
    } finally {
      setBusyTaskId(undefined);
    }
  };

  const replyTask = (task: Task, sessionId: string, payload: string) =>
    withTaskAction(task.id, async () => {
      await post(`/tasks/${task.id}/sessions/${sessionId}/chat`, { message: payload });
      setReplyText('');
      setSelectedOptionKey(null);
      setExpandedId(undefined);
    });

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
            <SettingsIcon size={13.5} />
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
        {!connected && tab !== 'preview' && (
          <div className="panel-offline-bar" role="alert">
            <span>本地服务暂时断开</span>
            <button type="button" className="panel-link-btn" onClick={() => void refresh()}>
              <RotateCw size={11} />
              重试
            </button>
          </div>
        )}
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
                    onClick={() => void openMainFromPanel({ view: 'new-task' })}
                  >
                    <Plus size={12.5} />
                    派发新任务
                  </button>
                </div>
              ) : (
                <div className="panel-card panel-list">
                  {inboxTasks.map(task => {
                    const { session, message: latest } = latestAssistantMessage(task);
                    const badge = getMailBadge(task, latest?.mail);
                    const snippet = cleanSnippet(
                      latest?.mail?.subject || latest?.mail?.short_term_context || latest?.mail?.body_md || latest?.text || task.description,
                    );
                    const project = task.projectDir || activeProjectDir;
                    const runningSession = task.status === 'doing' ? activeRunningSession(task) : undefined;
                    const expanded = expandedId === task.id && task.status === 'waiting';
                    const canReply =
                      Boolean(session) &&
                      task.status === 'waiting' &&
                      session!.status !== 'running' &&
                      !(session!.status === 'ended' && !session!.nativeId);
                    const options = latest?.mail?.options || [];
                    const selectedOption = options.find(o => o.key === selectedOptionKey);
                    const isBusy = busyTaskId === task.id;

                    return (
                      <div key={task.id} className={`panel-inbox-item ${expanded ? 'is-open' : ''}`}>
                        <div
                          className="panel-row panel-inbox-row"
                          role="button"
                          tabIndex={0}
                          onClick={() => {
                            if (task.status === 'waiting') {
                              toggleExpand(task.id);
                            } else {
                              void openMainFromPanel({ view: 'inbox', taskId: task.id });
                            }
                          }}
                          onKeyDown={e => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              if (task.status === 'waiting') toggleExpand(task.id);
                              else void openMainFromPanel({ view: 'inbox', taskId: task.id });
                            }
                          }}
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
                          {runningSession ? (
                            <button
                              type="button"
                              className="panel-stop-btn"
                              disabled={isBusy}
                              onClick={e => {
                                e.stopPropagation();
                                void stopTask(task, runningSession.id);
                              }}
                            >
                              {isBusy ? <LoaderCircle size={11} className="spin" /> : <Square size={9.5} />}
                              <span>停止</span>
                            </button>
                          ) : (
                            <div className="panel-row-tools">
                              <button
                                type="button"
                                className="panel-mini-icon"
                                title="在浏览器打开"
                                aria-label="在浏览器打开"
                                onClick={e => {
                                  e.stopPropagation();
                                  void openMainFromPanel({ view: 'inbox', taskId: task.id });
                                }}
                              >
                                <ArrowUpRight size={13} />
                              </button>
                              <ChevronDown size={13} className={`panel-chevron ${expanded ? 'open' : ''}`} />
                            </div>
                          )}
                        </div>

                        {expanded && (
                          <div className="panel-quick-pane">
                            {(task.error || latest?.mail?.body_md || latest?.text) && (
                              <p className={`panel-quick-body ${task.error ? 'is-error' : ''}`}>
                                {task.error || cleanSnippet(latest?.mail?.body_md || latest?.text)}
                              </p>
                            )}

                            {canReply && options.length > 0 && (
                              <div className="panel-quick-opts">
                                {options.map(opt => {
                                  const active = selectedOptionKey === opt.key;
                                  return (
                                    <button
                                      key={opt.key}
                                      type="button"
                                      className={`panel-opt-chip ${active ? 'selected' : ''}`}
                                      onClick={() => setSelectedOptionKey(active ? null : opt.key)}
                                    >
                                      <b>{opt.key}</b>
                                      <span>{opt.label}</span>
                                      {opt.recommended && <em>推荐</em>}
                                    </button>
                                  );
                                })}
                              </div>
                            )}

                            {canReply ? (
                              <textarea
                                ref={quickInputRef}
                                className="panel-quick-input"
                                rows={2}
                                placeholder={selectedOption ? `已选 ${selectedOption.key}，补充说明后 ⌘↵ 发送` : '快捷批复（⌘↵ 发送）…'}
                                value={replyText}
                                disabled={isBusy}
                                onChange={e => setReplyText(e.target.value)}
                                onKeyDown={e => {
                                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                    e.preventDefault();
                                    const payload = composeOptionReply(selectedOption, replyText);
                                    if (payload && session) void replyTask(task, session.id, payload);
                                  }
                                }}
                              />
                            ) : (
                              <p className="panel-quick-hint">会话已结束，可重新运行或打开网页查看日志。</p>
                            )}

                            <div className="panel-quick-actions">
                              <button
                                type="button"
                                className="panel-ghost-btn"
                                disabled={isBusy}
                                onClick={() => void completeTask(task)}
                              >
                                <Check size={12} />
                                <span>完成</span>
                              </button>
                              <div className="panel-quick-actions-right">
                                {canReply && session ? (
                                  <button
                                    type="button"
                                    className="panel-primary-btn"
                                    disabled={isBusy || (!replyText.trim() && !selectedOption)}
                                    onClick={() => {
                                      const payload = composeOptionReply(selectedOption, replyText);
                                      if (payload) void replyTask(task, session.id, payload);
                                    }}
                                  >
                                    {isBusy ? <LoaderCircle size={11.5} className="spin" /> : <Send size={11.5} />}
                                    <span>发送</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="panel-primary-btn"
                                    disabled={isBusy}
                                    onClick={() => void runTask(task)}
                                  >
                                    {isBusy ? <LoaderCircle size={11.5} className="spin" /> : <RotateCw size={11.5} />}
                                    <span>重新运行</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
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
                              const runningSession = task.status === 'doing' ? activeRunningSession(task) : undefined;
                              const isBusy = busyTaskId === task.id;
                              return (
                                <div
                                  key={task.id}
                                  className="panel-row panel-board-row"
                                  role="button"
                                  tabIndex={0}
                                  onClick={() => void openMainFromPanel({ view: 'board', taskId: task.id })}
                                  onKeyDown={e => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault();
                                      void openMainFromPanel({ view: 'board', taskId: task.id });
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
                                      disabled={isBusy}
                                      onClick={e => {
                                        e.stopPropagation();
                                        void runTask(task);
                                      }}
                                    >
                                      {isBusy ? <LoaderCircle size={11.5} className="spin" /> : <Play size={11} />}
                                      <span>运行</span>
                                    </button>
                                  ) : runningSession ? (
                                    <button
                                      type="button"
                                      className="panel-stop-btn"
                                      disabled={isBusy}
                                      onClick={e => {
                                        e.stopPropagation();
                                        void stopTask(task, runningSession.id);
                                      }}
                                    >
                                      {isBusy ? <LoaderCircle size={11} className="spin" /> : <Square size={9.5} />}
                                      <span>停止</span>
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

        {tab === 'preview' && previewStatus === 'offline' ? (
          <div className="panel-scroll">
            <div className="panel-measure" ref={previewOfflineRef}>
              <div className="panel-card panel-empty-card">
                <p>Preview Hub 未连接（127.0.0.1:9000）</p>
                <button
                  type="button"
                  className="panel-link-btn"
                  onClick={() => {
                    setPreviewMounted(true);
                    setPreviewKey(k => k + 1);
                  }}
                >
                  <RotateCw size={12} />
                  重试
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="panel-preview-wrap" hidden={tab !== 'preview'}>
            {previewMounted && (
              <iframe
                ref={previewFrameRef}
                key={previewKey}
                src={`${PREVIEW_HUB_ORIGIN}/?embed=1${previewInitialThemeRef.current && previewInitialThemeRef.current !== 'system' ? `&theme=${previewInitialThemeRef.current}` : ''}`}
                title="Preview Hub"
                className={`panel-preview-frame ${previewStatus !== 'ready' ? 'is-loading' : ''}`}
              />
            )}
            {(!previewMounted || previewStatus !== 'ready') && (
              <div className="panel-preview-overlay">
                <LoaderCircle size={16} className="spin" />
                <span>正在加载预览列表…</span>
              </div>
            )}
          </div>
        )}
      </main>

      {toast && (
        <div className="panel-toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}
