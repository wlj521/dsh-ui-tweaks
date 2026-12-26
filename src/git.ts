/**
 * dsh-ui-tweaks — Git backend (host half).
 *
 * Executes read-only and mutating git commands in a session's working
 * directory (the "current project", resolved from the session header's cwd)
 * for the GitBar: status snapshot (branch, ahead/behind, changed files with
 * ±line counts), branch enumeration, per-file diff views, and the commit /
 * push / switch / create actions.
 *
 * Every command runs through `child_process.execFile` — never a shell, args
 * as an argv array, cwd pinned, bounded timeout, abort propagation — so
 * repo-controlled strings cannot escape into a shell and a hung remote cannot
 * wedge the plugin.
 * @module dsh-ui-tweaks/git
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { basename, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { RouteFailure } from './web.ts'

/** Caller input git will refuse: answer 400 instead of the default conflict. */
function inputError(message: string): RouteFailure {
  return new RouteFailure(message, 400, 'invalid-request')
}

/** One changed file with its ±line counts. */
export interface GitFileChange {
  path: string
  /** Source path of a rename/copy entry (`path` is the destination). */
  oldPath?: string
  /** Display status: M / A / D / R / C / U (untracked). */
  status: string
  added: number
  deleted: number
  untracked: boolean
}

/** Full status snapshot for one session cwd. */
export interface GitSnapshot {
  isRepo: boolean
  /** Absolute working directory, when resolvable. */
  cwd?: string
  /** Current branch name, or null when detached. */
  branch: string | null
  /** Short HEAD sha while detached. */
  detachedHead?: string
  /** Upstream ref name (e.g. `origin/main`), when tracked. */
  upstream?: string
  /** Commits ahead of the upstream. */
  ahead: number
  /** Commits behind the upstream. */
  behind: number
  hasRemote: boolean
  clean: boolean
  files: GitFileChange[]
  totalAdded: number
  totalDeleted: number
}

/** Local + remote branch enumeration. */
export interface GitBranches {
  current: string | null
  local: string[]
  remote: string[]
}

/** One tag: its name plus the commit it points at. */
export interface GitTag {
  name: string
  /** Short hash of the tagged commit. */
  hash: string
  /** Subject line of the tagged commit. */
  subject: string
}

/** Tag enumeration, newest creation date first. */
export interface GitTags {
  tags: GitTag[]
}

/** One commit row of the graph table. */
export interface GitGraphCommit {
  /** Full hashes of the parent commits, first parent first (empty at root commits). */
  parents: string[]
  /** Full commit hash. */
  fullHash: string
  /** Short hash (7 chars). */
  hash: string
  /** Subject line. */
  subject: string
  /** Author name. */
  author: string
  /** ISO-8601 commit date. */
  date: string
  /** Relative date, e.g. "3 days ago". */
  dateRelative: string
  /** Ref decorations, e.g. `HEAD -> main, origin/main` (outer parens stripped). */
  refs: string
}

/** Git commit graph table (structured rows across all refs; the client lays
 *  out the branch lanes and draws the fork/merge SVG itself from `parents`). */
export interface GitGraph {
  commits: GitGraphCommit[]
  /** Whether the requested commit window was cut off by the limit. */
  truncated: boolean
}

/** One rendered line of a per-file diff view. */
export interface DiffLine {
  type: 'hunk' | 'add' | 'del' | 'ctx'
  /** Old-file line number (null for added lines). */
  old: number | null
  /** New-file line number (null for deleted lines). */
  new: number | null
  /** Content after the +/-/space prefix; hunk lines carry the full `@@` header. */
  text: string
}

/** Structured per-file diff for the GitBar side panel. */
export interface GitDiffResult {
  path: string
  /** `hunk` = changed ranges only; `full` = whole file with added lines marked. */
  mode: 'hunk' | 'full'
  lines: DiffLine[]
  truncated: boolean
}

/** Empty snapshot for non-repo / unresolvable sessions. */
const NO_REPO: GitSnapshot = {
  isRepo: false,
  branch: null,
  ahead: 0,
  behind: 0,
  hasRemote: false,
  clean: true,
  files: [],
  totalAdded: 0,
  totalDeleted: 0,
}

/** Reasonable ceilings: line-count reads and full-file views stay bounded. */
const MAX_COUNT_FILE_BYTES = 512 * 1024
const MAX_DIFF_FILE_BYTES = 1024 * 1024
const MAX_FULL_LINES = 20000
/** Diff panel: upper bound on rendered hunk lines (a huge pnpm-lock.yaml diff
 *  can exceed 3000 lines, which freezes the GUI). */
const MAX_DIFF_ROWS = 500

const GIT_TIMEOUT_MS = 10000

/** How long one snapshot may be reused by another poller (header chip, diff tab…). */
const SNAPSHOT_TTL_MS = 2500

/** Untracked-file line counts run with at most this many reads in flight. */
const UNTRACKED_READ_CONCURRENCY = 8

interface RunResult {
  stdout: string
  stderr: string
}

interface RunOpts {
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
}

/** Run one git command with cwd pinned, no shell, bounded timeout, abort propagation. */
function runGit(
  cwd: string,
  args: readonly string[],
  opts: RunOpts = {},
): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? GIT_TIMEOUT_MS)
    const onOuterAbort = (): void => { controller.abort() }
    opts.signal?.addEventListener('abort', onOuterAbort, { once: true })
    execFile('git', [...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      signal: controller.signal,
      maxBuffer: 32 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onOuterAbort)
      if (error !== null) {
        reject(Object.assign(new Error(error.message), {
          cause: error,
          code: (error as NodeJS.ErrnoException).code,
          stdout,
          stderr,
          aborted: controller.signal.aborted,
        }))
        return
      }
      resolvePromise({ stdout, stderr })
    })
  })
}

