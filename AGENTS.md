# AGENTS.md

## 目录与入口

- 源码目录：`/Users/qitianyuan/code/ts/loom`（归属 `/Users/qitianyuan/code/ts` 本地工具集，索引见 `/Users/qitianyuan/code/ts/AGENTS.md`）
- 命令行软链：`~/.local/bin/loom` -> `/Users/qitianyuan/code/ts/loom/loom`
- 桌面应用包：`/Users/qitianyuan/code/ts/loom/loom.app`

## 参考项目

- Magpie 本地仓库：`/Users/qitianyuan/repo/magpie`（`~/repo/magpie`）
  - 这是 Magpie 的本地 repo，开发与设计时需参考它的设计。

## 架构与技术栈（macOS 桌面应用）

Loom 参考 Magpie 的技术栈与桌面壳设计，是一个**仅面向 macOS (`darwin`)** 的原生桌面应用：

- **后端与菜单栏壳**：Go (`1.26`) + [Wails v3](https://github.com/wailsapp/wails) (`github.com/wailsapp/wails/v3`) + macOS AppKit / Cocoa (`cgo`, `-mmacosx-version-min=12.0`)
  - `main.go` / `internal/cli`：统一入口，支持菜单栏驻留并打开网页（`loom` / `loom.app`）、仅菜单栏驻留（`loom tray`）、弹出状态栏面板（`loom panel [分栏]`）、前台本地服务（`loom serve`），以及内置 Agent 运行器与 Hook 子命令（`loom runner`、`loom hook`、`loom output`、`loom status`），无需外部 Node 运行时。
  - `internal/gui`：纯 macOS 菜单栏应用（`ActivationPolicyAccessory`，不占 Dock，不创建原生桌面主窗口或独立任务窗口），提供 `SystemTray` 与多分栏悬浮面板（`panel.go`，参考 Magpie 的 `NonActivating` `NSPanel`，包含「收件箱 / 看板 / 预览」三个分栏，其中「预览」分栏内嵌加载本地 `preview-hub` 网页 `http://127.0.0.1:9000`）；打开完整主界面、任务详情、新建任务或设置时统一由系统默认浏览器访问本地网页（默认 `http://127.0.0.1:4310`）。同时保留 `flock` 单实例锁、原生 `NSOpenPanel` 文件夹选择器、系统通知与剪贴板接口。前端静态资源通过 `//go:embed assets` 内嵌到二进制中，由进程内 `http.Handler` 直接响应。
  - `internal/proc`：参考 Magpie 的 `UserPath()`，从 Finder / Dock 启动时自动探测登录 Shell（`zsh` / `bash` / `fish` / `nu`）的 `PATH`（包括 `~/.local/bin`、`/opt/homebrew/bin`、`nvm` 等）与 Agent 环境变量。
  - `internal/kanban`：看板核心存储（`~/.loom/db.json` 原子持久化，兼容自动迁移旧 `~/.agent-kanban` 数据）、Claude Code / Codex / Pi 适配器、tmux 交互与终端唤起、Git 快照/diff/提交/PR、Obsidian 归档。
- **前端界面**：React 19 + TypeScript (`src/`)，通过 Vite 构建到 `internal/gui/assets/` 并由 Go 编译期嵌入。

## 常用命令

```sh
make app     # 构建前端 + 编译 Go 二进制 + 打包 macOS loom.app
make build   # 构建前端 + 编译 ./loom 二进制
make test    # 运行增量 Markdown 链接检查 + 双语文档配对检查 + go vet ./... && go test ./...
make dev     # 开发模式运行桌面端
npm run verify-md-links             # 增量校验修改/暂存的 Markdown 相对链接与锚点（支持 --cached / <files...> / --all）
npm run verify-translation-pairing  # 校验全仓中英双语 Markdown 配对与章节哈希
```

## 双语文档规范（i18n）

- 除 [scripts/translation-pairing.manifest.json](scripts/translation-pairing.manifest.json) 明确排除的文件外，根目录 `README.md` 及 `docs/**` 下的所有文档均须按 [docs/i18n/README.md](docs/i18n/README.md) 维护同目录三元组：`foo.md`（英文）、`foo.zh.md`（简体中文）、`foo.i18n.yaml`（章节一致性哈希）。
- 修改任一语言文档时，必须在同一次改动中参考 [docs/i18n/terminology.md](docs/i18n/terminology.md) 与 [docs/i18n/translation-rules.md](docs/i18n/translation-rules.md) 同步更新另一侧，并运行 `npm run verify-translation-pairing -- --write <path>` 重新记录 `.i18n.yaml` 后再执行 `npm run verify-translation-pairing` 验证通过。

## 提交流程

- 每次完成代码或文档改动并通过对应验证（如 `make test`）后，直接按 `git` skill 规范整理改动并执行本地 `commit`；推送（`push`）仅在用户明确要求时执行。

