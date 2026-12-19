# Loom

[English](README.md) | 中文

> 本地优先的 macOS 菜单栏工作区与 Agent 任务看板 —— 将 Claude session、分层任务与多 Agent 工作流收纳进单一原生二进制应用中。

![Loom 任务工作区](docs/assets/tasks-preview.png)

Loom 基于 **Go + Wails v3 + AppKit (`cgo`)** 与 **React 19 + TypeScript** 构建，前端界面通过 `//go:embed` 完整内嵌在二进制中；应用以轻量菜单栏图标常驻后台（不占 Dock），点击即可在默认浏览器中打开 `http://127.0.0.1:4310` 完整工作区。

## 核心特性

| 能力 | 说明 |
| --- | --- |
| **任务思维导图** | 按状态（`进行中` / `审阅中` / `未开始`）分组展示分层任务，默认折叠为紧凑卡片并显示 `+N` 徽标，点击即可平滑展开贝塞尔曲线子任务树。 |
| **任务 ↔ Session 自动关联** | 点击任意任务或子任务进入全屏详情页，自动按 `[NNNN]` 编号或本地轻量模型关联活跃 Claude session，点击任一主/子 session 直接跳转至「会话」视图对应节点。 |
| **会话森林** | 以关系树实时展示未归档的 Claude Desktop session（主会话、fork 与派发子节点），支持附着本地预览网页、全屏阅览、后台续跑与一键归档。 |
| **Agent 任务看板与收件箱** | 支持 Claude Code、Codex 与 Pi 的 headless 与 tmux 运行模式，完整覆盖 `todo`、`doing`、`waiting`、`done` 流程，内置 diff 审阅、提交或创建 PR（Pull Request）以及 Markdown 归档。 |
| **菜单栏悬浮面板** | 原生 macOS 菜单栏非抢焦悬浮面板，不切换当前应用即可快速查看状态、派发任务或打开内嵌本地预览。 |
| **事件驱动与低资源开销** | 采用 `mtime` 增量文件缓存与 SSE 事件推送（`/api/events`）取代高频轮询；无运行中看板任务时后台定时器自动休眠，并以固定上限的聚合 JSON（`~/.loom/usage-stats.json`）记录轻量使用计数。 |

## 快速开始（仅支持 macOS）

需要 macOS 12.0+、Git、Go 1.26+、Node.js，以及已安装并认证的 Claude Code、Codex 或 Pi 中至少一个 Agent CLI（命令行界面）。交互模式需要 `tmux`；创建 PR 需要已认证的 GitHub CLI（`gh`）。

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

从 Finder 或启动台打开 `loom.app` 时，应用会自动探测登录 Shell 的 `PATH`（如 `~/.local/bin`、`/opt/homebrew/bin`、`nvm` 等）与 Agent 环境变量。数据目录默认位于 `~/.loom/`（首次启动时若检测到旧版 `~/.agent-kanban/` 数据会自动迁移）。

## 工作区视图

1. **会话（最左视图）**：以交互式关系树展示活跃 Claude session。点击任意节点即可进入全屏阅览页，查看总目标、当前目标、最后回复、附着预览网页，并可直接发送后续指令在后台续跑。
2. **收件箱**：汇聚处于 `waiting` 状态、需要你决策、追加说明或确认 diff 的 Agent 任务。
3. **看板**：完整的 `todo` / `doing` / `waiting` / `done` 任务看板。支持通过 macOS 原生目录选择器指定项目目录、将 `todo` 卡片拖入 `doing` 启动运行、提交或创建 PR 前审阅 diff，以及一键清除已完成卡片。
4. **任务**：个人 Tracker 任务的紧凑思维导图视图（可选，通过 `~/.loom/feishu-tasks.json` 启用）。父任务默认压缩展示，点击 `+N` 可原地展开子任务，点击卡片进入全屏任务子页查看关联的 Claude session 并一键跳回「会话」视图。

### 工具与 Hook

| 工具 | headless | tmux / 继续交流 | 状态检测 |
| --- | --- | --- | --- |
| Claude Code | `--print --output-format stream-json` | `--resume <id>` | 本次运行专用 `--settings` 注入 `loom hook` |
| Codex | `exec --json` | `resume <id>` / `exec resume <id>` | 本次调用的 inline hooks 调用 `loom hook` |
| Pi | `--mode json --print` | 明确的 `--session` | 本次运行生成的 extension 调用 `loom hook` |

### 输出文件回报

运行在 Loom 任务环境中的 Agent 可以直接调用 `loom` 二进制回报输出文件：

```sh
loom output '/path/to/report.md' '/path/to/artifact.html'
```

## 本地数据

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