/** Parse `git status --porcelain=v1 -z --branch` output into XY entries with
 *  paths. The leading `## ` branch-header record (present because of
 *  `--branch`) is skipped here; `parseStatusHeader` decodes it. */
export function parseStatusPorcelainZ(stdout: string): Array<{ index: string; worktree: string; path: string; oldPath?: string }> {
  const out: Array<{ index: string; worktree: string; path: string; oldPath?: string }> = []
  const parts = stdout.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (part === undefined || part.length < 3) continue
    if (part.startsWith('## ')) continue
    const xy = part.slice(0, 2)
    let path = part.slice(3)
    const index = xy.charAt(0)
    const worktree = xy.charAt(1)
    // With -z, rename/copy entries put the DESTINATION path in this record and
    // the SOURCE path in the next NUL field (non-z is the other way round).
    // Keep the destination — it is what the worktree contains now; only skip
    // the source record. (Keeping the source showed a file that no longer
    // exists, and its numstat key never matched.)
    if (index === 'R' || index === 'C') {
      const source = parts[i + 1]
      i++
      if (path === '') continue
      // The source is needed by the selective commit: `git commit -- <dest>`
      // alone would record an ADD and leave the deletion staged.
      out.push(source !== undefined && source !== ''
        ? { index, worktree, path, oldPath: source }
        : { index, worktree, path })
      continue
    }
    if (path !== '') out.push({ index, worktree, path })
  }
  return out
}

/** Branch/upstream/tracking info carried by the `## ` record of
 *  `git status --porcelain -z --branch` — replaces three separate git calls
 *  (branch --show-current, rev-parse @{upstream}, rev-list --count). */
export interface StatusHeader {
  branch: string | null
  detached: boolean
  upstream?: string
  ahead: number
  behind: number
}

export function parseStatusHeader(stdout: string): StatusHeader {
  const first = stdout.split('\0', 1)[0] ?? ''
  if (!first.startsWith('## ')) return { branch: null, detached: false, ahead: 0, behind: 0 }
  const header = first.slice(3)
  // Fresh repo before the first commit.
  const noCommits = 'No commits yet on '
  if (header.startsWith(noCommits)) {
    return { branch: header.slice(noCommits.length), detached: false, ahead: 0, behind: 0 }
  }
  // Detached HEAD — the caller resolves the short sha separately.
  if (header.startsWith('HEAD (no branch)')) return { branch: null, detached: true, ahead: 0, behind: 0 }
  // `main...origin/main [ahead 1, behind 2]` — the bracket is optional and so
  // is the `...upstream` half.
  const bracketStart = header.indexOf(' [')
  const refs = bracketStart >= 0 ? header.slice(0, bracketStart) : header
  const tracking = bracketStart >= 0 ? header.slice(bracketStart + 2, Math.max(bracketStart + 2, header.length - 1)) : ''
  const refParts = refs.split('...')
  const local = refParts[0] ?? ''
  const upstreamRef = refParts[1]
  const out: StatusHeader = { branch: local !== '' ? local : null, detached: false, ahead: 0, behind: 0 }
  if (upstreamRef !== undefined && upstreamRef !== '') out.upstream = upstreamRef
  for (const piece of tracking.split(',')) {
    const match = piece.trim().match(/^(ahead|behind)\s+(\d+)$/)
    if (match === null) continue
    if (match[1] === 'ahead') out.ahead = Number(match[2]) || 0
    else out.behind = Number(match[2]) || 0
  }
  return out
}

/**
 * Parse `git diff --numstat -z` output into a path → {added, deleted} map.
 * Records are NUL-separated: a normal entry is `added\tdeleted\tpath`, a
 * rename/copy entry is `added\tdeleted\t` followed by the old path and then
 * the new path. The key is always the NEW path, matching `status -z`.
 */
export function parseNumstat(stdout: string): Map<string, { added: number; deleted: number }> {
  const out = new Map<string, { added: number; deleted: number }>()
  const fields = stdout.split('\0')
  for (let i = 0; i < fields.length; i += 1) {
    const line = fields[i]
    if (line === undefined || line === '') continue
    const tab1 = line.indexOf('\t')
    if (tab1 < 0) continue
    const tab2 = line.indexOf('\t', tab1 + 1)
    if (tab2 < 0) continue
    const addedRaw = line.slice(0, tab1)
    const deletedRaw = line.slice(tab1 + 1, tab2)
    let path = line.slice(tab2 + 1)
    if (path === '') {
      // Rename/copy: the old and new paths are the next two NUL fields.
      const newPath = fields[i + 2]
      i += 2
      if (newPath === undefined || newPath === '') continue
      path = newPath
    }
    if (path === '') continue
    // Binary files report `-` in both numeric fields.
    const added = addedRaw === '-' ? 0 : Number(addedRaw) || 0
    const deleted = deletedRaw === '-' ? 0 : Number(deletedRaw) || 0
    out.set(path, { added, deleted })
  }
  return out
}

/** Merge numstat records into one map (later records win per path). */
function mergeNumstat(map: Map<string, { added: number; deleted: number }>, stdout: string): void {
  for (const [path, value] of parseNumstat(stdout)) map.set(path, value)
}

/** Resolve a repo-relative path safely: must stay inside the cwd. */
function resolveWithin(cwd: string, path: string): string {
  const full = resolve(cwd, path)
  if (full !== cwd && !full.startsWith(cwd + sep)) {
    throw inputError(`path escapes the working directory: ${path}`)
  }
  return full
}

/** Count newline-delimited lines of a small text file; 0 for binary/oversized.
 *  Async (fs/promises) so a batch of untracked files runs concurrently instead
 *  of blocking the plugin's event loop with one sync read per file. */
