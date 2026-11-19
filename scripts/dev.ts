/**
 * Development runner for Loom (`make dev`):
 * - Vite dev server provides instant frontend HMR (`src/**`, `index.html`).
 * - Go changes under `internal/kanban/**` rebuild and restart only the backend
 *   while keeping the macOS Wails windows and tray alive.
 * - Go changes under `internal/gui/**`, `internal/cli/**`, `internal/proc/**`,
 *   `main.go`, or `go.mod` rebuild and restart the desktop shell as well.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, renameSync, rmSync, watch } from 'node:fs'
import { createServer } from 'node:net'
import { resolve, sep } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const goBin = process.env.GO || 'go'
const vitePort = Number(process.env.VITE_PORT) || 9245
const viteURL = `http://127.0.0.1:${vitePort}`
const devToken = randomBytes(16).toString('hex')

const shellBin = resolve(root, 'loom-dev')
const shellNewBin = resolve(root, 'loom-dev.new')
const backendBin = resolve(root, 'loom-dev-backend')
const backendNewBin = resolve(root, 'loom-dev-backend.new')

let viteProc: ChildProcess | null = null
let shellProc: ChildProcess | null = null
let backendProc: ChildProcess | null = null
let watcher: ReturnType<typeof watch> | null = null

let shuttingDown = false
let restartingShell = false
let restartingBackend = false
let building = false
let pendingShell = false
let pendingBackend = false
let debounceTimer: ReturnType<typeof setTimeout> | null = null

let backendAddr = ''
let controlAddr = ''
let currentBaseURL = ''

function log(msg: string) {
  process.stdout.write(`  ${msg}\n`)
}

function logErr(msg: string) {
  process.stderr.write(`  ${msg}\n`)
}

function freePort(): Promise<string> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close()
        reject(new Error('failed to allocate loopback port'))
        return
      }
      const host = `127.0.0.1:${addr.port}`
      srv.close(err => (err ? reject(err) : resolvePort(host)))
    })
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms))
}

async function stopProc(proc: ChildProcess | null, timeoutMs = 4000): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  await new Promise<void>(resolveStop => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolveStop()
    }
    proc.once('exit', finish)
    try {
      proc.kill('SIGTERM')
    } catch {
      finish()
      return
    }
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // ignore
      }
      finish()
    }, timeoutMs)
  })
}

function removeTempFiles() {
  for (const f of [shellNewBin, backendBin, backendNewBin]) {
    try {
      rmSync(f, { force: true })
    } catch {
      // ignore
    }
  }
}

async function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  if (debounceTimer) clearTimeout(debounceTimer)
  watcher?.close()
  await Promise.all([stopProc(backendProc), stopProc(shellProc), stopProc(viteProc)])
  removeTempFiles()
  process.exit(code)
}

process.on('SIGINT', () => void shutdown(0))
process.on('SIGTERM', () => void shutdown(0))

function startVite(): ChildProcess {
  const viteBin = resolve(root, 'node_modules', '.bin', 'vite')
  const proc = spawn(viteBin, ['--port', String(vitePort)], {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      CI: 'true',
      VITE_PORT: String(vitePort),
    },
  })
  proc.on('exit', code => {
    if (!shuttingDown) {
      logErr(`vite exited unexpectedly (code=${code ?? 'signal'})`)
      void shutdown(code && code !== 0 ? code : 1)
    }
  })
  return proc
}

async function waitForHTTP(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 15000,
  isAlive?: () => boolean,
): Promise<Response> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    if (shuttingDown) throw new Error('shutting down')
    if (isAlive && !isAlive()) throw new Error(`process exited while waiting for ${url}`)
    try {
      const res = await fetch(url, { headers })
      if (res.ok) return res
    } catch (err) {
      lastErr = err
    }
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${url}: ${String(lastErr ?? '')}`)
}

function buildGo(outPath: string): Promise<boolean> {
  return new Promise(resolveBuild => {
    const proc = spawn(goBin, ['build', '-tags', 'dev', '-o', outPath, '.'], {
      cwd: root,
      stdio: 'inherit',
      env: process.env,
    })
    proc.on('exit', code => resolveBuild(code === 0))
  })
}

async function startShell(): Promise<string> {
  const proc = spawn(shellBin, [], {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      FRONTEND_DEVSERVER_URL: viteURL,
      LOOM_DEV_ROLE: 'shell',
      LOOM_DEV_BACKEND: backendAddr,
      LOOM_DEV_CONTROL: controlAddr,
      LOOM_DEV_TOKEN: devToken,
    },
  })
  shellProc = proc
  proc.on('exit', code => {
    if (shellProc === proc) shellProc = null
    if (!shuttingDown && !restartingShell) {
      void shutdown(code ?? 0)
    }
  })

  const res = await waitForHTTP(
    `http://${controlAddr}/base-url`,
    { 'X-Loom-Dev-Token': devToken },
    15000,
    () => shellProc === proc && proc.exitCode === null && proc.signalCode === null,
  )
  const data = (await res.json()) as { url: string }
  return data.url
}

async function startBackend(baseURL: string): Promise<void> {
  const proc = spawn(backendBin, [], {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      LOOM_DEV_ROLE: 'backend',
      LOOM_DEV_BACKEND: backendAddr,
      LOOM_DEV_CONTROL: controlAddr,
      LOOM_DEV_BASE_URL: baseURL,
      LOOM_DEV_TOKEN: devToken,
    },
  })
  backendProc = proc
  proc.on('exit', code => {
    if (backendProc === proc) backendProc = null
    if (!shuttingDown && !restartingBackend && !restartingShell) {
      logErr(`loom-dev-backend exited unexpectedly (code=${code ?? 'signal'})`)
    }
  })

  await waitForHTTP(
    `http://${backendAddr}/api/board`,
    {},
    15000,
    () => backendProc === proc && proc.exitCode === null && proc.signalCode === null,
  )
}

function toRelSlash(filename: string): string {
  return filename.split(sep).join('/')
}

function isGoRelevant(rel: string): boolean {
  if (
    rel.startsWith('.git/') ||
    rel.startsWith('node_modules/') ||
    rel.startsWith('internal/gui/assets/') ||
    rel.startsWith('dist/') ||
    rel.startsWith('dist-server/') ||
    rel.startsWith('test-results/') ||
    rel.startsWith('.tooling/') ||
    rel.startsWith('loom.app/')
  ) {
    return false
  }
  if (rel.endsWith('_test.go')) return false
  if (rel.endsWith('.go')) return true
  return (
    rel === 'go.mod' ||
    rel === 'go.sum' ||
    rel === 'internal/gui/tray.png' ||
    rel === 'internal/gui/icon-1024.png'
  )
}

function needsShellRestart(rel: string): boolean {
  return (
    rel === 'main.go' ||
    rel === 'go.mod' ||
    rel === 'go.sum' ||
    rel.startsWith('internal/gui/') ||
    rel.startsWith('internal/cli/') ||
    rel.startsWith('internal/proc/')
  )
}

async function applyReload() {
  if (building || shuttingDown) return
  building = true

  while ((pendingShell || pendingBackend) && !shuttingDown) {
    const restartShell = pendingShell
    pendingShell = false
    pendingBackend = false

    log('Go 文件变更 · 编译中…')
    const ok = await buildGo(shellNewBin)
    if (!ok) {
      rmSync(shellNewBin, { force: true })
      logErr('编译失败 · 保留当前运行中的服务')
      continue
    }

    if (restartShell) {
      log('窗口/壳层代码变更 · 重启桌面壳与后端…')
      restartingShell = true
      restartingBackend = true
      await stopProc(backendProc)
      await stopProc(shellProc)
      renameSync(shellNewBin, shellBin)
      copyFileSync(shellBin, backendNewBin)
      renameSync(backendNewBin, backendBin)
      restartingShell = false
      restartingBackend = false
      currentBaseURL = await startShell()
      await startBackend(currentBaseURL)
      log(`桌面壳与后端已热重启 · ${currentBaseURL}`)
    } else {
      log('后端代码变更 · 热重启后端（窗口保持不关闭）…')
      restartingBackend = true
      await stopProc(backendProc)
      renameSync(shellNewBin, backendBin)
      restartingBackend = false
      await startBackend(currentBaseURL)
      log('后端已热重启 · 页面已自动刷新')
    }
  }

  building = false
}

function scheduleReload(rel: string) {
  if (needsShellRestart(rel)) {
    pendingShell = true
  } else {
    pendingBackend = true
  }
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void applyReload()
  }, 250)
}

async function main() {
  if (!existsSync(resolve(root, 'node_modules', '.bin', 'vite'))) {
    logErr('缺少 vite，请先执行 npm install')
    process.exit(1)
  }

  backendAddr = await freePort()
  controlAddr = await freePort()

  viteProc = startVite()
  const [, buildOK] = await Promise.all([
    waitForHTTP(viteURL, {}, 15000),
    buildGo(shellNewBin),
  ])
  if (!buildOK) {
    rmSync(shellNewBin, { force: true })
    await shutdown(1)
    return
  }

  renameSync(shellNewBin, shellBin)
  copyFileSync(shellBin, backendNewBin)
  renameSync(backendNewBin, backendBin)

  currentBaseURL = await startShell()
  await startBackend(currentBaseURL)

  log(`loom-dev 已就绪 · 前端 HMR ${viteURL} · 服务 ${currentBaseURL} · 监听 Go 改动中`)

  watcher = watch(root, { recursive: true }, (_event, filename) => {
    if (!filename || shuttingDown) return
    const rel = toRelSlash(filename)
    if (!isGoRelevant(rel)) return
    scheduleReload(rel)
  })
}

main().catch(err => {
  logErr(`dev runner error: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  void shutdown(1)
})
