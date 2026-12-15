import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, FileText, LoaderCircle, Play, Plus, RotateCw, Send, Square } from 'lucide-react';
import type { MailOption, MailReport, Message, Session, Task } from '../shared/types';
import { date, post } from './api';
import { Files, Markdown, SessionRow } from './components';

type MailFolder = 'inbox' | 'doing' | 'todo' | 'done';

const FOLDER_LABELS: Record<MailFolder, string> = {
  inbox: '待处理',
  doing: '执行中',
  todo: '待运行',
  done: '已完成',
};

export function latestAssistantMessage(task: Task): { session?: Session; message?: Message } {
  const work = task.sessions.filter(s => s.kind === 'work');
  for (let i = work.length - 1; i >= 0; i--) {
    const s = work[i];
    for (let j = s.messages.length - 1; j >= 0; j--) {
      if (s.messages[j].role === 'assistant') {
        return { session: s, message: s.messages[j] };
      }
    }
  }
  return { session: work.at(-1), message: undefined };
}

export function getMailBadge(task: Task, mail?: MailReport): { cls: string; text: string; spin?: boolean } {
  if (task.status === 'doing') return { cls: 'running', text: '执行中', spin: true };
  if (task.status === 'todo') return { cls: 'todo', text: '待运行' };
  if (task.status === 'done') return { cls: 'delivery', text: '已完成' };
  if (task.error || mail?.mail_type === 'error') return { cls: 'error', text: '阻塞' };
  if (mail?.mail_type === 'delivery') return { cls: 'delivery', text: '已交付' };
  return { cls: 'decision', text: '待拍板' };
}

export function composeOptionReply(option: MailOption | undefined, extra: string): string {
  const trimmed = extra.trim();
  if (!option) return trimmed;
  const head = `选择方案 ${option.key}：${option.label}`;
  return trimmed ? `${head}\n\n${trimmed}` : head;
}

interface MailReportViewProps {
  task: Task;
  message?: Message;
  selectedOptionKey: string | null;
  onSelectOption?: (key: string | null) => void;
  optionsDisabled?: boolean;
  afterAnchors?: ReactNode;
  openFile: (fileId: string) => void;
}