async function countFileLines(cwd: string, path: string): Promise<number> {
  try {
    const full = resolveWithin(cwd, path)
    const info = await stat(full)
    if (!info.isFile() || info.size > MAX_COUNT_FILE_BYTES) return 0
    const buf = await readFile(full)
    if (buf.includes(0)) return 0
    let lines = 0
    for (let i = 0; i < buf.length; i++) if (buf[i] === 10) lines++
    if (buf.length > 0 && buf[buf.length - 1] !== 10) lines++
    return lines
  } catch {
    return 0
  }
}

/** Read a text file (or a deleted file's HEAD content) with a size cap.
 *  Async (fs/promises): a 1 MiB read used to block the host event loop. */
async function readFileContent(cwd: string, path: string, signal?: AbortSignal): Promise<{ content: string; truncated: boolean }> {
  const full = resolveWithin(cwd, path)
  try {
    const info = await stat(full)
    if (info.size > MAX_DIFF_FILE_BYTES) {
      // Read the head of the file only; mark truncated.
      const fd = await open(full, 'r')
      try {
        const buf = Buffer.alloc(MAX_DIFF_FILE_BYTES)
        const { bytesRead } = await fd.read(buf, 0, MAX_DIFF_FILE_BYTES, 0)
        return { content: buf.subarray(0, bytesRead).toString('utf8'), truncated: true }
      } finally {
        await fd.close()
      }
    }
    return { content: await readFile(full, 'utf8'), truncated: false }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
  }
  // Deleted (or renamed-away) file: read from HEAD.
  const { stdout } = await runGit(cwd, ['show', `HEAD:${path}`], { signal })
  const truncated = Buffer.byteLength(stdout) > MAX_DIFF_FILE_BYTES
  return { content: truncated ? stdout.slice(0, MAX_DIFF_FILE_BYTES) : stdout, truncated }
}

/** Run `run` over `items` with at most `limit` promises in flight. */
async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next
      next += 1
      out[index] = await run(items[index] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), Math.max(items.length, 1)) }, worker))
  return out
}

/** Parse a unified diff stream into typed lines with line numbers. */
function parseUnifiedDiff(text: string): DiffLine[] {
  const out: DiffLine[] = []
  let oldN = 0
  let newN = 0
  for (const raw of text.split('\n')) {
    if (raw === '') continue
    if (raw.startsWith('@@')) {
      out.push({ type: 'hunk', old: null, new: null, text: raw })
      // Seed the counters from the hunk header: `@@ -oldStart,oldCount +newStart,newCount @@`.
      const match = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
      oldN = match !== null ? Number(match[1]) - 1 : 0
      newN = match !== null ? Number(match[2]) - 1 : 0
      continue
    }
    if (raw.startsWith('diff --git') || raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ ') || raw.startsWith('\\ No newline')) {
      continue
    }
    if (raw.startsWith('+')) {
      newN++
      out.push({ type: 'add', old: null, new: newN, text: raw.slice(1) })
      continue
    }
    if (raw.startsWith('-')) {
      oldN++
      out.push({ type: 'del', old: oldN, new: null, text: raw.slice(1) })
      continue
    }
    oldN++
    newN++
    out.push({ type: 'ctx', old: oldN, new: newN, text: raw.slice(1) })
  }
  return out
}

/** Collect the new-file line numbers that are additions, from a unified diff. */
function addedNewLineNumbers(diff: DiffLine[]): Set<number> {
  const out = new Set<number>()
  for (const line of diff) {
    if (line.type === 'add' && line.new !== null) out.add(line.new)
  }
  return out
}

/**
 * The Git service: resolves a session's cwd and runs git on its behalf.
 * @param ctx - plugin context (sessions is read structurally, never required).
 */
export class GitBackend {
  constructor(private readonly ctx: Context) {}

  /** Resolve the session's working directory, or undefined when absent. */
  resolveCwd(sessionId: string | undefined): string | undefined {
    if (sessionId !== undefined) {
      // Optional-service read: sessions is absent in headless assemblies.
      const sessions = this.ctx.get('sessions') as { get(id: string): { header?: { cwd?: string } } | undefined } | undefined
      const session = sessions?.get(sessionId)
      const cwd = session?.header?.cwd
      if (typeof cwd === 'string' && cwd !== '' && existsSync(cwd)) return cwd
    }
    return undefined
  }

  /** Structural face of the workspace registry (options door, like sessions). */
  private workspaceRegistry():
    | {
        list?: () => Array<{ id?: string; title?: string; defaultEnvironmentId?: string }>
        environments?: { mainDirectory?: (environmentId: string) => string }
      }
    | undefined {
    // The Host service is `workspaceRegistry` (the browser-side one is named
    // `workspaces`, which a Host plugin can never resolve). Since workspace
    // storage domain v3 a workspace no longer carries its directory: the
    // directory is the main resource of the environment its
    // `defaultEnvironmentId` names. Same seam `SessionDeleteBackend` reads.
    return this.ctx.get('workspaceRegistry') as
      | {
          list?: () => Array<{ id?: string; title?: string; defaultEnvironmentId?: string }>
          environments?: { mainDirectory?: (environmentId: string) => string }
        }
      | undefined
  }

  /** Main directory of a workspace's default environment (normalized), or undefined when unreadable. */
  private workspaceDirectory(workspace: { defaultEnvironmentId?: string }): string | undefined {
    if (typeof workspace.defaultEnvironmentId !== 'string' || workspace.defaultEnvironmentId === '') return undefined
    try {
      const directory = this.workspaceRegistry()?.environments?.mainDirectory?.(workspace.defaultEnvironmentId)
      return typeof directory === 'string' && directory !== '' ? resolve(directory) : undefined
    } catch {
      // An unreadable environment must not take the whole GitBar request down.
      return undefined
    }
  }

