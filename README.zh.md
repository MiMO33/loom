# Loom

[English](README.md) | 中文

> 本地优先的 macOS 菜单栏工作区与 Agent 任务看板 —— 将分层任务、活跃 Claude session 关系树与多 Agent 工作流统一收进单一轻量原生二进制应用中。

![Loom 任务工作区（中文界面）](docs/assets/tasks-preview.zh.png)

Loom 基于 **Go + Wails v3 + AppKit (`cgo`)** 与 **React 19 + TypeScript** 构建，前端界面通过 `//go:embed` 完整内嵌于单一二进制中；应用常驻 macOS 菜单栏（不占 Dock），并在 `http://127.0.0.1:4310` 提供支持中英文切换的完整工作区。

## 核心优势

当你同时推进多个编程 Agent 时，任务散落在表格中、Claude session 分散在十几个窗口和 fork 分支里、本地预览分散在各个终端标签页，上下文切换成本会迅速失控。Loom 围绕四个核心优势设计：

1. **一屏打通「任务树 ↔ Claude session 树」**：父任务默认压缩在按状态分组的紧凑思维导图中，点击 `+N` 原地平滑展开贝塞尔曲线子任务树。点击任意任务或子任务即可打开全屏详情页，自动关联活跃 Claude session —— 带 `[NNNN]` 编号的毫秒级精确命中，未编号 session 通过本地轻量模型在后台异步归类并缓存；点击任意关联主/子 session 直达对应阅览页，并支持一键返回原任务。
2. **还原真实 session 血缘，而非平铺列表**：最左侧「会话」视图实时重建未归档 Claude Desktop session 的主会话、fork 与派发子节点层级。点开节点即可查看总目标、当前目标、最后回复与附着的本地预览网页，还能直接发送后续指令后台续跑或一键归档并支持撤销。
3. **为全天后台常驻而生的极低资源开销**：编译为单一 Go + AppKit 原生二进制，不依赖 Electron，也不常驻 Node 进程。`mtime` 增量文件缓存将数百个历史 session JSON 的读取耗时从约 200 ms 降至约 3 ms；SSE 事件推送（`/api/events`）取代高频轮询；无运行中看板任务时后台定时器自动休眠；使用统计采用固定上限的聚合 JSON（`< 5 KB`），不产生膨胀流水日志，实测静置 CPU 接近 **0%**。
4. **多 Agent 统一闭环，完全本地优先**：同时支持 **Claude Code**、**Codex** 与 **Pi**，一次性任务走 headless 模式自动完成、提交并归档，复杂任务随时切换 `tmux` 交互接管；内置 Git diff 审阅、提交或创建 PR（Pull Request）以及 Markdown / Obsidian 归档，全部状态仅保存在本机 `~/.loom/`。

### 工程取舍一览

| 维度 | 传统多窗口方式 | Loom |
| --- | --- | --- |
| 任务与 session 关联 | 在表格和多个聊天窗口间手动翻找 | `[NNNN]` 精确匹配 + 本地轻量模型缓存归类，支持双向跳转 |
| 后台资源占用 | Electron + Node + 高频轮询 | 单一 Go + Wails 原生二进制，`mtime` 缓存 + SSE 推送，静置 CPU 约 0% |
| 后台感知方式 | 反复切窗口确认进展 | 非抢焦 macOS 菜单栏悬浮面板 + 原生系统通知 |
| Agent 工具绑定 | 绑定单一 CLI（命令行界面） | 统一运行器与 hook 协议，覆盖 Claude Code、Codex 与 Pi |
| 界面语言 | 单语种写死 | 内置中文 / English 实时切换（`设置 → 界面语言` 或 `?lang=en`） |

## 工作区视图

