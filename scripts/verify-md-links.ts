/**
 * Verify that relative Markdown links, images, and definitions resolve — the
 * target file must exist AND a `#fragment` onto a Markdown target (including
 * a same-file `#anchor`) must name a real heading slug or explicit `<a id>`.
 *
 * Defaults to incremental checking (staged/modified `.md` files, or `HEAD`
 * commit `.md` files when the worktree is clean). Pass explicit file paths to
 * check only those files, `--cached [files...]` to check staged Git index
 * blobs in pre-commit, or `--all` to check all tracked Markdown files.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import type { Nodes } from 'mdast'
import { markdownHeadingLines, parseMarkdown, visitMarkdown } from './markdown.ts'
import { gitIndexPaths, readGitIndexBlob } from './translation-pairing-git.ts'

const root = resolve(import.meta.dirname, '..')

/** A broken relative link: a missing target path or a missing anchor on it. */
export interface Violation {
  file: string
  /** 1-based line where the link/image/definition node starts. */
  line: number
  url: string
  /** What failed: the target file or the fragment onto it. */
  reason: 'target' | 'anchor'
}

/**
 * True for targets this gate must NOT check: scheme-qualified URLs (`https:`,
 * `mailto:`, …), protocol-relative (`//host`), and root-absolute (`/path`).
 * Pure in-page anchors (`#frag`) ARE checked, against the source file itself.
 */
function isExternal(url: string): boolean {
  if (url.startsWith('//')) return true
  if (url.startsWith('/')) return true
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)
}

/**
 * Strip the `#fragment` and `?query` from a link target, then percent-decode
 * the remaining path so an encoded target probes the real filename on disk.
 */
