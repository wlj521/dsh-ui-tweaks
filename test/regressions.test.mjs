/**
 * Regression tests for the pure parsers and the patch-file guard.
 * They run against the built output, so `pnpm build` (or `pnpm test`, which
 * builds first via `pretest`) must have produced lib/.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitBackend, parseNumstat, parseStatusHeader, parseStatusPorcelainZ } from '../lib/git.js'
import { loadPatchDocument, updatePatchDocument } from '../lib/patch-file.js'
import { RouteFailure, describeFailure } from '../lib/web.js'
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
