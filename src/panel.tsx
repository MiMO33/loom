import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Check, ChevronDown, ExternalLink, Folder, FolderOpen, LoaderCircle, Play, Plus, RefreshCw, RotateCw, Send, Settings as SettingsIcon, Square, X } from 'lucide-react';
import type { Board, CcdSessionNode, CcdSessionsSnapshot, FeishuTasksSnapshot, Health, Mode, Session, Settings, Task, TaskStatus, Tool } from '../shared/types';
import { ALL_TOOLS, DEFAULT_ARCHIVE_PATH, toolLabels } from '../shared/types';
import { api, applyThemeAndZoom, chooseFolder, fitPanel, hidePanel, openExternal, openMainFromPanel, post, selectProject, shortPath } from './api';
import { ToolMark } from './components';
import { composeOptionReply, getMailBadge, latestAssistantMessage } from './mail';

type PanelTab = 'sessions' | 'inbox' | 'board' | 'tasks' | 'preview';
type PreviewStatus = 'idle' | 'loading' | 'ready' | 'offline';
type PanelTheme = NonNullable<Settings['theme']>;
type ModePreset = 'oneshot' | 'headless' | 'tmux';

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

function trackerDotClass(status: string): string {
  if (status === '进行中') return 'stage-doing';
  if (status === '审阅中') return 'stage-waiting';
  return 'stage-todo';
}

