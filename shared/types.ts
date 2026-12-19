export type Tool = 'claude' | 'codex' | 'pi' | 'gemini' | 'opencode' | 'cursor';
export type Mode = 'headless' | 'tmux';
export type TaskStatus = 'todo' | 'doing' | 'waiting' | 'done';
export type SessionStatus = 'running' | 'awaiting' | 'ended';

export const DEFAULT_ARCHIVE_PATH = '~/.loom/notes';
export const ALL_TOOLS: Tool[] = ['claude', 'codex', 'pi', 'gemini', 'opencode', 'cursor'];

export interface TaskFile {
  id: string;
  name: string;
  path: string;
  size: number;
  mime?: string;
}

export interface MailOption {
  key: string;
  label: string;
  detail?: string;
  recommended?: boolean;
}

export interface MailReport {
  mail_type: 'decision' | 'delivery' | 'error';
  subject: string;
  overall_goal: string;
  short_term_context: string;
  body_md: string;
  options?: MailOption[];
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: string;
  mail?: MailReport;
}

export interface Session {
  id: string;
  kind: 'work' | 'archive';
  tool: Tool;
  mode: Mode;
  status: SessionStatus;
  nativeId?: string;
  runId: string;
  pid?: number;
  tmuxName?: string;
  startedAt: string;
  stateSince: string;
  endedAt?: string;
  activeMs: number;
  exitCode?: number;
  error?: string;
  messages: Message[];
  eventOffset: number;
  recentEvents: string[];
}

export interface GitSnapshot {
  root: string;
  branch: string;
  head: string;
  dirty: Record<string, string>;
}

export interface GitResult {
  status: 'committed' | 'unchanged' | 'unavailable' | 'error';
  automatic: boolean;
  hash?: string;
  message?: string;
  url?: string;
  prUrl?: string;
  error?: string;
}

export interface Task {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  tool: Tool;
  mode: Mode;
  oneShot: boolean;
  projectDir: string;
  archivePath: string;
  createdAt: string;
  updatedAt: string;
  input: TaskFile[];
  output: TaskFile[];
  sessions: Session[];
  baseline?: GitSnapshot;
  git?: GitResult;
  completion?: { automatic: boolean; action: 'commit' | 'pr'; message: string };
  archive: { status: 'idle' | 'running' | 'done' | 'error'; path?: string; error?: string };
  archived?: boolean;
  error?: string;
}

export interface TerminalChoice {
  id: string;
  name: string;
  path?: string;
}

export interface Settings {
  theme?: 'system' | 'light' | 'dark';
  textSize?: 100 | 110 | 125 | 150;
  dock?: 'always' | 'window' | 'never';
  keepAwake?: boolean;
  keepAwakeDisplay?: boolean;
  notifyTaskEnd?: boolean;
  sessionTerminal?: string;
  defaultTool?: Tool;
  defaultMode?: Mode;
  defaultOneShot?: boolean;
  defaultArchivePath?: string;
  executables?: Partial<Record<Tool, string>>;
}

export interface SettingsView extends Settings {
  login: boolean;
  notifyProblem?: 'denied' | 'unavailable';
  version: string;
  dataDir: string;
  url: string;
  terminalApps: TerminalChoice[];
  terminalDefault: string;
}

export interface CLIShell {
  name: string;
  default?: boolean;
  known: boolean;
  command?: string;
  ours: boolean;
  profile?: string;
  hasDir?: boolean;
}

export interface CLIStatus {
  exe: string;
  command?: string;
  ours: boolean;
  dir?: string;
  shells: CLIShell[];
}

export interface Board {
  tasks: Task[];
  revision: number;
  lastProjectDir?: string;
  projectDirs?: string[];
  settings?: Settings;
}

export interface FeishuTrackerTask {
  id: string;
  title: string;
  status: string;
  priority?: string;
  category?: string;
  dueDate?: string;
  docUrl?: string;
  totalChildren?: number;
  doneChildren?: number;
  children?: FeishuTrackerTask[];
}

export interface FeishuTasksSnapshot {
  configured: boolean;
  loading: boolean;
  updatedAt?: string;
  baseUrl?: string;
  error?: string;
  tracker: FeishuTrackerTask[];
}

export interface CcdSessionPreview {
  id: string;
  title: string;
  url: string;
}

export interface CcdSessionNode {
  id: string;
  title: string;
  state: 'working' | 'idle';
  edgeLabel?: string;
  relation: string;
  repo: string;
  cwd?: string;
  updatedAt: number;
  link: string;
  overallGoal: string;
  currentGoal: string;
  lastReply: string;
  lastError?: string;
  previews?: CcdSessionPreview[];
  children: CcdSessionNode[];
}

export interface CcdSessionsSnapshot {
  updatedAt: string;
  count: number;
  trees: CcdSessionNode[];
}

export interface TaskSessionMatch {
  sessionId: string;
  source: 'code' | 'llm';
}

export interface TaskSessionLinksSnapshot {
  links: Record<string, TaskSessionMatch[]>;
  pending: boolean;
  model?: string;
  updatedAt?: string;
}

export interface ToolHealth { available: boolean; version: string }
export interface Health {
  tools: Record<Tool | 'tmux' | 'git' | 'gh', ToolHealth>;
  dataDir: string;
  projectDir: string;
}

export interface GitReview {
  available: boolean;
  root?: string;
  branch?: string;
  head?: string;
  diff: string;
  files: string[];
  excluded: string[];
  blocked?: string;
  token: string;
  committedHash?: string;
  committedMessage?: string;
  committedFiles?: string[];
  committedDiff?: string;
}

export const toolLabels: Record<Tool, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  cursor: 'Cursor Agent',
};
export const statusLabels: Record<SessionStatus, string> = { running: '运行中', awaiting: '等待输入', ended: '已结束' };

export function aggregate(task: Pick<Task, 'sessions' | 'oneShot' | 'status'>): TaskStatus {
  if (task.status === 'done') return 'done';

  const sessions = task.sessions.filter(s => s.kind === 'work');
  if (!sessions.length) return 'todo';
  if (sessions.some(s => s.status === 'running')) return 'doing';

  const successful = sessions.every(s => s.status === 'ended' && s.exitCode === 0 && !s.error);
  if (task.oneShot && successful) {
    const latestMail = [...sessions]
      .reverse()
      .flatMap(s => [...s.messages].reverse())
      .find(m => m.role === 'assistant' && m.mail)?.mail;
    if (latestMail && (latestMail.mail_type === 'decision' || latestMail.mail_type === 'error')) {
      return 'waiting';
    }
    return 'done';
  }
  return 'waiting';
}