function pathPart(url: string): string {
  const raw = url.replace(/[#?].*$/, '')
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/** The percent-decoded `#fragment` of a link target, or null when it has none. */
function fragmentPart(url: string): string | null {
  const hash = url.indexOf('#')
  if (hash === -1) return null
  const raw = url.slice(hash + 1).replace(/\?.*$/, '')
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * GitHub's heading-slug algorithm (lowercase; drop everything but letters,
 * numbers, underscores, spaces, hyphens; spaces become hyphens).
 */
export function githubSlug(heading: string): string {
  return heading.toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replaceAll(' ', '-')
}

/**
 * Every anchor one Markdown document exposes: each heading's GitHub slug plus
 * every explicit `<a id="…">` in HTML flow outside comments and code blocks.
 */
export function documentAnchors(source: string, tree: Nodes = parseMarkdown(source)): Set<string> {
  const anchors = new Set<string>()
  const occurrences = new Map<string, number>()

  for (const heading of markdownHeadingLines(source, tree)) {
    const base = githubSlug(heading.text)
    let result = base
    let bump = occurrences.get(base) ?? 0
    while (anchors.has(result)) {
      bump += 1
      result = `${base}-${bump}`
    }
    occurrences.set(base, bump)
    anchors.add(result)
  }

  visitMarkdown(tree, (node: Nodes): void => {
    if (node.type !== 'html') return
    const html = node.value.replace(/<!--[\s\S]*?-->/g, '')
    for (const match of html.matchAll(/<a id="([^"]+)"/g)) anchors.add(match[1] ?? '')
  })

  return anchors
}

/** One Markdown file's link inputs and exposed anchors, collected from a single parse. */
export interface MarkdownLinkDocument {
  destinations: { url: string; line: number }[]
  anchors: Set<string>
}

/** Per-run reads, parses, and target probes shared across scanned sources and targets. */
export interface MarkdownLinkCache {
  document: (absPath: string) => MarkdownLinkDocument
  exists: (absPath: string) => boolean
}

function markdownLinkDocument(source: string): MarkdownLinkDocument {
  const tree = parseMarkdown(source)
  const destinations: MarkdownLinkDocument['destinations'] = []
  visitMarkdown(tree, (node: Nodes): void => {
    if ((node.type === 'link' || node.type === 'image' || node.type === 'definition') && 'url' in node) {
      destinations.push({ url: node.url, line: node.position?.start.line ?? 0 })
    }
  })
  return { destinations, anchors: documentAnchors(source, tree) }
}

function toRepoPath(absPath: string, scanRoot: string): string {
  return relative(scanRoot, absPath).split(sep).join('/')
}

/**
 * Create memoized file reads and existence probes for worktree or Git-index mode.
 */
export function markdownLinkCache(options: { cached?: boolean; scanRoot?: string } = {}): MarkdownLinkCache {
  const scanRoot = options.scanRoot ?? root
  const indexMode = options.cached === true
  const indexFiles = indexMode ? gitIndexPaths(scanRoot) : undefined
  const documents = new Map<string, MarkdownLinkDocument>()
  const existence = new Map<string, boolean>()

  const readSource = (absPath: string): string => {
    if (indexMode) {
      const repoPath = toRepoPath(absPath, scanRoot)
      if (indexFiles?.has(repoPath)) {
        const blob = readGitIndexBlob(scanRoot, repoPath)
        if (blob !== undefined) return blob.toString('utf8')
      }
    }
    return readFileSync(absPath, 'utf8')
  }

  return {
    document: (absPath) => {
      const hit = documents.get(absPath)
      if (hit) return hit
      const document = markdownLinkDocument(readSource(absPath))
      documents.set(absPath, document)
      return document
    },
    exists: (absPath) => {
      const hit = existence.get(absPath)
      if (hit !== undefined) return hit
      let exists = false
      if (indexMode && indexFiles !== undefined) {
        const repoPath = toRepoPath(absPath, scanRoot)
        if (!repoPath.startsWith('..')) {
          const dirPrefix = `${repoPath}/`
          exists = indexFiles.has(repoPath) || [...indexFiles].some(entry => entry.startsWith(dirPrefix))
        }
      }
      if (!exists) exists = existsSync(absPath)
      existence.set(absPath, exists)
      return exists
    },
  }
}

/**
 * Find every broken relative cross-link in one Markdown file via its AST.
 */
export function findViolations(
  absPath: string,
  cache: MarkdownLinkCache = markdownLinkCache(),
  scanRoot: string = root,
): Violation[] {
  const file = toRepoPath(absPath, scanRoot)
  const dir = dirname(absPath)
  const out: Violation[] = []

  for (const { url, line } of cache.document(absPath).destinations) {
    if (isExternal(url)) continue
    const target = pathPart(url)
    const resolved = target === '' ? absPath : resolve(dir, target)
    if (!cache.exists(resolved)) {
      out.push({ file, line, url, reason: 'target' })
      continue
    }
    const fragment = fragmentPart(url)
    if (fragment === null || !resolved.endsWith('.md')) continue
    if (!cache.document(resolved).anchors.has(fragment)) {
      out.push({ file, line, url, reason: 'anchor' })
    }
  }

  return out
}

function gitPaths(scanRoot: string, args: string[]): string[] {
  const result = spawnSync('git', ['-C', scanRoot, ...args], { encoding: 'utf8' })
  if (result.status !== 0) return []
  return result.stdout.split('\0').filter(Boolean)
}

/**
 * Resolve the list of Markdown files to check based on CLI flags:
 * - explicit `<files...>`: only those `.md` files
 * - `--cached` without files: staged `.md` files in Git index
 * - `--all`: all tracked `.md` files
 * - default (no args): uncommitted staged/unstaged/untracked `.md` files, or
 *   `HEAD` commit `.md` files when the worktree has no Markdown modifications
 */
function resolveTargetFiles(rawArgs: string[], scanRoot: string): { cached: boolean; files: string[] } {
  let cached = false
  let all = false
  const explicit: string[] = []

  for (const arg of rawArgs) {
    if (arg === '--cached') cached = true
    else if (arg === '--all') all = true
    else if (arg.startsWith('-')) {
      throw new Error(`unknown option ${arg} (expected --cached, --all, or file paths)`)
    } else {
      explicit.push(toRepoPath(resolve(scanRoot, arg), scanRoot))
    }
  }

  let candidates: string[]
  if (explicit.length > 0) {
    candidates = explicit
  } else if (cached) {
    candidates = gitPaths(scanRoot, ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z', '--', '*.md'])
  } else if (all) {
    candidates = gitPaths(scanRoot, ['ls-files', '-z', '--', '*.md'])
  } else {
    const uncommitted = new Set<string>([
      ...gitPaths(scanRoot, ['diff', '--name-only', '--diff-filter=ACMR', '-z', 'HEAD', '--', '*.md']),
      ...gitPaths(scanRoot, ['ls-files', '--others', '--exclude-standard', '-z', '--', '*.md']),
    ])
    candidates = uncommitted.size > 0
      ? [...uncommitted]
      : gitPaths(scanRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--diff-filter=ACMR', '-z', 'HEAD', '--', '*.md'])
  }

  const indexFiles = cached ? gitIndexPaths(scanRoot) : undefined
  const unique = [...new Set(candidates)]
    .filter(file => file.endsWith('.md'))
    .filter(file => cached ? indexFiles?.has(file) === true : existsSync(resolve(scanRoot, file)))
    .sort()

  return { cached, files: unique }
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  let targetSpec: { cached: boolean; files: string[] }
  try {
    targetSpec = resolveTargetFiles(process.argv.slice(2), root)
  } catch (error) {
    console.error(`verify-md-links: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  }

  const { cached, files } = targetSpec
  if (files.length === 0) {
    console.log('verify-md-links: 0 file(s) changed, skipped.')
    process.exit(0)
  }

  const cache = markdownLinkCache({ cached, scanRoot: root })
  const all = files.flatMap(file => findViolations(resolve(root, file), cache, root))

  if (all.length === 0) {
    console.log(`verify-md-links: ${files.length} file(s) checked, all relative cross-links and fragments resolve.`)
    process.exit(0)
  }

  console.error('verify-md-links: broken relative cross-links found:')
  for (const v of all) {
    console.error(`  ${v.file}:${v.line}  ${v.url}  (${v.reason === 'target' ? 'target does not exist' : 'no such anchor in target'})`)
  }
  process.exit(1)
}