1. **会话（最左视图）**：以交互式关系树展示活跃 Claude session（主会话、fork 与派发子节点）。点击任意节点进入全屏阅览页，查看目标、Markdown 格式最新回复、附着 `preview-hub` 预览链接与后台续跑输入框；返回关系图时自动展开祖先并高亮定位目标节点。
2. **收件箱**：集中呈现处于 `waiting` 状态、需要你拍板、补充指令或确认 Git diff 的 Agent 任务。
3. **看板**：完整的 `todo` / `doing` / `waiting` / `done` 任务看板。通过 macOS 原生目录选择器指定项目目录，将 `todo` 卡片拖入 `doing` 启动运行，提交或创建 PR 前审阅 diff，并支持一键清除已完成卡片。
4. **任务**：个人 Tracker 任务的分层思维导图视图（可选，通过 `~/.loom/feishu-tasks.json` 配置）。卡片默认压缩，直接展示子任务进度与关联活跃 session 徽标；点 `+N` 原地展开，点卡片主体进入全屏任务详情页。
5. **菜单栏悬浮面板**：点击 macOS 菜单栏图标，无需离开当前应用即可查看状态、快速派发新任务或浏览内嵌本地预览网页。

## 快速开始（仅支持 macOS）

需要 macOS 12.0+、Git、Go 1.26+、Node.js，以及已安装并认证的 Claude Code、Codex 或 Pi 中至少一个 Agent CLI。交互模式需要 `tmux`；创建 PR 需要已认证的 GitHub CLI（`gh`）。

```sh
git clone https://github.com/MiMO33/loom.git
cd loom
make app
open loom.app
```

也可以直接通过 CLI 或开发模式运行：

```sh
./loom          # Launch menu bar app and open the web UI
./loom tray     # Launch in the macOS menu bar only
./loom serve    # Run the local HTTP server in foreground (http://127.0.0.1:4310)
make dev        # Run desktop shell + Vite dev server with hot reload
```

从 Finder 或启动台打开 `loom.app` 时，应用会自动探测登录 Shell 的 `PATH`（如 `~/.local/bin`、`/opt/homebrew/bin`、`nvm` 等）与 Agent 环境变量。你可随时在 **设置 → 常规 → 界面语言** 中切换中英文界面，或直接访问 `http://127.0.0.1:4310/?lang=en`。

### 工具与 Hook

| 工具 | headless | tmux / 继续交流 | 状态检测 |
| --- | --- | --- | --- |
| Claude Code | `--print --output-format stream-json` | `--resume <id>` | 本次运行专用 `--settings` 注入 `loom hook` |
| Codex | `exec --json` | `resume <id>` / `exec resume <id>` | 本次调用的 inline hooks 调用 `loom hook` |
| Pi | `--mode json --print` | 明确的 `--session` | 本次运行生成的 extension 调用 `loom hook` |

### 输出文件回报

运行在 Loom 任务环境中的 Agent 可直接调用 `loom` 二进制回报输出文件：

```sh
loom output '/path/to/report.md' '/path/to/artifact.html'
```

## 本地数据

所有数据均保存在本机 `~/.loom/` 目录（首次启动若存在旧版 `~/.agent-kanban/` 数据会自动迁移）：

```text
~/.loom/
├── db.json                    # Kanban tasks, project directories, and settings
├── app-*.lock                 # Single-instance flock files
├── feishu-tasks.json          # Optional personal task tracker configuration
├── feishu-tasks-cache.json    # Cached task hierarchy snapshot
├── task-links-cache.json      # Cached task-to-session auto-classification results
├── usage-stats.json           # Bounded feature & LLM token counters (<5 KB)
├── tasks/<task_id>/
│   ├── input/
│   ├── output/
│   ├── prompt.md
│   ├── logs/<session_id>.log
│   └── runtime/<session_id>/<run_id>/
│       ├── launch.json
│       ├── prompt.md
│       ├── events.jsonl
│       ├── result.json
│       └── final.md
└── archive/<task_id>.md
```

## 验证

```sh
make test
make app
```
