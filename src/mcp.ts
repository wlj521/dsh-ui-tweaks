/**
 * dsh-ui-tweaks — MCP manager (host half).
 *
 * DSH now ships the "Connectors" tab, whose "custom MCP servers" section is
 * the official management surface for MCP servers. It stores each server as
 * a `@deepseek-ai/dsh-mcp-manager/server` row and reads/writes those rows
 * through `ctx.configEditor`, while the `ctx.mcpManager` service owns their
 * live instances and statuses.
 *
 * This page manages **the same rows**: its list, add, edit, delete and
 * enable/disable operations go through `ctx.configEditor` and
 * `ctx.pluginManager` just as the Connectors tab does. A server added in one
 * place is therefore visible and editable in the other.
 *
 * Rows written by older versions of this plugin used the standalone
 * `@deepseek-ai/dsh-mcp-client` module. They are still listed (marked as
 * legacy) and stay editable through the old patch-file path so existing
 * profiles keep working. New servers always use the mcp-manager server row.
 *
 * Env and header values are returned to the same-origin browser (the user's
 * own machine and config) because the editor must be able to show and
 * modify them.
 * @module dsh-ui-tweaks/mcp
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, stringify, Document, YAMLMap, YAMLSeq } from 'yaml'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
// Type-only import activates the webServer Context declaration.
import type {} from '@deepseek-ai/dsh-host-webserver'
import { isRecord, json, messageOf, readJson, requestError, requestFailure, sameOriginPost } from './web.ts'
import { updatePatchDocument } from './patch-file.ts'

/** Exact route used by the browser MCP manager. */
export const MCP_ROUTE = '/_dsh/ui-tweaks/mcp'

/** Module of a DSH MCP-manager server row — the rows the Connectors tab manages. */
export const MCP_SERVER_MODULE = '@deepseek-ai/dsh-mcp-manager/server'

/** Module of the legacy standalone MCP client rows written by older versions of this plugin. */
const LEGACY_MCP_MODULE = '@deepseek-ai/dsh-mcp-client'

/** Where a server row comes from: the shared mcp-manager server row, or a legacy mcp-client row. */
export type McpSource = 'manager' | 'legacy'

/** Lifecycle status of one MCP server instance. */
export type McpStatus = 'disabled' | 'stopped' | 'active' | 'failed' | 'loading' | 'stopping'

/** Public view of one configured MCP server. */
export interface McpServerView {
  /** Loader entry id (e.g. `mcp-server-github`). */
  id: string
  /** The server's tool namespace (`mcp__<serverName>__*`). */
  serverName: string
  transport: string
  command?: string | undefined
  args: string[]
  url?: string | undefined
  headers: Record<string, string>
  env: Record<string, string>
  /** Working directory for a stdio server, when configured. */
  cwd?: string | undefined
  /** Per-tool-call timeout in milliseconds. */
  toolCallTimeoutMs?: number | undefined
  /** The server's config rendered as YAML (for the YAML editor). */
  yaml: string
  disabled: boolean
  status: McpStatus
  /** Human-readable detail behind a non-active status (e.g. the manager's last error). */
  statusDetail?: string | undefined
  toolCount: number
  /** Raw tool names registered by this server, sorted. */
  tools: string[]
  /** `manager` rows are shared with the Connectors tab; `legacy` rows were written by older plugin versions. */
  source: McpSource
  /** True when a layer other than the profile patch adds the row: it can be edited or switched, not removed. */
  inherited: boolean
}

/** Editor payload for add/edit/set-enabled. */
export interface McpServerInput {
  id: string
  serverName: string
  transport: 'stdio' | 'streamable-http'
  command?: string | undefined
  args?: string[]
  url?: string | undefined
  headers?: Record<string, string>
  env?: Record<string, string>
  /** Working directory for a stdio server. */
  cwd?: string | undefined
  /** Per-tool-call timeout in milliseconds. */
  toolCallTimeoutMs?: number | undefined
  /** Startup budget in milliseconds (mcp-manager server rows). */
  startupTimeoutMs?: number | undefined
  /** Cleanup budget in milliseconds. */
  closeTimeoutMs?: number | undefined
  /** Reconnect policy, passed through verbatim. */
  reconnect?: unknown
  /** `on-demand` keeps the server's tools out of every tool list until an agent loads them. */
  toolLoading?: 'eager' | 'on-demand' | undefined
  /** OAuth configuration (kept verbatim for existing rows; not edited by the form). */
  oauth?: unknown
  disabled: boolean
  /** Legacy dsh-mcp-client row only; the mcp-manager server schema has no such field. */
  failOnStartupError?: boolean | undefined
}

export interface McpSnapshot {
  servers: McpServerView[]
}

type McpRequest =
  | { action: 'remove'; id: string }
  | { action: 'set-enabled'; id: string; enabled: boolean }
  | {
    action: 'save'
    server: McpServerInput
    /** True when the payload came from the raw YAML editor, which owns every key. */
    fromYaml: boolean
  }