  /**
   * Resolve one workspace by its stable id. Titles and basenames may repeat,
   * but the id identifies exactly one workspace, so the hero/new-session chip
   * uses this instead of guessing from a display title.
   */
  resolveWorkspaceCwdById(id: string | undefined): string | undefined {
    if (id === undefined || id === '') return undefined
    const workspace = this.workspaceRegistry()?.list?.().find(candidate => candidate.id === id)
    if (workspace === undefined) return undefined
    const cwd = this.workspaceDirectory(workspace)
    if (typeof cwd === 'string' && cwd !== '' && existsSync(cwd)) return cwd
    return undefined
  }

  /**
   * Whether a workspace with this stable id is registered, even when its main
   * directory is not readable. An unknown id can never become resolvable and
   * must not be reported as the transient startup race.
   */
  hasWorkspaceId(id: string | undefined): boolean {
    if (id === undefined || id === '') return false
    return this.workspaceRegistry()?.list?.().some(candidate => candidate.id === id) === true
  }

  /**
   * Resolve a workspace title (legacy hero targets without an id) to its
   * directory. Matches the display title exactly first, then the basename.
   * Duplicate titles/basenames that point at different directories are refused
   * as ambiguous instead of silently picking the first one; alternate spellings
   * of the same directory (separators, dot segments, Windows casing) are not
   * ambiguous. Optional-service read like resolveCwd.
   */
  resolveWorkspaceCwd(name: string | undefined): string | undefined {
    if (name === undefined || name === '') return undefined
    const candidates = (this.workspaceRegistry()?.list?.() ?? []).map(workspace => {
      const directory = this.workspaceDirectory(workspace)
      return {
        title: workspace.title,
        directory,
        key: directory === undefined ? undefined : canonicalWorkspaceDirectory(directory),
      }
    })
    // Only one distinct, known directory may match; an unresolved environment
    // alongside a usable one is still ambiguous.
    const uniqueDirectory = (matches: typeof candidates): string | undefined => {
      const first = matches[0]
      if (first === undefined || first.directory === undefined || first.key === undefined) return undefined
      return matches.every(match => match.key === first.key) ? first.directory : undefined
    }
    const titleMatches = candidates.filter(workspace => workspace.title === name)
    const matches = titleMatches.length > 0
      ? titleMatches
      : candidates.filter(workspace => workspace.directory !== undefined && workspaceBasenameMatches(workspace.directory, name))
    const cwd = uniqueDirectory(matches)
    return cwd !== undefined && existsSync(cwd) ? cwd : undefined
  }

  /**
   * Resolve either target form to a cwd: session id first, then workspace id,
   * then the legacy workspace title.
   */
  resolveTargetCwd(target: {
    session?: string | undefined
    ws?: string | undefined
    wsId?: string | undefined
  }): string | undefined {
    const bySession = this.resolveCwd(target.session)
    if (bySession !== undefined) return bySession
    // A supplied workspace id is authoritative: never fall back to a title that
    // could name a different workspace with the same display name.
    if (target.wsId !== undefined && target.wsId !== '') return this.resolveWorkspaceCwdById(target.wsId)
    return this.resolveWorkspaceCwd(target.ws)
  }

  /** Short-lived snapshot cache: the header chip, the diff tab and an open
   *  diff panel poll the same session independently; a 2.5s window folds
   *  those ticks into one git spawn batch. Mutating requests invalidate it. */
  private readonly snapshotCache = new Map<string, { at: number; snapshot: GitSnapshot }>()
  /** One in-flight batch per cwd so simultaneous pollers share it. */
  private readonly snapshotInflight = new Map<string, Promise<GitSnapshot>>()

  /** Drop cached snapshots — call after any mutating git command. */
  invalidate(cwd?: string): void {
    if (cwd === undefined) this.snapshotCache.clear()
    else this.snapshotCache.delete(cwd)
  }

  /**
   * Status snapshot with a short TTL and in-flight coalescing. Aborting
   * `signal` only stops this waiter; the shared batch (bounded by the git
   * timeout) keeps running for the other pollers and fills the cache.
   */
  async snapshot(cwd: string, signal?: AbortSignal): Promise<GitSnapshot> {
    signal?.throwIfAborted()
    const cached = this.snapshotCache.get(cwd)
    if (cached !== undefined && Date.now() - cached.at < SNAPSHOT_TTL_MS) return cached.snapshot
    let pending = this.snapshotInflight.get(cwd)
    if (pending === undefined) {
      const task = this.buildSnapshot(cwd)
        .then((snapshot) => {
          this.snapshotCache.set(cwd, { at: Date.now(), snapshot })
          return snapshot
        })
        .finally(() => {
          if (this.snapshotInflight.get(cwd) === task) this.snapshotInflight.delete(cwd)
        })
      pending = task
      this.snapshotInflight.set(cwd, pending)
    }
    const snapshot = await pending
    signal?.throwIfAborted()
    return snapshot
  }

