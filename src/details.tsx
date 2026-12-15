import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUpRight,
  Check,
  Clipboard,
  Download,
  FileText,
  FolderOpen,
  GitBranch,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Send,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  ALL_TOOLS,
  toolLabels,
  type GitReview,
  type Health,
  type Mode,
  type Session,
  type Task,
  type Tool,
} from '../shared/types';
import {
  api,
  chooseFolder,
  confirmAction,
  copyText,
  date,
  openExternal,
  openFolder,
  post,
  removeTask,
  selectProject,
  setTaskArchived,
  stripAnsi,
} from './api';
import { Files, Markdown, SessionRow } from './components';
import { TaskEditor } from './editor';
import { composeOptionReply, MailReportView } from './mail';
import { MarkdownDocumentModal, type MarkdownDocumentTarget } from './markdown-editor/OrcaMarkdownEditor';

interface Props {
  task: Task;
  now: number;
  health?: Health;
  defaultProjectDir?: string;
  projectDirs?: string[];
  refresh: () => Promise<void>;
  notify: (message: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  close: () => void;
}

function extractReadableContent(content: unknown): string[] {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === 'text' && typeof obj.text === 'string' && obj.text.trim()) {
      out.push(obj.text.trim());
    } else if (obj.type === 'tool_use' && typeof obj.name === 'string') {
      const input = obj.input && typeof obj.input === 'object' ? (obj.input as Record<string, unknown>) : undefined;
      const summary =
        (typeof input?.command === 'string' && input.command) ||
        (typeof input?.file_path === 'string' && input.file_path) ||
        (typeof input?.path === 'string' && input.path) ||
        (typeof input?.pattern === 'string' && input.pattern) ||
        '';
      out.push(summary ? `[工具] ${obj.name}: ${summary}` : `[工具] ${obj.name}`);
    }
  }
  return out;
}

// 将 Claude / Codex / Pi 的 JSONL 日志提炼为简洁可读文本行，非 JSON 行原样保留。
function formatReadableLogs(raw: string): string {
  if (!raw) return '';
  const lines = raw.split('\n');
  const out: string[] = [];
  let parsedJsonCount = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('');
      continue;
    }
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
      out.push(line);
      continue;
    }
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      parsedJsonCount++;
      const typ = typeof obj.type === 'string' ? obj.type : '';
      if (typ === 'assistant') {
        const msg = obj.message as Record<string, unknown> | undefined;
        out.push(...extractReadableContent(msg?.content));
      } else if (typ === 'result') {
        const isErr = Boolean(obj.is_error);
        const text = typeof obj.result === 'string' ? obj.result.trim() : '';
        if (text) out.push(isErr ? `[错误] ${text}` : text);
        else if (isErr) out.push('[错误] Agent 报告执行失败');
      } else if (typ === 'item.completed') {
        const item = obj.item as Record<string, unknown> | undefined;
        if (item?.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
          out.push(item.text.trim());
        } else if (item?.type === 'command_execution' && typeof item.command === 'string') {
          out.push(`[命令] ${item.command}`);
        } else if (item?.type === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
          out.push(`[思考] ${item.text.trim()}`);
        }
      } else if (typ === 'message' || typ === 'message_end') {
        const msg = (obj.message as Record<string, unknown> | undefined) || obj;
        if (msg.role === 'assistant') {
          out.push(...extractReadableContent(msg.content));
        }
      } else if (typ === 'text') {
        const part = obj.part as Record<string, unknown> | undefined;
        if (typeof part?.text === 'string' && part.text.trim()) out.push(part.text.trim());
      } else if (typ === 'error' || typ === 'turn.failed') {
        const errMsg =
          (typeof obj.message === 'string' && obj.message) ||
          (typeof (obj.error as Record<string, unknown> | undefined)?.message === 'string' &&
            String((obj.error as Record<string, unknown>).message)) ||
          trimmed;
        out.push(`[错误] ${errMsg}`);
      } else if (typ === 'thread.started' || typ === 'session') {
        out.push('[会话已启动]');
      }
    } catch {
      out.push(line);
    }
  }

  const joined = out.join('\n').trim();
  if (!joined && parsedJsonCount > 0) return raw;
  return joined || raw;
}

