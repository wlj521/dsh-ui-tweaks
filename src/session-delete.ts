/**
 * dsh-ui-tweaks — permanent session deletion (host half).
 *
 * DSH ships its own archive / unarchive UI, so this plugin no longer lists,
 * restores or batch-deletes archived sessions. What remains is the **删除会话**
 * row in a sidebar session's "…" menu: a PERMANENT delete that removes the
 * session's durable log, workspace accounting, archive-set entry and caches
 * through this same-origin route.
 *
 * DSH has no public session-delete API. A delete therefore:
 * - refuses a genuinely RUNNING agent (an opened-but-idle one is cancelled and
 *   awaited first, so most sessions stay deletable);
 * - detaches the session from the in-memory SessionStore FIRST, so its flush
 *   cannot recreate the log that is about to be removed;
 * - locates and validates the exact per-session log directory through the
 *   persistence backend's own locator (`findLog` / `stat`), then atomically
 *   quarantines it under a hidden sibling name in the same parent directory;
 * - removes the id from the durable archive set (syncing the registry's
 *   in-memory cache), calls the public `WorkspaceEntity.detachSession` for
 *   every workspace whose durable account names it, and finally forgets it in
 *   the registry's header/path index;
 * - if any metadata step fails, renames the quarantined log back and
 *   best-effort restores the archive set, workspace membership/order and
 *   header indexes (the earlier in-memory detach is not reversed; a reload or
 *   restart recovers the session from the restored durable state);
 * - only after metadata is consistent best-effort-clears the projection cache
 *   and removes the quarantine directory (a failure leaves a reported orphan
 *   or cache row instead of aborting the completed delete).
 * @module dsh-ui-tweaks/session-delete
 */

