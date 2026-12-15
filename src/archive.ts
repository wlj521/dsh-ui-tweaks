/**
 * dsh-ui-tweaks — archive manager (host half).
 *
 * The browser Archive manager (the "归档" settings section, shown when the
 * archiveManagerEnabled setting is on) lists archived sessions and offers
 * two per-session actions plus batch actions through this same-origin route:
 *
 * - **restore** / **restore-all**: move a session out of the archive set. The
 *   session log and its workspace accounting slot are kept untouched, so the
 *   conversation reappears in the normal sidebar list.
 * - **delete** / **delete-all**: PERMANENTLY delete a session — its durable
 *   JSONL log is removed from disk, it is detached from every workspace's
 *   accounting, removed from the archive set, dropped from the workspace
 *   registry's in-memory header index, and best-effort-cleaned from the
 *   session projection cache. Only a genuinely RUNNING agent is refused;
 *   opened-but-idle sessions are also removed from the in-memory SessionStore
 *   so they vanish from the live list immediately (the host relays
 *   `session/disposed` as `host/session-removed`).
 *
 * DSH has no public API for either operation. The archive set lives in the
 * `workspace` storage domain's global singleton (the same record
 * `WorkspaceRegistry` keeps in memory), so this backend writes the filtered
 * set through the live domain handle (`ctx.storageDomain.get('workspace')`)
 * and keeps the registry's in-memory cache coherent in the same write, so the
 * registry's next mutation cannot resurrect a restored id. Session-log
 * deletion uses the persistence backend's own locator (`findLog`) so only the
 * exact encoded session directory is removed; workspace accounting removal
 * uses the registry's public `WorkspaceEntity.detachSession`.
 * @module dsh-ui-tweaks/archive
 */

import { rm } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
// Type-only imports activate the webServer / storageDomain Context declarations.
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { workspaceDomainState } from '@deepseek-ai/dsh-workspace'
import { RouteFailure, isRecord, json, messageOf, readJson, requestError, requestFailure, sameOriginPost } from './web.ts'