export function TaskDetail({
  task,
  now,
  health,
  defaultProjectDir,
  projectDirs,
  refresh,
  notify,
  onDirtyChange,
  close,
}: Props) {
  const [editing, setEditing] = useState(false);
  const workSessions = task.sessions.filter(s => s.kind === 'work');
  const [activeSession, setActiveSession] = useState(workSessions.at(-1)?.id || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const [tool, setTool] = useState(task.tool);
  const [mode, setMode] = useState(task.mode);
  const [message, setMessage] = useState('');
  const [selectedOptionKey, setSelectedOptionKey] = useState<string | null>(null);
  const [logs, setLogs] = useState('');
  const [logError, setLogError] = useState('');
  const [logReadable, setLogReadable] = useState(true);
  const [autoFollow, setAutoFollow] = useState(true);
  const [review, setReview] = useState<GitReview>();
  const [reviewError, setReviewError] = useState('');
  const [reviewLoading, setReviewLoading] = useState(false);
  const [commitMessage, setCommitMessage] = useState(
    `feat: task ${task.title}\n\n- 完成任务 ${task.id} 的改动。`,
  );
  const commitMessageEditedRef = useRef(false);
  const logPreRef = useRef<HTMLPreElement>(null);
  const [docModal, setDocModal] = useState<MarkdownDocumentTarget | null>(null);

  useEffect(() => {
    if (!editing) {
      onDirtyChange?.(false);
    }
  }, [editing, onDirtyChange]);

  useEffect(() => {
    commitMessageEditedRef.current = false;
  }, [task.id]);

  // 用户未手动编辑过 Commit 信息时，随任务标题编辑保持同步。
  useEffect(() => {
    if (!commitMessageEditedRef.current) {
      setCommitMessage(`feat: task ${task.title}\n\n- 完成任务 ${task.id} 的改动。`);
    }
  }, [task.id, task.title]);

  const session =
    workSessions.find(s => s.id === activeSession) || workSessions.at(-1);
  const canReply =
    Boolean(session) &&
    session!.status !== 'running' &&
    !(session!.status === 'ended' && !session!.nativeId);
  const effectiveProjectDir =
    task.projectDir || defaultProjectDir || projectDirs?.[0] || '';
  const latestAnswer = [...workSessions]
    .reverse()
    .flatMap(s => [...s.messages].reverse())
    .find(m => m.role === 'assistant');

  async function perform(action: () => Promise<unknown>, success?: string) {
    setBusy(true);
    setError('');
    try {
      await action();
      await refresh();
      if (success) notify(success);
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function loadReview() {
    setReviewLoading(true);
    setReviewError('');
    try {
      setReview(await api<GitReview>(`/tasks/${task.id}/review`));
    } catch (err) {
      setReview(undefined);
      setReviewError((err as Error).message);
    } finally {
      setReviewLoading(false);
    }
  }

  useEffect(() => {
    if (task.status === 'waiting') {
      void loadReview();
    }
  }, [task.status, task.id, task.git?.hash]);

  // 仅在切换任务或切换 Session 时重置日志，避免状态变更触发闪白。
  useEffect(() => {
    setLogs('');
    setLogError('');
    setAutoFollow(true);
  }, [task.id, session?.id]);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;

    async function load() {
      try {
        const result = await api<{ text: string; truncated: boolean }>(
          `/tasks/${task.id}/sessions/${session!.id}/log`,
        );
        if (!cancelled) {
          const nextText =
            (result.truncated ? '（显示最近 160 KB 日志）\n\n' : '') +
            stripAnsi(result.text);
          // 日志文本未变化时不触发 state 更新，避免破坏用户拖选的文本选区。
          setLogs(prev => (prev === nextText ? prev : nextText));
          setLogError('');
        }
      } catch (err) {
        if (!cancelled) setLogError((err as Error).message);
      }
    }

    void load();
    const onDevReload = () => void load();
    window.addEventListener('loom:dev-reload', onDevReload);
    const interval =
      task.status === 'doing' || session.status === 'running'
        ? setInterval(() => void load(), 2000)
        : undefined;
    return () => {
      cancelled = true;
      window.removeEventListener('loom:dev-reload', onDevReload);
      if (interval) clearInterval(interval);
    };
  }, [task.status, task.id, session?.id, session?.status]);

  const displayedLogs = useMemo(
    () => (logReadable ? formatReadableLogs(logs) : logs),
    [logs, logReadable],
  );

  useEffect(() => {
    if (!autoFollow) return;
    const el = logPreRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [displayedLogs, autoFollow]);

  function handleLogScroll() {
    const el = logPreRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
    setAutoFollow(prev => (prev === nearBottom ? prev : nearBottom));
  }

  function scrollLogToBottom() {
    setAutoFollow(true);
    const el = logPreRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }

  async function attach(selected: Session) {
    await perform(async () => {
      const result = await post<{ opened: boolean; command: string }>(
        `/tasks/${task.id}/sessions/${selected.id}/attach`,
      );
      if (!result.opened) {
        await copyText(result.command);
        notify('attach 命令已复制，请在终端执行');
      }
    });
  }

  async function send() {
    if (!session || !canReply) return;
    const chosen = latestAnswer?.mail?.options?.find(o => o.key === selectedOptionKey);
    const payload = composeOptionReply(chosen, message);
    if (!payload) return;
    if (
      await perform(
        () => post(`/tasks/${task.id}/sessions/${session.id}/chat`, { message: payload }),
        '批复已发送',
      )
    ) {
      setMessage('');
      setSelectedOptionKey(null);
    }
  }

  async function changeTaskProjectDir() {
    let dir: string | undefined;
    try {
      dir = await chooseFolder('选择项目目录');
    } catch (err) {
      setError((err as Error).message);
      return;
    }
    if (!dir) return;
    await perform(async () => {
      await selectProject(dir);
      await api(`/tasks/${task.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ projectDir: dir }),
      });
    });
  }

  function confirmDeleteTask() {
    void confirmAction(
      `确认删除任务「${task.title}」？`,
      '删除后任务记录、运行日志与本地副本将被移除，且不可恢复。',
      '删除任务',
    ).then(confirmed => {
      if (!confirmed) return;
      void perform(async () => {
        await removeTask(task.id);
        close();
      });
    });
  }

  const openFile = (fileId: string) =>
    void perform(() => post(`/tasks/${task.id}/open`, { fileId }));
  const stateLabel = {
    todo: '待运行',
    doing: '执行中',
    waiting: '待确认',
    done: '已完成',
  }[task.status];

  const hasPendingGitChanges = Boolean(
    review?.available && review.files.length > 0,
  );
  const hasCommittedReview = Boolean(
    review?.available && review.committedHash,
  );
  const hasGitReviewBox = Boolean(
    review?.available && (hasPendingGitChanges || hasCommittedReview || review.blocked),
  );
  const hasCommittedGit =
    task.git?.status === 'committed' || task.git?.status === 'error';

  const renderLogSection = (heading: string, liveBadge?: string, emptyText = '暂无日志记录') => (
    <>
      <div className="section-heading">
        <h3>
          {heading} {liveBadge && <span>{liveBadge}</span>}
        </h3>
        <div className="log-toolbar">
          {!autoFollow && displayedLogs && (
            <button
              type="button"
              className="text-button log-follow-btn"
              onClick={scrollLogToBottom}
            >
              <ArrowDown size={12} />
              回到底部
            </button>
          )}
          <button
            type="button"
            className="text-button"
            onClick={() => setLogReadable(v => !v)}
            title={logReadable ? '切换到原始日志输出' : '切换到提炼后的可读日志'}
          >
            {logReadable ? '可读' : '原始'}
          </button>
          <button
            type="button"
            className="text-button"
            disabled={!displayedLogs}
            onClick={() =>
              void copyText(displayedLogs).then(
                () => notify('日志已复制'),
                () => setLogError('复制日志失败'),
              )
            }
          >
            <Clipboard size={12} />
            复制日志
          </button>
        </div>
      </div>
      {logError && <p className="inline-error">{logError}</p>}
      <pre ref={logPreRef} className="log-output" onScroll={handleLogScroll}>
        {displayedLogs || emptyText}
      </pre>
    </>
  );

  const renderDiffLines = (diffText: string) =>
    diffText.split('\n').map((line, index) => (
      <span
        key={index}
        className={
          line.startsWith('+')
            ? 'added'
            : line.startsWith('-')
              ? 'removed'
              : line.startsWith('@@')
                ? 'hunk'
                : ''
        }
      >
        {line || ' '}
        <br />
      </span>
    ));

  return (
    <>
      <div className="drawer-heading">
        <div className="detail-header-main">
          <div className="detail-header-status">
            <span className={`task-status ${task.status}`}>
              <i />
              {task.status} · {stateLabel}
            </span>
            <span>{task.oneShot ? '一次性任务' : '持续交流'}</span>
            <span>创建于 {date(task.createdAt)}</span>
            <span title={task.id}>#{task.id.slice(0, 8)}</span>
          </div>
          <h2>{task.title}</h2>
        </div>
        <button
          className="icon-button close-button"
          aria-label="关闭任务详情"
          onClick={close}
        >
          <X size={19} />
        </button>
      </div>

      <div
        className={`drawer-content ${editing && task.status !== 'done' ? 'is-wide-editor' : ''}`}
      >
        {(error || task.error) && !editing && (
          <div role="alert" className="inline-error">
            {error || task.error}
          </div>
        )}

        {editing ? (
          <TaskEditor
            wide={task.status !== 'done'}
            task={task}
            health={health}
            defaultProjectDir={defaultProjectDir}
            projectDirs={projectDirs}
            onProjectsChange={() => void refresh()}
            onDirtyChange={onDirtyChange}
            onSaved={() => {
              onDirtyChange?.(false);
              setEditing(false);
              void refresh();
            }}
          />
        ) : (
          <>
            {/* ==================== TODO：关注任务目标与指令 ==================== */}
            {task.status === 'todo' && (
              <>
                <div className="section-heading first">
                  <h3>任务目标与指令</h3>
                  <button
                    className="text-button"
                    onClick={() => setEditing(true)}
                  >
                    <Pencil size={13} />
                    编辑任务
                  </button>
                </div>
                <div className="instruction-surface">
                  <Markdown
                    text={
                      task.description ||
                      '暂未填写详细指令，可点击右上角「编辑任务」补充。'
                    }
                  />
                </div>

                {task.input.length > 0 && (
                  <>
                    <div className="section-heading">
                      <h3>
                        输入附件 <span>{task.input.length}</span>
                      </h3>
                    </div>
                    <Files
                      taskId={task.id}
                      files={task.input}
                      open={openFile}
                      editMarkdown={file =>
                        setDocModal({
                          taskId: task.id,
                          fileId: file.id,
                          title: file.name,
                        })
                      }
                    />
                  </>
                )}

                <dl className="properties">
                  <div>
                    <dt>执行工具</dt>
                    <dd>
                      {toolLabels[task.tool]}{' '}
                      <span className="muted">
                        / {task.mode} · {task.oneShot ? '一次性任务' : '持续交流'}
                      </span>
                    </dd>
                  </div>
                  <div>
                    <dt>项目目录</dt>
                    <dd className="path">
                      <span>{effectiveProjectDir || '未选择项目目录'}</span>
                      {effectiveProjectDir && (
                        <button
                          type="button"
                          className="text-button"
                          onClick={() =>
                            void openFolder(effectiveProjectDir).catch(err =>
                              setError((err as Error).message),
                            )
                          }
                        >
                          打开目录
                        </button>
                      )}
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => void changeTaskProjectDir()}
                      >
                        切换目录…
                      </button>
                    </dd>
                  </div>
                </dl>

                <div className="detail-actions">
                  <button
                    className="button primary"
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        const created = await post<Session>(`/tasks/${task.id}/run`, {
                          projectDir: effectiveProjectDir,
                        });
                        setActiveSession(created.id);
                      })
                    }
                  >
                    <Play size={14} />
                    运行任务
                  </button>
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() => setEditing(true)}
                  >
                    <Pencil size={14} />
                    编辑指令
                  </button>
                  <button
                    className="button danger"
                    disabled={busy}
                    onClick={confirmDeleteTask}
                  >
                    <Trash2 size={14} />
                    删除任务
                  </button>
                </div>
              </>
            )}

            {/* ==================== DOING：关注运行状态与实时日志 ==================== */}
            {task.status === 'doing' && (
              <>
                <div className="section-heading first">
                  <h3>
                    运行状态 <span>{workSessions.length}</span>
                  </h3>
                  <button
                    className="text-button"
                    onClick={() => setAdding(!adding)}
                  >
                    <Plus size={14} />
                    再开一个 Agent
                  </button>
                </div>

                {adding && (
                  <div className="add-session">
                    <label>
                      工具
                      <select
                        value={tool}
                        onChange={event => setTool(event.target.value as Tool)}
                      >
                        {ALL_TOOLS.map(item => (
                          <option key={item} value={item}>
                            {toolLabels[item]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      模式
                      <select
                        value={mode}
                        disabled={task.oneShot}
                        onChange={event => setMode(event.target.value as Mode)}
                      >
                        <option value="headless">headless</option>
                        <option value="tmux">tmux</option>
                      </select>
                    </label>
                    <button
                      className="button primary"
                      disabled={busy}
                      onClick={async () => {
                        if (
                          await perform(async () => {
                            const s = await post<Session>(
                              `/tasks/${task.id}/run`,
                              {
                                tool,
                                mode: task.oneShot ? 'headless' : mode,
                                projectDir: effectiveProjectDir,
                              },
                            );
                            setActiveSession(s.id);
                          })
                        ) {
                          setAdding(false);
                        }
                      }}
                    >
                      <Play size={13} />
                      启动
                    </button>
                  </div>
                )}

                {workSessions.length > 1 && (
                  <div className="session-selector">
                    {workSessions.map(s => (
                      <button
                        key={s.id}
                        className={session?.id === s.id ? 'selected' : ''}
                        onClick={() => setActiveSession(s.id)}
                      >
                        <SessionRow session={s} now={now} />
                      </button>
                    ))}
                  </div>
                )}

                {session && (
                  <>
                    <div className="session-status-card">
                      <SessionRow session={session} now={now} />
                      <div className="session-toolbar">
                        <span title={session.nativeId || session.id}>
                          #{session.id.slice(0, 8)}{' '}
                          {session.nativeId
                            ? '· 上下文已建立'
                            : '· 正在初始化会话'}
                        </span>
                        <div>
                          {session.mode === 'tmux' && (
                            <button
                              className="button small"
                              disabled={busy}
                              onClick={() => void attach(session)}
                            >
                              <Terminal size={13} />
                              attach 终端
                            </button>
                          )}
                          {session.status !== 'ended' && (
                            <button
                              className="button small danger"
                              disabled={busy}
                              onClick={() =>
                                void perform(() =>
                                  post(
                                    `/tasks/${task.id}/sessions/${session.id}/stop`,
                                  ),
                                )
                              }
                            >
                              <Square size={11} />
                              停止运行
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    {session.mode === 'tmux' && session.tool === 'codex' && (
                      <p className="context-note">
                        首次使用请 attach，在 Codex 中通过 <code>/hooks</code>{' '}
                        信任看板回报 Hook。之后，终端输入与每轮停止会同步到看板。
                      </p>
                    )}
                    {session.error && (
                      <div className="inline-error">{session.error}</div>
                    )}

                    {session.messages.length > 0 && (
                      <div className="conversation">
                        {session.messages.map(item => (
                          <article
                            key={item.id}
                            className={`message ${item.role}`}
                          >
                            <div className="message-meta">
                              <strong>
                                {item.role === 'user'
                                  ? '你'
                                  : toolLabels[session.tool]}
                              </strong>
                              <time>{date(item.at)}</time>
                            </div>
                            <Markdown text={item.text} />
                          </article>
                        ))}
                      </div>
                    )}

                    {renderLogSection('实时运行日志', '自动刷新', '正在等待 Agent 输出日志…')}
                  </>
                )}

                {task.output.length > 0 && (
                  <>
                    <div className="section-heading">
                      <h3>
                        已生成文件 <span>{task.output.length}</span>
                      </h3>
                    </div>
                    <Files
                      taskId={task.id}
                      files={task.output}
                      open={openFile}
                      editMarkdown={file =>
                        setDocModal({
                          taskId: task.id,
                          fileId: file.id,
                          title: file.name,
                        })
                      }
                    />
                  </>
                )}

                <details className="stage-fold">
                  <summary>
                    查看任务目标与指令
                    {task.input.length > 0
                      ? ` · ${task.input.length} 个输入附件`
                      : ''}
                  </summary>
                  <div className="stage-fold-body">
                    <Markdown
                      text={task.description || '暂未填写详细需求。'}
                    />
                    {task.input.length > 0 && (
                      <>
                        <div className="section-heading">
                          <h3>
                            输入附件 <span>{task.input.length}</span>
                          </h3>
                        </div>
                        <Files
                          taskId={task.id}
                          files={task.input}
                          open={openFile}
                          editMarkdown={file =>
                            setDocModal({
                              taskId: task.id,
                              fileId: file.id,
                              title: file.name,
                            })
                          }
                        />
                      </>
                    )}
                  </div>
                </details>
              </>
            )}

            {/* ==================== WAITING：关注结果、继续交流与确认 ==================== */}
            {task.status === 'waiting' && (
              <>
                <div className="section-heading first">
                  <h3>{latestAnswer ? '本轮结果' : '执行状态'}</h3>
                  {latestAnswer && (
                    <button
                      className="text-button"
                      onClick={() =>
                        void copyText(latestAnswer.text).then(() =>
                          notify('结果已复制'),
                        )
                      }
                    >
                      <Clipboard size={13} />
                      复制结果
                    </button>
                  )}
                </div>

                {latestAnswer ? (
                  <MailReportView
                    task={task}
                    message={latestAnswer}
                    selectedOptionKey={canReply ? selectedOptionKey : null}
                    onSelectOption={setSelectedOptionKey}
                    optionsDisabled={!canReply}
                    openFile={openFile}
                  />
                ) : (
                  <p className="muted empty-line">
                    Agent 已停止或正在等待输入，可在下方继续发送消息，或展开运行日志查看详情。
                  </p>
                )}

                {!latestAnswer && task.output.length > 0 && (
                  <>
                    <div className="section-heading">
                      <h3>
                        产出文件 <span>{task.output.length}</span>
                      </h3>
                    </div>
                    <Files
                      taskId={task.id}
                      files={task.output}
                      open={openFile}
                      editMarkdown={file =>
                        setDocModal({
                          taskId: task.id,
                          fileId: file.id,
                          title: file.name,
                        })
                      }
                    />
                  </>
                )}

                {/* 继续交流区 */}
                <div className="section-heading">
                  <h3>继续交流</h3>
                  <div className="inline-heading-actions">
                    {session &&
                      (session.mode === 'tmux' ||
                        (session.status === 'ended' && session.nativeId)) && (
                        <button
                          className="text-button"
                          disabled={busy}
                          onClick={() => void attach(session)}
                        >
                          <Terminal size={13} />
                          attach 终端
                        </button>
                      )}
                    <button
                      className="text-button"
                      onClick={() => setAdding(!adding)}
                    >
                      <Plus size={14} />
                      再开一个 Agent
                    </button>
                  </div>
                </div>

                {adding && (
                  <div className="add-session">
                    <label>
                      工具
                      <select
                        value={tool}
                        onChange={event => setTool(event.target.value as Tool)}
                      >
                        {ALL_TOOLS.map(item => (
                          <option key={item} value={item}>
                            {toolLabels[item]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      模式
                      <select
                        value={mode}
                        disabled={task.oneShot}
                        onChange={event => setMode(event.target.value as Mode)}
                      >
                        <option value="headless">headless</option>
                        <option value="tmux">tmux</option>
                      </select>
                    </label>
                    <button
                      className="button primary"
                      disabled={busy}
                      onClick={async () => {
                        if (
                          await perform(async () => {
                            const s = await post<Session>(
                              `/tasks/${task.id}/run`,
                              {
                                tool,
                                mode: task.oneShot ? 'headless' : mode,
                                projectDir: effectiveProjectDir,
                              },
                            );
                            setActiveSession(s.id);
                          })
                        ) {
                          setAdding(false);
                        }
                      }}
                    >
                      <Play size={13} />
                      启动
                    </button>
                  </div>
                )}

                {workSessions.length > 1 && (
                  <div className="session-selector">
                    {workSessions.map(s => (
                      <button
                        key={s.id}
                        className={session?.id === s.id ? 'selected' : ''}
                        onClick={() => setActiveSession(s.id)}
                      >
                        <SessionRow session={s} now={now} />
                      </button>
                    ))}
                  </div>
                )}

                {canReply && session ? (
                  <div className="chat-composer">
                    <textarea
                      aria-label="发给 Agent 的消息"
                      placeholder="补充要求或继续追问（发送后自动继续执行）…"
                      rows={3}
                      value={message}
                      disabled={busy || !canReply}
                      onChange={event => setMessage(event.target.value)}
                      onKeyDown={event => {
                        if (
                          (event.metaKey || event.ctrlKey) &&
                          event.key === 'Enter' &&
                          !event.nativeEvent.isComposing
                        ) {
                          event.preventDefault();
                          void send();
                        }
                      }}
                    />
                    <div>
                      <small>
                        {selectedOptionKey
                          ? `已选方案 ${selectedOptionKey} · ⌘ / Ctrl + Enter 发送`
                          : '⌘ / Ctrl + Enter 发送'}
                      </small>
                      <button
                        className="button small primary"
                        disabled={
                          busy ||
                          !canReply ||
                          (!message.trim() && !selectedOptionKey)
                        }
                        onClick={() => void send()}
                      >
                        <Send size={13} />
                        批复并继续
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="chat-ended-bar">
                    <span className="muted">
                      {session?.status === 'running'
                        ? 'Agent 正在执行中，请等待本轮结束。'
                        : '当前会话已结束，可重新运行'}
                    </span>
                    {session?.status !== 'running' && (
                      <button
                        type="button"
                        className="button small primary"
                        disabled={busy}
                        onClick={() =>
                          void perform(
                            async () => {
                              const created = await post<Session>(`/tasks/${task.id}/run`, {
                                projectDir: effectiveProjectDir,
                              });
                              setActiveSession(created.id);
                            },
                            '已重新运行任务',
                          )
                        }
                      >
                        <RotateCw size={12.5} />
                        重新运行
                      </button>
                    )}
                  </div>
                )}

                {/* 确认完成区：仅在存在 Git 改动或提交记录时展示 Git 控件 */}
                <div className="confirmation">
                  {reviewError && (
                    <div role="alert" className="inline-error">
                      {reviewError}
                    </div>
                  )}

                  {hasCommittedGit && task.git && (
                    <div className="git-result">
                      <GitBranch size={16} />
                      <div>
                        <strong>
                          {task.git.status === 'committed'
                            ? `${task.git.automatic ? '自动' : '手动'}提交 · ${task.git.hash?.slice(0, 8)}`
                            : task.git.message || task.git.error}
                        </strong>
                        {task.git.status === 'committed' && (
                          <p>{task.git.message}</p>
                        )}
                      </div>
                    </div>
                  )}

                  {hasGitReviewBox && review && (
                    <div className="waiting-git-box">
                      <div className="repo-heading">
                        <GitBranch size={14} />
                        <strong>{review.branch || 'detached HEAD'}</strong>
                        <code>{review.head?.slice(0, 8)}</code>
                        <span>
                          {hasPendingGitChanges && hasCommittedReview
                            ? `${review.files.length} 个未提交 · 已有提交 ${review.committedHash?.slice(0, 7)}`
                            : hasPendingGitChanges
                              ? `${review.files.length} 个未提交改动文件`
                              : hasCommittedReview
                                ? `已提交 ${review.committedHash?.slice(0, 7)}（${review.committedFiles?.length || 0} 个文件）`
                                : 'Git 状态受限'}
                        </span>
                        <button
                          type="button"
                          className="text-button"
                          disabled={reviewLoading || busy}
                          onClick={() => void loadReview()}
                        >
                          <RefreshCw
                            size={12}
                            className={reviewLoading ? 'spin' : ''}
                          />
                          刷新
                        </button>
                      </div>
                      {review.blocked && (
                        <div className="inline-error">{review.blocked}</div>
                      )}
                      {hasCommittedReview && (
                        <div className="git-committed-summary">
                          <strong>
                            Agent 已提交 <code>{review.committedHash?.slice(0, 8)}</code>
                          </strong>
                          {review.committedMessage && (
                            <p>{review.committedMessage.split('\n')[0]}</p>
                          )}
                          {review.committedDiff && (
                            <details className="stage-fold diff-fold">
                              <summary>
                                查看已提交改动 diff（{review.committedFiles?.length || 0} 个文件）
                              </summary>
                              <pre className="diff-output">
                                {renderDiffLines(review.committedDiff)}
                              </pre>
                            </details>
                          )}
                        </div>
                      )}
                      {review.excluded.length > 0 && (
                        <p className="context-note">
                          运行前已有的改动会保留：{review.excluded.join('、')}
                        </p>
                      )}
                      {hasPendingGitChanges && review.diff && (
                        <details className="stage-fold diff-fold">
                          <summary>查看未提交改动 diff（{review.files.length} 个文件）</summary>
                          <pre className="diff-output">
                            {renderDiffLines(review.diff)}
                          </pre>
                        </details>
                      )}
                      {hasPendingGitChanges && (
                        <label className="field">
                          <span>Commit 信息</span>
                          <textarea
                            rows={3}
                            value={commitMessage}
                            onChange={event => {
                              commitMessageEditedRef.current = true;
                              setCommitMessage(event.target.value);
                            }}
                            disabled={busy}
                          />
                        </label>
                      )}
                    </div>
                  )}

                  <div className="confirmation-actions">
                    {hasPendingGitChanges && review ? (
                      <>
                        <button
                          className="button primary"
                          disabled={
                            busy ||
                            reviewLoading ||
                            !!review.blocked ||
                            !commitMessage.trim()
                          }
                          onClick={() =>
                            void perform(() =>
                              post(`/tasks/${task.id}/complete`, {
                                token: review.token,
                                action: 'commit',
                                message: commitMessage,
                              }),
                            )
                          }
                        >
                          <GitBranch size={14} />
                          提交改动并完成
                        </button>
                        <button
                          className="button"
                          disabled={
                            busy ||
                            reviewLoading ||
                            !!review.blocked ||
                            !commitMessage.trim() ||
                            !health?.tools.gh.available
                          }
                          title={
                            !health?.tools.gh.available
                              ? '需要安装并登录 gh'
                              : '推送当前任务分支并创建或关联 PR'
                          }
                          onClick={() =>
                            void perform(() =>
                              post(`/tasks/${task.id}/complete`, {
                                token: review.token,
                                action: 'pr',
                                message: commitMessage,
                              }),
                            )
                          }
                        >
                          <GitBranch size={14} />
                          提交并创建 PR
                        </button>
                        <button
                          className="button"
                          disabled={busy || reviewLoading}
                          onClick={() =>
                            void perform(() =>
                              post(`/tasks/${task.id}/complete`, {
                                token: review.token,
                                action: 'none',
                                message: commitMessage,
                              }),
                            )
                          }
                        >
                          <Check size={14} />
                          仅确认完成
                        </button>
                      </>
                    ) : hasCommittedReview && review ? (
                      <>
                        <button
                          className="button primary"
                          disabled={busy || reviewLoading}
                          onClick={() =>
                            void perform(() =>
                              post(`/tasks/${task.id}/complete`, {
                                token: review.token,
                                action: 'none',
                                message: commitMessage,
                              }),
                            )
                          }
                        >
                          <Check size={14} />
                          {busy ? '处理中…' : '确认完成'}
                        </button>
                        <button
                          className="button"
                          disabled={
                            busy ||
                            reviewLoading ||
                            !!review.blocked ||
                            !health?.tools.gh.available
                          }
                          title={
                            !health?.tools.gh.available
                              ? '需要安装并登录 gh'
                              : '推送当前任务分支并创建或关联 PR'
                          }
                          onClick={() =>
                            void perform(() =>
                              post(`/tasks/${task.id}/complete`, {
                                token: review.token,
                                action: 'pr',
                                message: commitMessage,
                              }),
                            )
                          }
                        >
                          <GitBranch size={14} />
                          推送并创建 PR
                        </button>
                      </>
                    ) : (
                      <button
                        className="button primary"
                        disabled={busy || reviewLoading}
                        onClick={() =>
                          void perform(() =>
                            post(`/tasks/${task.id}/complete`, {
                              token: review?.token || '',
                              action: 'none',
                              message: commitMessage,
                            }),
                          )
                        }
                      >
                        <Check size={14} />
                        {busy ? '处理中…' : '确认完成'}
                      </button>
                    )}
                    <button
                      className="button"
                      disabled={busy}
                      onClick={() => setEditing(true)}
                    >
                      <Pencil size={14} />
                      编辑任务
                    </button>
                  </div>
                </div>

                {/* 折叠次要信息：对话历史、任务指令与运行日志 */}
                {session && session.messages.length > 1 && (
                  <details className="stage-fold">
                    <summary>
                      查看完整对话记录（{session.messages.length} 条）
                    </summary>
                    <div className="stage-fold-body">
                      <div className="conversation">
                        {session.messages.map(item => (
                          <article
                            key={item.id}
                            className={`message ${item.role}`}
                          >
                            <div className="message-meta">
                              <strong>
                                {item.role === 'user'
                                  ? '你'
                                  : toolLabels[session.tool]}
                              </strong>
                              <time>{date(item.at)}</time>
                            </div>
                            <Markdown text={item.text} />
                          </article>
                        ))}
                      </div>
                    </div>
                  </details>
                )}

                <details className="stage-fold">
                  <summary>查看任务指令与运行日志</summary>
                  <div className="stage-fold-body">
                    <div className="section-heading first">
                      <h3>任务指令</h3>
                    </div>
                    <Markdown
                      text={task.description || '暂未填写详细需求。'}
                    />
                    {task.input.length > 0 && (
                      <>
                        <div className="section-heading">
                          <h3>
                            输入附件 <span>{task.input.length}</span>
                          </h3>
                        </div>
                        <Files
                          taskId={task.id}
                          files={task.input}
                          open={openFile}
                          editMarkdown={file =>
                            setDocModal({
                              taskId: task.id,
                              fileId: file.id,
                              title: file.name,
                            })
                          }
                        />
                      </>
                    )}
                    {session && renderLogSection('运行日志', undefined, '等待日志输出…')}
                  </div>
                </details>
              </>
            )}

            {/* ==================== DONE：最突出显示结果 ==================== */}
            {task.status === 'done' && (
              <>
                <div className="section-heading first">
                  <h3>结果</h3>
                  {latestAnswer && (
                    <button
                      className="text-button"
                      onClick={() =>
                        void copyText(latestAnswer.text).then(() =>
                          notify('结果已复制'),
                        )
                      }
                    >
                      <Clipboard size={13} />
                      复制结果
                    </button>
                  )}
                </div>

                {latestAnswer ? (
                  <MailReportView
                    task={task}
                    message={latestAnswer}
                    selectedOptionKey={null}
                    openFile={openFile}
                  />
                ) : (
                  task.output.length === 0 && (
                    <p className="muted empty-line">
                      暂无文本回答记录，可展开下方执行记录查看日志。
                    </p>
                  )
                )}

                {!latestAnswer && task.output.length > 0 && (
                  <>
                    <div className="section-heading">
                      <h3>
                        产出文件 <span>{task.output.length}</span>
                      </h3>
                    </div>
                    <Files
                      taskId={task.id}
                      files={task.output}
                      open={openFile}
                      editMarkdown={file =>
                        setDocModal({
                          taskId: task.id,
                          fileId: file.id,
                          title: file.name,
                        })
                      }
                    />
                  </>
                )}

                {/* 按需展示：仅在实际产生 Git 提交或报错时显示 */}
                {hasCommittedGit && task.git && (
                  <div className="git-result done-git-result">
                    <GitBranch size={16} />
                    <div>
                      <strong>
                        {task.git.status === 'committed'
                          ? `${task.git.automatic ? '自动' : '手动'}提交 · ${task.git.hash?.slice(0, 8)}`
                          : task.git.message || task.git.error}
                      </strong>
                      {task.git.status === 'committed' && (
                        <p>{task.git.message}</p>
                      )}
                      {task.git.url && (
                        <a
                          href={task.git.url}
                          onClick={event => {
                            event.preventDefault();
                            void openExternal(task.git!.url!);
                          }}
                        >
                          查看 commit <ArrowUpRight size={12} />
                        </a>
                      )}
                      {task.git.prUrl && (
                        <a
                          href={task.git.prUrl}
                          onClick={event => {
                            event.preventDefault();
                            void openExternal(task.git!.prUrl!);
                          }}
                        >
                          查看 PR <ArrowUpRight size={12} />
                        </a>
                      )}
                    </div>
                  </div>
                )}

                {/* 按需展示：Obsidian 归档笔记状态与快捷操作 */}
                {task.archive.status !== 'idle' && (
                  <div className="done-archive-bar">
                    <div className="done-archive-info">
                      {task.archive.status === 'running' ? (
                        <LoaderCircle size={16} className="spin" />
                      ) : task.archive.status === 'done' ? (
                        <FileText size={16} />
                      ) : (
                        <Archive size={16} />
                      )}
                      <div>
                        <strong>
                          {task.archive.status === 'running'
                            ? '正在生成 Obsidian 归档笔记…'
                            : task.archive.status === 'done'
                              ? '已生成 Obsidian 归档笔记'
                              : '归档笔记生成失败'}
                        </strong>
                        {task.archive.path && (
                          <small className="path">{task.archive.path}</small>
                        )}
                        {task.archive.error && (
                          <small className="danger">{task.archive.error}</small>
                        )}
                      </div>
                    </div>
                    <div className="done-archive-actions">
                      {task.archive.status === 'done' && (
                        <>
                          <button
                            className="button small"
                            disabled={busy}
                            onClick={() =>
                              setDocModal({
                                taskId: task.id,
                                archive: true,
                                title: task.title + ' · 归档笔记',
                              })
                            }
                          >
                            <Pencil size={13} />
                            查看/编辑笔记
                          </button>
                          <button
                            className="button small"
                            disabled={busy}
                            onClick={() =>
                              void perform(() =>
                                post(`/tasks/${task.id}/open`, {
                                  archive: true,
                                }),
                              )
                            }
                          >
                            <FolderOpen size={13} />
                            外部打开
                          </button>
                          <a
                            className="button small"
                            href={`/api/tasks/${task.id}/archive`}
                          >
                            <Download size={13} />
                            下载
                          </a>
                          <button
                            className="icon-button"
                            title="复制笔记路径"
                            aria-label="复制笔记路径"
                            onClick={() => {
                              void copyText(task.archive.path!).then(
                                () => notify('笔记路径已复制'),
                                () => setError('复制失败，请手动复制路径。'),
                              );
                            }}
                          >
                            <Clipboard size={14} />
                          </button>
                        </>
                      )}
                      {task.archive.status === 'error' && (
                        <>
                          <button
                            className="button small primary"
                            disabled={busy}
                            onClick={() =>
                              void perform(() =>
                                post(`/tasks/${task.id}/archive`),
                              )
                            }
                          >
                            <RefreshCw size={13} />
                            重试归档
                          </button>
                          <button
                            className="button small"
                            onClick={() => setEditing(true)}
                          >
                            修改归档目录
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                )}

                {/* 折叠收纳原始任务指令与对话/日志记录 */}
                <details className="stage-fold">
                  <summary>
                    查看任务指令与执行过程
                    {workSessions.length > 0
                      ? `（${workSessions.length} 个 Session）`
                      : ''}
                  </summary>
                  <div className="stage-fold-body">
                    <div className="section-heading first">
                      <h3>任务指令</h3>
                    </div>
                    <Markdown
                      text={task.description || '暂未填写详细需求。'}
                    />
                    {task.input.length > 0 && (
                      <>
                        <div className="section-heading">
                          <h3>
                            输入附件 <span>{task.input.length}</span>
                          </h3>
                        </div>
                        <Files
                          taskId={task.id}
                          files={task.input}
                          open={openFile}
                          editMarkdown={file =>
                            setDocModal({
                              taskId: task.id,
                              fileId: file.id,
                              title: file.name,
                            })
                          }
                        />
                      </>
                    )}
                    {session && session.messages.length > 0 && (
                      <>
                        <div className="section-heading">
                          <h3>对话记录</h3>
                        </div>
                        <div className="conversation">
                          {session.messages.map(item => (
                            <article
                              key={item.id}
                              className={`message ${item.role}`}
                            >
                              <div className="message-meta">
                                <strong>
                                  {item.role === 'user'
                                    ? '你'
                                    : toolLabels[session.tool]}
                                </strong>
                                <time>{date(item.at)}</time>
                              </div>
                              <Markdown text={item.text} />
                            </article>
                          ))}
                        </div>
                      </>
                    )}
                    {session && renderLogSection('运行日志', undefined, '暂无日志记录')}
                  </div>
                </details>

                <div className="detail-actions">
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        const nextArchived = !task.archived;
                        if (
                          nextArchived &&
                          task.archive.status !== 'done' &&
                          task.archive.status !== 'running'
                        ) {
                          await post(`/tasks/${task.id}/archive`);
                        }
                        await setTaskArchived(task.id, nextArchived);
                      })
                    }
                  >
                    {task.archived ? (
                      <ArchiveRestore size={14} />
                    ) : (
                      <Archive size={14} />
                    )}
                    {task.archived ? '取消归档' : '归档任务'}
                  </button>
                  <button
                    className="button danger"
                    disabled={busy}
                    onClick={confirmDeleteTask}
                  >
                    <Trash2 size={14} />
                    删除任务
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </div>
      {docModal && (
        <MarkdownDocumentModal
          target={docModal}
          onClose={() => setDocModal(null)}
          notify={notify}
          onSaved={() => void refresh()}
        />
      )}
    </>
  );
}
