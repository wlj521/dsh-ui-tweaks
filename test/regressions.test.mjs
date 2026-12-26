/**
 * Regression tests for the pure parsers and the patch-file guard.
 * They run against the built output, so `pnpm build` (or `pnpm test`, which
 * builds first via `pretest`) must have produced lib/.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { GitBackend, parseNumstat, parseStatusHeader, parseStatusPorcelainZ } from '../lib/git.js'
import { GitWebHandler } from '../lib/git-web.js'
import { loadPatchDocument, updatePatchDocument, writeFileAtomic } from '../lib/patch-file.js'
import { isPluginRetiring, runAfterFiberActive } from '../lib/lifecycle.js'
import { createSearchProvider } from '../lib/search.js'
import { SearchBackend } from '../lib/search-web.js'
import { SessionDeleteBackend } from '../lib/session-delete.js'
import { RouteFailure, describeFailure } from '../lib/web.js'
import { cleanupCacheHitDom, planCacheHitPatch, rewriteCacheHitText } from '../src/client/cachehit-rewrite.ts'
import { layoutDiffRows, visibleDiffRange } from '../src/client/diffwindow.ts'
import { latestTodoFlowKey, parseFlowNextSteps, summarizeFlowTodos } from '../src/client/flowcards-model.ts'
import { installNextStepsTool, nextStepsTool } from '../lib/next-steps-tool.js'
import { turnOutcomeProjectionDefinition } from '../lib/turn-outcome.js'
import { Config, resolveConfig, withLegacySessionDeleteFlag } from '../lib/config.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function flushMicrotasks() {
  return new Promise(resolve => setImmediate(resolve))
}

/** Minimal fake of the Cordis contexts used by installNextStepsTool. */
function createToolInstallHarness({ initialEnabled = false } = {}) {
  let enabled = initialEnabled
  const fiberGate = deferred()
  const listeners = new Set()
  const warnings = []
  const registered = []
  let effectCleanup
  const toolsCtx = {
    tools: {
      register(tool) {
        registered.push(tool)
        return () => {
          const index = registered.indexOf(tool)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    effect(fn) {
      const cleanup = fn()
      effectCleanup = typeof cleanup === 'function' ? cleanup : undefined
      return () => {
        if (effectCleanup === undefined) return
        const run = effectCleanup
        effectCleanup = undefined
        run()
      }
    },
  }
  const ctx = {
    inject(_deps, callback) {
      callback(toolsCtx)
      return toolsCtx
    },
    on(event, listener) {
      if (event === 'settings/document-updated') listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    settings: {
      describe() {
        return enabled ? [{ ns: 'ui-tweaks', value: { messageFlowEnabled: true } }] : []
      },
    },
    fiber: { await: () => fiberGate.promise },
    logger: { warn: (...args) => { warnings.push(args) } },
  }
  return {
    ctx,
    fiberGate,
    warnings,
    registered,
    get listenerCount() { return listeners.size },
    setEnabled(next) { enabled = next },
    emitSettings() { for (const listener of [...listeners]) listener('ui-tweaks', 1) },
    disposeEffect() {
      if (effectCleanup === undefined) return
      const cleanup = effectCleanup
      effectCleanup = undefined
      cleanup()
    },
  }
}

test('session delete switch replaces archiveManagerEnabled and keeps legacy profiles working', () => {
  assert.equal(resolveConfig({}).sessionDeleteEnabled, false)
  assert.equal(resolveConfig({ archiveManagerEnabled: true }).sessionDeleteEnabled, true)
  assert.equal(resolveConfig({ sessionDeleteEnabled: false, archiveManagerEnabled: true }).sessionDeleteEnabled, false)
  assert.equal(resolveConfig({ sessionDeleteEnabled: true }).sessionDeleteEnabled, true)

  // The resolved schema value defaults the new field to false; the snapshot
  // helper must still fold a legacy true in when the user never set the new one.
  const resolved = { sessionDeleteEnabled: false, archiveManagerEnabled: true }
  assert.equal(withLegacySessionDeleteFlag(resolved, { archiveManagerEnabled: true }).sessionDeleteEnabled, true)
  assert.equal(withLegacySessionDeleteFlag(resolved, { archiveManagerEnabled: true, sessionDeleteEnabled: false }).sessionDeleteEnabled, false)
  assert.equal(withLegacySessionDeleteFlag({ sessionDeleteEnabled: false }, { archiveManagerEnabled: true }).sessionDeleteEnabled, false)
  assert.equal(withLegacySessionDeleteFlag({ sessionDeleteEnabled: true }, {}).sessionDeleteEnabled, true)

  const parsed = Config({ archiveManagerEnabled: true })
  assert.equal(parsed.sessionDeleteEnabled.get(), false)
  assert.equal(parsed.archiveManagerEnabled.get(), true)
  assert.equal(Config({}).sessionDeleteEnabled.get(), false)
  assert.equal(Config({}).archiveManagerEnabled.get(), undefined)
})

test('legacy mcpManagerEnabled is accepted by Config but no longer resolved or shown', () => {
  const parsed = Config({ mcpManagerEnabled: true, gitBarEnabled: true })
  assert.equal(parsed.gitBarEnabled.get(), true)
  // The old profile key is ignored by resolveConfig; it must not fail parsing
  // or leak into the resolved client-facing settings value.
  const resolved = resolveConfig({ mcpManagerEnabled: true })
  assert.equal('mcpManagerEnabled' in resolved, false)
  assert.equal(resolved.gitBarEnabled, false)
})

test('message-flow task cards switch defaults off and resolves both ways', () => {
  assert.equal(resolveConfig({}).messageFlowEnabled, false)
  assert.equal(resolveConfig({ messageFlowEnabled: true }).messageFlowEnabled, true)
  assert.equal(Config({}).messageFlowEnabled.get(), false)
  assert.equal(Config({ messageFlowEnabled: true }).messageFlowEnabled.get(), true)
})

test('message-flow todo summary keeps every item visible until the whole list is completed', () => {
  const summary = summarizeFlowTodos([
    { content: '已完成项', status: 'completed' },
    { content: '正在做', status: 'in_progress' },
    { content: '还没做', status: 'pending' },
    { content: '另一个已完成项', status: 'completed' },
  ])
  assert.deepEqual(summary?.items.map(item => item.content), ['已完成项', '正在做', '还没做', '另一个已完成项'])
  assert.equal(summary?.completed, 2)
  assert.equal(summary?.inProgress, 1)
  assert.equal(summary?.pending, 1)
  assert.equal(summary?.total, 4)
  assert.equal(summarizeFlowTodos([{ content: 'done', status: 'completed' }]), null)
  assert.equal(summarizeFlowTodos([]), null)
  assert.equal(summarizeFlowTodos(null), null)
  assert.equal(summarizeFlowTodos(undefined), null)
})

test('newest todo-flow node lookup picks the highest anchorSeq among mixed chat nodes', () => {
  const nodes = [
    { key: 'user-1', kind: 'user', anchorSeq: 10 },
    { key: 'todo-1', kind: 'dsh-ui-tweaks-todo-flow', anchorSeq: 20 },
    { key: 'tool-1', kind: 'tool-call', anchorSeq: 30 },
    { key: 'todo-2', kind: 'dsh-ui-tweaks-todo-flow', anchorSeq: 40 },
    { key: 'todo-old', kind: 'dsh-ui-tweaks-todo-flow', anchorSeq: 15 },
  ]
  assert.equal(latestTodoFlowKey(nodes, 'dsh-ui-tweaks-todo-flow'), 'todo-2')
  assert.equal(latestTodoFlowKey(nodes, 'tool-call'), 'tool-1')
  assert.equal(latestTodoFlowKey(nodes, 'missing-kind'), undefined)
  assert.equal(latestTodoFlowKey([], 'dsh-ui-tweaks-todo-flow'), undefined)
})

test('message-flow next steps come from the model-authored suggest_next_steps tool call', () => {
  const raw = JSON.stringify({
    summary: '已核对三个文件，问题已定位。',
    question: '接下来想让我做什么？',
    options: [
      { label: '修复这个问题', prompt: '请按刚才的发现修复这个问题。' },
      { label: '先看测试', prompt: '请看一下相关测试。' },
    ],
  })
  const parsed = parseFlowNextSteps(raw)
  assert.deepEqual(parsed?.options, [
    { label: '修复这个问题', prompt: '请按刚才的发现修复这个问题。' },
    { label: '先看测试', prompt: '请看一下相关测试。' },
  ])
  assert.equal(parsed?.summary, '已核对三个文件，问题已定位。')
  assert.equal(parsed?.question, '接下来想让我做什么？')
  assert.equal(parseFlowNextSteps(null), null)
  assert.equal(parseFlowNextSteps(''), null)
  assert.equal(parseFlowNextSteps('not json'), null)
  assert.equal(parseFlowNextSteps('{"summary":"x","options":[]}'), null)
})

test('next-steps tool does not register after its effect is disposed while fiber.await is pending', async () => {
  const harness = createToolInstallHarness({ initialEnabled: true })
  installNextStepsTool(harness.ctx)
  assert.equal(harness.registered.length, 1)
  harness.disposeEffect()
  assert.equal(harness.registered.length, 0)
  assert.equal(harness.listenerCount, 0)
  harness.fiberGate.resolve()
  await flushMicrotasks()
  assert.equal(harness.registered.length, 0)
})

test('next-steps tool follows the switch after fiber activation and cleans up on disposal', async () => {
  const harness = createToolInstallHarness()
  installNextStepsTool(harness.ctx)
  assert.equal(harness.registered.length, 0)
  harness.setEnabled(true)
  harness.fiberGate.resolve()
  await flushMicrotasks()
  assert.equal(harness.registered.length, 1)
  assert.equal(harness.registered[0], nextStepsTool)
  harness.setEnabled(false)
  harness.emitSettings()
  assert.equal(harness.registered.length, 0)
  harness.setEnabled(true)
  harness.emitSettings()
  assert.equal(harness.registered.length, 1)
  harness.disposeEffect()
  assert.equal(harness.registered.length, 0)
  assert.equal(harness.listenerCount, 0)
})

test('next-steps tool reports a fiber startup failure without registering', async () => {
  const harness = createToolInstallHarness()
  installNextStepsTool(harness.ctx)
  harness.fiberGate.reject(new Error('startup failed'))
  await flushMicrotasks()
  assert.equal(harness.registered.length, 0)
  assert.equal(harness.warnings.length, 1)
  assert.match(String(harness.warnings[0][0]), /next-steps tool initial sync failed/)
})

test('next-steps tool ignores a late fiber rejection after disposal', async () => {
  const harness = createToolInstallHarness()
  installNextStepsTool(harness.ctx)
  harness.disposeEffect()
  harness.fiberGate.reject(new Error('late startup failure'))
  await flushMicrotasks()
  assert.equal(harness.warnings.length, 0)
  assert.equal(harness.registered.length, 0)
})

test('turn outcome projection validates its state instead of trusting it', () => {
  const parse = turnOutcomeProjectionDefinition.stateSchema.parse
  assert.equal(parse(null), null)
  assert.deepEqual(parse({ kind: 'completed', time: 123 }), { kind: 'completed', time: 123 })
  assert.equal(parse('garbage'), null)
  assert.equal(parse({ kind: 'completed', time: 'soon' }), null)
  assert.equal(parse({ kind: '', time: 1 }), null)
  const long = parse({ kind: 'error', time: 1, turn: 4, errorMessage: 'x'.repeat(500) })
  assert.equal(long.errorMessage.length, 160)
  assert.equal(long.turn, 4)
})

test('diff virtualizer: row offsets, visible window and clamping', () => {
  // Hunk headers are taller than normal rows (31px vs 21px).
  const small = layoutDiffRows(['ctx', 'hunk', 'add'])
  assert.deepEqual([...small.tops], [0, 21, 52, 73])
  assert.equal(small.total, 73)

  // 1000 normal rows, scrolled to the top, 200px viewport, 2 rows of overscan.
  const layout = layoutDiffRows(new Array(1000).fill('ctx'))
  assert.equal(layout.total, 21_000)
  assert.deepEqual(visibleDiffRange(layout, 1000, 0, 200, 8, 2), { start: 0, end: 12 })

  // 100 rows down (scrollTop includes the 8px container padding):
  // rows 100..109 start inside the 200px viewport, ±2 overscan → 98..112.
  assert.deepEqual(visibleDiffRange(layout, 1000, 8 + 21 * 100, 200, 8, 2), { start: 98, end: 112 })

  // Scrolled past the end: never renders rows that do not exist.
  const end = visibleDiffRange(layout, 1000, 21_000, 200, 8, 2)
  assert.equal(end.end, 1000)
  assert.ok(end.start > 900)

  assert.deepEqual(visibleDiffRange(layout, 0, 0, 200, 8, 2), { start: 0, end: 0 })
})

test('route failures map to honest statuses and stable codes', () => {
  assert.deepEqual(describeFailure(new RouteFailure('no cwd', 409, 'no-cwd')), {
    status: 409,
    code: 'no-cwd',
    message: 'no cwd',
  })
  const missingGit = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })
  assert.deepEqual(describeFailure(missingGit), {
    status: 503,
    code: 'tool-unavailable',
    message: 'the git executable is not available on this machine',
  })
  assert.equal(describeFailure(Object.assign(new Error('aborted'), { name: 'AbortError' })).status, 504)
  assert.equal(describeFailure(new RangeError('too big')).status, 413)
  assert.equal(describeFailure(new TypeError('bad field')).status, 400)
  // A refused git operation keeps its message (stderr is the useful part).
  assert.deepEqual(describeFailure(new Error('error: nothing to commit')), {
    status: 409,
    code: 'request-refused',
    message: 'error: nothing to commit',
  })
})

test('status -z: rename keeps the destination path, source record is skipped', () => {
  const out = parseStatusPorcelainZ('## master\0R  b.txt\0a.txt\0M  c.txt\0')
  assert.deepEqual(out, [
    { index: 'R', worktree: ' ', path: 'b.txt', oldPath: 'a.txt' },
    { index: 'M', worktree: ' ', path: 'c.txt' },
  ])
})

test('selective commit keeps the user staged work and records renames', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dut-commit-'))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
  try {
    git('init', '-q')
    git('config', 'user.email', 't@t.t')
    git('config', 'user.name', 't')
    git('config', 'core.autocrlf', 'false')
    for (const [name, text] of [['A.txt', 'a1'], ['B.txt', 'b1'], ['E.txt', 'e1']]) {
      await writeFile(join(dir, name), `${text}\n`)
    }
    git('add', '-A')
    git('commit', '-qm', 'init')

    // The user stages A, then keeps editing it; B is a plain modification,
    // C is brand new and E is a rename. Only A is excluded from the commit.
    await writeFile(join(dir, 'A.txt'), 'a2\n')
    git('add', 'A.txt')
    await writeFile(join(dir, 'A.txt'), 'a3\n')
    await writeFile(join(dir, 'B.txt'), 'b2\n')
    await writeFile(join(dir, 'C.txt'), 'c-new\n')
    git('mv', 'E.txt', 'E-renamed.txt')

    const backend = new GitBackend({})
    await backend.commit(dir, 'selective', { exclude: ['A.txt'] })

    // A's staged content must survive: not committed, still in the index.
    assert.equal(git('show', 'HEAD:A.txt').trim(), 'a1')
    assert.match(git('diff', '--cached', '--name-only'), /A\.txt/)

    const names = git('show', '--name-status', '--format=', 'HEAD')
    assert.match(names, /A\tC\.txt/)
    assert.match(names, /R\d+\tE\.txt\tE-renamed\.txt/)
    assert.match(names, /M\tB\.txt/)
    assert.doesNotMatch(names, /A\.txt/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('numstat -z: rename entries are keyed by the new path and keep their counts', () => {
  // `git diff --cached --numstat -z` for a pure rename: "0\t0\t\0old\0new\0"
  const renamed = parseNumstat('0\t0\t\0src/old/file.txt\0src/new/file.txt\0')
  assert.deepEqual([...renamed.entries()], [['src/new/file.txt', { added: 0, deleted: 0 }]])

  const plain = parseNumstat('3\t1\tsrc/a.ts\0')
  assert.deepEqual(plain.get('src/a.ts'), { added: 3, deleted: 1 })
})

test('status header: branch, tracking and ahead/behind', () => {
  assert.deepEqual(parseStatusHeader('## main...origin/main [ahead 1, behind 2]\0'), {
    branch: 'main',
    upstream: 'origin/main',
    ahead: 1,
    behind: 2,
    detached: false,
  })
  assert.deepEqual(parseStatusHeader('## No commits yet on main\0'), {
    branch: 'main',
    detached: false,
    ahead: 0,
    behind: 0,
  })
})

test('a malformed patch file is refused and left byte-for-byte untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dut-patch-'))
  try {
    const path = join(dir, 'cordis.patch.yml')
    const before = 'a: [unclosed\n  - x\n'
    await writeFile(path, before)
    await assert.rejects(() => loadPatchDocument(path), /not valid YAML/)
    await assert.rejects(() => updatePatchDocument(path, () => {}), /not valid YAML/)
    assert.equal(await readFile(path, 'utf8'), before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a non-sequence patch root is refused instead of being replaced', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dut-patch-'))
  try {
    const path = join(dir, 'cordis.patch.yml')
    await writeFile(path, 'id: not-a-list\nconfig: {}\n')
    await assert.rejects(() => updatePatchDocument(path, () => {}), /not a YAML sequence/)
    assert.equal(await readFile(path, 'utf8'), 'id: not-a-list\nconfig: {}\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a valid patch keeps other entries; concurrent updates are serialized', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dut-patch-'))
  try {
    const path = join(dir, 'cordis.patch.yml')
    await writeFile(path, '- id: keep\n  name: other\n')
    await Promise.all(Array.from({ length: 10 }, (_, index) =>
      updatePatchDocument(path, (doc) => {
        doc.contents.add(doc.createNode({ id: `added-${index}`, name: 'x' }))
      })))
    const doc = await loadPatchDocument(path)
    assert.equal(doc.contents.items.length, 11)
    assert.equal(doc.contents.items[0].get('id'), 'keep')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a missing patch file starts as an empty sequence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dut-patch-'))
  try {
    const path = join(dir, 'cordis.patch.yml')
    const doc = await loadPatchDocument(path)
    assert.equal(doc.contents.items.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('gitbar resolves a workspace directory through its default environment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dut-workspace-'))
  const alpha = join(root, 'alpha')
  const beta = join(root, 'beta')
  await mkdir(alpha)
  await mkdir(beta)
  const directories = new Map([
    ['env-alpha', alpha],
    ['env-beta', beta],
  ])
  const registry = {
    list: () => [
      { title: 'Alpha project', defaultEnvironmentId: 'env-alpha' },
      { title: 'beta', defaultEnvironmentId: 'env-beta' },
      { title: 'Broken', defaultEnvironmentId: 'env-missing' },
    ],
    environments: {
      mainDirectory: (id) => {
        const directory = directories.get(id)
        if (directory === undefined) throw new Error('ENVIRONMENT_UNKNOWN')
        return directory
      },
    },
  }
  const backend = new GitBackend({ get: (name) => (name === 'workspaceRegistry' ? registry : undefined) })
  try {
    // Exact title wins; a basename suffix is the fallback for the hero screen.
    assert.equal(backend.resolveWorkspaceCwd('Alpha project'), alpha)
    assert.equal(backend.resolveWorkspaceCwd('alpha'), alpha)
    assert.equal(backend.resolveWorkspaceCwd('beta'), beta)
    // A workspace whose environment cannot be read must not break the request.
    assert.equal(backend.resolveWorkspaceCwd('Broken'), undefined)
    assert.equal(backend.resolveWorkspaceCwd('missing'), undefined)
    assert.equal(backend.resolveWorkspaceCwd(''), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Search cancellation, total budget and self-test
// ---------------------------------------------------------------------------

test('search rejects an already-aborted caller before opening any engine request', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    throw new Error('fetch must not run for an aborted search')
  }
  try {
    const provider = createSearchProvider({ readConfig: () => ({ searchEnabled: true, searchEngine: 'bing' }) })
    const controller = new AbortController()
    const reason = new Error('cancelled before search')
    controller.abort(reason)
    await assert.rejects(
      provider.search({ query: `abort-${Date.now()}-${Math.random()}` }, controller.signal),
      error => error === reason,
    )
    assert.deepEqual(calls, [])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('search total budget stops the fallback chain and reports the elapsed budget', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = (url, init = {}) => {
    calls.push(String(url))
    return new Promise((_resolve, reject) => {
      const signal = init.signal
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('aborted'))
        return
      }
      signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
    })
  }
  try {
    const provider = createSearchProvider({
      readConfig: () => ({ searchEnabled: true, searchEngine: 'bing' }),
      budgetMs: 30,
    })
    await assert.rejects(
      provider.search({ query: `budget-${Date.now()}-${Math.random()}` }),
      error => error instanceof Error && error.message.startsWith('web search gave up after 30ms'),
    )
    assert.equal(calls.length, 1)
    assert.match(calls[0], /^https:\/\/www\.bing\.com\/search\?/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('search caller cancellation keeps its own abort reason instead of a budget summary', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  let engineStarted
  const started = new Promise(resolve => { engineStarted = resolve })
  globalThis.fetch = (url, init = {}) => {
    calls.push(String(url))
    engineStarted()
    return new Promise((_resolve, reject) => {
      const signal = init.signal
      signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
    })
  }
  try {
    const provider = createSearchProvider({ readConfig: () => ({ searchEnabled: true, searchEngine: 'bing' }) })
    const controller = new AbortController()
    const reason = new Error('caller cancelled the search')
    const pending = provider.search({ query: `caller-${Date.now()}-${Math.random()}` }, controller.signal)
    // Attach the rejection assertion before aborting so the rejection is observed.
    const expected = assert.rejects(pending, error => error === reason)
    await started
    controller.abort(reason)
    await expected
    assert.equal(calls.length, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('search returns engine results and serves a repeated query from its cache', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  const html = '<html><body>' + '<p>filler</p>'.repeat(60)
    + '<li class="b_algo"><h2><a href="https://example.com/result">Example result</a></h2><p>Example snippet</p></li></body></html>'
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
  }
  try {
    const query = `cache-${Date.now()}-${Math.random()}`
    const provider = createSearchProvider({
      readConfig: () => ({ searchEnabled: true, searchEngine: 'bing', bingMarket: 'zh-CN' }),
    })
    const first = await provider.search({ query, maxResults: 3 })
    assert.equal(first.engine, 'bing')
    assert.deepEqual(first.sources.map(source => source.url), ['https://example.com/result'])
    assert.equal(calls.length, 1)
    const second = await provider.search({ query, maxResults: 3 })
    assert.deepEqual(second, first)
    assert.equal(calls.length, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('engine self-test runs only the selected engine and surfaces its failure', async () => {
  const originalFetch = globalThis.fetch
  const originalKey = process.env.EXA_API_KEY
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    throw new Error('exa test failure')
  }
  process.env.EXA_API_KEY = 'dut-test-key'
  try {
    const backend = new SearchBackend({
      settings: { describe: () => [{ ns: 'ui-tweaks', value: { bingMarket: 'zh-CN' } }] },
      logger: { info() {}, warn() {} },
      get: () => undefined,
    })
    await assert.rejects(() => backend.testEngine('exa'), /exa test failure/)
    // No fallback engine (bing/ddg/tavily/...) may mask the broken one.
    assert.deepEqual(calls, ['https://api.exa.ai/search'])
  } finally {
    globalThis.fetch = originalFetch
    if (originalKey === undefined) delete process.env.EXA_API_KEY
    else process.env.EXA_API_KEY = originalKey
  }
})

// ---------------------------------------------------------------------------
// Cache-hit rewrite bookkeeping
// ---------------------------------------------------------------------------

test('cache-hit rewrite preserves surrounding host text and only replaces the figure', () => {
  assert.equal(rewriteCacheHitText('Cache hit 96%', '96.35'), 'Cache hit 96.35%')
  assert.equal(rewriteCacheHitText('缓存命中 90%', '83.40'), '缓存命中 83.40%')
  assert.equal(rewriteCacheHitText('105 tok·Cache hit 90%', '52.10'), '105 tok·Cache hit 52.10%')
  assert.equal(rewriteCacheHitText('no figure here', '52.10'), 'no figure here')
})

test('cache-hit bookkeeping restores only owned text and never rolls back a host repaint', () => {
  const entry = { original: 'Cache hit 90%', written: 'Cache hit 96.35%' }
  // First write remembers the stock figure it replaced.
  assert.deepEqual(planCacheHitPatch('Cache hit 90%', 'Cache hit 96.35%', undefined), {
    kind: 'write',
    value: 'Cache hit 96.35%',
    entry,
  })
  // Our own value keeps the original baseline on re-application.
  assert.deepEqual(planCacheHitPatch('Cache hit 96.35%', 'Cache hit 96.35%', entry), { kind: 'none' })
  assert.deepEqual(planCacheHitPatch('Cache hit 96.35%', 'Cache hit 97.00%', entry), {
    kind: 'write',
    value: 'Cache hit 97.00%',
    entry: { original: 'Cache hit 90%', written: 'Cache hit 97.00%' },
  })
  // Restore when the DOM still holds our exact write.
  assert.deepEqual(planCacheHitPatch('Cache hit 96.35%', null, entry), { kind: 'restore', value: 'Cache hit 90%' })
  // Host repainted a newer stock value: forget the record, do not restore old 90%.
  assert.deepEqual(planCacheHitPatch('Cache hit 97%', null, entry), { kind: 'drop' })
  // Host repainted and precision is still wanted: the repaint is the new baseline.
  assert.deepEqual(planCacheHitPatch('Cache hit 97%', 'Cache hit 98.25%', entry), {
    kind: 'write',
    value: 'Cache hit 98.25%',
    entry: { original: 'Cache hit 97%', written: 'Cache hit 98.25%' },
  })
  // The host itself already shows the wanted precision: write nothing, claim nothing.
  assert.deepEqual(planCacheHitPatch('Cache hit 96.35%', 'Cache hit 96.35%', undefined), { kind: 'none' })
  assert.deepEqual(planCacheHitPatch('Cache hit 97.00%', 'Cache hit 97.00%', entry), { kind: 'drop' })
  // An original equal to the current value needs no DOM write.
  assert.deepEqual(
    planCacheHitPatch('Cache hit 90%', null, { original: 'Cache hit 90%', written: 'Cache hit 90%' }),
    { kind: 'drop' },
  )
  // Without an ownership record there is nothing to restore.
  assert.deepEqual(planCacheHitPatch('Cache hit 90%', null, undefined), { kind: 'none' })
})

test('cache-hit DOM cleanup restores owned nodes and preserves host repaints and removed attributes', () => {
  class TextNodeLike {
    constructor(data) {
      this.data = data
    }
  }
  class AriaElementLike {
    constructor(label) {
      this.attributes = new Map()
      if (label !== null) this.attributes.set('aria-label', label)
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null
    }
    setAttribute(name, value) {
      this.attributes.set(name, value)
    }
  }
  class CellElementLike {
    constructor(textContent) {
      this.textContent = textContent
    }
  }

  const owned = { original: 'Cache hit 90%', written: 'Cache hit 96.35%' }
  const ownedCell = { original: '90%', written: '96.35%' }

  const textOwned = new TextNodeLike('Cache hit 96.35%')
  const textRepainted = new TextNodeLike('Cache hit 97%')
  const textNoLabel = new TextNodeLike('105 tok')
  const textAlreadyStock = new TextNodeLike('Cache hit 90%')
  const textNodes = new Map([
    [textOwned, owned],
    [textRepainted, owned],
    [textNoLabel, owned],
    [textAlreadyStock, { original: 'Cache hit 90%', written: 'Cache hit 90%' }],
  ])

  const ariaOwned = new AriaElementLike('Cache hit 96.35%')
  const ariaRepainted = new AriaElementLike('Cache hit 97%')
  const ariaRemoved = new AriaElementLike(null)
  const ariaNodes = new Map([
    [ariaOwned, owned],
    [ariaRepainted, owned],
    [ariaRemoved, owned],
  ])

  const cellOwned = new CellElementLike('96.35%')
  const cellRepainted = new CellElementLike('97%')
  const cellMissing = new CellElementLike(null)
  const cellNodes = new Map([
    [cellOwned, ownedCell],
    [cellRepainted, ownedCell],
    [cellMissing, ownedCell],
  ])

  cleanupCacheHitDom(textNodes, ariaNodes, cellNodes)

  // Owned DOM nodes get their stock values back.
  assert.equal(textOwned.data, 'Cache hit 90%')
  assert.equal(ariaOwned.getAttribute('aria-label'), 'Cache hit 90%')
  assert.equal(cellOwned.textContent, '90%')
  // A host repaint is newer: never roll it back to the old original.
  assert.equal(textRepainted.data, 'Cache hit 97%')
  assert.equal(ariaRepainted.getAttribute('aria-label'), 'Cache hit 97%')
  assert.equal(cellRepainted.textContent, '97%')
  // Changed label / removed attribute / missing cell content are left alone.
  assert.equal(textNoLabel.data, '105 tok')
  assert.equal(textAlreadyStock.data, 'Cache hit 90%')
  assert.equal(ariaRemoved.getAttribute('aria-label'), null)
  assert.equal(cellMissing.textContent, null)
})

// ---------------------------------------------------------------------------
// Plugin lifecycle guards
// ---------------------------------------------------------------------------

test('plugin retirement detection distinguishes disable/removal from a hot reload', () => {
  const entry = { options: { id: 'ui-tweaks' }, parent: { tree: { store: {} } } }
  entry.parent.tree.store['ui-tweaks'] = entry
  const ctxFor = value => ({ fiber: { entry: value } })
  // HMR replacement disposes the old fiber while its entry stays registered.
  assert.equal(isPluginRetiring(ctxFor(entry)), false)
  // Disabling marks the entry disabled before disposing it.
  assert.equal(isPluginRetiring(ctxFor({ ...entry, options: { id: 'ui-tweaks', disabled: true } })), true)
  // Removal unregisters the entry before disposing it.
  const removed = { options: { id: 'ui-tweaks' }, parent: { tree: { store: { 'ui-tweaks': entry } } } }
  assert.equal(isPluginRetiring(ctxFor(removed)), true)
  assert.equal(isPluginRetiring(ctxFor({ options: {}, parent: { tree: { store: {} } } })), false)
  assert.equal(isPluginRetiring(ctxFor({ options: { id: 'ui-tweaks' } })), false)
  assert.equal(isPluginRetiring(ctxFor(undefined)), false)
})

test('plugin retirement follows the evaluated disabled getter for expressions and owning groups', () => {
  const ctxFor = value => ({ fiber: { entry: value } })

  // `!!js` expression: raw options.disabled is an expression object, while the
  // Loader entry's evaluated getter is true.
  const expressionDisabled = {
    options: { id: 'ui-tweaks', disabled: { __jsExpr: 'true' } },
    get disabled() { return true },
    parent: { tree: { store: {} } },
  }
  expressionDisabled.parent.tree.store['ui-tweaks'] = expressionDisabled
  assert.equal(isPluginRetiring(ctxFor(expressionDisabled)), true)

  // Owning group disabled: the entry itself has no literal disabled option but
  // its getter walks the parent chain.
  const groupDisabled = {
    options: { id: 'ui-tweaks' },
    get disabled() { return true },
    parent: { tree: { store: {} } },
  }
  groupDisabled.parent.tree.store['ui-tweaks'] = groupDisabled
  assert.equal(isPluginRetiring(ctxFor(groupDisabled)), true)

  // An unevaluable expression must not throw during cleanup; a still-registered
  // entry with a throwing getter is treated as a restart.
  const throwingGetter = {
    options: { id: 'ui-tweaks' },
    get disabled() { throw new Error('expression failed') },
    parent: { tree: { store: {} } },
  }
  throwingGetter.parent.tree.store['ui-tweaks'] = throwingGetter
  assert.equal(isPluginRetiring(ctxFor(throwingGetter)), false)
})

test('deferred startup work runs only for a live fiber and reports failures through onError', async () => {
  let runs = 0
  let errors = []
  const dispose = runAfterFiberActive(
    { fiber: { await: () => Promise.resolve() } },
    () => { runs += 1; return Promise.resolve() },
    error => errors.push(error),
  )
  await flushMicrotasks()
  assert.equal(runs, 1)
  dispose()

  // Disposed before the fiber activates: run must not happen.
  runs = 0
  const gate = deferred()
  const disposeBeforeActive = runAfterFiberActive(
    { fiber: { await: () => gate.promise } },
    () => { runs += 1 },
    error => errors.push(error),
  )
  disposeBeforeActive()
  gate.resolve()
  await flushMicrotasks()
  assert.equal(runs, 0)

  // Failed startup reaches onError while alive.
  errors = []
  const startupFailure = new Error('fiber failed to start')
  const failingGate = deferred()
  runAfterFiberActive(
    { fiber: { await: () => failingGate.promise } },
    () => {},
    error => errors.push(error),
  )
  failingGate.reject(startupFailure)
  await flushMicrotasks()
  assert.deepEqual(errors, [startupFailure])

  // A failure settling after disposal is ignored.
  errors = []
  const lateGate = deferred()
  const disposeLate = runAfterFiberActive(
    { fiber: { await: () => lateGate.promise } },
    () => {},
    error => errors.push(error),
  )
  disposeLate()
  lateGate.reject(startupFailure)
  await flushMicrotasks()
  assert.deepEqual(errors, [])

  // A rejected run while alive is reported instead of becoming unhandled.
  errors = []
  const runFailure = new Error('run failed')
  runAfterFiberActive(
    { fiber: { await: () => Promise.resolve() } },
    () => Promise.reject(runFailure),
    error => errors.push(error),
  )
  await flushMicrotasks()
  assert.deepEqual(errors, [runFailure])
})

// ---------------------------------------------------------------------------
// Session deletion quarantine / rollback
// ---------------------------------------------------------------------------

async function createSessionDeleteFixture(options = {}) {
  const {
    initialOrder = ['session-abc'],
    archived = false,
    indexed = true,
    detachFailure,
    detachFailureStage = 'before',
    attachFailure,
    archiveWriteFailure,
    archiveRestoreFailure,
    cacheDeleteFailure,
    concurrentArchiveId,
  } = options
  const root = await mkdtemp(join(tmpdir(), 'dut-session-delete-'))
  const sessionId = 'session-abc'
  const workspaceDir = join(root, 'workspace-alpha')
  const logDir = join(workspaceDir, sessionId)
  await mkdir(logDir, { recursive: true })
  const logFile = join(logDir, 'session.v4.jsonl.zstd')
  await writeFile(logFile, 'durable session log')
  const events = {
    cancelled: [],
    detachCalls: [],
    detached: [],
    attachCalls: [],
    inserted: [],
    cacheDeletes: [],
    warnings: [],
    archiveWrites: 0,
  }
  const headers = new Map()
  const sessionPaths = new Map()
  if (indexed) {
    headers.set(sessionId, { id: sessionId })
    sessionPaths.set(sessionId, logDir)
  }
  for (const id of initialOrder) {
    if (id !== sessionId) headers.set(id, { id })
  }
  let members = [...initialOrder]
  const durableInitial = {
    initialized: true,
    workspaceIds: [],
    archivedSessionIds: archived ? [sessionId] : [],
    pinnedSessionIds: [],
  }
  let durableState = durableInitial
  const state = { sessionStoreDetached: false }
  const storage = {
    async set(next) {
      events.archiveWrites += 1
      if (events.archiveWrites === 1 && archiveWriteFailure !== undefined) throw archiveWriteFailure
      if (events.archiveWrites > 1 && archiveRestoreFailure !== undefined) throw archiveRestoreFailure
      durableState = next
    },
  }
  const workspace = {
    id: 'ws-alpha',
    // Mirror WorkspaceEntity: the public sessionIds view is filtered by the
    // live header index, while accounts()/attach see the durable account.
    get sessionIds() { return members.filter(id => headers.has(id)) },
    accounts(id) { return members.includes(id) },
    async detachSession(id) {
      events.detachCalls.push(id)
      if (detachFailure !== undefined && detachFailureStage === 'before') throw detachFailure
      members = members.filter(member => member !== id)
      events.detached.push(id)
      if (concurrentArchiveId !== undefined) {
        // Another archive operation commits while this delete is in flight.
        durableState = {
          ...durableState,
          archivedSessionIds: [...durableState.archivedSessionIds, concurrentArchiveId],
        }
        registry.state = durableState
      }
      if (detachFailure !== undefined && detachFailureStage === 'after') throw detachFailure
    },
    async attachSession(id) {
      events.attachCalls.push(id)
      if (attachFailure !== undefined) throw attachFailure
      if (!members.includes(id)) members = [id, ...members]
    },
    async insertSessionBefore(id, beforeId) {
      events.inserted.push([id, beforeId])
      if (!members.includes(id)) throw new Error(`session ${id} is not accounted`)
      const without = members.filter(member => member !== id)
      const at = beforeId === undefined ? without.length : without.indexOf(beforeId)
      if (at < 0) throw new Error(`anchor ${beforeId} is not accounted`)
      members = [...without.slice(0, at), id, ...without.slice(at)]
    },
  }
  const registry = {
    state: durableInitial,
    get archivedSessionIds() { return this.state.archivedSessionIds },
    headers,
    sessionPaths,
    list: () => [workspace],
  }
  const ctx = {
    get(name) {
      if (name === 'agents') {
        return {
          get: () => ({
            status: 'idle',
            cancel(cause) { events.cancelled.push(cause) },
            whenIdle: async () => {},
          }),
        }
      }
      if (name === 'sessionPersistence') return { findLog: async () => logFile }
      if (name === 'sessions') {
        return { store: new Map([[sessionId, { detach() { state.sessionStoreDetached = true } }]]) }
      }
      if (name === 'workspaceRegistry') return registry
      if (name === 'storageDomain') {
        return {
          get(domain) {
            if (domain === 'workspace') {
              return { global: { get: () => durableState, set: storage.set } }
            }
            if (domain === 'session_projcache') {
              return {
                table: () => ({
                  async delete(id) {
                    events.cacheDeletes.push(id)
                    if (cacheDeleteFailure !== undefined) throw cacheDeleteFailure
                  },
                }),
              }
            }
            return undefined
          },
        }
      }
      return undefined
    },
    logger: { info() {}, warn(...args) { events.warnings.push(args) } },
  }
  return {
    root, sessionId, workspaceDir, logDir, logFile, events, state, registry, headers, sessionPaths, ctx,
    members: () => members,
    durableState: () => durableState,
  }
}

test('permanent session delete detaches, removes the quarantined log and clears indexes', async () => {
  const fixture = await createSessionDeleteFixture({ archived: true })
  try {
    const backend = new SessionDeleteBackend(fixture.ctx)
    await backend.deleteSession(fixture.sessionId)
    assert.equal(fixture.state.sessionStoreDetached, true)
    assert.deepEqual(fixture.events.cancelled, [{ kind: 'user' }])
    assert.deepEqual(fixture.events.detachCalls, [fixture.sessionId])
    assert.deepEqual(fixture.events.detached, [fixture.sessionId])
    assert.deepEqual(fixture.events.cacheDeletes, [fixture.sessionId])
    // The session directory (and its temporary quarantine name) is gone.
    assert.deepEqual(await readdir(fixture.workspaceDir), [])
    assert.equal(fixture.headers.has(fixture.sessionId), false)
    assert.equal(fixture.sessionPaths.has(fixture.sessionId), false)
    assert.deepEqual(fixture.members(), [])
    assert.deepEqual(fixture.registry.archivedSessionIds, [])
    assert.deepEqual(fixture.durableState().archivedSessionIds, [])
    assert.deepEqual(fixture.events.warnings, [])
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('a failed metadata detach rolls the quarantined session log back into place', async () => {
  const fixture = await createSessionDeleteFixture({ detachFailure: new Error('workspace detach failed') })
  try {
    const backend = new SessionDeleteBackend(fixture.ctx)
    await assert.rejects(() => backend.deleteSession(fixture.sessionId), /workspace detach failed/)
    // The log is back under its real name, byte-for-byte, with no quarantine left behind.
    assert.deepEqual(await readdir(fixture.workspaceDir), [fixture.sessionId])
    assert.equal(await readFile(fixture.logFile, 'utf8'), 'durable session log')
    assert.equal(fixture.headers.has(fixture.sessionId), true)
    assert.equal(fixture.sessionPaths.has(fixture.sessionId), true)
    assert.deepEqual(fixture.events.detachCalls, [fixture.sessionId])
    assert.deepEqual(fixture.events.detached, [])
    assert.deepEqual(fixture.members(), [fixture.sessionId])
    // Rollback attempts to reattach the workspace whose detach was attempted.
    assert.deepEqual(fixture.events.attachCalls, [fixture.sessionId])
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('projection-cache cleanup failure is best-effort after metadata commits', async () => {
  const fixture = await createSessionDeleteFixture({
    archived: true,
    cacheDeleteFailure: new Error('projection cache is unavailable'),
  })
  try {
    const backend = new SessionDeleteBackend(fixture.ctx)
    // Must resolve: the cache is disposable and accounting is already gone.
    await backend.deleteSession(fixture.sessionId)
    assert.deepEqual(fixture.events.cacheDeletes, [fixture.sessionId])
    assert.deepEqual(await readdir(fixture.workspaceDir), [])
    assert.deepEqual(fixture.events.detached, [fixture.sessionId])
    assert.deepEqual(fixture.members(), [])
    assert.equal(fixture.headers.has(fixture.sessionId), false)
    assert.equal(fixture.sessionPaths.has(fixture.sessionId), false)
    assert.deepEqual(fixture.registry.archivedSessionIds, [])
    assert.deepEqual(fixture.durableState().archivedSessionIds, [])
    assert.equal(fixture.events.warnings.length, 1)
    assert.match(String(fixture.events.warnings[0][0]), /projection cache/)
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('an archive write failure leaves workspace membership and the quarantined log intact', async () => {
  const fixture = await createSessionDeleteFixture({
    archived: true,
    archiveWriteFailure: new Error('archive storage unavailable'),
  })
  try {
    const backend = new SessionDeleteBackend(fixture.ctx)
    await assert.rejects(() => backend.deleteSession(fixture.sessionId), /archive storage unavailable/)
    assert.deepEqual(await readdir(fixture.workspaceDir), [fixture.sessionId])
    assert.equal(await readFile(fixture.logFile, 'utf8'), 'durable session log')
    // Archive removal is attempted before workspace detach, so its failure
    // never touches workspace membership.
    assert.deepEqual(fixture.events.detachCalls, [])
    assert.deepEqual(fixture.members(), [fixture.sessionId])
    assert.deepEqual(fixture.registry.archivedSessionIds, [fixture.sessionId])
    assert.deepEqual(fixture.durableState().archivedSessionIds, [fixture.sessionId])
    assert.equal(fixture.headers.has(fixture.sessionId), true)
    assert.equal(fixture.sessionPaths.has(fixture.sessionId), true)
    assert.deepEqual(fixture.events.warnings, [])
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('a detach failure after archive removal restores archive state, membership order and log', async () => {
  const fixture = await createSessionDeleteFixture({
    initialOrder: ['older-session', 'session-abc', 'newer-session'],
    archived: true,
    detachFailure: new Error('detach persisted then failed'),
    detachFailureStage: 'after',
    concurrentArchiveId: 'concurrently-archived',
  })
  try {
    const backend = new SessionDeleteBackend(fixture.ctx)
    await assert.rejects(() => backend.deleteSession(fixture.sessionId), /detach persisted then failed/)
    // attachSession prepends; insertSessionBefore puts the session back in place.
    assert.deepEqual(fixture.events.attachCalls, [fixture.sessionId])
    assert.deepEqual(fixture.events.inserted, [[fixture.sessionId, 'newer-session']])
    assert.deepEqual(fixture.members(), ['older-session', 'session-abc', 'newer-session'])
    // Only this session is restored; an unrelated archive committed while the
    // delete was in flight survives the rollback.
    assert.deepEqual(fixture.registry.archivedSessionIds, [fixture.sessionId, 'concurrently-archived'])
    assert.deepEqual(fixture.durableState().archivedSessionIds, [fixture.sessionId, 'concurrently-archived'])
    assert.equal(fixture.events.archiveWrites, 2)
    assert.deepEqual(await readdir(fixture.workspaceDir), [fixture.sessionId])
    assert.equal(await readFile(fixture.logFile, 'utf8'), 'durable session log')
    assert.equal(fixture.headers.has(fixture.sessionId), true)
    assert.equal(fixture.sessionPaths.has(fixture.sessionId), true)
    assert.deepEqual(fixture.events.warnings, [])
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('rollback failures are reported without masking the original delete error', async () => {
  const detachFailure = new Error('detach failure')
  const fixture = await createSessionDeleteFixture({
    archived: true,
    detachFailure,
    detachFailureStage: 'after',
    attachFailure: new Error('attach failed'),
    archiveRestoreFailure: new Error('archive restore failed'),
  })
  try {
    const backend = new SessionDeleteBackend(fixture.ctx)
    await assert.rejects(() => backend.deleteSession(fixture.sessionId), error => error === detachFailure)
    // The log is still restored even though both metadata undo steps failed.
    assert.deepEqual(await readdir(fixture.workspaceDir), [fixture.sessionId])
    assert.equal(await readFile(fixture.logFile, 'utf8'), 'durable session log')
    // Each failed undo is reported, and the original error is not replaced.
    assert.equal(fixture.events.warnings.length, 2)
    assert.match(String(fixture.events.warnings[0][0]), /archive set/)
    assert.match(String(fixture.events.warnings[1][0]), /reattach/)
    assert.deepEqual(fixture.events.attachCalls, [fixture.sessionId])
    assert.deepEqual(fixture.members(), [])
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('session delete detaches a workspace whose durable account is hidden from the header index', async () => {
  const fixture = await createSessionDeleteFixture({ indexed: false })
  try {
    const backend = new SessionDeleteBackend(fixture.ctx)
    await backend.deleteSession(fixture.sessionId)
    // sessionIds was [] because the header was missing; accounts() still found it.
    assert.deepEqual(fixture.events.detachCalls, [fixture.sessionId])
    assert.deepEqual(fixture.events.detached, [fixture.sessionId])
    assert.deepEqual(fixture.members(), [])
    assert.deepEqual(await readdir(fixture.workspaceDir), [])
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Credentials file mode
// ---------------------------------------------------------------------------

test('atomic writes and credentials updates keep restricted file permissions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dut-credentials-'))
  const file = join(dir, '.credentials.yaml')
  const previous = process.env.DSH_CREDENTIALS_FILE
  process.env.DSH_CREDENTIALS_FILE = file
  const ownerOnly = process.platform !== 'win32'
  try {
    // The shared atomic writer honors an explicit mode for new files.
    const atomic = join(dir, 'atomic.txt')
    await writeFileAtomic(atomic, 'hello', { mode: 0o600 })
    assert.equal(await readFile(atomic, 'utf8'), 'hello')
    if (ownerOnly) assert.equal((await stat(atomic)).mode & 0o777, 0o600)

    const backend = new SearchBackend({ logger: { info() {}, warn() {} } })
    await writeFile(file, 'refs:\n  OTHER_KEY: keep-me\n')
    if (ownerOnly) await chmod(file, 0o640)
    await backend.saveKey('exa', 'exa-secret')
    const text = await readFile(file, 'utf8')
    assert.match(text, /OTHER_KEY: keep-me/)
    assert.match(text, /EXA_API_KEY: exa-secret/)
    // Replacing the document must preserve the existing permission bits.
    if (ownerOnly) assert.equal((await stat(file)).mode & 0o777, 0o640)

    // A brand-new credentials file defaults to owner-only.
    await rm(file)
    await backend.saveKey('tavily', 'fresh-secret')
    assert.match(await readFile(file, 'utf8'), /TAVILY_API_KEY: fresh-secret/)
    if (ownerOnly) assert.equal((await stat(file)).mode & 0o777, 0o600)
  } finally {
    if (previous === undefined) delete process.env.DSH_CREDENTIALS_FILE
    else process.env.DSH_CREDENTIALS_FILE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Git workspace targeting and argument hardening
// ---------------------------------------------------------------------------

test('git targets use workspace ids and refuse ambiguous titles or basenames', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dut-ws-id-'))
  const one = join(root, 'one', 'dup')
  const two = join(root, 'two', 'dup')
  const solo = join(root, 'solo')
  await mkdir(one, { recursive: true })
  await mkdir(two, { recursive: true })
  await mkdir(solo, { recursive: true })
  const directories = new Map([['env-one', one], ['env-two', two], ['env-solo', solo]])
  const registry = {
    list: () => [
      { id: 'ws-one', title: 'One', defaultEnvironmentId: 'env-one' },
      { id: 'ws-two', title: 'Two', defaultEnvironmentId: 'env-two' },
      { id: 'ws-solo', title: 'Solo', defaultEnvironmentId: 'env-solo' },
      { id: 'ws-twin-a', title: 'Twin', defaultEnvironmentId: 'env-one' },
      { id: 'ws-twin-b', title: 'Twin', defaultEnvironmentId: 'env-two' },
    ],
    environments: {
      mainDirectory: (id) => {
        const directory = directories.get(id)
        if (directory === undefined) throw new Error('ENVIRONMENT_UNKNOWN')
        return directory
      },
    },
  }
  const backend = new GitBackend({ get: name => (name === 'workspaceRegistry' ? registry : undefined) })
  try {
    // A stable id resolves even when titles and directory basenames collide.
    assert.equal(backend.resolveWorkspaceCwdById('ws-twin-b'), two)
    assert.equal(backend.resolveTargetCwd({ wsId: 'ws-one' }), one)
    // A supplied id is authoritative, even alongside a stale title.
    assert.equal(backend.resolveTargetCwd({ wsId: 'ws-solo', ws: 'Twin' }), solo)
    assert.equal(backend.resolveTargetCwd({ wsId: 'missing', ws: 'Solo' }), undefined)
    assert.equal(backend.resolveWorkspaceCwdById('missing'), undefined)
    // Duplicate title / basename pointing at different directories: refuse to guess.
    assert.equal(backend.resolveWorkspaceCwd('Twin'), undefined)
    assert.equal(backend.resolveTargetCwd({ ws: 'dup' }), undefined)
    // Unambiguous legacy names still resolve.
    assert.equal(backend.resolveWorkspaceCwd('One'), one)
    assert.equal(backend.resolveWorkspaceCwd('Solo'), solo)
    assert.equal(backend.resolveTargetCwd({ session: 'no-such-session', ws: 'Solo' }), solo)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('git workspace paths normalize separators, dot segments and Windows case differences', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dut-ws-norm-'))
  const alpha = join(root, 'alpha')
  const other = join(root, 'other')
  await mkdir(alpha, { recursive: true })
  await mkdir(other, { recursive: true })
  // The same physical directory written differently: forward slashes plus
  // uppercase on Windows, an unnormalized parent segment on POSIX.
  const alias = process.platform === 'win32'
    ? alpha.replaceAll('\\', '/').toUpperCase()
    : join(other, '..', 'alpha')
  const resolvedAlias = resolve(alias)
  const directories = new Map([['env-alpha', alpha], ['env-alias', alias]])
  const registry = {
    list: () => [
      { id: 'ws-alpha', title: 'Alias project', defaultEnvironmentId: 'env-alpha' },
      { id: 'ws-alias', title: 'Alias project', defaultEnvironmentId: 'env-alias' },
    ],
    environments: {
      mainDirectory: (id) => {
        const directory = directories.get(id)
        if (directory === undefined) throw new Error('ENVIRONMENT_UNKNOWN')
        return directory
      },
    },
  }
  const backend = new GitBackend({ get: name => (name === 'workspaceRegistry' ? registry : undefined) })
  try {
    // Alternate spellings of one physical directory are not ambiguous.
    assert.equal(backend.resolveWorkspaceCwd('Alias project'), alpha)
    assert.equal(backend.resolveWorkspaceCwd('alpha'), alpha)
    assert.equal(backend.resolveWorkspaceCwdById('ws-alias'), resolvedAlias)
    assert.equal(backend.resolveTargetCwd({ wsId: 'ws-alias' }), resolvedAlias)
    // Basename lookup follows the platform's case rules.
    assert.equal(backend.resolveWorkspaceCwd('ALPHA'), process.platform === 'win32' ? alpha : undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('git GET rejects an unknown workspace id instead of reporting it as unresolved', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dut-ws-error-'))
  const knownDir = join(root, 'known')
  await mkdir(knownDir)
  const registry = {
    list: () => [
      { id: 'ws-known', title: 'Known', defaultEnvironmentId: 'env-known' },
      { id: 'ws-nodir', title: 'NoDir', defaultEnvironmentId: 'env-nodir' },
    ],
    environments: {
      mainDirectory: (id) => {
        if (id === 'env-known') return knownDir
        if (id === 'env-nodir') return join(root, 'missing')
        throw new Error('ENVIRONMENT_UNKNOWN')
      },
    },
  }
  const backend = new GitBackend({ get: name => (name === 'workspaceRegistry' ? registry : undefined) })
  const handler = new GitWebHandler(backend)
  const get = async (url) => {
    let text = ''
    const res = {
      statusCode: 0,
      writableEnded: false,
      on() {},
      setHeader() {},
      writeHead(status) {
        res.statusCode = status
      },
      end(chunk) {
        res.writableEnded = true
        if (chunk !== undefined) text += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      },
    }
    await handler.handle({ method: 'GET', url }, res)
    return { status: res.statusCode, body: JSON.parse(text) }
  }
  try {
    const unknown = await get('/_dsh/ui-tweaks/git/status?wsId=ws-deleted')
    assert.equal(unknown.status, 404)
    assert.deepEqual(unknown.body, {
      ok: false,
      error: { code: 'workspace-not-found', message: 'workspace "ws-deleted" was not found' },
    })
    // A registered workspace whose directory is temporarily unusable keeps the
    // transient unresolved reply that drives the startup backoff.
    const missingDir = await get('/_dsh/ui-tweaks/git/status?wsId=ws-nodir')
    assert.equal(missingDir.status, 200)
    assert.deepEqual(missingDir.body, { ok: true, value: { isRepo: false, unresolved: true } })
    // Legacy title targets retain their old unresolved behaviour.
    const legacy = await get('/_dsh/ui-tweaks/git/status?ws=missing-title')
    assert.equal(legacy.status, 200)
    assert.equal(legacy.body.ok, true)
    assert.equal(legacy.body.value.unresolved, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('git tag refs and resolved remotes cannot smuggle command-line options', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dut-git-args-'))
  const repo = join(root, 'repo')
  const bare = join(root, 'remote.git')
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
  try {
    await mkdir(repo)
    await mkdir(bare)
    git(repo, 'init', '-q')
    git(repo, 'config', 'user.email', 't@t.t')
    git(repo, 'config', 'user.name', 't')
    git(repo, 'config', 'core.autocrlf', 'false')
    await writeFile(join(repo, 'a.txt'), 'one\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'first')
    const first = git(repo, 'rev-parse', 'HEAD').trim()
    const branch = git(repo, 'branch', '--show-current').trim()
    await writeFile(join(repo, 'a.txt'), 'two\n')
    git(repo, 'commit', '-qam', 'second')
    git(bare, 'init', '-q', '--bare')

    const backend = new GitBackend({})
    for (const ref of ['--help', '-x', 'HEAD..main', 'HEAD@{1}', 'HEAD main']) {
      await assert.rejects(() => backend.createTag(repo, 'safe-tag', { ref }), /invalid tag ref/)
    }
    assert.equal(git(repo, 'tag', '--list').trim(), '')
    // A legitimate revision still works and pins the tag to the requested commit.
    await backend.createTag(repo, 'safe-tag', { ref: first, message: 'first commit' })
    assert.equal(git(repo, 'rev-parse', 'safe-tag^{commit}').trim(), first)

    // A repository config may not smuggle an option into push: the invalid
    // branch remote is ignored and the real origin is used.
    git(repo, 'remote', 'add', 'origin', bare)
    git(repo, 'config', `branch.${branch}.remote`, '--upload-pack=evil')
    await backend.push(repo)
    await backend.createBranch(repo, 'feature', undefined, true)
    await backend.pushTag(repo, 'safe-tag')
    assert.equal(git(bare, 'tag', '--list').trim(), 'safe-tag')
    assert.equal(git(bare, 'rev-parse', `refs/heads/${branch}`).trim(), git(repo, 'rev-parse', branch).trim())
    assert.ok(git(bare, 'rev-parse', 'refs/heads/feature').trim().length > 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