import { rename, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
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

/** Exact route used by the browser "删除会话" menu row. */
export const SESSION_DELETE_ROUTE = '/_dsh/ui-tweaks/session-delete'

interface SessionDeleteRequest {
  sessionId: string
}

/** Public entity face used for membership checks and best-effort rollback. */
interface WorkspaceLike {
  readonly id?: string
  /** Indexed membership: filtered by the registry's live header index. */
  readonly sessionIds: readonly string[]
  /** Durable membership check, including ids currently missing a header. */
  accounts?(sessionId: string): boolean
  attachSession?(sessionId: string): Promise<void>
  insertSessionBefore?(sessionId: string, beforeSessionId?: string): Promise<void>
  detachSession(sessionId: string): Promise<void>
}

/** Structural face of the workspace registry this backend needs. The registry
 * caches the domain global in `state` (a private field — the cast is
 * deliberate, see {@link SessionDeleteBackend.removeFromArchiveSet}); the
 * entities expose the public {@link WorkspaceEntity} API. */
interface WorkspaceRegistryLike {
  readonly archivedSessionIds: readonly string[]
  readonly list: () => ReadonlyArray<WorkspaceLike>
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

function parseRequest(value: unknown): SessionDeleteRequest {
  if (!isRecord(value)) throw new TypeError('request body must be an object')
  const sessionId = value.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string')
  return { sessionId }
}

/** Same-origin permanent session-delete handler. */
export class SessionDeleteBackend {
  constructor(private readonly ctx: Context) {}

  private registry(): WorkspaceRegistryLike | undefined {
    return this.ctx.get('workspaceRegistry') as unknown as WorkspaceRegistryLike | undefined
  }

  private storageDomain(): StorageDomainLike | undefined {
    return this.ctx.get('storageDomain') as unknown as StorageDomainLike | undefined
  }

  /**
   * Remove one id from the durable archive set, syncing the registry's
   * in-memory cache in the same write so its next mutation cannot resurrect it.
   * Returns an undo handle when a write happened, so a later metadata failure
   * can put both the durable value and the cached registry state back.
   */
  private async removeFromArchiveSet(sessionId: string): Promise<(() => Promise<void>) | undefined> {
    const registry = this.registry()
    if (registry === undefined || !registry.archivedSessionIds.includes(sessionId)) return undefined
    const global = this.storageDomain()?.get('workspace')?.global
    if (global === undefined) throw new RouteFailure('workspace storage domain is unavailable', 503, 'storage-unavailable')
    const state = workspaceDomainState.parse(global.get())
    // The schema stores branded SessionIds; the route receives a plain string.
    const archivedId = sessionId as (typeof state.archivedSessionIds)[number]
    const previousIndex = state.archivedSessionIds.indexOf(archivedId)
    const next = {
      ...state,
      archivedSessionIds: state.archivedSessionIds.filter(id => id !== archivedId),
    }
    if (next.archivedSessionIds.length === state.archivedSessionIds.length) return undefined
    await global.set(next)
    registry.state = next
    return async () => {
      // Merge into the current state rather than overwriting a whole snapshot:
      // unrelated archive changes committed while this delete was in flight
      // must survive its rollback. Only this session id is put back.
      const latestGlobal = this.storageDomain()?.get('workspace')?.global
      if (latestGlobal === undefined) {
        throw new RouteFailure('workspace storage domain is unavailable', 503, 'storage-unavailable')
      }
      const current = workspaceDomainState.parse(latestGlobal.get())
      if (current.archivedSessionIds.includes(archivedId)) {
        registry.state = current
        return
      }
      const archivedSessionIds = [...current.archivedSessionIds]
      archivedSessionIds.splice(Math.min(previousIndex, archivedSessionIds.length), 0, archivedId)
      const restored = { ...current, archivedSessionIds }
      await latestGlobal.set(restored)
      registry.state = restored
    }
  }

  /** Permanently delete one session: log, accounting, archive set, and caches. */
  private async deleteSession(sessionId: string): Promise<void> {
    // Refuse only a genuinely RUNNING agent. Sessions that were merely opened
    // stay attached to the in-memory SessionStore while idle — refusing every
    // attached session would make most sessions undeletable.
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
    //    This in-memory detach is not reversed if a later step fails; rollback
    //    restores the durable log and metadata, so a reload/restart recovers it.
    const sessions = this.ctx.get('sessions') as unknown as { store?: Map<string, { detach?(): void }> } | undefined
    sessions?.store?.get(sessionId)?.detach?.()

    // 2. Quarantine the durable session directory with an atomic rename inside
    //    the same parent. Until this succeeds nothing on disk has changed; if
    //    a metadata step below fails the rename is rolled back, so the log is
    //    never deleted while accounting still points at it.
    const quarantine = logDir === undefined
      ? undefined
      : join(dirname(logDir), `.${basename(logDir)}.deleting-${process.pid}-${Date.now().toString(36)}`)
    if (logDir !== undefined && quarantine !== undefined) await rename(logDir, quarantine)

    const registry = this.registry()
    const headers = registry?.headers
    const sessionPaths = registry?.sessionPaths
    // Snapshot the private header index so a later failure can restore the
    // host's live membership view along with the durable log.
    const hadHeader = headers?.has(sessionId) === true
    const previousHeader = headers?.get(sessionId)
    const hadSessionPath = sessionPaths?.has(sessionId) === true
    const previousSessionPath = sessionPaths?.get(sessionId)

    const attempted: Array<{
      readonly workspace: WorkspaceLike
      readonly originalIndex: number
      readonly nextId: string | undefined
    }> = []
    let undoArchive: (() => Promise<void>) | undefined

    const warnRollback = (message: string, error: unknown): void => {
      this.ctx.logger.warn(`dsh-ui-tweaks session delete rollback: ${message}: %s`, messageOf(error))
    }

    /**
     * Best-effort undo of committed metadata, in reverse order of mutation:
     * header indexes, archive set, then workspace membership and order. Every
     * step is isolated so one failed undo does not skip the remaining steps or
     * replace the original delete error.
     */
    const rollbackMetadata = async (): Promise<void> => {
      try {
        if (headers !== undefined) {
          if (hadHeader) headers.set(sessionId, previousHeader)
          else headers.delete(sessionId)
        }
        if (sessionPaths !== undefined) {
          if (hadSessionPath) sessionPaths.set(sessionId, previousSessionPath)
          else sessionPaths.delete(sessionId)
        }
      } catch (error) {
        warnRollback('could not restore the session index', error)
      }
      if (undoArchive !== undefined) {
        try {
          await undoArchive()
        } catch (error) {
          warnRollback('could not restore the archive set', error)
        }
      }
      // attachSession prepends new entries; restore the previous position when
      // it was visible and the entity offers the ordering API.
      for (const item of [...attempted].reverse()) {
        const workspace = item.workspace
        if (typeof workspace.attachSession !== 'function') {
          this.ctx.logger.warn(
            'dsh-ui-tweaks session delete rollback: workspace %s has no attachSession; session %s must be reattached manually',
            workspace.id ?? '?',
            sessionId,
          )
          continue
        }
        try {
          await workspace.attachSession(sessionId)
        } catch (error) {
          warnRollback(`could not reattach the session to workspace ${workspace.id ?? '?'}`, error)
          continue
        }
        if (item.originalIndex > 0 && typeof workspace.insertSessionBefore === 'function') {
          try {
            await workspace.insertSessionBefore(sessionId, item.nextId)
          } catch (error) {
            warnRollback(`could not restore the session position in workspace ${workspace.id ?? '?'}`, error)
          }
        }
      }
    }

    try {
      if (registry !== undefined) {
        // Remove from the archive set first so a failure here leaves workspace
        // membership untouched; its write is still undone if a later step fails.
        undoArchive = await this.removeFromArchiveSet(sessionId)

        // 3. Detach from every workspace whose durable account names the
        //    session. `sessionIds` is filtered by the live header index, so
        //    prefer `accounts()` when the entity exposes it.
        const workspaces: ReadonlyArray<WorkspaceLike> = registry.list()
        for (const workspace of workspaces) {
          const accounted = typeof workspace.accounts === 'function'
            ? workspace.accounts(sessionId)
            : workspace.sessionIds.includes(sessionId)
          if (!accounted) continue
          const sessionIds = workspace.sessionIds
          const originalIndex = sessionIds.indexOf(sessionId)
          attempted.push({
            workspace,
            originalIndex,
            nextId: originalIndex >= 0 ? sessionIds[originalIndex + 1] : undefined,
          })
          await workspace.detachSession(sessionId)
        }

        // 4. Forget the session in the registry's in-memory header/path index
        //    as the last metadata step (these Map deletes are synchronous, so
        //    no further fallible metadata operation follows them).
        if (headers !== undefined) headers.delete(sessionId)
        if (sessionPaths !== undefined) sessionPaths.delete(sessionId)
      }
    } catch (error) {
      // Put the durable log back first; reattaching may need its header.
      if (logDir !== undefined && quarantine !== undefined) {
        await rename(quarantine, logDir).catch((rollbackError: unknown) => {
          this.ctx.logger.warn(
            'dsh-ui-tweaks session delete rollback failed: the log remains quarantined at %s (%s)',
            quarantine,
            messageOf(rollbackError),
          )
        })
      }
      await rollbackMetadata()
      throw error
    }

    // 5. Metadata is committed. Clearing the projection-cache checkpoint is
    //    best-effort: a cache failure must neither abort the delete nor try to
    //    undo accounting that is already gone.
    try {
      const table = this.storageDomain()?.get('session_projcache')?.table?.('sessions')
      if (table?.delete !== undefined) await table.delete(sessionId)
    } catch (error) {
      this.ctx.logger.warn(
        'dsh-ui-tweaks session delete could not clear the projection cache: %s',
        messageOf(error),
      )
    }

    // 6. Drop the quarantined directory. A failure here leaves only an orphaned
    //    copy (no session is attached or listed), which is reported with its
    //    path instead of failing the whole delete. A missing directory already
    //    means the requested end state holds.
    if (quarantine !== undefined) {
      try {
        await rm(quarantine, { recursive: true, force: false })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.ctx.logger.warn(
            'dsh-ui-tweaks session delete left an orphaned log directory at %s: %s',
            quarantine,
            messageOf(error),
          )
        }
      }
    }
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

  /** Handle the exact session-delete route (POST only). */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      requestError(res, 405, 'method-not-allowed', 'Use POST')
      return
    }
    if (!sameOriginPost(req)) {
      requestError(res, 403, 'origin-rejected', 'The request must originate from this DSH Web application')
      return
    }
    let request: SessionDeleteRequest
    try {
      request = parseRequest(await readJson(req))
    } catch (error) {
      requestError(res, 400, 'invalid-request', messageOf(error))
      return
    }
    try {
      await this.deleteSession(request.sessionId)
      json(res, 200, { ok: true, value: { deleted: true } })
    } catch (error) {
      const live = error instanceof SessionLiveError
      this.ctx.logger.warn('dsh-ui-tweaks session delete failed: %s', messageOf(error))
      if (live) requestError(res, 409, 'session-live', messageOf(error))
      else requestFailure(res, error)
    }
  }
}

/**
 * Attach the session-delete route whenever a webServer service is present.
 * @param ctx - plugin context owning route effects.
 * @param backend - session-delete handler.
 */
export function installSessionDeleteWeb(ctx: Context, backend: SessionDeleteBackend): void {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      return webCtx.webServer.register({
        kind: 'exact',
        path: SESSION_DELETE_ROUTE,
        handler: (req, res) => backend.handle(req, res),
      })
    }, 'dsh-ui-tweaks: session delete route')
  })
}
