/**
 * dsh-ui-tweaks — search key manager (host half).
 *
 * The browser "搜索" Settings page (usable while the searchEnabled toggle is
 * on) manages engine API keys through this same-origin route. Keys are stored
 * in the DSH credentials center file `~/.dsh/.credentials.yaml` — the same
 * place the harness LLM provider keys live — so the settings document never
 * holds secrets and both the search provider and other tooling resolve them
 * through the credentials service. Reads return only boolean presence; a
 * separate same-origin `reveal-key` action returns one key only when the user
 * explicitly asks to show it, and key material is never included in the list
 * snapshot. Writes are parsed with yaml's Document API (comments kept) and
 * persisted atomically through the shared patch-file locking/atomic-write
 * helpers.
 * @module dsh-ui-tweaks/search-web
 */

import { mkdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Document, parseDocument, YAMLMap, YAMLSeq } from 'yaml'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
// Type-only import activates the webServer Context declaration.
import type {} from '@deepseek-ai/dsh-host-webserver'
import { ENGINE_ORDER, SEARCH_PROVIDER_ID, searchWithEngine, type SearchEngineId } from './search.ts'
import { isRecord, json, messageOf, readJson, requestError, requestFailure, sameOriginPost } from './web.ts'
import { loadPatchDocument, withFileLock, writeFileAtomic } from './patch-file.ts'

/** Exact route used by the browser search settings page. */
export const SEARCH_ROUTE = '/_dsh/ui-tweaks/search'

/** Engines with an API key slot, and the credentials-file entry for each. */
export const KEY_ENV_NAMES: Record<EngineKey, string> = {
  exa: 'EXA_API_KEY',
  tavily: 'TAVILY_API_KEY',
  keenable: 'KEENABLE_API_KEY',
  perplexity: 'PERPLEXITY_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
}

export type EngineKey = 'exa' | 'tavily' | 'keenable' | 'perplexity' | 'deepseek'

const ENGINE_KEYS = Object.keys(KEY_ENV_NAMES) as EngineKey[]

/** Public view: which engines have a key configured (never the key itself). */
export interface SearchKeysSnapshot {
  /** Absolute credentials file path, for the page's hint line. */
  credentialsPath: string
  keys: Record<EngineKey, boolean>
}

type SearchRequest =
  | { action: 'save-key'; engine: EngineKey; value: string }
  | { action: 'clear-key'; engine: EngineKey }
  | { action: 'reveal-key'; engine: EngineKey }
  | { action: 'test'; engine: SearchEngineId }
  | { action: 'sync-patch'; enabled: boolean }

/** The credentials center schema: secrets live under `refs.<ENV_NAME>`. */
const REFS_SECTION = 'refs'

/**
 * Credentials file path; `DSH_CREDENTIALS_FILE` overrides it for tests.
 * The observed center schema is `{ version, refs, records }` where every
 * secret sits at `refs.<ENV_NAME>: <value>` — writing top-level keys
 * corrupts the schema and breaks the credentials service.
 */
function credentialsPath(): string {
  return process.env.DSH_CREDENTIALS_FILE ?? join(homedir(), '.dsh', '.credentials.yaml')
}