  /** Full status snapshot for a session's cwd. One merged `status -z --branch
   *  --untracked-files=all` call carries branch/upstream/tracking and the
   *  per-file untracked list (no ls-files expansion pass), and every read —
   *  repo probe included — runs in one parallel batch. The previous nine
   *  sequential process spawns cost ~700ms on Windows, this costs one spawn. */
  private async buildSnapshot(cwd: string, signal?: AbortSignal): Promise<GitSnapshot> {
    const [inside, status, worktreeNumstat, stagedNumstat, remotes] = await Promise.all([
      runGit(cwd, ['rev-parse', '--is-inside-work-tree'], { signal }).catch(() => undefined),
      runGit(cwd, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all'], { signal }).catch(() => undefined),
      runGit(cwd, ['diff', '--numstat', '-z'], { signal }).catch(() => undefined),
      runGit(cwd, ['diff', '--cached', '--numstat', '-z'], { signal }).catch(() => undefined),
      runGit(cwd, ['remote'], { signal }).catch(() => undefined),
    ])
    if (inside === undefined || status === undefined) {
      // Fresh array: the shared NO_REPO literal's `files` must never be
      // handed out (a caller mutating it would leak into every later answer).
      return { ...NO_REPO, cwd, files: [] }
    }

    const header = parseStatusHeader(status.stdout)
    let detachedHead: string | undefined
    if (header.detached) {
      // Detached HEAD has no branch name; resolve the short sha for display.
      try {
        const { stdout } = await runGit(cwd, ['rev-parse', '--short', 'HEAD'], { signal })
        detachedHead = stdout.trim() || undefined
      } catch {
        // Keep it undefined.
      }
    }

    const numstat = new Map<string, { added: number; deleted: number }>()
    if (worktreeNumstat !== undefined) mergeNumstat(numstat, worktreeNumstat.stdout)
    if (stagedNumstat !== undefined) mergeNumstat(numstat, stagedNumstat.stdout)

    const files: GitFileChange[] = []
    for (const entry of parseStatusPorcelainZ(status.stdout)) {
      const untrackedFile = entry.index === '?' || entry.worktree === '?'
      const nums = numstat.get(entry.path)
      files.push({
        path: entry.path,
        ...(entry.oldPath !== undefined ? { oldPath: entry.oldPath } : {}),
        status: untrackedFile ? 'U' : entry.index === ' ' ? entry.worktree : entry.index,
        added: nums?.added ?? 0,
        deleted: nums?.deleted ?? 0,
        untracked: untrackedFile,
      })
    }
    // Untracked files never appear in numstat; describe each by its line
    // count. Concurrent async reads — a batch of new files must not block the
    // plugin's event loop the way one sync read per file used to.
    await mapLimit(files.filter(file => file.untracked), UNTRACKED_READ_CONCURRENCY, async (file) => {
      file.added = await countFileLines(cwd, file.path)
    })
    files.sort((a, b) => a.path.localeCompare(b.path))

    let totalAdded = 0
    let totalDeleted = 0
    for (const file of files) {
      totalAdded += file.added
      totalDeleted += file.deleted
    }

    const hasRemote = (remotes?.stdout.trim().length ?? 0) > 0

    return {
      isRepo: true,
      cwd,
      branch: header.branch,
      ...(detachedHead !== undefined ? { detachedHead } : {}),
      ...(header.upstream !== undefined ? { upstream: header.upstream } : {}),
      ahead: header.ahead,
      behind: header.behind,
      hasRemote,
      clean: files.length === 0,
      files,
      totalAdded,
      totalDeleted,
    }
  }

  /** Local + remote branch enumeration. */
  async branches(cwd: string, signal?: AbortSignal): Promise<GitBranches> {
    let current: string | null = null
    try {
      const { stdout } = await runGit(cwd, ['branch', '--show-current'], { signal })
      current = stdout.trim() || null
    } catch {
      // Ignore.
    }
    const local: string[] = []
    const remote: string[] = []
    try {
      const { stdout } = await runGit(cwd, ['branch', '--format=%(refname:short)'], { signal })
      for (const line of stdout.split('\n')) {
        const name = line.trim()
        if (name !== '') local.push(name)
      }
    } catch {
      // Ignore.
    }
    try {
      // Full refnames, then strip `refs/remotes/` ourselves: with
      // `%(refname:short)` git collapses `refs/remotes/origin/HEAD` to a bare
      // `origin`, which would show up as a phantom remote branch.
      const { stdout } = await runGit(cwd, ['branch', '-r', '--format=%(refname)'], { signal })
      for (const line of stdout.split('\n')) {
        const ref = line.trim()
        if (!ref.startsWith('refs/remotes/')) continue
        const name = ref.slice('refs/remotes/'.length)
        if (name === '' || name === 'HEAD' || name.endsWith('/HEAD')) continue
        remote.push(name)
      }
    } catch {
      // Ignore.
    }
    return { current, local, remote }
  }

  /**
   * Per-file diff for the side panel. `mode: 'hunk'` returns only the changed
   * ranges (untracked files render as whole-file additions); `mode: 'full'`
   * returns the whole file with added lines marked.
   */
  async diff(cwd: string, path: string, mode: 'hunk' | 'full', signal?: AbortSignal): Promise<GitDiffResult> {
    if (path.includes('\0')) throw inputError('invalid path')
    if (mode !== 'hunk' && mode !== 'full') throw inputError('invalid mode')

    // New / untracked files have no HEAD side; the whole file is an addition.
    let isUntracked = false
    let hasHeadVersion = true
    try {
      await runGit(cwd, ['ls-files', '--error-unmatch', '--', path], { signal })
    } catch {
      hasHeadVersion = false
    }
    try {
      const { stdout } = await runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], { signal })
      isUntracked = stdout.split('\0').includes(path)
    } catch {
      isUntracked = false
    }

    if (!hasHeadVersion && !isUntracked) {
      throw new RouteFailure(`not a changed file in this repository: ${path}`, 404, 'not-changed')
    }

    const fromHead = !isUntracked && hasHeadVersion
    let hunkText = ''
    if (fromHead) {
      const [staged, unstaged] = await Promise.all([
        runGit(cwd, ['diff', '--cached', '--no-ext-diff', '--unified=3', '--', path], { signal }).catch(() => ({ stdout: '', stderr: '' })),
        runGit(cwd, ['diff', '--no-ext-diff', '--unified=3', '--', path], { signal }).catch(() => ({ stdout: '', stderr: '' })),
      ])
      hunkText = `${staged.stdout}${unstaged.stdout}`
    }
    const hunkLines = fromHead ? parseUnifiedDiff(hunkText) : []

