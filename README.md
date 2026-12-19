# Loom

English | [中文](README.zh.md)

> A local-first macOS menu bar workspace and Agent kanban board — connect your hierarchical tasks, live Claude session trees, and multi-Agent workflows in one lightweight native binary.

![Loom Tasks Workspace (English UI)](docs/assets/tasks-preview.png)

Built with **Go + Wails v3 + AppKit (`cgo`)** and **React 19 + TypeScript**, Loom embeds its entire web UI via `//go:embed`, lives quietly in the macOS menu bar without occupying the Dock, and serves a bilingual (English / Simplified Chinese) workspace at `http://127.0.0.1:4310`.

## Why Loom

Running multiple coding Agents in parallel breaks down quickly when tasks live in one tracker, Claude sessions scatter across dozens of windows and forks, and local previews vanish across terminal tabs. Loom is designed around four core advantages:

1. **Task tree ↔ Claude session tree in one loop**: Parent tasks start collapsed in a compact status-grouped mind-map and expand inline with `+N` Bézier sub-task branches. Clicking any task or sub-task opens a full-screen detail page that automatically links active Claude sessions — instantly by `[NNNN]` task code, and asynchronously via a local lightweight LLM for unnumbered sessions — with one-click jump to the exact root or child session and one-click return to the task.
2. **True session lineage instead of a flat list**: The leftmost **Sessions** view reconstructs parent, forked, and dispatched child relationships across unarchived Claude Desktop sessions. Inspect each node's overall goal, current goal, latest reply, and attached local web previews, send follow-up instructions in the background, or archive with undo.
3. **Engineered for all-day background use (near-0% idle CPU)**: Compiled to a single native Go + AppKit binary with no Electron or always-on Node runtime. Incremental `mtime` file caching cuts hundreds of session JSON scans from ~200 ms to ~3 ms; Server-Sent Events (`/api/events`) replace aggressive polling; background timers sleep when no board task is active; usage tracking stores only a bounded `< 5 KB` counter JSON rather than unbounded logs.
4. **Unified multi-Agent workflow, strictly local-first**: Orchestrate **Claude Code**, **Codex**, and **Pi** in headless auto-commit mode or interactive `tmux` sessions, review Git diffs before committing or opening a PR, and archive completed tasks to Markdown / Obsidian — with all state stored locally under `~/.loom/`.

### Engineering Trade-offs at a Glance

| Dimension | Typical multi-window workflow | Loom |
| --- | --- | --- |
| Task & session context | Manually hunting across tabs and tracker rows | Automatic `[NNNN]` + cached local-LLM linking with bidirectional jump |
| Runtime footprint | Electron + Node + polling loops | Single Go + Wails native binary, `mtime` cache + SSE push, ~0% idle CPU |
| Background visibility | Switching windows to check progress | Non-activating macOS menu bar popover panel + system notifications |
| Agent lock-in | Tied to one CLI | Unified runner and hook protocol for Claude Code, Codex, and Pi |
| UI language | Single locale | Built-in English & Simplified Chinese toggle (`Settings → Language` or `?lang=en`) |

## Workspace Views

1. **Sessions (leftmost tab)**: Interactive forest of active Claude sessions (root, fork, and dispatched children). Click any node for a full-screen reader with goals, latest Markdown reply, attached `preview-hub` links, background continuation, and highlight-on-return graph localization.
2. **Inbox**: Focused queue of Agent tasks in `waiting` state that need your decision, follow-up message, or Git diff approval.
3. **Board**: Full `todo` / `doing` / `waiting` / `done` kanban board. Pick project directories via the native macOS directory picker, drag cards from `todo` to `doing` to launch an Agent, inspect diffs before committing or opening a PR, and clear completed cards in one click.
4. **Tasks**: Hierarchical mind-map of personal Tracker tasks (optional, configured in `~/.loom/feishu-tasks.json`). Default-collapsed cards show sub-task progress and live linked-session badges; click `+N` to expand inline or click a card to open its full-screen task page.
5. **Menu Bar Panel**: Click the macOS menu bar icon to check status, dispatch a new task, or browse embedded local web previews without leaving your active app.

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

When `loom.app` launches from Finder or Launchpad, it automatically probes your login shell `PATH` (`~/.local/bin`, `/opt/homebrew/bin`, `nvm`, etc.) and Agent environment variables. Switch the UI between English and Chinese anytime in **Settings → General → Language**, or open `http://127.0.0.1:4310/?lang=en`.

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

All data stays on your Mac under `~/.loom/` (legacy `~/.agent-kanban/` data is migrated automatically on first launch):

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