function initialPanelTab(): PanelTab {
  const param = new URLSearchParams(window.location.search).get('tab');
  if (param === 'sessions' || param === 'inbox' || param === 'board' || param === 'tasks' || param === 'preview') {
    return param;
  }
  try {
    const saved = localStorage.getItem('loom.panelTab');
    if (saved === 'sessions' || saved === 'inbox' || saved === 'board' || saved === 'tasks' || saved === 'preview') {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return 'sessions';
}

function initialPanelCompose(): boolean {
  return new URLSearchParams(window.location.search).get('tab') === 'compose';
}

function defaultModePreset(settings?: Settings): ModePreset {
  const oneShot = settings?.defaultOneShot ?? true;
  if (oneShot) return 'oneshot';
  return settings?.defaultMode === 'tmux' ? 'tmux' : 'headless';
}

function activeRunningSession(task: Task): Session | undefined {
  return [...task.sessions].reverse().find(s => s.kind === 'work' && s.status !== 'ended');
}

export function TrayPanel() {
  const [board, setBoard] = useState<Board>({ tasks: [], revision: -1 });
  const [loaded, setLoaded] = useState(false);
  const [connected, setConnected] = useState(true);
  const [tab, setTab] = useState<PanelTab>(initialPanelTab);
  const [composing, setComposing] = useState(initialPanelCompose);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftDesc, setDraftDesc] = useState('');
  const [draftTool, setDraftTool] = useState<Tool>('claude');
  const [draftModePreset, setDraftModePreset] = useState<ModePreset>('oneshot');
  const [draftProjectDir, setDraftProjectDir] = useState('');
  const [draftSavedTaskId, setDraftSavedTaskId] = useState<string>();
  const [composeBusy, setComposeBusy] = useState(false);
  const [composeError, setComposeError] = useState('');
  const [health, setHealth] = useState<Health>();
  const [spinning, setSpinning] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<string>();
  const [expandedId, setExpandedId] = useState<string>();
  const [expandedSessionId, setExpandedSessionId] = useState<string>();
  const [expandedTrackerId, setExpandedTrackerId] = useState<string>();
  const [ccdSessions, setCcdSessions] = useState<CcdSessionsSnapshot | null>(null);
  const [ccdLoaded, setCcdLoaded] = useState(false);
  const [feishuTasks, setFeishuTasks] = useState<FeishuTasksSnapshot | null>(null);
  const [feishuLoaded, setFeishuLoaded] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskTarget, setNewTaskTarget] = useState<'todo' | 'tracker'>('todo');
  const [newTaskCategory, setNewTaskCategory] = useState<'🏠 日常' | '💼 ASA' | '📚 学习'>('🏠 日常');
  const [addingTask, setAddingTask] = useState(false);
  const [addTaskError, setAddTaskError] = useState('');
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
  const composeDescRef = useRef<HTMLTextAreaElement>(null);
  const composeDefaultsAppliedRef = useRef(false);
  const previewInitialThemeRef = useRef<PanelTheme | undefined>(undefined);
  const previewStatusRef = useRef<PreviewStatus>('idle');
  const previewTimerRef = useRef<number | undefined>(undefined);
  const tabRef = useRef<PanelTab>(tab);
  const ccdSigRef = useRef('');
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

  const refreshCcdSessions = useCallback(async () => {
    try {
      const data = await api<CcdSessionsSnapshot>('/ccd-sessions');
      const sig = JSON.stringify(data.trees);
      if (sig !== ccdSigRef.current) {
        ccdSigRef.current = sig;
        setCcdSessions(data);
      }
    } catch {
      // ignore
    } finally {
      setCcdLoaded(true);
    }
  }, []);

  const refreshFeishuTasks = useCallback(async (force = false) => {
    try {
      const data = await api<FeishuTasksSnapshot>(force ? '/feishu-tasks?refresh=1' : '/feishu-tasks');
      setFeishuTasks(data);
    } catch (error) {
      setFeishuTasks(prev => ({
        configured: prev?.configured ?? true,
        loading: false,
        updatedAt: prev?.updatedAt,
        baseUrl: prev?.baseUrl,
        error: (error as Error).message || '拉取飞书任务失败',
        tracker: prev?.tracker ?? [],
        todos: prev?.todos ?? [],
      }));
    } finally {
      setFeishuLoaded(true);
    }
  }, []);

  const selectTab = useCallback((next: PanelTab) => {
    setComposing(false);
    setTab(next);
    try {
      localStorage.setItem('loom.panelTab', next);
    } catch {
      // ignore
    }
  }, []);

  const activeProjectDir = board.lastProjectDir || board.projectDirs?.[0] || '';

  const openComposer = useCallback(() => {
    if (!draftTitle && !draftDesc && !draftSavedTaskId) {
      setDraftTool(board.settings?.defaultTool || 'claude');
      setDraftModePreset(defaultModePreset(board.settings));
      setDraftProjectDir(prev => prev || activeProjectDir);
    }
    setComposeError('');
    setComposing(true);
  }, [draftTitle, draftDesc, draftSavedTaskId, board.settings, activeProjectDir]);

  useEffect(() => {
    let poll: number | undefined;

    const startPoll = () => {
      if (poll !== undefined) return;
      poll = window.setInterval(() => {
        if (!document.hidden) {
          void refresh();
          void refreshCcdSessions();
        }
      }, 2500);
    };
    const stopPoll = () => {
      if (poll !== undefined) {
        window.clearInterval(poll);
        poll = undefined;
      }
    };

    void refresh();
    void refreshCcdSessions();
    void refreshFeishuTasks(false);
    if (!document.hidden) startPoll();

    const onVisibility = () => {
      if (document.hidden) {
        stopPoll();
      } else {
        void refresh();
        void refreshCcdSessions();
        if (tabRef.current === 'tasks') void refreshFeishuTasks(false);
        startPoll();
      }
    };
    const onShown = () => {
      void refresh();
      void refreshCcdSessions();
      void refreshFeishuTasks(false);
      startPoll();
      if (previewStatusRef.current === 'ready') {
        sendPreviewMessage({ type: 'preview-hub:refresh' });
      } else if (tabRef.current === 'preview' && previewStatusRef.current === 'offline') {
        setPreviewKey(k => k + 1);
      }
    };
    const onDevReload = () => {
      void refresh();
      void refreshCcdSessions();
      void refreshFeishuTasks(false);
    };
    const onPanelTab = (event: Event) => {
      const next = (event as CustomEvent<{ tab?: string }>).detail?.tab;
      if (next === 'compose') {
        openComposer();
      } else if (next === 'sessions' || next === 'inbox' || next === 'board' || next === 'tasks' || next === 'preview') {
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
  }, [refresh, refreshCcdSessions, refreshFeishuTasks, selectTab, openComposer, sendPreviewMessage]);

  useEffect(() => {
    if (!composing && tab === 'tasks') {
      void refreshFeishuTasks(false);
    }
  }, [composing, tab, refreshFeishuTasks]);

  useEffect(() => {
    if (!feishuTasks?.loading) return;
    const t = window.setInterval(() => {
      if (!document.hidden) void refreshFeishuTasks(false);
    }, 1200);
    return () => window.clearInterval(t);
  }, [feishuTasks?.loading, refreshFeishuTasks]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 3000);
    return () => clearTimeout(t);
  }, [toast]);

  // 等拿到主题设置且用户进入预览分栏后再挂载 iframe，避免隐藏挂载测出 0 高度和主题二次重载闪烁。
  useEffect(() => {
    if (loaded && !composing && tab === 'preview' && !previewMounted) {
      previewInitialThemeRef.current = board.settings?.theme;
      setPreviewMounted(true);
    }
  }, [loaded, composing, tab, previewMounted, board.settings?.theme]);

  // 首次加载设置与项目列表后同步快速派发默认项。
  useEffect(() => {
    if (!loaded || composeDefaultsAppliedRef.current) return;
    composeDefaultsAppliedRef.current = true;
    if (board.settings?.defaultTool) setDraftTool(board.settings.defaultTool);
    setDraftModePreset(defaultModePreset(board.settings));
    if (activeProjectDir) setDraftProjectDir(prev => prev || activeProjectDir);
  }, [loaded, board.settings, activeProjectDir]);

  // 打开派发表单时自动聚焦需求输入框，并按需拉取工具健康状态。
  useEffect(() => {
    if (!composing) return;
    if (!health) {
      void api<Health>('/health').then(setHealth).catch(() => undefined);
    }
    const id = requestAnimationFrame(() => composeDescRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [composing, health]);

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
    if (composing || tab !== 'preview' || !previewMounted) return;
    if (previewStatusRef.current === 'ready') {
      sendPreviewMessage({ type: 'preview-hub:refresh' });
      sendPreviewMessage({ type: 'preview-hub:measure' });
    } else if (previewStatusRef.current === 'offline') {
      setPreviewKey(k => k + 1);
    }
  }, [composing, tab, previewMounted, sendPreviewMessage]);

  // 主题变化时通过 postMessage 实时同步 iframe，不改动 src 避免白屏重载。
  useEffect(() => {
    if (!previewMounted || !board.settings?.theme) return;
    sendPreviewMessage({ type: 'preview-hub:theme', theme: board.settings.theme });
  }, [previewMounted, board.settings?.theme, sendPreviewMessage]);

  // 展开待确认任务时自动聚焦快捷批复输入框。
  useEffect(() => {
    if (!expandedId || composing) return;
    const id = requestAnimationFrame(() => quickInputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [expandedId, composing]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        // 分层 Esc：先关闭派发面板，再收起展开的快捷批复区，无展开项时再隐藏整个状态栏面板。
        if (composing) {
          setComposing(false);
        } else if (expandedId) {
          setExpandedId(undefined);
          setSelectedOptionKey(null);
          setReplyText('');
        } else if (tab === 'sessions' && expandedSessionId) {
          setExpandedSessionId(undefined);
        } else if (tab === 'tasks' && expandedTrackerId) {
          setExpandedTrackerId(undefined);
        } else {
          void hidePanel().catch(() => undefined);
        }
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        openComposer();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === ',') {
        event.preventDefault();
        void openMainFromPanel({ view: 'settings' });
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey) {
        if (event.key === '1') selectTab('sessions');
        else if (event.key === '2') selectTab('inbox');
        else if (event.key === '3') selectTab('board');
        else if (event.key === '4') selectTab('tasks');
        else if (event.key === '5') selectTab('preview');
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectTab, openComposer, composing, expandedId, expandedSessionId, expandedTrackerId, tab]);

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

  const feishuTracker = feishuTasks?.tracker ?? [];
  const feishuTodos = feishuTasks?.todos ?? [];
  const feishuActiveCount = feishuTracker.length + feishuTodos.length;

  const openFeishuLink = useCallback((url?: string) => {
    const target = url || feishuTasks?.baseUrl;
    if (!target) return;
    void openExternal(target)
      .then(() => hidePanel().catch(() => undefined))
      .catch(error => setToast((error as Error).message || '无法打开飞书链接'));
  }, [feishuTasks?.baseUrl]);

  async function submitFeishuTask() {
    const title = newTaskTitle.trim();
    if (!title || addingTask) return;
    setAddingTask(true);
    setAddTaskError('');
    try {
      const snap = await post<FeishuTasksSnapshot>('/feishu-tasks', {
        target: newTaskTarget,
        title,
        category: newTaskTarget === 'tracker' ? newTaskCategory : undefined,
      });
      setFeishuTasks(snap);
      setNewTaskTitle('');
      setToast(newTaskTarget === 'tracker' ? '已添加到 Tracker' : '已添加到每日待办');
    } catch (error) {
      setAddTaskError((error as Error).message || '添加失败');
    } finally {
      setAddingTask(false);
    }
  }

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
    if (!composing && tab === 'preview') {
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
  }, [composing, tab, previewContentHeight, previewStatus]);

  useLayoutEffect(() => {
    reportHeight();
    const target = !composing && tab === 'preview' ? previewOfflineRef.current : contentRef.current;
    if (!target) return;
    const ro = new ResizeObserver(() => reportHeight());
    ro.observe(target);
    return () => ro.disconnect();
  }, [reportHeight, composing, tab, inboxTasks.length, visibleBoardTasks.length, loaded, previewContentHeight, previewStatus, expandedId, expandedSessionId, expandedTrackerId, ccdLoaded, ccdSessions, feishuLoaded, feishuTasks, composeError, draftProjectDir, draftTool]);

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
      } else if (tab === 'sessions') {
        await refreshCcdSessions();
      } else if (tab === 'tasks') {
        await refreshFeishuTasks(true);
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

  const closeComposer = (discard = false) => {
    setComposing(false);
    setComposeError('');
    if (discard) {
      setDraftTitle('');
      setDraftDesc('');
      setDraftSavedTaskId(undefined);
    }
  };

  async function pickComposeFolder() {
    setComposeError('');
    try {
      const dir = await chooseFolder('选择项目目录');
      if (dir) {
        const res = await selectProject(dir);
        const nextDir = res.lastProjectDir || dir;
        setDraftProjectDir(nextDir);
        setBoard(prev => ({
          ...prev,
          lastProjectDir: nextDir,
          projectDirs: res.projectDirs || prev.projectDirs,
        }));
      }
    } catch (error) {
      setComposeError((error as Error).message || '无法选择项目目录');
    } finally {
      void post('/panel/show').catch(() => undefined);
    }
  }

  async function submitCompose(runImmediately: boolean) {
    if (composeBusy) return;
    setComposeError('');
    if (!draftTitle.trim() && !draftDesc.trim()) {
      setComposeError('请输入任务需求或标题。');
      composeDescRef.current?.focus();
      return;
    }
    const effectiveProjectDir = draftProjectDir.trim() || activeProjectDir;
    if (runImmediately && !effectiveProjectDir) {
      setComposeError('请选择项目目录。');
      return;
    }
    const oneShot = draftModePreset === 'oneshot';
    const mode: Mode = draftModePreset === 'tmux' ? 'tmux' : 'headless';
    const payload = {
      title: draftTitle.trim(),
      description: draftDesc,
      tool: draftTool,
      mode,
      oneShot,
      projectDir: effectiveProjectDir,
      archivePath: board.settings?.defaultArchivePath || DEFAULT_ARCHIVE_PATH,
    };
    setComposeBusy(true);
    try {
      const task = await api<Task>(draftSavedTaskId ? `/tasks/${draftSavedTaskId}` : '/tasks', {
        method: draftSavedTaskId ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      });
      setDraftSavedTaskId(task.id);
      if (runImmediately) {
        await post(`/tasks/${task.id}/run`, {
          projectDir: task.projectDir || effectiveProjectDir,
        });
      }
      setDraftTitle('');
      setDraftDesc('');
      setDraftSavedTaskId(undefined);
      setComposeError('');
      setComposing(false);
      selectTab(runImmediately ? 'inbox' : 'board');
      await refresh();
      setToast(runImmediately ? '已派发并开始运行' : '已放入待运行');
    } catch (error) {
      setComposeError((error as Error).message);
    } finally {
      setComposeBusy(false);
    }
  }

  const projectDirOptions = useMemo(() => {
    const list = board.projectDirs ? [...board.projectDirs] : [];
    const current = draftProjectDir.trim();
    if (current && !list.includes(current)) {
      list.unshift(current);
    }
    return list;
  }, [board.projectDirs, draftProjectDir]);

  const selectedToolHealth = health?.tools?.[draftTool];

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
            className={`panel-compose-btn ${composing ? 'is-active' : ''}`}
            title={composing ? '返回列表 (Esc)' : '派发任务 (⌘N)'}
            aria-label="派发任务"
            aria-expanded={composing}
            onClick={() => (composing ? closeComposer(false) : openComposer())}
          >
            <Plus size={12.5} />
            <span>派发</span>
          </button>
          <button
            type="button"
            className={`panel-icon-btn ${spinning || (tab === 'tasks' && feishuTasks?.loading) ? 'is-spinning' : ''}`}
            title={tab === 'preview' ? '刷新 Preview Hub' : tab === 'tasks' ? '刷新飞书个人任务' : '刷新任务'}
            aria-label={tab === 'preview' ? '刷新 Preview Hub' : tab === 'tasks' ? '刷新飞书个人任务' : '刷新任务'}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={13.5} />
          </button>
          <button
            type="button"
            className="panel-icon-btn"
            title="在浏览器中打开 Loom"
            aria-label="在浏览器中打开 Loom"
            onClick={() => void openMainFromPanel({ view: tab === 'board' ? 'board' : tab === 'inbox' ? 'inbox' : '' })}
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
          aria-selected={!composing && tab === 'sessions'}
          className={!composing && tab === 'sessions' ? 'on' : ''}
          onClick={() => selectTab('sessions')}
        >
          <span>会话</span>
          {(ccdSessions?.count ?? 0) > 0 && <em>{ccdSessions!.count}</em>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!composing && tab === 'inbox'}
          className={!composing && tab === 'inbox' ? 'on' : ''}
          onClick={() => selectTab('inbox')}
        >
          <span>收件箱</span>
          {waitingCount > 0 && <em>{waitingCount}</em>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!composing && tab === 'board'}
          className={!composing && tab === 'board' ? 'on' : ''}
          onClick={() => selectTab('board')}
        >
          <span>看板</span>
          {visibleBoardTasks.length > 0 && <em>{visibleBoardTasks.length}</em>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!composing && tab === 'tasks'}
          className={!composing && tab === 'tasks' ? 'on' : ''}
          onClick={() => selectTab('tasks')}
        >
          <span>任务</span>
          {feishuActiveCount > 0 && <em>{feishuActiveCount}</em>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!composing && tab === 'preview'}
          className={!composing && tab === 'preview' ? 'on' : ''}
          onClick={() => selectTab('preview')}
        >
          <span>预览</span>
        </button>
      </nav>

      <main className={`panel-body ${!composing && tab === 'preview' ? 'is-preview' : ''}`}>
        {!connected && (composing || tab !== 'preview') && (
          <div className="panel-offline-bar" role="alert">
            <span>本地服务暂时断开</span>
            <button type="button" className="panel-link-btn" onClick={() => void refresh()}>
              <RotateCw size={11} />
              重试
            </button>
          </div>
        )}
        {composing && (
          <div className="panel-scroll">
            <div className="panel-measure" ref={contentRef}>
              <form
                className="panel-card panel-compose-card"
                onSubmit={e => {
                  e.preventDefault();
                  void submitCompose(true);
                }}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing || composeBusy) return;
                  const mod = e.metaKey || e.ctrlKey;
                  if (mod && e.key === 'Enter') {
                    e.preventDefault();
                    void submitCompose(true);
                    return;
                  }
                  if (mod && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    void submitCompose(false);
                  }
                }}
              >
                <div className="panel-compose-head">
                  <strong>派发任务</strong>
                  <div className="panel-compose-head-right">
                    <button
                      type="button"
                      className="panel-compose-link"
                      onClick={() => void openMainFromPanel({ view: 'new-task' })}
                    >
                      <span>完整编辑器</span>
                      <ArrowUpRight size={11.5} />
                    </button>
                    <button
                      type="button"
                      className="panel-mini-icon"
                      title="取消 (Esc)"
                      aria-label="取消派发"
                      onClick={() => closeComposer(true)}
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>

                {composeError && (
                  <div className="panel-compose-error" role="alert">
                    {composeError}
                  </div>
                )}

                <input
                  type="text"
                  className="panel-compose-title"
                  maxLength={200}
                  placeholder="任务标题（可选，留空自动从需求生成）"
                  value={draftTitle}
                  disabled={composeBusy}
                  onChange={e => setDraftTitle(e.target.value)}
                />

                <textarea
                  ref={composeDescRef}
                  className="panel-compose-desc"
                  rows={4}
                  placeholder="输入任务需求（⌘↵ 派发并运行 · ⌘S 放入待办）…"
                  value={draftDesc}
                  disabled={composeBusy}
                  onChange={e => setDraftDesc(e.target.value)}
                />

                <div className="panel-compose-project">
                  <Folder size={13} className="panel-compose-project-icon" />
                  {projectDirOptions.length > 0 ? (
                    <select
                      aria-label="项目目录"
                      className="panel-compose-select"
                      value={draftProjectDir || activeProjectDir}
                      disabled={composeBusy}
                      title={draftProjectDir || activeProjectDir}
                      onChange={e => {
                        const next = e.target.value;
                        setDraftProjectDir(next);
                        if (next) void selectProject(next).catch(() => undefined);
                      }}
                    >
                      {projectDirOptions.map(dir => (
                        <option key={dir} value={dir}>
                          {shortPath(dir)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      aria-label="项目目录"
                      className="panel-compose-project-input"
                      placeholder="输入或选择项目目录，如 ~/code/app"
                      value={draftProjectDir}
                      disabled={composeBusy}
                      onChange={e => setDraftProjectDir(e.target.value)}
                    />
                  )}
                  <button
                    type="button"
                    className="panel-compose-folder-btn"
                    title="选择其他目录…"
                    aria-label="选择项目目录"
                    disabled={composeBusy}
                    onClick={() => void pickComposeFolder()}
                  >
                    <FolderOpen size={13} />
                  </button>
                </div>

                <div className="panel-compose-opts">
                  <label className="panel-compose-opt">
                    <ToolMark tool={draftTool} />
                    <select
                      aria-label="Agent 工具"
                      className="panel-compose-select"
                      value={draftTool}
                      disabled={composeBusy}
                      onChange={e => setDraftTool(e.target.value as Tool)}
                    >
                      {ALL_TOOLS.map(tool => (
                        <option key={tool} value={tool}>
                          {toolLabels[tool]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <select
                    aria-label="运行方式"
                    className="panel-compose-select panel-compose-mode"
                    value={draftModePreset}
                    disabled={composeBusy}
                    onChange={e => setDraftModePreset(e.target.value as ModePreset)}
                  >
                    <option value="oneshot">一次性 · 后台</option>
                    <option value="headless">持续交流 · 后台</option>
                    <option value="tmux">持续交流 · tmux</option>
                  </select>
                </div>

                {selectedToolHealth && !selectedToolHealth.available && (
                  <p className="panel-compose-warn">
                    本机暂未检测到 {toolLabels[draftTool]}，可先放入待办或在设置检查路径。
                  </p>
                )}

                <div className="panel-compose-footer">
                  <button
                    type="button"
                    className="panel-ghost-btn"
                    disabled={composeBusy}
                    onClick={() => closeComposer(true)}
                  >
                    取消
                  </button>
                  <div className="panel-compose-footer-right">
                    <button
                      type="button"
                      className="panel-ghost-btn"
                      disabled={composeBusy}
                      onClick={() => void submitCompose(false)}
                    >
                      放入待办
                    </button>
                    <button
                      type="submit"
                      className="panel-primary-btn"
                      disabled={composeBusy}
                    >
                      {composeBusy ? <LoaderCircle size={11.5} className="spin" /> : <Play size={11} />}
                      <span>派发并运行</span>
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </div>
        )}
        {!composing && tab === 'sessions' && (
          <div className="panel-scroll">
            <div className="panel-measure" ref={contentRef}>
              {!ccdLoaded ? (
                <div className="panel-empty">
                  <LoaderCircle size={16} className="spin" />
                  <span>加载中…</span>
                </div>
              ) : !(ccdSessions?.trees?.length) ? (
                <div className="panel-card panel-empty-card">
                  <p>暂无未归档会话</p>
                </div>
              ) : (
                <div className="panel-session-forest">
                  {ccdSessions.trees.map(root => {
                    const renderNode = (node: CcdSessionNode, depth: number): ReactNode => {
                      const isExpanded = expandedSessionId === node.id;
                      return (
                        <div key={node.id} className="panel-session-node">
                          <button
                            type="button"
                            className={`panel-session-row ${isExpanded ? 'is-open' : ''}`}
                            style={{ paddingLeft: 10 + depth * 14 }}
                            onClick={() =>
                              setExpandedSessionId(prev => (prev === node.id ? undefined : node.id))
                            }
                          >
                            <i className={`st-dot ${node.state === 'working' ? 'working' : 'idle'}`} />
                            {node.edgeLabel && <span className="panel-session-edge">{node.edgeLabel}</span>}
                            <span className="panel-session-title">{node.title}</span>
                          </button>
                          {isExpanded && (
                            <div className="panel-session-detail" style={{ marginLeft: 10 + depth * 14 }}>
                              <div className="panel-session-kv">
                                <span>总目标</span>
                                <p>{node.overallGoal}</p>
                              </div>
                              <div className="panel-session-kv">
                                <span>当前目标</span>
                                <p>{node.currentGoal}</p>
                              </div>
                              <div className="panel-session-kv">
                                <span>最后回复</span>
                                <p>{node.lastReply || '暂无回复'}</p>
                              </div>
                              <div className="panel-session-foot">
                                <button
                                  type="button"
                                  className="panel-ghost-btn"
                                  onClick={() =>
                                    void post(`/ccd-sessions/${encodeURIComponent(node.id)}/archive`, { archived: true })
                                      .then(() => {
                                        setExpandedSessionId(undefined);
                                        return refreshCcdSessions();
                                      })
                                      .then(() => setToast('已归档会话'))
                                      .catch(err => setToast((err as Error).message || '归档失败'))
                                  }
                                >
                                  <span>归档</span>
                                </button>
                                <button
                                  type="button"
                                  className="panel-link-btn"
                                  onClick={() =>
                                    void openExternal(node.link)
                                      .then(() => hidePanel().catch(() => undefined))
                                      .catch(err => setToast((err as Error).message || '无法打开会话'))
                                  }
                                >
                                  <span>打开会话</span>
                                  <ArrowUpRight size={11.5} />
                                </button>
                              </div>
                            </div>
                          )}
                          {(node.children || []).map(child => renderNode(child, depth + 1))}
                        </div>
                      );
                    };
                    return (
                      <div key={root.id} className="panel-card panel-session-tree">
                        {renderNode(root, 0)}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {!composing && tab === 'inbox' && (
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
                    onClick={openComposer}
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

        {!composing && tab === 'board' && (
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
                    onClick={openComposer}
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
                      onClick={openComposer}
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

        {!composing && tab === 'tasks' && (
          <div className="panel-scroll">
            <div className="panel-measure" ref={contentRef}>
              {feishuTasks?.error && (
                <div className="panel-offline-bar" role="alert">
                  <span>{feishuTasks.error}</span>
                  <button type="button" className="panel-link-btn" onClick={() => void refreshFeishuTasks(true)}>
                    <RotateCw size={11} />
                    重试
                  </button>
                </div>
              )}
              {!feishuLoaded || (feishuTasks?.loading && feishuActiveCount === 0) ? (
                <div className="panel-empty">
                  <LoaderCircle size={16} className="spin" />
                  <span>正在拉取飞书任务…</span>
                </div>
              ) : !feishuTasks?.configured ? (
                <div className="panel-card panel-empty-card">
                  <p>尚未配置飞书个人任务数据源（~/.loom/feishu-tasks.json）</p>
                </div>
              ) : (
                <div className="panel-groups">
                  <form
                    className="panel-card panel-task-add"
                    onSubmit={e => {
                      e.preventDefault();
                      void submitFeishuTask();
                    }}
                  >
                    <div className="panel-task-add-row">
                      <input
                        type="text"
                        className="panel-task-add-input"
                        placeholder={newTaskTarget === 'tracker' ? '添加 Tracker 任务…' : '添加每日待办…'}
                        value={newTaskTitle}
                        disabled={addingTask}
                        onChange={e => setNewTaskTitle(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="panel-primary-btn"
                        disabled={addingTask || !newTaskTitle.trim()}
                      >
                        {addingTask ? <LoaderCircle size={11.5} className="spin" /> : <Plus size={11.5} />}
                        <span>添加</span>
                      </button>
                    </div>
                    <div className="panel-task-add-meta">
                      <div className="panel-task-seg" role="group" aria-label="目标列表">
                        <button
                          type="button"
                          className={newTaskTarget === 'todo' ? 'on' : ''}
                          onClick={() => setNewTaskTarget('todo')}
                        >
                          每日待办
                        </button>
                        <button
                          type="button"
                          className={newTaskTarget === 'tracker' ? 'on' : ''}
                          onClick={() => setNewTaskTarget('tracker')}
                        >
                          Tracker
                        </button>
                      </div>
                      {newTaskTarget === 'tracker' && (
                        <select
                          className="panel-task-cat"
                          aria-label="任务类别"
                          value={newTaskCategory}
                          disabled={addingTask}
                          onChange={e => setNewTaskCategory(e.target.value as '🏠 日常' | '💼 ASA' | '📚 学习')}
                        >
                          <option value="🏠 日常">🏠 日常</option>
                          <option value="💼 ASA">💼 ASA</option>
                          <option value="📚 学习">📚 学习</option>
                        </select>
                      )}
                    </div>
                    {addTaskError && <div className="panel-task-add-err">{addTaskError}</div>}
                  </form>

                  {feishuActiveCount === 0 ? (
                    <div className="panel-card panel-empty-card">
                      <p>当前没有未完成的个人任务</p>
                    </div>
                  ) : null}

                  {feishuTracker.length > 0 && (
                    <section className="panel-group">
                      <div className="panel-group-head">
                        <i className="panel-dot stage-doing" />
                        <span>Tracker</span>
                        <em>{feishuTracker.length}</em>
                      </div>
                      <div className="panel-card panel-list">
                        {feishuTracker.map(item => {
                          const children = item.children ?? [];
                          const hasChildren = children.length > 0;
                          const expanded = hasChildren && expandedTrackerId === item.id;
                          const today = todayISO();
                          const overdue = Boolean(item.dueDate && item.dueDate < today);
                          const targetUrl = item.docUrl || feishuTasks.baseUrl;
                          const metaParts: Array<{ key: string; node: ReactNode }> = [];
                          if (item.priority === '高') {
                            metaParts.push({ key: 'prio', node: <span className="panel-task-prio">高</span> });
                          }
                          if (item.status && item.status !== '进行中') {
                            metaParts.push({ key: 'status', node: <span>{item.status}</span> });
                          }
                          if (item.dueDate) {
                            metaParts.push({
                              key: 'due',
                              node: (
                                <span className={`panel-task-date ${overdue ? 'is-overdue' : ''}`}>
                                  {shortDate(item.dueDate)}
                                </span>
                              ),
                            });
                          }
                          if (item.category) {
                            metaParts.push({ key: 'cat', node: <span>{item.category}</span> });
                          }
                          if ((item.totalChildren ?? 0) > 0) {
                            metaParts.push({
                              key: 'sub',
                              node: (
                                <span>
                                  {item.doneChildren ? `${item.doneChildren}/${item.totalChildren}` : `${item.totalChildren} 子项`}
                                </span>
                              ),
                            });
                          }

                          return (
                            <div key={item.id || item.title} className="panel-inbox-item">
                              <div
                                className="panel-row panel-board-row"
                                role="button"
                                tabIndex={0}
                                onClick={() => {
                                  if (hasChildren) {
                                    setExpandedTrackerId(prev => (prev === item.id ? undefined : item.id));
                                  } else {
                                    openFeishuLink(targetUrl);
                                  }
                                }}
                                onKeyDown={e => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    if (hasChildren) {
                                      setExpandedTrackerId(prev => (prev === item.id ? undefined : item.id));
                                    } else {
                                      openFeishuLink(targetUrl);
                                    }
                                  }
                                }}
                              >
                                <div className="panel-row-main">
                                  <div className="panel-row-head">
                                    <i className={`panel-dot ${trackerDotClass(item.status)}`} />
                                    <strong className="panel-row-title">{item.title}</strong>
                                  </div>
                                  {metaParts.length > 0 && (
                                    <div className="panel-row-sub">
                                      {metaParts.map((part, idx) => (
                                        <span key={part.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                          {idx > 0 && <span className="panel-sep">·</span>}
                                          {part.node}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                                {hasChildren ? (
                                  <div className="panel-row-tools">
                                    {targetUrl && (
                                      <button
                                        type="button"
                                        className="panel-mini-icon"
                                        title="在浏览器打开飞书文档"
                                        aria-label="在浏览器打开飞书文档"
                                        onClick={e => {
                                          e.stopPropagation();
                                          openFeishuLink(targetUrl);
                                        }}
                                      >
                                        <ArrowUpRight size={13} />
                                      </button>
                                    )}
                                    <ChevronDown size={13} className={`panel-chevron ${expanded ? 'open' : ''}`} />
                                  </div>
                                ) : (
                                  targetUrl && <ArrowUpRight size={13} className="panel-row-arrow" />
                                )}
                              </div>
                              {expanded && (
                                <div className="panel-subtask-list">
                                  {children.map(child => {
                                    const childOverdue = Boolean(child.dueDate && child.dueDate < today);
                                    const childUrl = child.docUrl || targetUrl;
                                    return (
                                      <button
                                        key={child.id || child.title}
                                        type="button"
                                        className="panel-subtask-row"
                                        onClick={() => openFeishuLink(childUrl)}
                                      >
                                        <i className={`panel-dot ${trackerDotClass(child.status)}`} />
                                        <span className="panel-subtask-title">{child.title}</span>
                                        {child.dueDate && (
                                          <span className={`panel-task-date ${childOverdue ? 'is-overdue' : ''}`}>
                                            {shortDate(child.dueDate)}
                                          </span>
                                        )}
                                        {childUrl && <ArrowUpRight size={11.5} className="panel-row-arrow" />}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}
                  {feishuTodos.length > 0 && (
                    <section className="panel-group">
                      <div className="panel-group-head">
                        <i className="panel-dot stage-todo" />
                        <span>每日待办</span>
                        <em>{feishuTodos.length}</em>
                      </div>
                      <div className="panel-card panel-list">
                        {feishuTodos.map(todo => {
                          const today = todayISO();
                          const overdue = Boolean(todo.dueDate && todo.dueDate < today);
                          const dateText = todo.dueDate
                            ? `截止 ${shortDate(todo.dueDate)}`
                            : todo.planDate
                              ? `计划 ${shortDate(todo.planDate)}`
                              : '';
                          return (
                            <div
                              key={todo.id || todo.title}
                              className="panel-row panel-board-row"
                              role="button"
                              tabIndex={0}
                              onClick={() => openFeishuLink(feishuTasks.baseUrl)}
                              onKeyDown={e => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  openFeishuLink(feishuTasks.baseUrl);
                                }
                              }}
                            >
                              <div className="panel-row-main">
                                <strong className="panel-row-title">{todo.title}</strong>
                                {dateText && (
                                  <div className="panel-row-sub">
                                    <span className={`panel-task-date ${overdue ? 'is-overdue' : ''}`}>{dateText}</span>
                                  </div>
                                )}
                              </div>
                              {feishuTasks.baseUrl && <ArrowUpRight size={13} className="panel-row-arrow" />}
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {!composing && tab === 'preview' && previewStatus === 'offline' ? (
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
          <div className="panel-preview-wrap" hidden={composing || tab !== 'preview'}>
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