    if (mode === 'hunk') {
      if (!fromHead) {
        const { content, truncated } = await readFileContent(cwd, path, signal)
        const lines: DiffLine[] = content.split('\n').map((text, i) => ({
          type: 'add' as const,
          old: null,
          new: i + 1,
          text,
        }))
        if (lines.length > 0 && lines[lines.length - 1]?.text === '') lines.pop()
        // Same row cap as the tracked hunk view: an untracked file may be up
        // to MAX_DIFF_FILE_BYTES long, which is hundreds of thousands of rows.
        if (lines.length > MAX_DIFF_ROWS) {
          return {
            path,
            mode,
            lines: [...lines.slice(0, MAX_DIFF_ROWS), { type: 'hunk', old: null, new: null, text: `… diff truncated (${lines.length} lines)` }],
            truncated: true,
          }
        }
        return { path, mode, lines, truncated }
      }
      if (hunkLines.length > MAX_DIFF_ROWS) {
        // Cap the DOM the panel renders — a >3000-line lockfile diff freezes
        // the GUI. Keep the head hunks (what the eye reads first) and a
        // trailing marker, like git's own pager truncation.
        return {
          path,
          mode,
          lines: [...hunkLines.slice(0, MAX_DIFF_ROWS), { type: 'hunk', old: null, new: null, text: `… diff truncated (${hunkLines.length} lines)` }],
          truncated: true,
        }
      }
      return { path, mode, lines: hunkLines, truncated: false }
    }