/** Structural face of one Cordis loader entry (see cordis-plugin-loader). */
interface LoaderEntryLike {
  id: string
  options: { id?: string; name?: string; config?: Record<string, unknown> }
  fiber?: { state?: number } | null
  disabled: boolean
}

/** Structural face of the Cordis Loader service. */
interface LoaderLike {
  config?: { baseUrl?: string }
  entries(): Iterable<LoaderEntryLike>
}

/** Structural face of the dsh-mcp-manager service (optional at runtime). */
interface ManagedStatusLike {
  state: string
  toolCount?: number
  lastError?: string
}

interface ManagedViewLike {
  name: string
  configured: boolean
  status: ManagedStatusLike
}

interface McpManagerLike {
  list(): ManagedViewLike[]
}

/** Structural face of the DSH configuration editor (the Connectors tab uses the same service). */
interface ConfigEditorRow {
  entry: LoaderEntryLike
  inserted: boolean
}

interface ConfigEditorLike {
  configuration(): ConfigEditorRow[]
  insert(row: { id: string; name: string; config: Record<string, unknown> }): Promise<void>
  editRow(
    entry: LoaderEntryLike,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>
  remove(entry: LoaderEntryLike): Promise<void>
}

/** Structural face of the plugin manager's switch operation. */
interface PluginManagerLike {
  setPluginEnabled(id: string, enabled: boolean): Promise<{
    application?: string
    error?: { code?: string; diagnostic?: string }
  }>
}

function statusOf(disabled: boolean, fiber: LoaderEntryLike['fiber']): McpStatus {
  if (disabled) return 'disabled'
  if (fiber === undefined || fiber === null) return 'stopped'
  // Cordis FiberState: 0 pending, 1 loading, 2 active, 3 failed, 4 disposed, 5 unloading.
  if (fiber.state === 2) return 'active'
  if (fiber.state === 3) return 'failed'
  // Disposed / unloading is the SHUTDOWN side of the lifecycle. Folding it into
  // `loading` (the old fallback) made a stopping server announce "启动中" —
  // the exact opposite of what the row was doing.
  if (fiber.state === 4 || fiber.state === 5) return 'stopping'
  return 'loading'
}

/** Translate an mcp-manager server status into this page's status vocabulary. */
function statusOfManaged(entry: LoaderEntryLike, view: ManagedViewLike | undefined): { status: McpStatus; detail?: string } {
  if (entry.disabled) return { status: 'disabled' }
  if (view === undefined) return { status: statusOf(false, entry.fiber) }
  const state = view.status?.state
  switch (state) {
    case 'connected': return { status: 'active' }
    case 'connecting':
    case 'reconnecting':
    case 'waiting-credentials':
    case 'waiting-authorization':
      return { status: 'loading', ...(typeof view.status.lastError === 'string' ? { detail: view.status.lastError } : {}) }
    case 'disabled': return { status: 'disabled' }
    case 'failed':
      return {
        status: 'failed',
        ...(typeof view.status.lastError === 'string' ? { detail: view.status.lastError } : {}),
      }
    case 'closed': return { status: 'stopped' }
    default:
      return typeof state === 'string' ? { status: 'loading', detail: state } : { status: 'loading' }
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(value)) if (typeof val === 'string') out[key] = val
  return out
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function rowId(entry: LoaderEntryLike): string {
  return entry.options.id ?? entry.id
}

/** Same-origin MCP read/write handler. */
export class McpBackend {
  constructor(private readonly ctx: Context) {}

  private loader(): LoaderLike | undefined {
    return this.ctx.get('loader') as unknown as LoaderLike | undefined
  }

  private configEditor(): ConfigEditorLike | undefined {
    return this.ctx.get('configEditor') as unknown as ConfigEditorLike | undefined
  }

  private mcpManager(): McpManagerLike | undefined {
    return this.ctx.get('mcpManager') as unknown as McpManagerLike | undefined
  }

  private pluginManager(): PluginManagerLike | undefined {
    return this.ctx.get('pluginManager') as unknown as PluginManagerLike | undefined
  }

  /** Best-effort enumeration of the global tool registry (no public list API). */
  private toolNames(): Set<string> {
    const tools = this.ctx.get('tools') as unknown as { layers?: { global?: { tools?: Map<string, unknown> } } } | undefined
    try {
      return new Set(tools?.layers?.global?.tools?.keys() ?? [])
    } catch {
      return new Set()
    }
  }

  /** All mcp-manager server rows of the profile composition — the same set the Connectors tab lists. */
  private managerRows(editor: ConfigEditorLike): ConfigEditorRow[] {
    return editor.configuration().filter(row => row.entry.options.name === MCP_SERVER_MODULE)
  }

  private snapshot(): McpSnapshot {
    const tools = this.toolNames()
    const servers: McpServerView[] = []
    const views = new Map<string, ManagedViewLike>()
    try {
      for (const view of this.mcpManager()?.list() ?? []) views.set(view.name, view)
    } catch {
      // The manager may be absent on an older host: the row's fiber state is the fallback.
    }
    const editor = this.configEditor()
    if (editor !== undefined) {
      for (const row of this.managerRows(editor)) {
        const entry = row.entry
        const config = isRecord(entry.options.config) ? entry.options.config : {}
        const id = rowId(entry)
        const serverName = asString(config.serverName) ?? id
        const prefix = `mcp__${serverName}__`
        const serverTools: string[] = []
        for (const name of tools) if (name.startsWith(prefix)) serverTools.push(name.slice(prefix.length))
        serverTools.sort()
        const managed = views.get(serverName)
        const state = statusOfManaged(entry, managed)
        let yamlText = ''
        try {
          yamlText = stringify(config)
        } catch {
          yamlText = ''
        }
        const connectedCount = managed?.status?.state === 'connected' && typeof managed.status.toolCount === 'number'
          ? managed.status.toolCount
          : undefined
        servers.push({
          id,
          serverName,
          transport: asString(config.transport) ?? 'stdio',
          ...(asString(config.command) !== undefined ? { command: asString(config.command) } : {}),
          args: asStringArray(config.args),
          ...(asString(config.url) !== undefined ? { url: asString(config.url) } : {}),
          headers: asStringRecord(config.headers),
          env: asStringRecord(config.env),
          ...(asString(config.cwd) !== undefined ? { cwd: asString(config.cwd) } : {}),
          ...(typeof config.toolCallTimeoutMs === 'number' ? { toolCallTimeoutMs: config.toolCallTimeoutMs } : {}),
          yaml: yamlText,
          disabled: entry.disabled,
          status: state.status,
          ...(state.detail !== undefined ? { statusDetail: state.detail } : {}),
          toolCount: connectedCount ?? serverTools.length,
          tools: serverTools,
          source: 'manager',
          inherited: !row.inserted,
        })
      }
    }
    // Legacy rows written by older versions of this plugin (standalone dsh-mcp-client entries).
    const loader = this.loader()
    if (loader !== undefined) {
      for (const entry of loader.entries()) {
        if (entry.options.name !== LEGACY_MCP_MODULE) continue
        // The loader entry id carries the tree path (e.g. `include:mcp-mysql-local`);
        // the raw `options.id` is the patch-file identity (`mcp-mysql-local`).
        const id = entry.options.id ?? entry.id
        const config = entry.options.config ?? {}
        const serverName = asString(config.serverName) ?? id
        const prefix = `mcp__${serverName}__`
        const serverTools: string[] = []
        for (const name of tools) if (name.startsWith(prefix)) serverTools.push(name.slice(prefix.length))
        serverTools.sort()
        const command = asString(config.command)
        const url = asString(config.url)
        const toolCallTimeoutMs = typeof config.toolCallTimeoutMs === 'number' && Number.isFinite(config.toolCallTimeoutMs)
          ? config.toolCallTimeoutMs
          : undefined
        let yamlText = ''
        try {
          yamlText = stringify(config)
        } catch {
          yamlText = ''
        }
        servers.push({
          id,
          serverName,
          transport: asString(config.transport) ?? 'stdio',
          ...(command !== undefined ? { command } : {}),
          args: asStringArray(config.args),
          ...(url !== undefined ? { url } : {}),
          headers: asStringRecord(config.headers),
          env: asStringRecord(config.env),
          ...(asString(config.cwd) !== undefined ? { cwd: asString(config.cwd) } : {}),
          ...(toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs } : {}),
          yaml: yamlText,
          disabled: entry.disabled,
          status: statusOf(entry.disabled, entry.fiber),
          toolCount: serverTools.length,
          tools: serverTools,
          source: 'legacy',
          inherited: false,
        })
      }
    }
    return { servers }
  }

  // -------------------------------------------------------------------------
  // mcp-manager server rows — the storage shared with the Connectors tab
  // -------------------------------------------------------------------------

  private async setManagerRowEnabled(entry: LoaderEntryLike, enabled: boolean): Promise<void> {
    const plugins = this.pluginManager()
    if (plugins === undefined) throw new Error('plugin manager is unavailable — cannot switch the server row')
    const result = await plugins.setPluginEnabled(entry.id, enabled)
    if (result?.application !== 'applied') {
      const why = result?.error?.diagnostic ?? result?.error?.code ?? result?.application ?? 'unknown'
      throw new Error(`the server switch did not take effect (${why})`)
    }
  }

  /** Add or edit one mcp-manager server row through the same ConfigEditor the Connectors tab uses. */
  private async saveManagerRow(input: McpServerInput, fromYaml: boolean): Promise<void> {
    const editor = this.configEditor()
    if (editor === undefined) throw new Error('configuration editor is unavailable — cannot save the MCP server')
    const rows = this.managerRows(editor)
    const existing = rows.find(row => rowId(row.entry) === input.id)
    if (existing === undefined) {
      // New server: the Connectors tab names a new row `mcp-server-<name>`.
      if (rows.some(row => (asString((row.entry.options.config ?? {}).serverName) ?? rowId(row.entry)) === input.serverName)) {
        throw new Error(`服务器名称 ${input.serverName} 已被其他实例使用`)
      }
      const config = fromYaml ? configFromInput(input) : buildManagerConfig(input)
      await editor.insert({ id: input.id, name: MCP_SERVER_MODULE, config })
      if (input.disabled) {
        const fresh = this.managerRows(editor).find(row => rowId(row.entry) === input.id)
        if (fresh !== undefined) await this.setManagerRowEnabled(fresh.entry, false)
      }
      return
    }
    if (rows.some(row => row !== existing
      && (asString((row.entry.options.config ?? {}).serverName) ?? rowId(row.entry)) === input.serverName)) {
      throw new Error(`服务器名称 ${input.serverName} 已被其他实例使用`)
    }
    const wasDisabled = existing.entry.disabled
    if (fromYaml) {
      const next = configFromInput(input)
      await editor.editRow(existing.entry, () => next)
    } else {
      await editor.editRow(existing.entry, current => buildManagerConfig(input, isRecord(current) ? current : undefined))
    }
    if (input.disabled !== wasDisabled) {
      const fresh = this.managerRows(editor).find(row => rowId(row.entry) === input.id)
      if (fresh !== undefined) await this.setManagerRowEnabled(fresh.entry, !input.disabled)
    }
  }

  private async removeManagerRow(row: ConfigEditorRow): Promise<void> {
    if (!row.inserted) throw new Error('this MCP server row comes from another composition layer; switch it off instead of deleting it')
    const editor = this.configEditor()
    if (editor === undefined) throw new Error('configuration editor is unavailable — cannot remove the MCP server')
    await editor.remove(row.entry)
  }

  // -------------------------------------------------------------------------
  // Legacy dsh-mcp-client rows (written by older plugin versions)
  // -------------------------------------------------------------------------

  /** Resolve the profile directory: the root Include entry's config.path is
   * the profile's `cordis.yml` (a `file://` URL), whose parent IS the profile
   * directory. Falls back to the loader's baseUrl. */
  private profileDir(): string | undefined {
    const loader = this.loader()
    if (loader === undefined) return undefined
    for (const entry of loader.entries()) {
      if (entry.options.name === 'cordis:include') {
        const rawPath = entry.options.config?.path
        if (typeof rawPath === 'string' && rawPath.length > 0) {
          try {
            return dirname(fileURLToPath(rawPath))
          } catch {
            return dirname(rawPath)
          }
        }
      }
    }
    const baseUrl = loader.config?.baseUrl
    if (typeof baseUrl === 'string' && baseUrl.length > 0) return baseUrl
    return undefined
  }

  private patchFilePath(): string {
    const dir = this.profileDir()
    if (dir === undefined) throw new Error('cannot locate the profile directory')
    return join(dir, 'cordis.patch.yml')
  }

  /** Find one legacy MCP entry in the patch document; also reports its insert seq, index, and owning patch. */
  private findPatchEntry(doc: Document, id: string): { entry: YAMLMap; seq: YAMLSeq; index: number; patch: YAMLMap } | undefined {
    const contents = doc.contents
    if (!(contents instanceof YAMLSeq)) return undefined
    for (const patch of contents.items) {
      if (!(patch instanceof YAMLMap)) continue
      const insert = patch.get('insert', true)
      if (!(insert instanceof YAMLSeq)) continue
      for (let index = 0; index < insert.items.length; index += 1) {
        const entry = insert.items[index]
        if (!(entry instanceof YAMLMap)) continue
        if (entry.get('id', false) === id) return { entry, seq: insert, index, patch }
      }
    }
    return undefined
  }

  /** The insert seq new legacy entries should join (first one already holding legacy MCP entries, else the first insert). */
  private insertTarget(doc: Document): YAMLSeq {
    const contents = doc.contents
    if (!(contents instanceof YAMLSeq)) throw new Error('profile patch file is not a YAML array')
    let firstInsert: YAMLSeq | undefined
    for (const patch of contents.items) {
      if (!(patch instanceof YAMLMap)) continue
      const insert = patch.get('insert', true)
      if (!(insert instanceof YAMLSeq)) continue
      firstInsert ??= insert
      for (const entry of insert.items) {
        if (entry instanceof YAMLMap && entry.get('name', false) === LEGACY_MCP_MODULE) return insert
      }
    }
    if (firstInsert !== undefined) return firstInsert
    // No insert section at all: append a new patch `- insert:` with one entry.
    const fresh = doc.createNode({ insert: [] }) as YAMLMap
    contents.add(fresh)
    const insert = fresh.get('insert', true)
    if (!(insert instanceof YAMLSeq)) throw new Error('failed to create an insert section in the profile patch file')
    return insert
  }

  private legacyEntryNode(doc: Document, input: McpServerInput): unknown {
    const entry: Record<string, unknown> = {
      id: input.id,
      name: LEGACY_MCP_MODULE,
      config: buildLegacyConfig(input),
    }
    if (input.disabled) entry.disabled = true
    return doc.createNode(entry)
  }

  private async mutatePatchFile(mutate: (doc: Document) => void): Promise<void> {
    await updatePatchDocument(this.patchFilePath(), mutate)
  }

  /** Config keys the structured legacy editor does not manage (only the YAML one does). */
  private legacyExtrasOf(entry: YAMLMap): Partial<McpServerInput> {
    const config = entry.get('config')
    if (!(config instanceof YAMLMap)) return {}
    const out: Partial<McpServerInput> = {}
    const cwd = config.get('cwd')
    if (typeof cwd === 'string' && cwd !== '') out.cwd = cwd
    const failOnStartupError = config.get('failOnStartupError')
    if (typeof failOnStartupError === 'boolean') out.failOnStartupError = failOnStartupError
    const reconnect = config.get('reconnect')
    if (reconnect !== undefined) out.reconnect = reconnect
    return out
  }

  private async saveLegacy(input: McpServerInput, fromYaml: boolean): Promise<void> {
    await this.mutatePatchFile((doc) => {
      const found = this.findPatchEntry(doc, input.id)
      // The structured form only manages its own fields; keys it does not know
      // (a hand-written `cwd`, the reconnect policy) must survive an edit. The
      // YAML editor owns every key, so it may remove them.
      const merged = found === undefined || fromYaml
        ? input
        : { ...this.legacyExtrasOf(found.entry), ...input }
      if (found !== undefined) {
        found.seq.items[found.index] = this.legacyEntryNode(doc, merged) as YAMLMap
      } else {
        this.insertTarget(doc).add(this.legacyEntryNode(doc, merged))
      }
    })
  }

  private async removeLegacy(id: string): Promise<void> {
    await this.mutatePatchFile((doc) => {
      const found = this.findPatchEntry(doc, id)
      if (found === undefined) throw new Error(`MCP server instance not found in patch file: ${id}`)
      found.seq.items.splice(found.index, 1)
      // Clean up an insert section / patch that became empty.
      const contents = doc.contents
      if (contents instanceof YAMLSeq) {
        const patchIndex = contents.items.findIndex(item => item === found.patch)
        if (found.seq.items.length === 0 && patchIndex >= 0) contents.items.splice(patchIndex, 1)
        // Keep the file a valid top-level array.
        if (contents.items.length === 0) doc.contents = doc.createNode([])
      }
    })
  }

  private async setLegacyEnabled(id: string, enabled: boolean): Promise<void> {
    await this.mutatePatchFile((doc) => {
      const found = this.findPatchEntry(doc, id)
      if (found === undefined) throw new Error(`MCP server instance not found in patch file: ${id}`)
      if (enabled) found.entry.delete('disabled')
      else found.entry.set('disabled', true)
    })
  }

  // -------------------------------------------------------------------------
  // Request routing
  // -------------------------------------------------------------------------

  private legacyEntry(id: string): LoaderEntryLike | undefined {
    for (const entry of this.loader()?.entries() ?? []) {
      if (entry.options.name === LEGACY_MCP_MODULE && (entry.options.id ?? entry.id) === id) return entry
    }
    return undefined
  }

  private async remove(id: string): Promise<void> {
    const editor = this.configEditor()
    const row = editor === undefined ? undefined : this.managerRows(editor).find(candidate => rowId(candidate.entry) === id)
    if (row !== undefined) { await this.removeManagerRow(row); return }
    await this.removeLegacy(id)
  }

  private async setEnabled(id: string, enabled: boolean): Promise<void> {
    const editor = this.configEditor()
    const row = editor === undefined ? undefined : this.managerRows(editor).find(candidate => rowId(candidate.entry) === id)
    if (row !== undefined) { await this.setManagerRowEnabled(row.entry, enabled); return }
    await this.setLegacyEnabled(id, enabled)
  }

  private async save(input: McpServerInput, fromYaml: boolean): Promise<void> {
    this.validateInput(input)
    const editor = this.configEditor()
    const row = editor === undefined ? undefined : this.managerRows(editor).find(candidate => rowId(candidate.entry) === input.id)
    if (row !== undefined) { await this.saveManagerRow(input, fromYaml); return }
    if (this.legacyEntry(input.id) !== undefined) { await this.saveLegacy(input, fromYaml); return }
    if (editor !== undefined) { await this.saveManagerRow(input, fromYaml); return }
    await this.saveLegacy(input, fromYaml)
  }

  private validateInput(input: McpServerInput): void {
    if (!isRecord(input)) throw new TypeError('server must be an object')
    if (typeof input.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(input.id)) {
      throw new TypeError('实例 ID 只能包含字母、数字、- 和 _（1–64 字符）')
    }
    if (typeof input.serverName !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/u.test(input.serverName)) {
      throw new TypeError('服务器名称只能包含字母、数字、- 和 _（1–32 字符）')
    }
    if (input.transport !== 'stdio' && input.transport !== 'streamable-http') {
      throw new TypeError('transport 必须是 stdio 或 streamable-http')
    }
    if (input.toolCallTimeoutMs !== undefined && (!Number.isInteger(input.toolCallTimeoutMs) || input.toolCallTimeoutMs <= 0)) {
      throw new TypeError('超时时间必须是正整数（毫秒）')
    }
    if (input.startupTimeoutMs !== undefined && (!Number.isInteger(input.startupTimeoutMs) || input.startupTimeoutMs <= 0)) {
      throw new TypeError('启动超时时间必须是正整数（毫秒）')
    }
    if (input.closeTimeoutMs !== undefined && (!Number.isInteger(input.closeTimeoutMs) || input.closeTimeoutMs <= 0)) {
      throw new TypeError('关闭超时时间必须是正整数（毫秒）')
    }
    if (input.toolLoading !== undefined && input.toolLoading !== 'eager' && input.toolLoading !== 'on-demand') {
      throw new TypeError('toolLoading 必须是 eager 或 on-demand')
    }
    if (input.cwd !== undefined && (typeof input.cwd !== 'string' || input.cwd.trim() === '')) {
      throw new TypeError('cwd 必须是非空字符串')
    }
    if (input.failOnStartupError !== undefined && typeof input.failOnStartupError !== 'boolean') {
      throw new TypeError('failOnStartupError 必须是布尔值')
    }
    if (input.transport === 'streamable-http') {
      if (typeof input.url !== 'string' || !/^https?:\/\//u.test(input.url)) {
        throw new TypeError('URL 必须以 http:// 或 https:// 开头')
      }
    } else {
      if (typeof input.command !== 'string' || input.command.trim().length === 0) {
        throw new TypeError('启动命令不能为空')
      }
    }
  }

  /** Handle the exact MCP route. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'GET') {
      try {
        json(res, 200, { ok: true, value: this.snapshot() })
      } catch (error) {
        this.ctx.logger.warn('dsh-ui-tweaks MCP snapshot failed: %s', messageOf(error))
        requestError(res, 503, 'mcp-unavailable', 'MCP manager is unavailable')
      }
      return
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST')
      requestError(res, 405, 'method-not-allowed', 'Use GET or POST')
      return
    }
    if (!sameOriginPost(req)) {
      requestError(res, 403, 'origin-rejected', 'The request must originate from this DSH Web application')
      return
    }
    let request: McpRequest
    try {
      request = parseRequest(await readJson(req))
    } catch (error) {
      requestError(res, 400, 'invalid-request', messageOf(error))
      return
    }
    try {
      if (request.action === 'remove') await this.remove(request.id)
      else if (request.action === 'set-enabled') await this.setEnabled(request.id, request.enabled)
      else await this.save(request.server, request.fromYaml)
      json(res, 200, { ok: true, value: this.snapshot() })
    } catch (error) {
      this.ctx.logger.warn('dsh-ui-tweaks MCP mutation failed: %s', messageOf(error))
      requestFailure(res, error)
    }
  }
}

/**
 * Build the config of an mcp-manager server row from the structured form.
 * `current` is the row's existing config on edit: fields the form does not
 * edit (oauth, timeouts, ...) are kept, while transport-only fields of the
 * other transport are dropped so the manager's cross-transport checks pass.
 */
export function buildManagerConfig(input: McpServerInput, current?: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(current ?? {}) }
  delete next.enabled
  delete next.failOnStartupError
  next.serverName = input.serverName
  next.transport = input.transport
  if (input.transport === 'streamable-http') {
    delete next.command
    delete next.args
    delete next.env
    delete next.cwd
    next.url = input.url ?? ''
    next.headers = input.headers ?? {}
  } else {
    delete next.url
    delete next.headers
    delete next.oauth
    next.command = input.command ?? ''
    next.args = input.args ?? []
    next.env = input.env ?? {}
    if (input.cwd !== undefined && input.cwd !== '') next.cwd = input.cwd
  }
  if (input.toolCallTimeoutMs !== undefined) next.toolCallTimeoutMs = input.toolCallTimeoutMs
  else delete next.toolCallTimeoutMs
  // Fields the structured form does not expose are kept as they were when
  // editing; only set them when a request explicitly carries a new value.
  if (input.startupTimeoutMs !== undefined) next.startupTimeoutMs = input.startupTimeoutMs
  if (input.closeTimeoutMs !== undefined) next.closeTimeoutMs = input.closeTimeoutMs
  if (input.reconnect !== undefined) next.reconnect = input.reconnect
  if (input.toolLoading !== undefined) next.toolLoading = input.toolLoading
  if (input.oauth !== undefined) next.oauth = input.oauth
  return next
}

/** Config written for a legacy `dsh-mcp-client` row (kept for existing plugin-created servers). */
function buildLegacyConfig(input: McpServerInput): Record<string, unknown> {
  const base: Record<string, unknown> = {
    transport: input.transport,
    serverName: input.serverName,
  }
  if (input.toolCallTimeoutMs !== undefined) base.toolCallTimeoutMs = input.toolCallTimeoutMs
  if (input.failOnStartupError !== undefined) base.failOnStartupError = input.failOnStartupError
  if (input.reconnect !== undefined) base.reconnect = input.reconnect
  if (input.transport === 'streamable-http') {
    return {
      ...base,
      url: input.url ?? '',
      headers: input.headers ?? {},
    }
  }
  return {
    ...base,
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    command: input.command ?? '',
    args: input.args ?? [],
    env: input.env ?? {},
  }
}

/** Turn a fully parsed YAML config into the complete config written for a manager server row. */
function configFromInput(input: McpServerInput): Record<string, unknown> {
  const out: Record<string, unknown> = {
    serverName: input.serverName,
    transport: input.transport,
  }
  if (input.transport === 'streamable-http') {
    out.url = input.url ?? ''
    out.headers = input.headers ?? {}
  } else {
    out.command = input.command ?? ''
    out.args = input.args ?? []
    out.env = input.env ?? {}
  }
  if (input.cwd !== undefined && input.cwd !== '') out.cwd = input.cwd
  for (const key of ['toolCallTimeoutMs', 'startupTimeoutMs', 'closeTimeoutMs', 'reconnect', 'toolLoading', 'oauth'] as const) {
    if (input[key] !== undefined) out[key] = input[key]
  }
  return out
}

/** Config fields accepted by a dsh-mcp-manager server row (its ServerEntrySchema). */
export const MANAGER_CONFIG_KEYS: readonly string[] = [
  'serverName', 'transport', 'command', 'args', 'env', 'cwd',
  'toolCallTimeoutMs', 'startupTimeoutMs', 'closeTimeoutMs', 'reconnect', 'toolLoading', 'url', 'headers', 'oauth',
]

/** Config keys the legacy dsh-mcp-client plugin accepts; used by the legacy path and YAML parser. */
const ALLOWED_CONFIG_KEYS = new Set([
  'serverName', 'transport', 'command', 'args', 'env', 'cwd',
  'toolCallTimeoutMs', 'failOnStartupError', 'reconnect', 'url', 'headers',
  'startupTimeoutMs', 'closeTimeoutMs', 'toolLoading', 'oauth',
])

/** Parse and validate one server config given as raw YAML text. */
export function parseYamlConfig(source: string): Omit<McpServerInput, 'id' | 'disabled'> {
  let raw: unknown
  try {
    raw = parse(source)
  } catch (error) {
    throw new TypeError(`YAML 解析失败：${messageOf(error)}`)
  }
  if (!isRecord(raw)) throw new TypeError('YAML 必须是对象（一段 MCP 配置）')
  const unknownKeys = Object.keys(raw).filter(key => !ALLOWED_CONFIG_KEYS.has(key))
  if (unknownKeys.length > 0) {
    throw new TypeError(`YAML 包含未知字段：${unknownKeys.join(', ')}（允许：serverName, transport, command, args, env, cwd, toolCallTimeoutMs, startupTimeoutMs, closeTimeoutMs, failOnStartupError, reconnect, toolLoading, url, headers, oauth）`)
  }
  const transport = raw.transport === 'streamable-http' ? 'streamable-http' : raw.transport === 'stdio' ? 'stdio' : undefined
  if (transport === undefined) throw new TypeError('transport 必须是 stdio 或 streamable-http')
  if (typeof raw.serverName !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/u.test(raw.serverName)) {
    throw new TypeError('serverName 只能包含字母、数字、- 和 _（1–32 字符）')
  }
  let toolCallTimeoutMs: number | undefined
  if (raw.toolCallTimeoutMs !== undefined) {
    if (typeof raw.toolCallTimeoutMs !== 'number' || !Number.isInteger(raw.toolCallTimeoutMs) || raw.toolCallTimeoutMs <= 0) {
      throw new TypeError('toolCallTimeoutMs 必须是正整数（毫秒）')
    }
    toolCallTimeoutMs = raw.toolCallTimeoutMs
  }
  const extraNumber = (key: 'startupTimeoutMs' | 'closeTimeoutMs'): number | undefined => {
    const value = raw[key]
    if (value === undefined) return undefined
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) throw new TypeError(`${key} 必须是正整数（毫秒）`)
    return value
  }
  if (raw.cwd !== undefined && (typeof raw.cwd !== 'string' || raw.cwd.trim() === '')) {
    throw new TypeError('cwd 必须是非空字符串')
  }
  if (raw.failOnStartupError !== undefined && typeof raw.failOnStartupError !== 'boolean') {
    throw new TypeError('failOnStartupError 必须是布尔值')
  }
  const toolLoading = raw.toolLoading === 'eager' || raw.toolLoading === 'on-demand'
    ? raw.toolLoading as 'eager' | 'on-demand'
    : undefined
  if (raw.toolLoading !== undefined && toolLoading === undefined) throw new TypeError('toolLoading 必须是 eager 或 on-demand')
  const extras = {
    ...(raw.cwd !== undefined ? { cwd: raw.cwd } : {}),
    ...(raw.failOnStartupError !== undefined ? { failOnStartupError: raw.failOnStartupError } : {}),
    ...(raw.reconnect !== undefined ? { reconnect: raw.reconnect } : {}),
    ...(raw.startupTimeoutMs !== undefined ? { startupTimeoutMs: extraNumber('startupTimeoutMs') as number } : {}),
    ...(raw.closeTimeoutMs !== undefined ? { closeTimeoutMs: extraNumber('closeTimeoutMs') as number } : {}),
    ...(toolLoading !== undefined ? { toolLoading } : {}),
    ...(raw.oauth !== undefined ? { oauth: raw.oauth } : {}),
  }
  if (transport === 'streamable-http') {
    if (typeof raw.url !== 'string' || !/^https?:\/\//u.test(raw.url)) throw new TypeError('url 必须以 http:// 或 https:// 开头')
    return {
      serverName: raw.serverName,
      transport,
      url: raw.url,
      headers: asStringRecord(raw.headers),
      ...extras,
      ...(toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs } : {}),
    }
  }
  if (typeof raw.command !== 'string' || raw.command.trim().length === 0) throw new TypeError('command 不能为空')
  return {
    serverName: raw.serverName,
    transport,
    command: raw.command,
    args: asStringArray(raw.args),
    env: asStringRecord(raw.env),
    ...extras,
    ...(toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs } : {}),
  }
}

