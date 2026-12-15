# Loom

English | [中文](README.zh.md)

A single-user, local macOS Agent kanban board desktop application with a Chinese UI. Built on Go + Wails v3 + AppKit (`cgo`) for a native macOS desktop window and menu bar icon, with frontend assets embedded into a single binary via `//go:embed`.

## Build and launch (macOS only)

Requires macOS 12.0+, Git, and at least one installed and authenticated Agent CLI among Claude Code, Codex, or Pi. Interactive mode requires tmux; creating a PR requires an authenticated GitHub CLI (`gh`).

```sh
cd /Users/qitianyuan/code/ts/loom
make app
open loom.app
```

You can also run the CLI or development mode directly:

```sh
./loom          # 启动桌面窗口与菜单栏图标
./loom tray     # 仅在 macOS 菜单栏启动
./loom serve    # 仅在前台运行本地 HTTP 服务 (http://127.0.0.1:4310)
make dev        # 开发模式运行
```

When `loom.app` launches from Finder or the Dock, it automatically resolves the login shell `PATH` (`~/.local/bin`, `/opt/homebrew/bin`, `nvm`, etc.) and Agent environment variables. Closing the main window hides the app to the background while keeping the menu bar icon and running Agent tasks alive; clicking the Dock icon or menu bar icon reopens the window at any time.

The default data directory is `~/.loom/` (existing `~/.agent-kanban/` data is migrated automatically on first launch).

## Usage

1. Create a task and fill in the prompt and project directory (click "选择…" to open the macOS native directory picker). The archive directory defaults to `/tmp` (also `/tmp` when left blank) and can be set per task to a directory inside an Obsidian vault. When the project directory is blank, the task uses its own `output/` directory.
2. Save the task in todo to continue editing, or run it immediately. Dragging a todo card into doing also starts the Agent.
3. One-shot tasks run headless by default and automatically commit and archive once all sessions finish cleanly. Failed or aborted tasks move to waiting for handling.
4. Unchecking one-shot mode allows selecting tmux. When all worker sessions stop or wait for input, the task moves to waiting; when any session resumes running, it returns to doing.
5. The details sidebar lets you append Agents, inspect artifacts and logs, send follow-up messages, and view the diff. Headless conversations resume with their explicit native session ID; attach restores a finished headless session into tmux and opens it in macOS Terminal.
6. In waiting, click confirm completion, review the diff, and choose either "提交并完成" (commit and finish) or "提交并创建 PR" (commit and create PR). Tasks without a Git repository archive directly upon confirmation.
7. The done column header offers a one-click "清除 (N)" (clear) button that removes all cards in the column after confirmation. Tasks not yet archived are archived to the note vault first on a best-effort basis; tasks that fail to delete are kept and reported in the toast.

### Tools and Hooks

| Tool | headless | tmux / follow-up | Status detection |
| --- | --- | --- | --- |
| Claude Code | `--print --output-format stream-json` | `--resume <id>` | Per-run `--settings` injects `loom hook` |
| Codex | `exec --json` | `resume <id>` / `exec resume <id>` | Per-invocation inline hooks call `loom hook` |
| Pi | `--mode json --print` | Explicit `--session` | Per-run generated extension calls `loom hook` |

### Reporting output files

An Agent running inside a Loom task environment can invoke the `loom` binary directly to report output files:

```sh
loom output '/绝对路径/报告.md' '/绝对路径/产物.html'
```

## Local data

```text
~/.loom/
├── db.json
├── app-*.lock
├── tasks/<task_id>/
│   ├── input/
│   ├── output/
│   ├── prompt.md
│   ├── logs/<session_id>.log
│   ├── runtime/<session_id>/<run_id>/
│   │   ├── launch.json
│   │   ├── prompt.md
│   │   ├── events.jsonl
│   │   ├── result.json
│   │   └── final.md
│   └── pi-sessions/
└── archive/<task_id>.md
```

## Verification

```sh
make test
make app
```