/** Resolve `promise`, or reject once `ms` elapse, so a route can never hang. */
async function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`))
        }, ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Exact route used by the browser Archive panel. */
export const ARCHIVE_ROUTE = '/_dsh/ui-tweaks/archive'

/** Public Archive snapshot. Only session ids cross this boundary — the browser
 * enriches them with titles / paths from its own session list feed. */
export interface ArchiveSnapshot {
  archivedSessionIds: string[]
}

/** Outcome of a batch delete: what was removed, and why the rest stayed. */
export interface ArchiveBatchReport {
  deleted: number
  skipped: number
  failed: Array<{ id: string; reason: string }>
}

interface SessionRequest {
  action: 'restore' | 'delete'
  sessionId: string
}

interface BatchRequest {
  action: 'restore-all' | 'delete-all'
}

type ArchiveRequest = SessionRequest | BatchRequest

/** Structural face of the workspace registry this backend needs. The registry
 * caches the domain global in `state` (a private field — the cast is
 * deliberate, see {@link ArchiveBackend.writeArchiveSet}); the entities expose
 * the public {@link WorkspaceEntity} API. */
interface WorkspaceRegistryLike {
  readonly archivedSessionIds: readonly string[]
  readonly list: () => ReadonlyArray<{
    readonly sessionIds: readonly string[]
    detachSession(sessionId: string): Promise<void>
  }>
  state: unknown
  /** Private in-memory header index; cleaned so deleted sessions vanish without a restart. */
  headers?: Map<string, unknown>
  sessionPaths?: Map<string, unknown>
}

/** Structural face of the storage-domain facility's live domain handles. */
interface StorageDomainLike {
  get(name: string):
    | {
      global: { get(): unknown; set(value: unknown): Promise<void> }
      table?(name: string): { delete?(key: string): Promise<void> }
    }
    | undefined
}

/** Structural face of the session-persistence backend's log locator. The
 * locator's return shape changed across DSH releases: v0.1.2-alpha.5 resolved
 * to the selected log file's path string; the generation-aware layout from
 * v0.1.3-alpha.1 resolves to a record naming the authoritative generation
 * file (`sourcePath`, `sourceVersion`, `currentPath`). Both spell out the
 * session directory as their parent, so deletion normalizes to one path. */
interface ResolvedLogGeneration {
  readonly sourcePath: string
}

interface PersistenceLike {
  findLog?(id: string, signal?: AbortSignal): Promise<string | ResolvedLogGeneration | undefined>
  /** Public locator in newer DSH builds: `stat(id).location.path` names the artifact. */
  stat?(id: string, options?: { signal?: AbortSignal }): Promise<{ location?: { path?: string } } | undefined>
}

/** A live session was targeted by a permanent delete. */
export class SessionLiveError extends Error {
  readonly code = 'session-live'
  constructor() {
    super('cannot permanently delete a live session: close it first')
    this.name = 'SessionLiveError'
  }
}

function parseRequest(value: unknown): ArchiveRequest {
  if (!isRecord(value)) throw new TypeError('request body must be an object')
  if (value.action === 'restore' || value.action === 'delete') {
    const sessionId = value.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
    return { action: value.action, sessionId }
  }
  if (value.action === 'restore-all' || value.action === 'delete-all') return { action: value.action }
  throw new TypeError('action must be "restore", "delete", "restore-all" or "delete-all"')
}

/** Same-origin Archive read/write handler. */
export class ArchiveBackend {
  constructor(private readonly ctx: Context) {}

  private registry(): WorkspaceRegistryLike | undefined {
    return this.ctx.get('workspaceRegistry') as unknown as WorkspaceRegistryLike | undefined
  }

  private storageDomain(): StorageDomainLike | undefined {
    return this.ctx.get('storageDomain') as unknown as StorageDomainLike | undefined
  }

  private snapshot(): ArchiveSnapshot {
    const archivedSessionIds = [...(this.registry()?.archivedSessionIds ?? [])]
    return { archivedSessionIds }
  }

  /** Remove one (or all) ids from the durable archive set, syncing the
   * registry's in-memory cache in the same write. */
  private async writeArchiveSet(
    registry: WorkspaceRegistryLike,
    keep: (id: string) => boolean,
  ): Promise<void> {
    const global = this.storageDomain()?.get('workspace')?.global
    if (global === undefined) throw new RouteFailure('workspace storage domain is unavailable', 503, 'storage-unavailable')
    const state = workspaceDomainState.parse(global.get())
    const next = {
      ...state,
      archivedSessionIds: state.archivedSessionIds.filter(keep),
    }
    if (next.archivedSessionIds.length === state.archivedSessionIds.length) return
    await global.set(next)
    // Keep the registry's in-memory cache coherent so its next write (e.g.
    // another archive, a workspace create) does not resurrect the ids.
    registry.state = next
  }

  /** Restore one session: remove it from the durable archive set. */
  private async restore(sessionId: string): Promise<void> {
    const registry = this.registry()
    if (registry === undefined) throw new RouteFailure('workspace registry is unavailable', 503, 'registry-unavailable')
    if (!registry.archivedSessionIds.includes(sessionId)) return
    await this.writeArchiveSet(registry, id => id !== sessionId)
  }

  /** Restore every archived session at once. */
  private async restoreAll(): Promise<void> {
    const registry = this.registry()
    if (registry === undefined) throw new RouteFailure('workspace registry is unavailable', 503, 'registry-unavailable')
    if (registry.archivedSessionIds.length === 0) return
    await this.writeArchiveSet(registry, () => false)
  }

  /** Permanently delete one session: log, accounting, archive set, and caches. */
  private async deleteSession(sessionId: string): Promise<void> {
    // Refuse only a genuinely RUNNING agent. Sessions that were merely opened
    // (and archived) stay attached to the in-memory SessionStore while idle —
    // refusing every attached session would make most archived sessions
    // undeletable.
    const agents = this.ctx.get('agents') as unknown as {
      get(id: string): { status: 'idle' | 'running'; cancel(cause: unknown): void; whenIdle(): Promise<void> } | undefined
    } | undefined
    const agent = agents?.get(sessionId)
    if (agent !== undefined && agent.status === 'running') throw new SessionLiveError()
    if (agent !== undefined) {
      // Clear any queued work and let the (idle) agent settle before the log
      // is removed. The wait is bounded: the agent lifecycle can be kept alive
      // by background wake-ups, and this runs inside an HTTP request.
      agent.cancel({ kind: 'user' })
      await withDeadline(agent.whenIdle(), 15_000, 'waiting for the session to stop')
    }

    // Resolve (and validate) the durable log BEFORE mutating any state. A
    // delete that cannot name the file it removed must not report success —
    // that is how "permanently deleted" used to leave the JSONL on disk.
    const logPath = await this.locateLog(sessionId)
    const logDir = logPath === undefined ? undefined : this.validatedSessionDir(sessionId, logPath)

    // 1. Drop the (idle) session from the in-memory SessionStore FIRST, so the
    //    store can no longer append to (or flush into) the log we are about to
    //    delete — DSH 0.3.0 routes every write through `SessionData`, and a
    //    detach after the unlink could recreate the file. The entry detach
    //    fires `session/disposed`, which the host relays as
    //    `host/session-removed` and the browser forgets the session. The
    //    agent's own lifecycle stays registered until process end — it is
    //    idle, unreachable, and cleared by the next restart.
    const sessions = this.ctx.get('sessions') as unknown as { store?: Map<string, { detach?(): void }> } | undefined
    sessions?.store?.get(sessionId)?.detach?.()

    // 2. Remove the durable session log (its parent directory) from disk.
    //    `logDir` is the validated per-session directory — never a shared root.
    if (logDir !== undefined) await rm(logDir, { recursive: true, force: false })

    // 3. Detach from every workspace's accounting (public entity API), then
    //    remove from the archive set, then forget it in the registry's
    //    in-memory header index so membership checks drop it without restart.
    const registry = this.registry()
    if (registry !== undefined) {
      for (const workspace of registry.list()) {
        if (workspace.sessionIds.includes(sessionId)) await workspace.detachSession(sessionId)
      }
      await this.writeArchiveSet(registry, id => id !== sessionId)
      registry.headers?.delete(sessionId)
      registry.sessionPaths?.delete(sessionId)
    }

    // 4. Best-effort: drop the session's projection-cache checkpoint.
    const table = this.storageDomain()?.get('session_projcache')?.table?.('sessions')
    if (table?.delete !== undefined) await table.delete(sessionId)
  }

  /**
   * Resolve the durable artifact of one session, or `undefined` when the
   * backend reports no materialized file (nothing on disk to remove).
   * Throws when this DSH build exposes no locator at all: deleting the index
   * entries while silently keeping the log would be a false "permanent delete".
   */
  private async locateLog(sessionId: string): Promise<string | undefined> {
    const persistence = this.ctx.get('sessionPersistence') as unknown as PersistenceLike | undefined
    if (persistence === undefined) {
      throw new Error('session persistence is unavailable — refusing to delete the session index without its log')
    }
    if (persistence.findLog !== undefined) {
      const found = await persistence.findLog(sessionId)
      // Older backends resolve a path string; generation-aware ones resolve a
      // record whose `sourcePath` names the authoritative generation file.
      const path = typeof found === 'string' ? found : found?.sourcePath
      return path !== undefined && path !== '' ? path : undefined
    }
    if (persistence.stat !== undefined) {
      const snapshot = await persistence.stat(sessionId)
      const path = snapshot?.location?.path
      return typeof path === 'string' && path !== '' ? path : undefined
    }
    throw new Error('this DSH build exposes no session log locator — refusing to delete; the log would remain on disk')
  }

  /**
   * Only the per-session directory (`…/sessions/<workspace>/<sessionId>/`) may
   * be removed recursively. Anything else — a shared root, a parent folder, a
   * path whose basename is not the session id — is refused.
   */
  private validatedSessionDir(sessionId: string, logPath: string): string {
    const file = resolve(logPath)
    const dir = dirname(file)
    if (basename(dir) !== sessionId) {
      throw new Error(`refusing to delete: log path does not belong to session ${sessionId}`)
    }
    if (dirname(dir) === dir) {
      throw new Error('refusing to delete: resolved session directory is a filesystem root')
    }
    return dir
  }

  /** Permanently delete every archived session (live ones are skipped). */
  private async deleteAll(): Promise<ArchiveBatchReport> {
    const registry = this.registry()
    if (registry === undefined) throw new RouteFailure('workspace registry is unavailable', 503, 'registry-unavailable')
    const archived = [...registry.archivedSessionIds]
    let deleted = 0
    const failed: Array<{ id: string; reason: string }> = []
    for (const id of archived) {
      try {
        await this.deleteSession(id)
        deleted += 1
      } catch (error) {
        // Keep the reason: "3 skipped" alone left the user with no idea which
        // sessions survived or why.
        failed.push({ id, reason: messageOf(error) })
        this.ctx.logger.warn('dsh-ui-tweaks archive delete skipped %s: %s', id, messageOf(error))
      }
    }
    return { deleted, skipped: failed.length, failed }
  }

  /** Handle the exact Archive route. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'GET') {
      try {
        json(res, 200, { ok: true, value: this.snapshot() })
      } catch (error) {
        this.ctx.logger.warn('dsh-ui-tweaks Archive snapshot failed: %s', messageOf(error))
        requestError(res, 503, 'archive-unavailable', 'UI Tweaks archive is unavailable')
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
    let request: ArchiveRequest
    try {
      request = parseRequest(await readJson(req))
    } catch (error) {
      requestError(res, 400, 'invalid-request', messageOf(error))
      return
    }
    try {
      if (request.action === 'restore') await this.restore(request.sessionId)
      else if (request.action === 'restore-all') await this.restoreAll()
      else if (request.action === 'delete') await this.deleteSession(request.sessionId)
      else {
        const batch = await this.deleteAll()
        json(res, 200, { ok: true, value: { ...this.snapshot(), batch } })
        return
      }
      json(res, 200, { ok: true, value: this.snapshot() })
    } catch (error) {
      const live = error instanceof SessionLiveError
      this.ctx.logger.warn('dsh-ui-tweaks Archive mutation failed: %s', messageOf(error))
      if (live) requestError(res, 409, 'session-live', messageOf(error))
      else requestFailure(res, error)
    }
  }
}

/**
 * Attach the Archive route whenever a webServer service is present.
 * @param ctx - plugin context owning route effects.
 * @param backend - Archive handler.
 */
export function installArchiveWeb(ctx: Context, backend: ArchiveBackend): void {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      return webCtx.webServer.register({
        kind: 'exact',
        path: ARCHIVE_ROUTE,
        handler: (req, res) => backend.handle(req, res),
      })
    }, 'dsh-ui-tweaks: Archive routes')
  })
}