    // Full-file view: read the working-tree content, mark added lines.
    const { content, truncated } = await readFileContent(cwd, path, signal)
    const addedSet = addedNewLineNumbers(hunkLines)
    const allAdded = !fromHead
    const rawLines = content.split('\n')
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()
    const lines: DiffLine[] = rawLines.slice(0, MAX_FULL_LINES).map((text, i) => ({
      type: allAdded || addedSet.has(i + 1) ? 'add' : 'ctx',
      old: null,
      new: i + 1,
      text,
    }))
    return { path, mode, lines, truncated: truncated || rawLines.length > MAX_FULL_LINES }
  }

  /**
   * Stage and commit; optionally push afterwards. Returns the short hash.
   * When `exclude` names changed files, they are unstaged and left out of the
   * commit (they stay in the working tree); otherwise everything is staged
   * with `git add -A`.
   */
  async commit(
    cwd: string,
    message: string,
    opts: { push?: boolean; exclude?: readonly string[]; tag?: string; signal?: AbortSignal } = {},
  ): Promise<{ hash?: string; pushed: boolean; tag?: string }> {
    const msg = message.trim()
    if (msg === '') throw inputError('commit message is empty')
    const exclude = (opts.exclude ?? []).filter(path => path !== '')
    if (exclude.length === 0) {
      await runGit(cwd, ['add', '-A'], { signal: opts.signal })
      await runGit(cwd, ['commit', '-m', msg], { signal: opts.signal })
    } else {
      // Selective commit. `git commit -- <pathspec>` records the CURRENT
      // WORKTREE content of those paths and leaves every other index entry
      // untouched, so a user's own staged work survives. (The previous
      // `git reset` wiped their staging, then staged only the included files.)
      // A rename needs its source in the pathspec as well: with the destination
      // alone, git records an ADD and leaves the deletion staged.
      const snapshot = await this.buildSnapshot(cwd, opts.signal)
      const included = snapshot.files.filter(file => !exclude.includes(file.path))
      if (included.length === 0) throw new Error('no files to commit — everything is excluded')
      const paths = included.flatMap(file =>
        file.oldPath === undefined ? [file.path] : [file.path, file.oldPath])
      // A never-tracked file is unknown to git: a pathspec commit refuses it
      // until the path exists in the index. Intent-to-add records the path only.
      const untracked = included.filter(file => file.untracked).map(file => file.path)
      if (untracked.length > 0) await runGit(cwd, ['add', '-N', '--', ...untracked], { signal: opts.signal })
      await runGit(cwd, ['commit', '-m', msg, '--', ...paths], { signal: opts.signal })
    }
    let hash: string | undefined
    try {
      const { stdout } = await runGit(cwd, ['rev-parse', '--short', 'HEAD'], { signal: opts.signal })
      hash = stdout.trim() || undefined
    } catch {
      // Hash is informational only.
    }
    // Tag BEFORE pushing so a bad tag name fails before anything left the
    // machine; the tag itself rides to the remote only after the code did.
    // The commit-band shortcut creates a lightweight tag on HEAD.
    const tag = opts.tag?.trim() ?? ''
    let tagCreated: string | undefined
    if (tag !== '') {
      await this.createTag(cwd, tag, opts.signal !== undefined ? { signal: opts.signal } : {})
      tagCreated = tag
    }
    let pushed = false
    if (opts.push === true) {
      await this.push(cwd, opts.signal)
      pushed = true
      if (tagCreated !== undefined) await this.pushTag(cwd, tagCreated, opts.signal)
    }
    const result: { hash?: string; pushed: boolean; tag?: string } = { pushed }
    if (hash !== undefined) result.hash = hash
    if (tagCreated !== undefined) result.tag = tagCreated
    return result
  }

  /** Delete a local branch (force; the UI confirms first). Protected branches cannot be deleted. */
  async deleteBranch(cwd: string, name: string, signal?: AbortSignal): Promise<void> {
    if (!isValidBranchName(name)) throw inputError('invalid branch name')
    if (isProtectedBranchName(name)) throw new Error(`cannot delete protected branch: ${name}`)
    const { stdout } = await runGit(cwd, ['branch', '--show-current'], { signal })
    if (stdout.trim() === name) throw new Error(`cannot delete the current branch: ${name}`)
    await runGit(cwd, ['branch', '-D', name], { signal })
  }

  /**
   * Delete a remote branch (`origin/foo` → `git push origin --delete foo`).
   * Protected branches cannot be deleted. The local remote-tracking ref is
   * pruned afterwards so the branch list refreshes without waiting for a fetch.
   */
  async deleteRemoteBranch(cwd: string, name: string, signal?: AbortSignal): Promise<void> {
    const idx = name.indexOf('/')
    if (idx <= 0 || idx === name.length - 1) throw inputError('invalid remote branch name')
    const remote = name.slice(0, idx)
    const branch = name.slice(idx + 1)
    if (remote.includes('/') || !isValidBranchName(remote) || !isValidBranchName(branch)) {
      throw inputError('invalid remote branch name')
    }
    if (isProtectedBranchName(branch)) throw new Error(`cannot delete protected branch: ${branch}`)
    await runGit(cwd, ['push', remote, '--delete', branch], { signal })
    // Best-effort prune of the stale remote-tracking ref.
    await runGit(cwd, ['branch', '-dr', name], { signal }).catch(() => {})
  }

  /**
   * Rename a branch (`git branch -m`). Renaming the current branch moves HEAD
   * with it; a remote upstream keeps its old name — pushing the new name and
   * deleting the old remote branch stays an explicit separate step.
   */
  async renameBranch(cwd: string, name: string, newName: string, signal?: AbortSignal): Promise<void> {
    if (!isValidBranchName(name) || !isValidBranchName(newName)) throw inputError('invalid branch name')
    if (isProtectedBranchName(name)) throw new Error(`cannot rename protected branch: ${name}`)
    if (name === newName) return
    await runGit(cwd, ['branch', '-m', name, newName], { signal })
  }

  /** Tags newest-first, each with the short hash + subject of its commit. */
  async tags(cwd: string, signal?: AbortSignal): Promise<GitTags> {
    const { stdout } = await runGit(cwd, [
      'tag', '--list', '--sort=-creatordate',
      '--format=%(refname:short)%09%(objectname:short)%09%(contents:subject)',
    ], { signal })
    const tags: GitTag[] = []
    for (const line of stdout.split('\n')) {
      const [name, hash, subject] = line.split('\t')
      if (name !== undefined && name !== '' && hash !== undefined && hash !== '') {
        tags.push({ name, hash, subject: subject ?? '' })
      }
    }
    return { tags }
  }

  /**
   * Create a tag on HEAD, or on `ref` (any hash/branch the rev-parse accepts)
   * for back-tagger duty. With a message the tag is annotated, otherwise it is
   * a lightweight pointer. Refuses an already-taken name (git enforces this
   * too — the check just makes the API error readable).
   */
  async createTag(
    cwd: string,
    name: string,
    opts: { message?: string; ref?: string; signal?: AbortSignal } = {},
  ): Promise<void> {
    if (!isValidTagName(name)) throw inputError('invalid tag name')
    const message = opts.message?.trim() ?? ''
    const ref = opts.ref?.trim() ?? ''
    if (ref !== '' && !isValidTagRef(ref)) throw inputError('invalid tag ref')
    const args = message !== '' ? ['tag', '-a', name, '-m', message] : ['tag', name]
    // `--` ends option parsing even if a future validation rule lets a
    // revision-like string through.
    if (ref !== '') args.push('--', ref)
    await runGit(cwd, args, { signal: opts.signal })
  }

  /** Delete a local tag (`git tag -d`). Remote tags stay untouched. */
  async deleteTag(cwd: string, name: string, signal?: AbortSignal): Promise<void> {
    if (!isValidTagName(name)) throw inputError('invalid tag name')
    await runGit(cwd, ['tag', '-d', name], { signal })
  }

  /** Push one tag to the preferred remote — git never ships tags with a plain push. */
  async pushTag(cwd: string, name: string, signal?: AbortSignal): Promise<void> {
    if (!isValidTagName(name)) throw inputError('invalid tag name')
    const remote = await this.preferredRemote(cwd, signal)
    if (!isSafeRemoteName(remote)) throw inputError('invalid remote name')
    await runGit(cwd, ['push', remote, name], { signal })
  }

  /**
   * Recent commits across all refs (`git log --date-order --all`), bounded by
   * `limit`. Parent hashes ride along so the client can lay out branch lanes
   * and render the fork/merge graph as SVG.
   */
  async graph(cwd: string, limit: number | undefined, signal?: AbortSignal): Promise<GitGraph> {
    const n = Math.max(1, Math.min(500, Number.isFinite(limit) ? Math.floor(limit as number) : 150))
    const sep = '\u001f'
    const { stdout } = await runGit(cwd, [
      'log', '--all', '--no-color', '--date-order',
      `--format=${sep}%H${sep}%h${sep}%an${sep}%aI${sep}%cr${sep}%d${sep}%P${sep}%s`,
      // Ask for one extra row: "exactly n" used to be reported as truncated
      // even when the history ended there.
      '-n', String(n + 1),
    ], { signal })
    const commits: GitGraphCommit[] = []
    for (const line of stdout.split('\n')) {
      // The format leads with the separator, so parts[0] is always '' — skip
      // it in the destructure (no `--graph` anymore, so there is no edge
      // prefix and no continuation lines either).
      const parts = line.split(sep)
      if (parts.length < 9) continue
      const [, fullHash, hash, author, date, dateRelative, refs, parents, subject] = parts
      if (fullHash === undefined || fullHash === '' || subject === undefined) continue
      commits.push({
        parents: (parents ?? '').trim() === '' ? [] : (parents ?? '').trim().split(' '),
        fullHash,
        hash: hash ?? fullHash.slice(0, 7),
        author: (author ?? '').trim(),
        date: (date ?? '').trim(),
        dateRelative: (dateRelative ?? '').trim(),
        refs: (refs ?? '').trim().replace(/^\(|\)$/g, ''),
        subject: subject.trim(),
      })
    }
    return { commits: commits.slice(0, n), truncated: commits.length > n }
  }

  /**
   * Remote to push to: the current branch's configured remote, else the only
   * remote, else `origin`. A hard-coded `origin` failed outright in repos whose
   * branches track `upstream` or another remote.
   */
  private async preferredRemote(cwd: string, signal?: AbortSignal): Promise<string> {
    try {
      const { stdout: current } = await runGit(cwd, ['branch', '--show-current'], { signal })
      const branch = current.trim()
      if (branch !== '') {
        const { stdout } = await runGit(cwd, ['config', '--get', `branch.${branch}.remote`], { signal })
        const remote = stdout.trim()
        // A hand-edited config may hold anything. Never let a value that git
        // would parse as an option (or that cannot name a remote) through.
        if (remote !== '.' && isSafeRemoteName(remote)) return remote
      }
    } catch {
      // No branch / no config entry: fall through to the remote list.
    }
    try {
      const { stdout } = await runGit(cwd, ['remote'], { signal })
      const remotes = stdout.split('\n').map(line => line.trim()).filter(isSafeRemoteName)
      if (remotes.includes('origin')) return 'origin'
      if (remotes.length === 1 && remotes[0] !== undefined) return remotes[0]
    } catch {
      // No remotes: keep the historical name so git reports the real error.
    }
    return 'origin'
  }

  /** Push the current branch; a branch without upstream gets `-u <remote> <branch>`. */
  async push(cwd: string, signal?: AbortSignal): Promise<void> {
    let branch = ''
    try {
      const { stdout } = await runGit(cwd, ['branch', '--show-current'], { signal })
      branch = stdout.trim()
    } catch {
      // Ignore.
    }
    let hasUpstream = false
    try {
      await runGit(cwd, ['rev-parse', '--abbrev-ref', '@{upstream}'], { signal })
      hasUpstream = true
    } catch {
      hasUpstream = false
    }
    if (hasUpstream || branch === '') {
      await runGit(cwd, ['push'], { signal })
    } else {
      const remote = await this.preferredRemote(cwd, signal)
      if (!isSafeRemoteName(remote)) throw inputError('invalid remote name')
      await runGit(cwd, ['push', '-u', remote, branch], { signal })
    }
  }

  /**
   * Pull the current branch, fast-forward only: a diverged branch aborts with
   * git's own message instead of silently creating a merge commit, and a
   * branch without upstream fails with git's tracking-information error.
   */
  async pull(cwd: string, signal?: AbortSignal): Promise<void> {
    await runGit(cwd, ['pull', '--ff-only'], { signal })
  }

  /** Switch to an existing branch (git switch, falling back to checkout). */
  async checkout(cwd: string, branch: string, signal?: AbortSignal): Promise<void> {
    if (!isValidBranchName(branch)) throw inputError('invalid branch name')
    try {
      await runGit(cwd, ['switch', branch], { signal })
    } catch (error) {
      if (isAbortError(error)) throw error
      await runGit(cwd, ['checkout', branch], { signal })
    }
  }

  /**
   * Create a branch from `base` (default: current HEAD) and switch to it.
   * When `pushRemote` is true, the new branch is also pushed to `origin`
   * with `-u`, creating it on the remote.
   */
  async createBranch(
    cwd: string,
    name: string,
    base: string | undefined,
    pushRemote: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!isValidBranchName(name)) throw inputError('invalid branch name')
    const args = ['switch', '-c', name]
    if (base !== undefined && base !== '') {
      if (!isValidBranchName(base)) throw inputError('invalid base branch name')
      args.push(base)
    }
    try {
      await runGit(cwd, args, { signal })
    } catch (error) {
      if (isAbortError(error)) throw error
      await runGit(cwd, ['checkout', '-b', name, ...(base !== undefined && base !== '' ? [base] : [])], { signal })
    }
    if (pushRemote) {
      const remote = await this.preferredRemote(cwd, signal)
      if (!isSafeRemoteName(remote)) throw inputError('invalid remote name')
      await runGit(cwd, ['push', '-u', remote, name], { signal })
    }
  }
}