export function MailReportView({
  task,
  message,
  selectedOptionKey,
  onSelectOption,
  optionsDisabled = false,
  afterAnchors,
  openFile,
}: MailReportViewProps) {
  const mail = message?.mail;
  const overallGoal = mail?.overall_goal || task.title;
  const shortContext = mail?.short_term_context || '';
  const bodyMd = mail?.body_md || message?.text || '';
  const options = mail?.options || [];

  return (
    <div className="mail-report-view">
      <div className="mail-anchors">
        <div className="mail-anchor-box">
          <span className="mail-anchor-label">整体目标</span>
          <div className="mail-anchor-text">{overallGoal}</div>
        </div>
        {shortContext && (
          <div className="mail-anchor-box">
            <span className="mail-anchor-label">当前进度</span>
            <div className="mail-anchor-text">{shortContext}</div>
          </div>
        )}
      </div>

      {afterAnchors}

      {(bodyMd || task.output.length > 0 || options.length > 0) && (
        <div className="mail-card">
          {bodyMd && <Markdown text={bodyMd} />}

          {task.output.length > 0 && (
            <div className="mail-attachments">
              <Files taskId={task.id} files={task.output} open={openFile} />
            </div>
          )}

          {options.length > 0 && onSelectOption && (
            <div className="mail-options">
              {options.map(opt => {
                const selected = selectedOptionKey === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    disabled={optionsDisabled}
                    className={`mail-option-btn ${selected ? 'selected' : ''}`}
                    onClick={() => onSelectOption(selected ? null : opt.key)}
                  >
                    <span className="mail-opt-key">{opt.key}</span>
                    <div className="mail-opt-main">
                      <div className="mail-opt-label">
                        <span>{opt.label}</span>
                        {opt.recommended && <span className="mail-opt-rec">推荐</span>}
                      </div>
                      {opt.detail && <div className="mail-opt-detail">{opt.detail}</div>}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface MailInboxProps {
  tasks: Task[];
  loaded: boolean;
  now: number;
  activeProjectDir: string;
  initialTaskId?: string;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
  onCreate: () => void;
  onOpenDetail: (task: Task) => void;
}

export function MailInbox({
  tasks,
  loaded,
  now,
  activeProjectDir,
  initialTaskId,
  refresh,
  notify,
  onCreate,
  onOpenDetail,
}: MailInboxProps) {
  const [folder, setFolder] = useState<MailFolder>('inbox');
  const [folderOpen, setFolderOpen] = useState(false);
  const [activeId, setActiveId] = useState(initialTaskId || '');
  const appliedInitialRef = useRef<string | undefined>(undefined);
  const [selectedOptionKey, setSelectedOptionKey] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const folderRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!initialTaskId || appliedInitialRef.current === initialTaskId) return;
    const target = tasks.find(t => t.id === initialTaskId);
    if (!target) return;
    appliedInitialRef.current = initialTaskId;
    setFolder(target.status === 'waiting' ? 'inbox' : target.status);
    setActiveId(target.id);
  }, [initialTaskId, tasks]);

  const byFolder = (f: MailFolder) => {
    if (f === 'inbox') return tasks.filter(t => t.status === 'waiting');
    return tasks.filter(t => t.status === f);
  };

  const counts: Record<MailFolder, number> = {
    inbox: byFolder('inbox').length,
    doing: byFolder('doing').length,
    todo: byFolder('todo').length,
    done: byFolder('done').length,
  };

  const visibleTasks = [...byFolder(folder)].sort(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  );
  const activeTask = visibleTasks.find(t => t.id === activeId) || visibleTasks[0];
  const { session: activeSession, message: latestMsg } = activeTask
    ? latestAssistantMessage(activeTask)
    : { session: undefined, message: undefined };

  useEffect(() => {
    if (activeTask && activeTask.id !== activeId) setActiveId(activeTask.id);
  }, [activeTask, activeId]);

  useEffect(() => {
    setSelectedOptionKey(null);
    setReplyText('');
    setError('');
  }, [activeTask?.id]);

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (folderRef.current && !folderRef.current.contains(e.target as Node)) setFolderOpen(false);
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  async function runAction(fn: () => Promise<unknown>, successMessage?: string) {
    setBusy(true);
    setError('');
    try {
      await fn();
      await refresh();
      if (successMessage) notify(successMessage);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const selectedOption = latestMsg?.mail?.options?.find(o => o.key === selectedOptionKey);
  const canReply =
    Boolean(activeTask && activeSession) &&
    activeTask!.status === 'waiting' &&
    activeSession!.status !== 'running' &&
    !(activeSession!.status === 'ended' && !activeSession!.nativeId);

  async function sendReply() {
    if (!activeTask || !activeSession) return;
    const payload = composeOptionReply(selectedOption, replyText);
    if (!payload) return;
    await runAction(async () => {
      await post(`/tasks/${activeTask.id}/sessions/${activeSession.id}/chat`, { message: payload });
      setReplyText('');
      setSelectedOptionKey(null);
    }, '批复已发送');
  }

  const openFile = (fileId: string) => {
    if (activeTask) void runAction(() => post(`/tasks/${activeTask.id}/open`, { fileId }));
  };

  return (
    <div className="inbox-shell">
      <aside className="inbox-list-pane">
        <div className="inbox-list-bar">
          <div className="inbox-dropdown" ref={folderRef}>
            <button
              type="button"
              className="inbox-drop-trigger"
              aria-haspopup="listbox"
              aria-expanded={folderOpen}
              onClick={() => setFolderOpen(v => !v)}
            >
              <span>{FOLDER_LABELS[folder]}</span>
              <span className="inbox-count">{counts[folder]}</span>
              <ChevronDown size={13} />
            </button>
            {folderOpen && (
              <div className="inbox-drop-menu" role="listbox">
                {(['inbox', 'doing', 'todo', 'done'] as MailFolder[]).map(f => (
                  <button
                    key={f}
                    type="button"
                    role="option"
                    aria-selected={folder === f}
                    className={`inbox-drop-item ${folder === f ? 'on' : ''}`}
                    onClick={() => {
                      setFolder(f);
                      setFolderOpen(false);
                    }}
                  >
                    <span>{FOLDER_LABELS[f]}</span>
                    <span className="inbox-count">{counts[f]}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <button type="button" className="button primary small" onClick={onCreate}>
            <Plus size={13} />
            派发
          </button>
        </div>

        <div className="inbox-items">
          {!loaded ? null : visibleTasks.length === 0 ? (
            <div className="inbox-empty-list">暂无</div>
          ) : (
            visibleTasks.map(t => {
              const { message } = latestAssistantMessage(t);
              const badge = getMailBadge(t, message?.mail);
              const subject = message?.mail?.subject || t.title;
              return (
                <button
                  key={t.id}
                  type="button"
                  className={`inbox-row ${activeTask?.id === t.id ? 'active' : ''}`}
                  onClick={() => setActiveId(t.id)}
                >
                  <span className={`mail-pill ${badge.cls}`}>
                    {badge.spin && <i className="mail-spin-dot" />}
                    {badge.text}
                  </span>
                  <div className="inbox-row-subject">{subject}</div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section className="inbox-reader-pane">
        {!loaded ? (
          <div className="inbox-reader-empty">
            <div className="inbox-empty-state">
              <LoaderCircle size={18} className="spin" />
              <p className="inbox-empty-title">加载中…</p>
            </div>
          </div>
        ) : !activeTask ? (
          <div className="inbox-reader-empty">
            <div className="inbox-empty-state">
              <p className="inbox-empty-title">
                {folder === 'inbox'
                  ? '当前没有待处理事项'
                  : folder === 'doing'
                    ? '当前没有执行中的任务'
                    : folder === 'todo'
                      ? '当前没有待运行的任务'
                      : '暂无已完成任务'}
              </p>
              {folder === 'inbox' && counts.doing > 0 && (
                <button
                  type="button"
                  className="text-button inbox-doing-hint"
                  onClick={() => setFolder('doing')}
                >
                  另有 {counts.doing} 个任务正在执行中，点击查看
                </button>
              )}
              <button type="button" className="button primary" onClick={onCreate}>
                <Plus size={14} />
                派发任务
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="inbox-reader-scroll">
              <div className="inbox-reader-inner">
                {(() => {
                  const badge = getMailBadge(activeTask, latestMsg?.mail);
                  const subject = latestMsg?.mail?.subject || activeTask.title;
                  return (
                    <div className="inbox-mail-head">
                      <div className="inbox-mail-head-main">
                        <span className={`mail-pill ${badge.cls}`}>
                          {badge.spin && <i className="mail-spin-dot" />}
                          {badge.text}
                        </span>
                        <h2 className="inbox-mail-subject">{subject}</h2>
                      </div>
                      <div className="inbox-mail-head-actions">
                        {activeTask.status === 'todo' && (
                          <button
                            type="button"
                            className="button primary small"
                            disabled={busy}
                            onClick={() =>
                              void runAction(
                                () =>
                                  post(`/tasks/${activeTask.id}/run`, {
                                    projectDir: activeTask.projectDir || activeProjectDir,
                                  }),
                                '任务已开始运行',
                              )
                            }
                          >
                            <Play size={13} />
                            运行
                          </button>
                        )}
                        {activeTask.status === 'doing' && activeSession && activeSession.status !== 'ended' && (
                          <button
                            type="button"
                            className="button small danger"
                            disabled={busy}
                            onClick={() =>
                              void runAction(
                                () => post(`/tasks/${activeTask.id}/sessions/${activeSession.id}/stop`),
                                '已停止任务',
                              )
                            }
                          >
                            <Square size={11} />
                            停止
                          </button>
                        )}
                        <button
                          type="button"
                          className="button small"
                          onClick={() => onOpenDetail(activeTask)}
                        >
                          <FileText size={12.5} />
                          详情
                        </button>
                      </div>
                    </div>
                  );
                })()}

                {(error || activeTask.error) && (
                  <div role="alert" className="inline-error">
                    {error || activeTask.error}
                  </div>
                )}

                {activeTask.status === 'todo' ? (
                  activeTask.description ? (
                    <div className="mail-card">
                      <Markdown text={activeTask.description} />
                    </div>
                  ) : null
                ) : (
                  <>
                    <MailReportView
                      task={activeTask}
                      message={latestMsg}
                      selectedOptionKey={selectedOptionKey}
                      onSelectOption={canReply ? setSelectedOptionKey : undefined}
                      afterAnchors={
                        activeTask.status === 'doing' && activeSession ? (
                          <div className="inbox-doing-session">
                            <SessionRow compact session={activeSession} now={now} />
                          </div>
                        ) : undefined
                      }
                      openFile={openFile}
                    />
                    {(() => {
                      const history = activeTask.sessions
                        .filter(s => s.kind === 'work')
                        .flatMap(s => s.messages)
                        .filter(m => m.id !== latestMsg?.id);
                      if (history.length === 0) return null;
                      return (
                        <details className="mail-history">
                          <summary>前序对话（{history.length} 条）</summary>
                          <div className="mail-history-list">
                            {history.map(msg => (
                              <div key={msg.id} className={`mail-history-item ${msg.role}`}>
                                <div className="mail-history-meta">
                                  <strong>{msg.role === 'user' ? '我的批复' : 'Agent 汇报'}</strong>
                                  <time>{date(msg.at)}</time>
                                </div>
                                <Markdown text={msg.mail?.body_md || msg.text} />
                              </div>
                            ))}
                          </div>
                        </details>
                      );
                    })()}
                  </>
                )}
              </div>
            </div>

            {activeTask.status === 'waiting' && (
              <div className="inbox-reply-dock">
                <div className="inbox-reply-inner">
                  {canReply ? (
                    <>
                      <textarea
                        className="inbox-reply-input"
                        rows={2}
                        placeholder={selectedOption ? `已选 ${selectedOption.key}，可补充说明` : '输入批复…'}
                        value={replyText}
                        disabled={busy}
                        onChange={e => setReplyText(e.target.value)}
                        onKeyDown={e => {
                          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            void sendReply();
                          }
                        }}
                      />
                      <div className="inbox-reply-actions">
                        <button
                          type="button"
                          className="button small"
                          disabled={busy}
                          onClick={() =>
                            void runAction(
                              () =>
                                post(`/tasks/${activeTask.id}/complete`, {
                                  action: 'none',
                                  message: `feat: task ${activeTask.title}`,
                                }),
                              '任务已完成',
                            )
                          }
                        >
                          <Check size={13} />
                          完成
                        </button>
                        <button
                          type="button"
                          className="button primary small"
                          disabled={busy || (!replyText.trim() && !selectedOption)}
                          onClick={() => void sendReply()}
                        >
                          <Send size={13} />
                          发送
                        </button>
                      </div>
                    </>
                  ) : (
                    <div className="inbox-retry-bar">
                      <span className="muted">当前会话无法继续回复，可重新运行或打开详情查看日志。</span>
                      <div className="inbox-reply-actions">
                        <button
                          type="button"
                          className="button small"
                          disabled={busy}
                          onClick={() =>
                            void runAction(
                              () =>
                                post(`/tasks/${activeTask.id}/complete`, {
                                  action: 'none',
                                  message: `feat: task ${activeTask.title}`,
                                }),
                              '任务已完成',
                            )
                          }
                        >
                          <Check size={13} />
                          完成
                        </button>
                        <button
                          type="button"
                          className="button primary small"
                          disabled={busy}
                          onClick={() =>
                            void runAction(
                              () =>
                                post(`/tasks/${activeTask.id}/run`, {
                                  projectDir: activeTask.projectDir || activeProjectDir,
                                }),
                              '已重新运行任务',
                            )
                          }
                        >
                          <RotateCw size={12.5} />
                          重新运行
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