/** Read the credentials document; an absent file yields an empty document. */
async function readCredentials(): Promise<Document> {
  let text: string
  try {
    text = await readFile(credentialsPath(), 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') return new Document({})
    throw error
  }
  const doc = parseDocument(text, { keepSourceTokens: false })
  if (doc.errors.length > 0) {
    // Writing back a partially-parsed document would drop whatever the parser
    // could not represent — refuse instead of corrupting the credentials file.
    throw new Error(`credentials file is not valid YAML (${doc.errors.length} error(s)); refusing to modify it: ${doc.errors[0]?.message ?? 'unknown error'}`)
  }
  return doc
}

/** Parse one credentials entry; non-string scalars are treated as absent. */
function hasKey(doc: Document, envName: string): boolean {
  const value = doc.getIn([REFS_SECTION, envName])
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Serialized read-modify-write of the credentials document. `mutate` may
 * return `false` to skip the write when nothing changed.
 */
async function updateCredentials(mutate: (doc: Document) => boolean | void): Promise<void> {
  const target = credentialsPath()
  await mkdir(dirname(target), { recursive: true })
  await withFileLock(target, async () => {
    const doc = await readCredentials()
    if (mutate(doc) === false) return
    // Replacing the file must not widen its permissions: keep the existing
    // mode (a credentials file is usually 0600) and default new files to 0600.
    let mode = 0o600
    try {
      mode = (await stat(target)).mode & 0o777
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await writeFileAtomic(target, doc.toString({ lineWidth: 0 }), { mode })
  })
}

export class SearchBackend {
  constructor(private readonly ctx: Context) {}

  // -----------------------------------------------------------------------
  // Provider activation (the profile's cordis.patch.yml, via patch-file helpers)
  // -----------------------------------------------------------------------

  /**
   * The `searchProvider` id this plugin registers (matches provider.id).
   * Named after the plugin so other ddg-style plugins writing `ddg` into the
   * shared profile patch can never collide with it.
   */
  private static readonly PROVIDER_ID = SEARCH_PROVIDER_ID

  /** Structural face of the Cordis loader service (duck-typed). */
  private loader(): { entries(): Iterable<{ options: { id?: string; name?: string; config?: Record<string, unknown> } }>; config?: { baseUrl?: string } } | undefined {
    return this.ctx.get('loader') as
      | { entries(): Iterable<{ options: { id?: string; name?: string; config?: Record<string, unknown> } }>; config?: { baseUrl?: string } }
      | undefined
  }

  /** Resolve the profile directory from the root Include entry. */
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

  /**
   * Add or remove `searchProvider` on the profile patch's `web` entry so the
   * harness's built-in web_search routes to this plugin (on) or falls back to
   * the stock provider (off). DSH's patch watcher hot-reloads the change.
   */
  async syncSearchPatch(enabled: boolean): Promise<void> {
    const path = this.patchFilePath()
    // Other writers may edit the same file. Serialize read-modify-write and
    // refuse a malformed patch instead of "repairing" it into an empty one.
    await withFileLock(path, async () => {
      const doc = await loadPatchDocument(path)
      if (!this.applySearchProvider(doc, enabled)) return
      try {
        await writeFileAtomic(path, doc.toString())
      } catch (error) {
        throw new Error(`failed to write profile patch file: ${messageOf(error)}`)
      }
      this.ctx.logger.info('dsh-ui-tweaks: web searchProvider %s (searchEnabled=%s)', enabled ? 'activated' : 'removed', String(enabled))
    })
  }

  /**
   * Apply the search-provider override to `doc` in place.
   * @returns true when the document changed and needs writing; false when it
   *   already matches the requested state.
   */
  private applySearchProvider(doc: Document, enabled: boolean): boolean {
    const contents = doc.contents
    if (!(contents instanceof YAMLSeq)) {
      throw new Error('profile patch file top-level value is not a YAML sequence')
    }
    // IMPORTANT: `- id: web` is a TOP-LEVEL config-override patch (it patches
    // the existing web node's config), NOT an insert-section entry — nesting
    // it inside `- insert:` would be read as a duplicate loader insert.
    let webEntry: YAMLMap | undefined
    for (const patch of contents.items) {
      if (patch instanceof YAMLMap && patch.get('id', false) === 'web') {
        webEntry = patch
        break
      }
    }
    // Repair: drop `id: web` entries that earlier versions wrongly nested in
    // insert sections, together with insert sections left empty by that.
    for (const patch of contents.items) {
      if (!(patch instanceof YAMLMap)) continue
      const insert = patch.get('insert')
      if (!(insert instanceof YAMLSeq)) continue
      for (let index = insert.items.length - 1; index >= 0; index -= 1) {
        const entry = insert.items[index]
        if (entry instanceof YAMLMap && entry.get('id', false) === 'web') insert.items.splice(index, 1)
      }
      if (insert.items.length === 0) {
        const patchIndex = (contents.items as unknown[]).indexOf(patch)
        if (patchIndex >= 0) contents.items.splice(patchIndex, 1)
      }
    }
    // No-op guard: writing the patch triggers DSH's patch watcher, which
    // hot-reloads the `web` node and restarts this plugin (it injects `web`).
    // Skip the write entirely when the document already matches the target
    // state so startup reconciliation cannot cause a reload loop.
    const hasProvider = webEntry !== undefined && (() => {
      const config = webEntry?.get('config')
      return config instanceof YAMLMap && config.get('searchProvider', false) === SearchBackend.PROVIDER_ID
    })()
    if (hasProvider === enabled) return false
    if (enabled) {
      if (webEntry === undefined) {
        webEntry = doc.createNode({ id: 'web', config: { searchProvider: SearchBackend.PROVIDER_ID, fetchProvider: 'http' } }) as YAMLMap
        ;(contents as YAMLSeq<unknown>).add(webEntry)
      } else {
        const configNode = webEntry.get('config')
        let config: YAMLMap
        if (configNode instanceof YAMLMap) {
          config = configNode
        } else {
          config = doc.createNode({}) as YAMLMap
          webEntry.set('config', config)
        }
        config.set('searchProvider', SearchBackend.PROVIDER_ID)
        // Patch semantics replace the whole web config: keep fetchProvider so
        // the base bundle's web-fetch-http is not silently double-registered.
        if (!config.has('fetchProvider')) config.set('fetchProvider', 'http')
      }
    } else if (webEntry !== undefined) {
      const config = webEntry.get('config')
      if (config instanceof YAMLMap && config.get('searchProvider', false) === SearchBackend.PROVIDER_ID) {
        config.delete('searchProvider')
        // fetchProvider: http is the harness default; if that is all that is
        // left after removing searchProvider, the whole entry is noise.
        if (config.items.length === 1 && config.get('fetchProvider', false) === 'http') config.delete('fetchProvider')
        if (config.items.length === 0) {
          webEntry.delete('config')
          // "Empty" means nothing but the id marker: the entry is ours.
          const otherKeys = webEntry.items.filter(item => String((item.key as { value?: unknown } | undefined)?.value) !== 'id')
          if (otherKeys.length === 0) {
            const index = (contents.items as unknown[]).indexOf(webEntry)
            if (index >= 0) contents.items.splice(index, 1)
          }
        }
      }
    }
    return true
  }

  private async snapshot(): Promise<SearchKeysSnapshot> {
    const keys = {} as Record<EngineKey, boolean>
    for (const engine of ENGINE_KEYS) keys[engine] = false
    const doc = await readCredentials()
    for (const engine of ENGINE_KEYS) keys[engine] = hasKey(doc, KEY_ENV_NAMES[engine])
    return { credentialsPath: credentialsPath(), keys }
  }

  private async saveKey(engine: EngineKey, value: string): Promise<void> {
    const trimmed = value.trim()
    if (trimmed.length === 0) throw new TypeError('key value must not be empty')
    if (trimmed.length > 4096) throw new TypeError('key value is too long')
    // The key ends up as an HTTP header value: a line break or other control
    // character would make every request using it throw instead of search.
    if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
      throw new TypeError('key value must not contain control characters')
    }
    await updateCredentials((doc) => {
      let refs = doc.get(REFS_SECTION)
      if (refs === undefined || refs === null || typeof refs !== 'object' || typeof (refs as { set?: unknown }).set !== 'function') {
        refs = doc.createNode({})
        doc.set(REFS_SECTION, refs)
      }
      ;(refs as { set(name: string, value: string): void }).set(KEY_ENV_NAMES[engine], trimmed)
    })
    this.ctx.logger.info('dsh-ui-tweaks: %s updated in the credentials center', KEY_ENV_NAMES[engine])
  }

  private async clearKey(engine: EngineKey): Promise<void> {
    await updateCredentials((doc) => {
      if (!doc.hasIn([REFS_SECTION, KEY_ENV_NAMES[engine]])) return false
      doc.deleteIn([REFS_SECTION, KEY_ENV_NAMES[engine]])
      return true
    })
  }

  /** Return one stored key for the explicit reveal action; never included in list snapshots. */
  private async revealKey(engine: EngineKey): Promise<string> {
    const doc = await readCredentials()
    const value = doc.getIn([REFS_SECTION, KEY_ENV_NAMES[engine]])
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`${KEY_ENV_NAMES[engine]} is not configured`)
    }
    return value
  }

  /**
   * Live end-to-end test of exactly the selected engine. Runs the single
   * engine call with no fallback chain, so an invalid key or broken engine
   * reports its own failure instead of being masked by another engine
   * succeeding (the provider used to silently fall back during a test).
   */
  async testEngine(engine: SearchEngineId): Promise<void> {
    const row = this.ctx.settings.describe().find(candidate => candidate.ns === 'ui-tweaks')
    const value = row?.value as { bingMarket?: unknown } | undefined
    const credentials = (this.ctx as Context & { get?(name: string): unknown }).get?.('credentials') as
      | { resolve(envName: string): Promise<{ value?: string | undefined }> }
      | undefined
    const resolveApiKey = async (envName: string): Promise<string | undefined> => {
      if (credentials) {
        try {
          const resolved = await credentials.resolve(envName)
          if (resolved?.value) return resolved.value
        } catch {
          // Fall through to the process environment.
        }
      }
      return process.env[envName]
    }
    const result = await searchWithEngine(engine, 'DeepSeek Harness', 1, {
      bingMarket: typeof value?.bingMarket === 'string' ? value.bingMarket : undefined,
      resolveApiKey,
    })
    if (result.sources.length === 0) throw new Error(`engine "${engine}" returned no results`)
  }

  /** Handle the exact search-key route. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'GET') {
      try {
        json(res, 200, { ok: true, value: await this.snapshot() })
      } catch (error) {
        this.ctx.logger.warn('dsh-ui-tweaks search snapshot failed: %s', messageOf(error))
        requestError(res, 503, 'search-unavailable', 'Search key manager is unavailable')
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
    let request: SearchRequest
    try {
      request = parseRequest(await readJson(req))
    } catch (error) {
      requestError(res, 400, 'invalid-request', messageOf(error))
      return
    }
    try {
      if (request.action === 'reveal-key') {
        json(res, 200, { ok: true, value: { key: await this.revealKey(request.engine) } })
        return
      }
      if (request.action === 'save-key') await this.saveKey(request.engine, request.value)
      else if (request.action === 'clear-key') await this.clearKey(request.engine)
      // The toggle passes its target state explicitly: the settings write and
      // this sync run concurrently, so reading the document here could race
      // and re-apply the stale value.
      else if (request.action === 'sync-patch') await this.syncSearchPatch(request.enabled)
      else await this.testEngine(request.engine)
      json(res, 200, { ok: true, value: await this.snapshot() })
    } catch (error) {
      this.ctx.logger.warn('dsh-ui-tweaks search key mutation failed: %s', messageOf(error))
      requestFailure(res, error)
    }
  }
}

function parseRequest(value: unknown): SearchRequest {
  if (!isRecord(value) || typeof value.action !== 'string') throw new TypeError('action is required')
  if (value.action === 'sync-patch') {
    if (typeof value.enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
    return { action: 'sync-patch', enabled: value.enabled }
  }
  const engine = value.engine
  const validEngines: readonly string[] = value.action === 'test' ? ENGINE_ORDER : ENGINE_KEYS
  if (typeof engine !== 'string' || !validEngines.includes(engine)) {
    throw new TypeError(`engine must be one of: ${validEngines.join(', ')}`)
  }
  if (value.action === 'clear-key') {
    return { action: 'clear-key', engine: engine as EngineKey }
  }
  if (value.action === 'reveal-key') {
    return { action: 'reveal-key', engine: engine as EngineKey }
  }
  if (value.action === 'test') {
    return { action: 'test', engine: engine as SearchEngineId }
  }
  if (value.action === 'save-key') {
    if (typeof value.value !== 'string') throw new TypeError('value must be a string')
    return { action: 'save-key', engine: engine as EngineKey, value: value.value }
  }
  throw new TypeError(`unsupported action: ${value.action}`)
}

/**
 * Attach the search-key route whenever a webServer service is present.
 * @param ctx - plugin context owning route effects.
 * @param backend - search key handler.
 */
export function installSearchWeb(ctx: Context, backend: SearchBackend): void {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      return webCtx.webServer.register({
        kind: 'exact',
        path: SEARCH_ROUTE,
        handler: (req, res) => backend.handle(req, res),
      })
    }, 'dsh-ui-tweaks: search key routes')
  })
}