function isAbortError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'aborted' in error && (error as { aborted?: unknown }).aborted === true
}

/** Canonical absolute form used to compare workspace directories; Windows paths are case-folded. */
function canonicalWorkspaceDirectory(directory: string): string {
  const absolute = resolve(directory)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** Last path segment without assuming the platform's separator in the stored value. */
function workspaceBasenameMatches(directory: string, name: string): boolean {
  const base = basename(directory)
  return process.platform === 'win32' ? base.toLowerCase() === name.toLowerCase() : base === name
}

/** Git branch names: no leading `-`, no spaces, no control chars. */
function isValidBranchName(name: string): boolean {
  return /^[A-Za-z0-9._\/-]+$/.test(name) && !name.startsWith('-') && !name.includes('..')
}

/** Tag names: the same ref-charset rules as branches (refs/tags rejects the
 *  same metacharacters), minus `HEAD` itself. */
function isValidTagName(name: string): boolean {
  return isValidBranchName(name) && name !== 'HEAD'
}

/**
 * A remote name or URL reaches git as a positional argument. Reject anything
 * git could parse as an option (leading `-`) and anything containing
 * whitespace/control characters; URL remotes stay allowed.
 */
function isSafeRemoteName(name: string): boolean {
  return name !== '' && !name.startsWith('-') && !/[\s\u0000-\u001f\u007f]/.test(name)
}

/**
 * Revision expression for a tag target: hashes, branches/tags and simple
 * ancestry operators (`HEAD~1`). Never an option, a range or a reflog lookup.
 */
function isValidTagRef(ref: string): boolean {
  return ref !== ''
    && !ref.startsWith('-')
    && !/[\s\u0000-\u001f\u007f]/.test(ref)
    && !ref.includes('..')
    && !ref.includes('@{')
}

/** Branch names that must never be deletable (main/master). */
function isProtectedBranchName(name: string): boolean {
  return name === 'main' || name === 'master'
}
