import { useCallback, useEffect, useRef, useState } from 'react';
import { Archive, ArchiveRestore, ArrowUpRight, Check, ChevronsUpDown, ExternalLink, FileText, Folder, FolderOpen, GitBranch, LoaderCircle, MessageSquare, Play, Plus, RefreshCw, Search, Settings as SettingsIcon, Terminal, Trash2, X } from 'lucide-react';
import type { Board, CcdSessionsSnapshot, FeishuTasksSnapshot, Health, SettingsView, Task, TaskSessionLinksSnapshot, TaskStatus } from '../shared/types';
import { toolLabels } from '../shared/types';
import { api, applyThemeAndZoom, chooseFolder, confirmAction, copyText, currentPageZoom, date, post, removeProject, removeTask, selectProject, setTaskArchived, shortPath, trackUsage } from './api';
import { SessionRow, ToolMark } from './components';
import { TaskEditor } from './editor';
import { TaskDetail } from './details';
import { FeishuTasksView } from './feishu-tasks';
import { getMailBadge, latestAssistantMessage, MailInbox } from './mail';
import { useLang } from './i18n';
import { TrayPanel } from './panel';
import { SessionsForest, type SessionReturnTask } from './sessions';
import { SettingsPage } from './settings';

function cleanPreview(text?: string): string {
  if (!text) return '';
  return text
    .replace(/!\[.*?\]\(.*?\)/g, '[图片]')
    .replace(/[#*`>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitProjectDir(dir: string): { name: string; parent: string } {
  const normalized = dir.replace(/\/+$/, '');
  if (!normalized) return { name: dir || '项目目录', parent: '' };
  const idx = normalized.lastIndexOf('/');
  if (idx < 0) return { name: normalized, parent: '' };
  return {
    name: normalized.slice(idx + 1) || normalized,
    parent: normalized.slice(0, idx) || '/',
  };
}

const columns: { status: TaskStatus; title: string; empty: string }[] = [
  { status: 'todo', title: '待运行', empty: '新建任务，或将需求留在这里' },
  { status: 'doing', title: '执行中', empty: '将待办拖到这里开始运行' },
  { status: 'waiting', title: '待确认', empty: '需要你确认的任务会出现在这里' },
  { status: 'done', title: '已完成', empty: '完成的任务会保留在这里' },
];

export default function App() {
  if (new URLSearchParams(window.location.search).get('mode') === 'panel') {
    return <TrayPanel />;
  }
  return <MainApp />;
}

function MainApp() {
  const [lang] = useLang();
  const isEn = lang === 'en';
  const [board, setBoard] = useState<Board>({ tasks: [], revision: -1 });
  const [ccdSessions, setCcdSessions] = useState<CcdSessionsSnapshot | null>(null);
  const [ccdLoaded, setCcdLoaded] = useState(false);
  const [feishuTasks, setFeishuTasks] = useState<FeishuTasksSnapshot | null>(null);
  const [feishuLoaded, setFeishuLoaded] = useState(false);
  const [taskLinks, setTaskLinks] = useState<TaskSessionLinksSnapshot | null>(null);
  const [selectedFeishuTaskId, setSelectedFeishuTaskId] = useState<string | null>(null);
  const [focusSessionId, setFocusSessionId] = useState<string | null>(null);
  const [sessionReturnTask, setSessionReturnTask] = useState<SessionReturnTask | null>(null);
  const [health, setHealth] = useState<Health>();
  const [settingsView, setSettingsView] = useState<SettingsView>();
  const [view, setView] = useState<'sessions' | 'inbox' | 'board' | 'tasks' | 'settings'>(() => {
    const params = new URLSearchParams(window.location.search);
    const param = params.get('view');
    if (param === 'settings' || param === 'board' || param === 'inbox' || param === 'sessions' || param === 'tasks') return param;
    if (params.get('open')) return 'inbox';
    return 'sessions';
  });
  const [connected, setConnected] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [taskWindowId] = useState<string | undefined>(
    () => new URLSearchParams(window.location.search).get('task') || undefined,
  );
  const [initialInboxTaskId] = useState<string | undefined>(() => {
    const params = new URLSearchParams(window.location.search);
    const v = params.get('view');
    if (v === 'board' || v === 'settings' || params.get('task')) return undefined;
    return params.get('open') || undefined;
  });
  const [selected, setSelected] = useState<string | undefined>(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('task')) return params.get('task') || undefined;
    if (params.get('view') === 'board') return params.get('open') || undefined;
    return undefined;
  });
  const [creating, setCreating] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return !params.get('task') && params.get('create') === '1';
  });
  const [query, setQuery] = useState('');
  const [now, setNow] = useState(Date.now());
  const [toast, setToast] = useState('');
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [dragging, setDragging] = useState<string>();
  const [over, setOver] = useState<TaskStatus>();
  const [busy, setBusy] = useState<string>();
  const [showArchived, setShowArchived] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ task: Task; x: number; y: number }>();
  const modalRef = useRef<HTMLElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const prevViewRef = useRef<'sessions' | 'inbox' | 'board' | 'tasks'>(
    view === 'board' ? 'board' : view === 'inbox' ? 'inbox' : view === 'tasks' ? 'tasks' : 'sessions',
  );
  const ccdSigRef = useRef('');
  const feishuWaitRef = useRef(false);
  const taskLinksSeqRef = useRef(0);
  const projectsWrapRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const editorDirtyRef = useRef(false);
  const backdropDownRef = useRef(false);
  const selectedTask = board.tasks.find(task => task.id === (taskWindowId || selected));
  const overlayOpen = !taskWindowId && (creating || !!selectedTask);
  const activeProjectDir = board.lastProjectDir || board.projectDirs?.[0] || '';

  const handleEditorDirtyChange = useCallback((dirty: boolean) => {
    editorDirtyRef.current = dirty;
  }, []);

  const requestCloseOverlay = useCallback(
    (afterClose?: () => void) => {
      if (taskWindowId) {
        if (!editorDirtyRef.current) {
          window.close();
          window.location.href = '/?view=board';
          return;
        }
        void confirmAction(
          '放弃未保存的修改？',
          '当前表单有尚未保存的内容，关闭后将丢失。',
          '放弃修改',
        ).then(confirmed => {
          if (!confirmed) return;
          editorDirtyRef.current = false;
          window.close();
          window.location.href = '/?view=board';
        });
        return;
      }
      const doClose = () => {
        editorDirtyRef.current = false;
        setCreating(false);
        setSelected(undefined);
        afterClose?.();
      };
      if (!editorDirtyRef.current) {
        doClose();
        return;
      }
      void confirmAction(
        '放弃未保存的修改？',
        '当前表单有尚未保存的内容，关闭后将丢失。',
        '放弃修改',
      ).then(confirmed => {
        if (confirmed) doClose();
      });
    },
    [taskWindowId],
  );

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has('open') || url.searchParams.has('create')) {
      url.searchParams.delete('open');
      url.searchParams.delete('create');
      window.history.replaceState(null, '', url.toString());
    }
  }, []);

  useEffect(() => {
    if (!taskWindowId) return;
    document.title = selectedTask ? `${selectedTask.title} · Loom` : 'Loom · 任务详情';
  }, [taskWindowId, selectedTask?.title]);

  useEffect(() => {
    if (!overlayOpen) return;
    previousFocus.current = document.activeElement as HTMLElement;
    if (!creating) modalRef.current?.focus();
    return () => previousFocus.current?.focus();
  }, [overlayOpen, creating]);

  useEffect(() => { if (selectedTask && !creating) modalRef.current?.focus(); }, [selected, creating, selectedTask]);

  const refresh = useCallback(async () => {
    try {
      const data = await api<Board>('/board');
      setBoard(previous => (previous.revision === data.revision ? previous : data));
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

  const refreshHealth = useCallback(async (force = false) => {
    try {
      const h = await api<Health>(force ? '/health?refresh=1' : '/health');
      setHealth(h);
    } catch {
      // ignore
    }
  }, []);

  const refreshSettings = useCallback(async () => {
    try {
      const sv = await api<SettingsView>('/settings');
      setSettingsView(sv);
      applyThemeAndZoom(sv.theme, sv.textSize);
    } catch {
      // ignore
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
      setCcdLoaded(true);
    } catch {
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
      }));
    } finally {
      setFeishuLoaded(true);
    }
  }, []);

  const refreshTaskLinks = useCallback(async (force = false) => {
    const seq = ++taskLinksSeqRef.current;
    try {
      const data = await api<TaskSessionLinksSnapshot>(force ? '/task-links?refresh=1' : '/task-links');
      if (seq === taskLinksSeqRef.current) {
        setTaskLinks(data);
      }
    } catch {
      // 忽略临时错误，保留已有匹配结果。
    }
  }, []);

  const switchView = useCallback((next: 'sessions' | 'inbox' | 'board' | 'tasks' | 'settings') => {
    trackUsage(`view.${next}`);
    if (next !== 'sessions') {
      setSessionReturnTask(null);
    }
    setView(current => {
      if (next === 'settings' && current !== 'settings') {
        prevViewRef.current = current;
      } else if (next !== 'settings') {
        prevViewRef.current = next;
      }
      return next;
    });
    const url = new URL(window.location.href);
    if (next === 'settings') {
      url.searchParams.set('view', 'settings');
      const savedTab = localStorage.getItem('loom.settingsTab') || 'general';
      if (!url.searchParams.get('tab')) {
        url.searchParams.set('tab', savedTab);
      }
    } else if (next === 'board' || next === 'inbox' || next === 'tasks') {
      url.searchParams.set('view', next);
      url.searchParams.delete('tab');
    } else {
      url.searchParams.delete('view');
      url.searchParams.delete('tab');
    }
    window.history.replaceState(null, '', url.toString());
  }, []);

  const handleJumpSession = useCallback(
    (sessionId: string, fromTask: SessionReturnTask) => {
      setSessionReturnTask(fromTask);
      setFocusSessionId(sessionId);
      setView('sessions');
      prevViewRef.current = 'sessions';
      const url = new URL(window.location.href);
      url.searchParams.delete('view');
      url.searchParams.delete('tab');
      window.history.replaceState(null, '', url.toString());
    },
    [],
  );

  const handleReturnToTask = useCallback(() => {
    if (!sessionReturnTask) return;
    const targetTaskId = sessionReturnTask.id;
    setSessionReturnTask(null);
    setSelectedFeishuTaskId(targetTaskId);
    setView('tasks');
    prevViewRef.current = 'tasks';
    const url = new URL(window.location.href);
    url.searchParams.set('view', 'tasks');
    url.searchParams.delete('tab');
    window.history.replaceState(null, '', url.toString());
  }, [sessionReturnTask]);

  const clearConsumedFocus = useCallback(() => {
    setFocusSessionId(null);
  }, []);

  // 仅当看板存在运行中任务时开启 1 秒耗时计时器，空闲时零前端定时器。
  const hasDoingBoardTask = board.tasks.some(t => t.status === 'doing');
  useEffect(() => {
    if (!hasDoingBoardTask) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasDoingBoardTask]);

  // 改用 SSE 事件推送替代高频轮询；切到后台时断开连接，回到前台或重连时自动同步。
  useEffect(() => {
    let es: EventSource | null = null;
    let openedOnce = false;

    const connectSSE = () => {
      if (es || document.hidden || typeof EventSource === 'undefined') return;
      const source = new EventSource('/api/events');
      source.addEventListener('open', () => {
        if (openedOnce) {
          void refresh();
          void refreshCcdSessions();
          void refreshFeishuTasks(false);
          void refreshTaskLinks(false);
        }
        openedOnce = true;
      });
      source.addEventListener('change', event => {
        const topic = (event as MessageEvent<string>).data;
        if (topic === 'board') {
          void refresh();
        } else if (topic === 'ccd') {
          void refreshCcdSessions();
          void refreshTaskLinks(false);
        } else if (topic === 'feishu') {
          void refreshFeishuTasks(false);
          void refreshTaskLinks(false);
        } else if (topic === 'links') {
          void refreshTaskLinks(false);
        }
      });
      es = source;
    };

    const disconnectSSE = () => {
      if (es) {
        es.close();
        es = null;
      }
    };

    void refresh();
    void refreshCcdSessions();
    void refreshFeishuTasks(false);
    void refreshTaskLinks(false);
    void refreshHealth(false);
    void refreshSettings();
    trackUsage(`view.${view}`);
    if (!document.hidden) connectSSE();

    const onVisibility = () => {
      if (document.hidden) {
        disconnectSSE();
      } else {
        setNow(Date.now());
        void refresh();
        void refreshCcdSessions();
        void refreshFeishuTasks(false);
        void refreshTaskLinks(false);
        connectSSE();
      }
    };
    const onFocus = () => {
      setNow(Date.now());
      void refresh();
      void refreshCcdSessions();
      void refreshFeishuTasks(false);
      void refreshTaskLinks(false);
    };
    const onDevReload = () => {
      void refresh();
      void refreshCcdSessions();
      void refreshFeishuTasks(false);
      void refreshTaskLinks(false);
      void refreshSettings();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener('loom:dev-reload', onDevReload);
    return () => {
      disconnectSSE();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('loom:dev-reload', onDevReload);
    };
  }, [refresh, refreshCcdSessions, refreshFeishuTasks, refreshTaskLinks, refreshHealth, refreshSettings]);

  useEffect(() => {
    if (view === 'tasks') {
      void refreshFeishuTasks(false);
      void refreshTaskLinks(false);
    }
  }, [view, refreshFeishuTasks, refreshTaskLinks]);

  useEffect(() => {
    if (!feishuTasks?.loading || feishuWaitRef.current) return;
    feishuWaitRef.current = true;
    void refreshFeishuTasks(true).finally(() => {
      feishuWaitRef.current = false;
    });
  }, [feishuTasks?.loading, refreshFeishuTasks]);
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(''), 4000); return () => clearTimeout(timer); }, [toast]);
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (taskWindowId || event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === ',') {
        event.preventDefault();
        setProjectsOpen(false);
        setContextMenu(undefined);
        const toggleSettings = () => {
          if (view === 'settings') {
            switchView(prevViewRef.current);
          } else {
            void refreshSettings();
            switchView('settings');
          }
        };
        if (creating || selected) {
          requestCloseOverlay(toggleSettings);
        } else {
          toggleSettings();
        }
        return;
      }
      if (event.key === 'Escape') {
        if (projectsOpen || contextMenu) {
          setProjectsOpen(false);
          setContextMenu(undefined);
        } else if (creating || selected) {
          requestCloseOverlay();
        } else if (view === 'settings') {
          switchView(prevViewRef.current);
        }
      }
    }
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('keydown', key);
    };
  }, [creating, selected, projectsOpen, contextMenu, view, taskWindowId, refreshSettings, switchView, requestCloseOverlay]);

  useEffect(() => {
    if (!contextMenu) return;
    function closeMenu(event: Event) {
      if (event instanceof MouseEvent && contextMenuRef.current?.contains(event.target as Node)) return;
      setContextMenu(undefined);
    }
    document.addEventListener('mousedown', closeMenu);
    window.addEventListener('scroll', closeMenu, true);
    window.addEventListener('resize', closeMenu);
    window.addEventListener('blur', closeMenu);
    return () => {
      document.removeEventListener('mousedown', closeMenu);
      window.removeEventListener('scroll', closeMenu, true);
      window.removeEventListener('resize', closeMenu);
      window.removeEventListener('blur', closeMenu);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!projectsOpen) return;
    function handleOutside(event: MouseEvent) {
      if (projectsWrapRef.current && !projectsWrapRef.current.contains(event.target as Node)) {
        setProjectsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [projectsOpen]);

  async function pickProject(dir: string) {
    const trimmed = dir.trim();
    if (!trimmed) return;
    try {
      const res = await selectProject(trimmed);
      setBoard(current => ({ ...current, lastProjectDir: res.lastProjectDir, projectDirs: res.projectDirs }));
      await refresh();
    } catch (error) {
      setToast((error as Error).message);
    }
  }

  async function deleteProject(dir: string) {
    try {
      const res = await removeProject(dir);
      setBoard(current => ({ ...current, lastProjectDir: res.lastProjectDir, projectDirs: res.projectDirs }));
      await refresh();
    } catch (error) {
      setToast((error as Error).message);
    }
  }

  function open(task: Task) {
    editorDirtyRef.current = false;
    setCreating(false);
    setSelected(task.id);
  }
  function close() {
    requestCloseOverlay();
  }
  function openTaskInNewTab(task: Task) {
    setContextMenu(undefined);
    window.open(`/?task=${encodeURIComponent(task.id)}`, '_blank', 'noopener,noreferrer');
  }
  async function run(task: Task) {
    setBusy(task.id);
    try { await post(`/tasks/${task.id}/run`, { projectDir: task.projectDir || activeProjectDir }); await refresh(); }
    catch (error) { setToast((error as Error).message); }
    finally { setBusy(undefined); }
  }
  async function attach(task: Task, sessionId: string) {
    setBusy(task.id);
    try {
      const result = await post<{ command: string; opened: boolean }>(`/tasks/${task.id}/sessions/${sessionId}/attach`);
      if (!result.opened) { await copyText(result.command); setToast('attach 命令已复制，请在终端执行'); }
      await refresh();
    } catch (error) { setToast((error as Error).message); }
    finally { setBusy(undefined); }
  }

  async function move(task: Task, status: TaskStatus) {
    if (task.status === status) return;
    setBusy(task.id);
    try {
      await post(`/tasks/${task.id}/move`, { status });
      await refresh();
    } catch (error) {
      const msg = (error as Error).message;
      if (status === 'done' && task.status === 'waiting' && msg.includes('查看 diff')) {
        setToast(msg);
        open(task);
      } else {
        setToast(msg);
      }
    } finally {
      setBusy(undefined);
    }
  }

  async function archiveDoneTask(task: Task) {
    setBusy(task.id);
    try {
      const nextArchived = !task.archived;
      // 仅在执行「归档」且尚未生成归档笔记时触发异步归档；「取消归档」绝不反触发 /archive。
      if (nextArchived && task.archive.status !== 'done' && task.archive.status !== 'running') {
        await post(`/tasks/${task.id}/archive`);
      }
      await setTaskArchived(task.id, nextArchived);
      await refresh();
    } catch (error) {
      setToast((error as Error).message);
    } finally {
      setBusy(undefined);
    }
  }

  async function clearDoneTasks(tasksToClear: Task[], hiddenArchivedCount: number) {
    if (!tasksToClear.length) return;
    const runningTasks = tasksToClear.filter(t => t.archive.status === 'running');
    const removable = tasksToClear.filter(t => t.archive.status !== 'running');
    if (!removable.length) {
      setToast(`跳过 ${runningTasks.length} 个正在归档的任务，请等待归档完成后再清除`);
      return;
    }

    const unarchivedCount = removable.filter(t => t.archive.status !== 'done').length;
    const scopeNotes: string[] = [];
    if (query.trim()) scopeNotes.push('仅包含当前搜索匹配项');
    if (!showArchived && hiddenArchivedCount > 0) scopeNotes.push(`已隐藏的 ${hiddenArchivedCount} 个归档任务不受影响`);

    const parts: string[] = [];
    if (unarchivedCount > 0) {
      parts.push(
        `其中 ${unarchivedCount} 个任务尚未完成笔记归档，清除将直接永久删除（不会等待归档；如需保留笔记，请先在任务详情页完成归档）。`,
      );
    } else {
      parts.push(`这 ${removable.length} 个任务均已完成笔记归档，清除后将移除看板记录、运行日志与本地副本，且不可恢复。`);
    }
    if (runningTasks.length > 0) {
      parts.push(`另有 ${runningTasks.length} 个正在归档的任务将自动跳过。`);
    }
    if (scopeNotes.length > 0) {
      parts.push(`当前筛选范围：${scopeNotes.join('，')}。`);
    }

    const confirmed = await confirmAction(
      `清除已完成区的 ${removable.length} 个任务？`,
      parts.join(' '),
      '确认清除',
    );
    if (!confirmed) return;

    setBusy('clear-done');
    const failed: string[] = [];
    for (const task of removable) {
      try {
        await removeTask(task.id);
      } catch {
        failed.push(task.title);
      }
    }
    setSelected(current => (current && removable.some(task => task.id === current) ? undefined : current));
    await refresh();
    setBusy(undefined);

    const clearedCount = removable.length - failed.length;
    const skippedNote = runningTasks.length > 0 ? `，跳过 ${runningTasks.length} 个正在归档的任务` : '';
    setToast(
      failed.length
        ? `已清除 ${clearedCount} 个任务${skippedNote}，${failed.length} 个失败：${failed.join('、')}`
        : `已清除 ${clearedCount} 个已完成任务${skippedNote}`,
    );
  }

  async function deleteTask(task: Task) {
    setContextMenu(undefined);
    const confirmed = await confirmAction(
      `确认删除任务「${task.title}」？`,
      '删除后任务记录、运行日志与本地副本将被移除，且不可恢复。',
      '删除任务',
    );
    if (!confirmed) return;

    setBusy(task.id);
    try {
      await removeTask(task.id);
      if (selected === task.id) setSelected(undefined);
      setBoard(current => ({
        ...current,
        tasks: current.tasks.filter(item => item.id !== task.id),
      }));
      await refresh();
    } catch (error) {
      setToast((error as Error).message);
    } finally {
      setBusy(undefined);
    }
  }

  const filtered = board.tasks.filter(task => [task.title, task.description, task.projectDir, ...task.output.map(file => file.name)].join('\n').toLowerCase().includes(query.toLowerCase()));

  if (taskWindowId) {
    return (
      <div className="task-window-shell">
        {!connected && (
          <div className="connection-banner task-window-banner" role="alert">
            本地服务暂时无法连接。任务数据保存在本机，服务恢复后会自动刷新。
            <button className="text-button" onClick={() => void refresh()}>重试连接</button>
          </div>
        )}
        {!loaded ? (
          <div className="task-window-empty">
            <LoaderCircle size={20} className="spin" />
            <p>加载任务…</p>
          </div>
        ) : selectedTask ? (
          <TaskDetail
            key={selectedTask.id}
            task={selectedTask}
            now={now}
            health={health}
            defaultProjectDir={activeProjectDir}
            projectDirs={board.projectDirs}
            refresh={refresh}
            notify={setToast}
            onDirtyChange={handleEditorDirtyChange}
            close={close}
          />
        ) : (
          <div className="task-window-empty">
            <p>该任务不存在或已被删除</p>
            <button type="button" className="button" onClick={close}>关闭窗口</button>
          </div>
        )}
        {toast && (
          <div className="toast" role="status">
            <span>{toast}</span>
            <button className="icon-button" aria-label="关闭提示" onClick={() => setToast('')}>
              <X size={14} />
            </button>
          </div>
        )}
      </div>
    );
  }

  return <div className={`app-shell ${view === 'inbox' || view === 'sessions' || view === 'tasks' ? 'is-inbox' : ''}`}>
    <header className="app-header">
      <div className="header-left">
        <div className="brand">
          <img className="brand-logo" src="/logo.png" alt="" aria-hidden="true" draggable={false} />
          <h1>Loom</h1>
        </div>
        <span className="header-divider" aria-hidden="true" />
        <div
          className="environment-wrap project-switcher"
          ref={projectsWrapRef}
        >
          <button
            type="button"
            className={`project-trigger ${projectsOpen ? 'open' : ''} ${!activeProjectDir ? 'is-empty' : ''}`}
            onClick={() => setProjectsOpen(!projectsOpen)}
            aria-expanded={projectsOpen}
            aria-haspopup="dialog"
            aria-label={activeProjectDir ? `当前项目：${shortPath(activeProjectDir)}，点击切换项目` : '选择或添加项目目录'}
            title={activeProjectDir || '选择或添加项目目录'}
          >
            <span className="project-trigger-icon" aria-hidden="true">
              <Folder size={13} />
            </span>
            <span className="project-trigger-label">
              {activeProjectDir ? shortPath(activeProjectDir) : (isEn ? 'Select project' : '选择项目')}
            </span>
            <ChevronsUpDown size={13} className="project-trigger-caret" aria-hidden="true" />
          </button>
          {projectsOpen && (
            <div className="environment-panel project-panel" role="dialog" aria-label="切换项目目录">
              <div className="section-heading first">
                <h3>切换项目</h3>
                <button
                  type="button"
                  className="text-button"
                  onClick={() =>
                    void chooseFolder('选择项目目录')
                      .then(dir => {
                        if (dir) {
                          void pickProject(dir);
                          setProjectsOpen(false);
                        }
                      })
                      .catch(error => setToast((error as Error).message))
                  }
                >
                  <FolderOpen size={12} />
                  选择文件夹…
                </button>
              </div>
              {board.projectDirs && board.projectDirs.length > 0 ? (
                <div className="project-dir-list" role="list" aria-label="常用项目目录">
                  {board.projectDirs.map(dir => {
                    const active = activeProjectDir === dir;
                    const { name, parent } = splitProjectDir(dir);
                    return (
                      <button
                        key={dir}
                        type="button"
                        role="listitem"
                        className={`project-dir-row ${active ? 'active' : ''}`}
                        title={dir}
                        onClick={() => {
                          void pickProject(dir);
                          setProjectsOpen(false);
                        }}
                      >
                        <Folder size={13} />
                        <div className="project-dir-text">
                          <strong>{name}</strong>
                          {parent && <small>{parent}</small>}
                        </div>
                        {active && <Check size={13} className="project-dir-check" />}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="muted project-empty">暂未添加项目，点击右上角选择本地项目目录。</p>
              )}
            </div>
          )}
        </div>
      </div>
      <nav className="header-nav" aria-label={isEn ? 'Primary views' : '主视图切换'}>
        <button
          type="button"
          className={view === 'sessions' ? 'on' : ''}
          aria-current={view === 'sessions' ? 'page' : undefined}
          onClick={() => switchView('sessions')}
        >
          {isEn ? 'Sessions' : '会话'}
          {(ccdSessions?.count ?? 0) > 0 && (
            <span className="nav-count">{ccdSessions!.count}</span>
          )}
        </button>
        <button
          type="button"
          className={view === 'inbox' ? 'on' : ''}
          aria-current={view === 'inbox' ? 'page' : undefined}
          onClick={() => switchView('inbox')}
        >
          {isEn ? 'Inbox' : '收件箱'}
          {board.tasks.filter(t => t.status === 'waiting').length > 0 && (
            <span className="nav-badge">{board.tasks.filter(t => t.status === 'waiting').length}</span>
          )}
        </button>
        <button
          type="button"
          className={view === 'board' ? 'on' : ''}
          aria-current={view === 'board' ? 'page' : undefined}
          onClick={() => switchView('board')}
        >
          {isEn ? 'Board' : '看板'}
        </button>
        <button
          type="button"
          className={view === 'tasks' ? 'on' : ''}
          aria-current={view === 'tasks' ? 'page' : undefined}
          onClick={() => switchView('tasks')}
        >
          {isEn ? 'Tasks' : '任务'}
          {(feishuTasks?.tracker?.length ?? 0) > 0 && (
            <span className="nav-count">{feishuTasks!.tracker.length}</span>
          )}
        </button>
      </nav>
      <div className="header-actions">
        {(view === 'board' || view === 'tasks') && (
          <label className="search-field"><Search size={13} /><input aria-label={isEn ? 'Search tasks' : '搜索任务'} placeholder={isEn ? 'Search tasks…' : '搜索任务…'} value={query} onChange={event => setQuery(event.target.value)} />{query && <button className="icon-button" aria-label={isEn ? 'Clear search' : '清空搜索'} onClick={() => setQuery('')}><X size={12} /></button>}</label>
        )}
        <button
          type="button"
          className="button primary small header-dispatch-btn"
          title={isEn ? 'Dispatch new task' : '派发新任务'}
          onClick={() => {
            editorDirtyRef.current = false;
            setCreating(true);
            setSelected(undefined);
          }}
        >
          <Plus size={13} />
          <span>{isEn ? 'New Task' : '派发任务'}</span>
        </button>
        <button
          type="button"
          id="prefs"
          className={`icon-button prefs-button ${view === 'settings' ? 'on' : ''}`}
          title={isEn ? 'Settings (⌘,)' : '设置 (⌘,)'}
          aria-label={isEn ? 'Settings' : '设置'}
          aria-pressed={view === 'settings'}
          onClick={() => {
            if (view === 'settings') {
              switchView(prevViewRef.current);
            } else {
              void refreshSettings();
              switchView('settings');
            }
          }}
        >
          <SettingsIcon size={15} />
        </button>
      </div>
    </header>
    {!connected && <div className="connection-banner" role="alert">本地服务暂时无法连接。任务数据保存在本机，服务恢复后会自动刷新。<button className="text-button" onClick={() => void refresh()}>重试连接</button></div>}
    {view === 'settings' ? (
      <SettingsPage
        settingsView={settingsView}
        health={health}
        projectDirs={board.projectDirs}
        activeProjectDir={activeProjectDir}
        onPickProject={pickProject}
        onDeleteProject={deleteProject}
        onSettingsUpdated={next => {
          setSettingsView(next);
          setBoard(cur => ({ ...cur, settings: next }));
        }}
        onRefreshHealth={() => refreshHealth(true)}
        notify={setToast}
      />
    ) : view === 'sessions' ? (
      <SessionsForest
        snapshot={ccdSessions}
        loaded={ccdLoaded}
        refresh={refreshCcdSessions}
        focusSessionId={focusSessionId}
        returnTask={sessionReturnTask}
        onReturnTask={handleReturnToTask}
        onClearReturnTask={() => setSessionReturnTask(null)}
        onConsumedFocus={clearConsumedFocus}
      />
    ) : view === 'tasks' ? (
      <FeishuTasksView
        snapshot={feishuTasks}
        loaded={feishuLoaded}
        query={query}
        ccdSessions={ccdSessions}
        taskLinks={taskLinks}
        selectedTaskId={selectedFeishuTaskId}
        onSelectTask={setSelectedFeishuTaskId}
        onJumpSession={handleJumpSession}
        onRefresh={refreshFeishuTasks}
        onRefreshLinks={refreshTaskLinks}
        onUpdated={setFeishuTasks}
        notify={setToast}
      />
    ) : view === 'inbox' ? (
      <MailInbox
        tasks={board.tasks}
        loaded={loaded}
        now={now}
        activeProjectDir={activeProjectDir}
        initialTaskId={initialInboxTaskId}
        refresh={refresh}
        notify={setToast}
        onCreate={() => { setCreating(true); setSelected(undefined); }}
        onOpenDetail={open}
      />
    ) : (
    <main className="board" aria-label="任务看板">{columns.map(column => {
      const columnTasks = filtered.filter(task => task.status === column.status);
      const archivedCount = column.status === 'done' ? columnTasks.filter(task => task.archived).length : 0;
      const tasks = column.status === 'done' && !showArchived ? columnTasks.filter(task => !task.archived) : columnTasks;
      return <section key={column.status} className={`board-column ${column.status} ${over === column.status ? 'drop-target' : ''}`} aria-label={column.title} onDragOver={event => { if (dragging) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setOver(column.status); } }} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setOver(undefined); }} onDrop={event => { event.preventDefault(); const task = board.tasks.find(task => task.id === dragging); setDragging(undefined); setOver(undefined); if (task) void move(task, column.status); }}>
        <div className="column-heading">
          <div className="column-title">
            <i />
            <h2>{column.status}</h2>
            <span className="column-label">{column.title}</span>
            <span className="column-count">{tasks.length}</span>
          </div>
          {(column.status === 'todo' || (column.status === 'done' && (archivedCount > 0 || showArchived || tasks.length > 0))) && (
            <div className="column-actions">
              {column.status === 'todo' && (
                <button className="icon-button" aria-label="新建待办任务" onClick={() => { setCreating(true); setSelected(undefined); }}>
                  <Plus size={16} />
                </button>
              )}
              {column.status === 'done' && (archivedCount > 0 || showArchived) && (
                <button
                  type="button"
                  className={`done-filter-badge ${showArchived ? 'active' : ''}`}
                  aria-pressed={showArchived}
                  title={showArchived ? `隐藏已归档任务（${archivedCount}）` : `显示已归档任务（${archivedCount}）`}
                  aria-label={showArchived ? `隐藏已归档任务（${archivedCount}）` : `显示已归档任务（${archivedCount}）`}
                  onClick={() => setShowArchived(!showArchived)}
                >
                  <Archive size={11.5} />
                  <span>归档</span>
                  <span className="column-action-count">{archivedCount}</span>
                </button>
              )}
              {column.status === 'done' && tasks.length > 0 && (
                <button
                  type="button"
                  className="done-clear-button"
                  disabled={!!busy}
                  title={`清除已完成区的 ${tasks.length} 个任务`}
                  aria-label={`清除已完成区的 ${tasks.length} 个任务`}
                  onClick={() => void clearDoneTasks(tasks, archivedCount)}
                >
                  {busy === 'clear-done' ? <LoaderCircle size={11.5} className="spin" /> : <Trash2 size={11.5} />}
                  <span>清除</span>
                </button>
              )}
            </div>
          )}
        </div>
        <div className="column-cards">{!loaded ? <div className="column-empty"><LoaderCircle size={20} className="spin" /><p>加载任务…</p></div> : tasks.length ? tasks.map(task => {
          const sessions = task.sessions.filter(session => session.kind === 'work');
          const taskProject = task.projectDir || activeProjectDir;
          const latestMsg = latestAssistantMessage(task).message;
          const latestReply = latestMsg?.mail?.subject || latestMsg?.mail?.body_md || latestMsg?.text;
          const mailTag = task.status === 'waiting' ? getMailBadge(task, latestMsg?.mail) : undefined;
          const descPreview = cleanPreview(task.description);
          const replyPreview = cleanPreview(latestReply);
          return <article className={`task-card stage-${task.status} ${dragging === task.id ? 'dragging' : ''} ${selected === task.id ? 'selected' : ''} ${task.archived ? 'is-archived' : ''}`} key={task.id} draggable={!busy && task.status !== 'done'} tabIndex={0} role="button" aria-label={`查看任务：${task.title}`} onClick={event => { if (event.ctrlKey || event.button !== 0) return; open(task); }} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); const zoom = currentPageZoom(); const x = Math.max(8, Math.min(event.clientX / zoom, window.innerWidth / zoom - 180)); const y = Math.max(8, Math.min(event.clientY / zoom, window.innerHeight / zoom - 96)); setContextMenu({ task, x, y }); }} onKeyDown={event => { if (event.target === event.currentTarget && ['Enter', ' '].includes(event.key)) { event.preventDefault(); open(task); } }} onDragStart={event => { setContextMenu(undefined); setDragging(task.id); event.dataTransfer.setData('text/plain', task.id); event.dataTransfer.effectAllowed = 'move'; }} onDragEnd={() => { setDragging(undefined); setOver(undefined); }}>
            <div className="card-topline">
              <span className="task-number">#{task.id.slice(0, 6)}</span>
              {task.status === 'done' ? (
                (task.archived || task.archive.status === 'done' || task.archive.status === 'error') && (
                  <span className={`card-status-tag ${task.archived ? 'archived' : task.archive.status === 'done' ? 'obsidian' : 'error'}`}>
                    {task.archived ? '已归档' : task.archive.status === 'done' ? '已存笔记' : '归档失败'}
                  </span>
                )
              ) : mailTag ? (
                <span className={`mail-pill ${mailTag.cls}`}>{mailTag.text}</span>
              ) : (
                <span className="card-type">{task.oneShot ? '一次性' : '持续交流'}</span>
              )}
              <ArrowUpRight size={13} className="card-open" />
            </div>

            <h3>{task.title}</h3>

            {/* TODO：关注任务目标与指令 */}
            {task.status === 'todo' && (
              <>
                {descPreview && <p className="card-description">{descPreview}</p>}
                <div className="card-meta-row">
                  <ToolMark tool={task.tool} />
                  <span className="session-tool">{toolLabels[task.tool]}</span>
                  <span className="mode-label">{task.mode}</span>
                  {taskProject && (
                    <span className="card-project-inline" title={taskProject}>
                      <Folder size={11} />
                      <span>{shortPath(taskProject)}</span>
                    </span>
                  )}
                </div>
                <div className="card-actions">
                  <button className="text-button" disabled={!!busy} onClick={event => { event.stopPropagation(); void run(task); }}>
                    {busy === task.id ? <LoaderCircle size={12} className="spin" /> : <Play size={12} />}
                    运行任务
                  </button>
                  {task.input.length > 0 && (
                    <span className="card-inline-stat">
                      <FileText size={11} />
                      {task.input.length} 个附件
                    </span>
                  )}
                </div>
              </>
            )}

            {/* DOING：关注状态 */}
            {task.status === 'doing' && (
              <>
                {taskProject && (
                  <div className="card-project" title={taskProject}>
                    <Folder size={12} />
                    <span>{shortPath(taskProject)}</span>
                  </div>
                )}
                <div className="card-sessions">
                  {sessions.map(session => (
                    <SessionRow
                      compact
                      key={session.id}
                      session={session}
                      now={now}
                      onAttach={session.mode === 'tmux' ? () => void attach(task, session.id) : undefined}
                    />
                  ))}
                </div>
                {task.error && <p className="card-error" title={task.error}>{task.error}</p>}
              </>
            )}

            {/* WAITING：关注结果或继续交流 */}
            {task.status === 'waiting' && (
              <>
                {(replyPreview || descPreview) && (
                  <p className={`card-description ${replyPreview ? 'is-result-preview' : ''}`}>
                    {replyPreview || descPreview}
                  </p>
                )}
                {sessions.length > 0 && (
                  <div className="card-sessions">
                    {sessions.slice(-1).map(session => (
                      <SessionRow
                        compact
                        key={session.id}
                        session={session}
                        now={now}
                        onAttach={session.mode === 'tmux' ? () => void attach(task, session.id) : undefined}
                      />
                    ))}
                  </div>
                )}
                {task.error && <p className="card-error" title={task.error}>{task.error}</p>}
                <div className="card-actions">
                  <button className="text-button confirm-button" disabled={!!busy} onClick={event => { event.stopPropagation(); void move(task, 'done'); }}>
                    {busy === task.id ? <LoaderCircle size={12} className="spin" /> : <Check size={13} />}
                    确认完成
                  </button>
                  <button className="text-button" onClick={event => { event.stopPropagation(); open(task); }}>
                    <MessageSquare size={12} />
                    继续交流
                  </button>
                </div>
              </>
            )}

            {/* DONE：关注结果 */}
            {task.status === 'done' && (
              <>
                {(replyPreview || descPreview) && (
                  <p className={`card-description ${replyPreview ? 'is-result-preview' : ''}`}>
                    {replyPreview || descPreview}
                  </p>
                )}
                {(task.output.length > 0 || task.git?.status === 'committed') && (
                  <div className="card-done-meta">
                    {task.output.length > 0 && (
                      <span>
                        <FileText size={12} />
                        {task.output.length} 个产出文件
                      </span>
                    )}
                    {task.git?.status === 'committed' && (
                      <span>
                        <GitBranch size={12} />
                        <code>{task.git.hash?.slice(0, 7)}</code>
                      </span>
                    )}
                  </div>
                )}
                <div className="card-actions done-card-actions">
                  <div className="card-tag-group">
                    <button
                      type="button"
                      className={`card-tag-button ${task.archived ? 'active' : ''}`}
                      disabled={!!busy}
                      title={task.archived ? '取消归档，恢复显示在已完成列表' : '归档任务并从看板收起'}
                      onClick={event => { event.stopPropagation(); void archiveDoneTask(task); }}
                    >
                      {busy === task.id ? <LoaderCircle size={11} className="spin" /> : task.archived ? <ArchiveRestore size={11} /> : <Archive size={11} />}
                      {task.archived ? '取消归档' : '归档'}
                    </button>
                    {task.archive.status === 'error' && (
                      <button
                        type="button"
                        className="card-tag-button"
                        disabled={!!busy}
                        title="重试 Obsidian 归档"
                        onClick={event => {
                          event.stopPropagation();
                          setBusy(task.id);
                          void post(`/tasks/${task.id}/archive`)
                            .then(() => refresh())
                            .catch(err => setToast((err as Error).message))
                            .finally(() => setBusy(undefined));
                        }}
                      >
                        <RefreshCw size={11} />
                        重试笔记
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    className="card-tag-button danger"
                    disabled={!!busy}
                    title="删除任务"
                    onClick={event => { event.stopPropagation(); void deleteTask(task); }}
                  >
                    <Trash2 size={11} />
                    删除
                  </button>
                </div>
              </>
            )}
          </article>;
        }) : <div className="column-empty"><span className="empty-symbol">{column.status === 'todo' ? <Plus size={20} /> : column.status === 'doing' ? <Play size={18} /> : column.status === 'waiting' ? <MessageSquare size={19} /> : <Check size={20} />}</span><p>{query ? '没有匹配的任务' : column.status === 'done' && archivedCount > 0 ? `已完成任务均已归档（共 ${archivedCount} 个）` : column.empty}</p>{column.status === 'todo' && !query && <button className="text-button" onClick={() => setCreating(true)}>新建第一个任务 <Plus size={12} /></button>}{column.status === 'done' && !query && archivedCount > 0 && !showArchived && <button className="text-button" onClick={() => setShowArchived(true)}>查看已归档任务 <Archive size={12} /></button>}</div>}</div>
      </section>;
    })}</main>
    )}
    {overlayOpen && (
      <div
        className="new-task-backdrop"
        onPointerDown={event => {
          backdropDownRef.current = event.target === event.currentTarget;
        }}
        onClick={event => {
          if (backdropDownRef.current && event.target === event.currentTarget) {
            requestCloseOverlay();
          }
          backdropDownRef.current = false;
        }}
      >
        <section
          className="new-task-modal"
          ref={modalRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label={creating ? '新建任务' : '任务详情'}
          onClick={event => event.stopPropagation()}
          onKeyDown={event => {
            if (event.key !== 'Tab') return;
            const elements = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled):not([hidden]), textarea:not(:disabled), select:not(:disabled), [contenteditable="true"], a[href], summary')).filter(element => element.offsetParent !== null);
            const first = elements[0]; const last = elements.at(-1);
            if (event.shiftKey && (document.activeElement === first || document.activeElement === modalRef.current)) { event.preventDefault(); last?.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
          }}
        >
          {creating ? (
            <>
              <header className="new-task-modal-header">
                <div className="new-task-modal-title">
                  <span className="eyebrow">NEW TASK</span>
                  <h2>新建任务</h2>
                </div>
                <button className="icon-button close-button" aria-label="关闭新建任务" onClick={close}><X size={18} /></button>
              </header>
              <div className="new-task-modal-body">
                <TaskEditor
                  wide
                  health={health}
                  settings={settingsView || board.settings}
                  defaultProjectDir={activeProjectDir}
                  projectDirs={board.projectDirs}
                  onProjectsChange={() => void refresh()}
                  onDirtyChange={handleEditorDirtyChange}
                  onSaved={task => {
                    editorDirtyRef.current = false;
                    setBoard(current => ({
                      ...current,
                      tasks: current.tasks.some(item => item.id === task.id)
                        ? current.tasks.map(item => (item.id === task.id ? task : item))
                        : [task, ...current.tasks],
                    }));
                    void refresh();
                    setCreating(false);
                    setSelected(undefined);
                  }}
                />
              </div>
            </>
          ) : (
            selectedTask && (
              <TaskDetail
                key={selectedTask.id}
                task={selectedTask}
                now={now}
                health={health}
                defaultProjectDir={activeProjectDir}
                projectDirs={board.projectDirs}
                refresh={refresh}
                notify={setToast}
                onDirtyChange={handleEditorDirtyChange}
                close={close}
              />
            )
          )}
        </section>
      </div>
    )}
    {contextMenu && (
      <div
        ref={contextMenuRef}
        className="task-context-menu"
        role="menu"
        aria-label={`任务操作：${contextMenu.task.title}`}
        style={{ left: contextMenu.x, top: contextMenu.y }}
      >
        <button
          type="button"
          role="menuitem"
          className="task-context-menu-item"
          onClick={() => openTaskInNewTab(contextMenu.task)}
        >
          <ExternalLink size={13} />
          <span>在新标签页打开</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="task-context-menu-item danger"
          disabled={busy === contextMenu.task.id}
          onClick={() => void deleteTask(contextMenu.task)}
        >
          <Trash2 size={13} />
          <span>删除任务</span>
        </button>
      </div>
    )}
    {toast && <div className="toast" role="status"><span>{toast}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setToast('')}><X size={14} /></button></div>}
  </div>;
}
