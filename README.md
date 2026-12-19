# Loom

English | [中文](README.zh.md)

> A local-first macOS menu bar workspace and Agent kanban board — unify your Claude sessions, hierarchical tasks, and multi-Agent workflows in a single native binary.

![Loom Tasks Workspace](docs/assets/tasks-preview.png)

Built with **Go + Wails v3 + AppKit (`cgo`)** and **React 19 + TypeScript**, Loom embeds its entire web UI via `//go:embed`, stays out of the Dock as a lightweight menu bar companion, and opens the full workspace in your default browser at `http://127.0.0.1:4310`.

## Highlights

| Capability | What it does |
| --- | --- |
| **Task Mind-Map** | Hierarchical tasks grouped by status (`进行中` / `审阅中` / `未开始`), collapsed by default with `+N` toggles and smooth Bézier sub-task branches. |
| **Task ↔ Session Linking** | Click any task or sub-task to open a full-screen detail view that automatically links active Claude sessions by `[NNNN]` code or via a local lightweight LLM, and jumps directly to the matching root or child session in the Sessions view. |
| **Session Forest** | Live tree view of unarchived Claude Desktop sessions (root, forked, and dispatched children) with attached preview links, full-screen reading, background continuation, and one-click archiving. |
| **Agent Kanban & Inbox** | Run Claude Code, Codex, or Pi tasks in headless or tmux mode across `todo`, `doing`, `waiting`, and `done`, with built-in diff review, commit/PR creation, and Markdown note archiving. |
| **Menu Bar Panel** | Non-activating macOS menu bar popover panel for quick status checks, task dispatch, and embedded local web previews without leaving your current app. |
| **Event-Driven & Low-Overhead** | Uses `mtime` incremental file caching, SSE push updates (`/api/events`) instead of aggressive polling, idle ticker sleep when no board task is running, and bounded usage counters (`~/.loom/usage-stats.json`). |

## Quick Start (macOS only)

Requires macOS 12.0+, Git, Go 1.26+, Node.js, and at least one installed and authenticated Agent CLI among Claude Code, Codex, or Pi. Interactive mode requires `tmux`; creating a PR requires an authenticated GitHub CLI (`gh`).

```sh
git clone https://github.com/MiMO33/loom.git
cd loom
make app
open loom.app
```

You can also run the CLI or development mode directly:

```sh
./loom          # Launch menu bar app and open the web UI
./loom tray     # Launch in the macOS menu bar only
./loom serve    # Run the local HTTP server in foreground (http://127.0.0.1:4310)
make dev        # Run desktop shell + Vite dev server with hot reload
```

When `loom.app` launches from Finder or Launchpad, it automatically probes your login shell `PATH` (`~/.local/bin`, `/opt/homebrew/bin`, `nvm`, etc.) and Agent environment variables. The default data directory is `~/.loom/` (legacy `~/.agent-kanban/` data is migrated automatically on first launch).

## Workspace Views

1. **Sessions (leftmost tab)**: Displays active Claude sessions as interactive relationship trees. Click any node for a full-screen reader with overall goal, current goal, latest reply, attached previews, and background follow-up input.
2. **Inbox**: Collects Agent tasks in `waiting` state that need your decision, follow-up, or diff approval.
3. **Board**: Full `todo` / `doing` / `waiting` / `done` kanban board. Create tasks with the macOS native directory picker, drag cards from `todo` to `doing` to start running, review diffs before committing or opening a PR, and clear finished cards with one click.
4. **Tasks**: Compact mind-map view of personal Tracker tasks (optional, configured via `~/.loom/feishu-tasks.json`). Parent tasks start collapsed; click `+N` to expand sub-tasks inline or click a card to open its detail page with linked Claude sessions and one-click jump back to the Sessions tab.

### Tools and Hooks

| Tool | headless | tmux / follow-up | Status detection |
| --- | --- | --- | --- |
| Claude Code | `--print --output-format stream-json` | `--resume <id>` | Per-run `--settings` injects `loom hook` |
| Codex | `exec --json` | `resume <id>` / `exec resume <id>` | Per-invocation inline hooks call `loom hook` |
| Pi | `--mode json --print` | Explicit `--session` | Per-run generated extension calls `loom hook` |

### Reporting Output Files

An Agent running inside a Loom task environment can invoke the `loom` binary directly to register output files:

```sh
loom output '/path/to/report.md' '/path/to/artifact.html'
```

## Local Data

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

## Verification

```sh
make test
make app
```
