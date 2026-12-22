/**
 * Regression tests for the pure parsers and the patch-file guard.
 * They run against the built output, so `pnpm build` (or `pnpm test`, which
 * builds first via `pretest`) must have produced lib/.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitBackend, parseNumstat, parseStatusHeader, parseStatusPorcelainZ } from '../lib/git.js'
import { loadPatchDocument, updatePatchDocument } from '../lib/patch-file.js'
import { RouteFailure, describeFailure } from '../lib/web.js'
import { layoutDiffRows, visibleDiffRange } from '../src/client/diffwindow.ts'
import { MANAGER_CONFIG_KEYS, buildManagerConfig, parseYamlConfig } from '../lib/mcp.js'
import { turnOutcomeProjectionDefinition } from '../lib/turn-outcome.js'
import { Config, resolveConfig, withLegacySessionDeleteFlag } from '../lib/config.js'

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

test('MCP YAML keeps its hand-editable extra fields', () => {
  const input = parseYamlConfig([
    'serverName: demo',
    'transport: stdio',
    'command: node',
    'args: [server.js]',
    'cwd: /work',
    'failOnStartupError: true',
    'reconnect:',
    '  max: 3',
    '',
  ].join('\n'))
  assert.equal(input.cwd, '/work')
  assert.equal(input.failOnStartupError, true)
  assert.deepEqual(input.reconnect, { max: 3 })

  // Absent keys stay absent, so a structured-form save can keep the old ones.
  const plain = parseYamlConfig('serverName: demo\ntransport: stdio\ncommand: node\n')
  assert.equal('cwd' in plain, false)
  assert.throws(
    () => parseYamlConfig('serverName: demo\ntransport: stdio\ncommand: node\ncwd: 3\n'),
    /cwd/,
  )
})

test('MCP manager server config matches the mcp-manager server row fields', () => {
  const previous = {
    serverName: 'old', transport: 'streamable-http', url: 'https://old.example/mcp', headers: {},
    oauth: { credentialKey: 'mcp-client/old' }, startupTimeoutMs: 15000, toolLoading: 'on-demand',
  }
  const next = buildManagerConfig({
    id: 'mcp-server-demo', serverName: 'demo', transport: 'streamable-http', url: 'https://new.example/mcp',
    headers: { Authorization: 'Bearer ${credential:DEMO_TOKEN}' }, disabled: false,
  }, previous)
  assert.equal(next.serverName, 'demo')
  assert.equal(next.url, 'https://new.example/mcp')
  assert.equal(next.startupTimeoutMs, 15000)
  assert.equal(next.toolLoading, 'on-demand')
  assert.deepEqual(next.oauth, previous.oauth)
  assert.equal(next.failOnStartupError, undefined)
  for (const key of Object.keys(next)) assert.ok(MANAGER_CONFIG_KEYS.includes(key), key)

  const stdio = buildManagerConfig({
    id: 'mcp-server-demo', serverName: 'demo', transport: 'stdio', command: 'node',
    args: ['server.js'], env: { TOKEN: '${credential:DEMO_ENV_TOKEN}' }, disabled: false,
  }, next)
  assert.equal(stdio.command, 'node')
  assert.deepEqual(stdio.args, ['server.js'])
  assert.equal('url' in stdio, false)
  assert.equal('headers' in stdio, false)
  assert.equal('oauth' in stdio, false)
  assert.equal('startupTimeoutMs' in stdio, true)
})

test('MCP YAML accepts mcp-manager server fields', () => {
  const parsed = parseYamlConfig('serverName: demo\ntransport: streamable-http\nurl: https://example.com/mcp\ntoolLoading: on-demand\nstartupTimeoutMs: 9000\n')
  assert.equal(parsed.toolLoading, 'on-demand')
  assert.equal(parsed.startupTimeoutMs, 9000)
  assert.throws(() => parseYamlConfig('serverName: demo\ntransport: stdio\ncommand: x\ntoolLoading: lazy\n'), /toolLoading/)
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