function parseRequest(value: unknown): McpRequest {
  if (!isRecord(value)) throw new TypeError('request body must be an object')
  if (value.action === 'remove') {
    const id = value.id
    if (typeof id !== 'string' || id.length === 0) throw new TypeError('id must be a non-empty string')
    return { action: 'remove', id }
  }
  if (value.action === 'set-enabled') {
    const id = value.id
    if (typeof id !== 'string' || id.length === 0) throw new TypeError('id must be a non-empty string')
    if (typeof value.enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
    return { action: 'set-enabled', id, enabled: value.enabled }
  }
  if (value.action === 'save') {
    const server = isRecord(value.server) ? value.server : undefined
    const disabled = server?.disabled === true
    const idRaw = typeof server?.id === 'string' ? server.id : undefined
    if (typeof value.yaml === 'string') {
      // YAML-mode save: the config is written as raw YAML text.
      if (typeof idRaw !== 'string' || idRaw.length === 0) throw new TypeError('save (yaml) requires server.id')
      return { action: 'save', server: { ...parseYamlConfig(value.yaml), id: idRaw, disabled }, fromYaml: true }
    }
    if (server === undefined) throw new TypeError('server must be an object')
    const input: McpServerInput = {
      id: server.id as string,
      serverName: server.serverName as string,
      transport: server.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
      command: typeof server.command === 'string' ? server.command : '',
      args: Array.isArray(server.args) ? server.args.filter((arg): arg is string => typeof arg === 'string') : [],
      url: typeof server.url === 'string' ? server.url : '',
      headers: isRecord(server.headers) ? asStringRecord(server.headers) : {},
      env: isRecord(server.env) ? asStringRecord(server.env) : {},
      ...(typeof server.toolCallTimeoutMs === 'number' ? { toolCallTimeoutMs: server.toolCallTimeoutMs } : {}),
      ...(typeof server.startupTimeoutMs === 'number' ? { startupTimeoutMs: server.startupTimeoutMs } : {}),
      ...(typeof server.closeTimeoutMs === 'number' ? { closeTimeoutMs: server.closeTimeoutMs } : {}),
      ...(server.reconnect !== undefined ? { reconnect: server.reconnect } : {}),
      ...(server.toolLoading === 'eager' || server.toolLoading === 'on-demand' ? { toolLoading: server.toolLoading } : {}),
      ...(server.oauth !== undefined ? { oauth: server.oauth } : {}),
      disabled,
    }
    return { action: 'save', server: input, fromYaml: false }
  }
  throw new TypeError('action must be "remove", "set-enabled" or "save"')
}

/**
 * Attach the MCP route whenever a webServer service is present.
 * @param ctx - plugin context owning route effects.
 * @param backend - MCP handler.
 */
export function installMcpWeb(ctx: Context, backend: McpBackend): void {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      return webCtx.webServer.register({
        kind: 'exact',
        path: MCP_ROUTE,
        handler: (req, res) => backend.handle(req, res),
      })
    }, 'dsh-ui-tweaks: MCP routes')
  })
}
