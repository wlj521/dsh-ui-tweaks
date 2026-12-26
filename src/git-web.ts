/**
 * dsh-ui-tweaks — Git Web routes.
 *
 * Same-origin JSON endpoints backing the GitBar browser half. Every mutating
 * action is a POST guarded by the same origin/same-site checks as the Settings
 * route; the session id (or a workspace id/title on the hero screen) arrives
 * as a query/body field and the backend resolves its working directory.
 *
 * @module dsh-ui-tweaks/git-web
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
// Type-only import activates the optional webServer Context declaration.
import type {} from '@deepseek-ai/dsh-host-webserver'
import { RouteFailure, isRecord, json, messageOf, readJson, requestFailure, sameOriginPost } from './web.ts'
import { GitBackend } from './git.ts'

/** Route prefix shared with the browser half. */
export const GIT_ROUTE = '/_dsh/ui-tweaks/git'

const MAX_BODY_BYTES = 64 * 1024

function ok<T>(res: ServerResponse, value: T): void {
  json(res, 200, { ok: true, value })
}

function fail(res: ServerResponse, status: number, code: string, message: string): void {
  json(res, status, { ok: false, error: { code, message } })
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** URL-decoded session/workspace + file query params, with a sane file length cap. */
function queryParams(req: IncomingMessage): {
  session?: string | undefined
  ws?: string | undefined
  wsId?: string | undefined
  file?: string | undefined
  mode?: string | undefined
} {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const file = url.searchParams.get('file')
  return {
    session: str(url.searchParams.get('session')),
    ws: str(url.searchParams.get('ws')),
    wsId: str(url.searchParams.get('wsId')),
    file: file !== null && file.length <= 4096 ? file : undefined,
    mode: str(url.searchParams.get('mode')),
  }
}

/** Validate that a POST body carries the expected string fields. */
function requireFields<K extends string>(body: unknown, fields: readonly K[]): Record<K, string> {
  if (!isRecord(body)) throw new TypeError('request body must be an object')
  const out = {} as Record<K, string>
  for (const field of fields) {
    const value = body[field]
    if (typeof value !== 'string' || value === '') throw new TypeError(`field "${field}" must be a non-empty string`)
    out[field] = value
  }
  return out
}

/**
 * Same-origin Git endpoints. GETs are read-only; POSTs mutate the repository
 * and reject cross-site requests.
 */
export class GitWebHandler {
  constructor(private readonly backend: GitBackend) {}

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    // Abort the git work when the browser goes away (closed tab, reload,
    // navigation): without this every spawn ran to its full timeout even
    // though the response was already discarded.
    const abort = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) abort.abort()
    })

    if (req.method === 'GET') {
      const { session, ws, wsId, file, mode } = queryParams(req)

      try {
        const cwd = this.backend.resolveTargetCwd({ session, ws, wsId })
        if (cwd === undefined) {
          // A stable workspace id no registered workspace owns can never become
          // resolvable: report it as a terminal 404 instead of the startup-race
          // `unresolved` reply. Legacy title and session targets keep that reply.
          if (session === undefined && wsId !== undefined && !this.backend.hasWorkspaceId(wsId)) {
            throw new RouteFailure(`workspace "${wsId}" was not found`, 404, 'workspace-not-found')
          }
          // Distinguish "target not resolvable YET" (right after a restart the
          // host has not materialized its session/workspace store, so even a
          // valid session id has no cwd) from a genuine non-repo directory.
          // The browser half chases the former with a short backoff instead of
          // caching it as final and sitting blank for a whole poll period.
          ok(res, { isRepo: false, unresolved: true })
          return
        }
        if (path === `${GIT_ROUTE}/status`) {
          ok(res, await this.backend.snapshot(cwd, abort.signal))
          return
        }
        if (path === `${GIT_ROUTE}/branches`) {
          ok(res, await this.backend.branches(cwd, abort.signal))
          return
        }
        if (path === `${GIT_ROUTE}/tags`) {
          ok(res, await this.backend.tags(cwd, abort.signal))
          return
        }
        if (path === `${GIT_ROUTE}/diff`) {
          if (file === undefined) throw new TypeError('file query parameter is required')
          if (mode !== 'hunk' && mode !== 'full') throw new TypeError('mode must be "hunk" or "full"')
          ok(res, await this.backend.diff(cwd, file, mode, abort.signal))
          return
        }
        if (path === `${GIT_ROUTE}/graph`) {
          const raw = url.searchParams.get('limit')
          const limit = raw === null ? undefined : Number(raw)
          ok(res, await this.backend.graph(cwd, limit, abort.signal))
          return
        }
      } catch (error) {
        requestFailure(res, error)
        return
      }
      fail(res, 404, 'not-found', 'unknown git endpoint')
      return
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST')
      fail(res, 405, 'method-not-allowed', 'Use GET or POST')
      return
    }
    if (!sameOriginPost(req)) {
      fail(res, 403, 'origin-rejected', 'The request must originate from this DSH Web application')
      return
    }

    let body: unknown
    try {
      body = await readJson(req, MAX_BODY_BYTES)
    } catch (error) {
      fail(res, error instanceof RangeError ? 413 : 400, 'invalid-request', messageOf(error))
      return
    }
    const session = isRecord(body) ? str(body.session) : undefined
    const ws = isRecord(body) ? str(body.ws) : undefined
    const wsId = isRecord(body) ? str(body.wsId) : undefined

    try {
      if (path === `${GIT_ROUTE}/commit`) {
        const fields = requireFields(body, ['message'])
        const push = isRecord(body) && body.push === true
        const exclude = isRecord(body) && Array.isArray(body.exclude)
          ? body.exclude.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
          : undefined
        const tag = isRecord(body) && typeof body.tag === 'string' ? body.tag.trim() : ''
        const cwd = this.requireCwd({ session, ws, wsId })
        ok(res, await this.backend.commit(cwd, fields.message, {
          push,
          ...(exclude !== undefined && exclude.length > 0 ? { exclude } : {}),
          ...(tag !== '' ? { tag } : {}),
          signal: abort.signal,
        }))
        return
      }
      if (path === `${GIT_ROUTE}/push`) {
        const cwd = this.requireCwd({ session, ws, wsId })
        await this.backend.push(cwd, abort.signal)
        ok(res, { pushed: true })
        return
      }
      if (path === `${GIT_ROUTE}/pull`) {
        const cwd = this.requireCwd({ session, ws, wsId })
        await this.backend.pull(cwd, abort.signal)
        ok(res, { pulled: true })
        return
      }
      if (path === `${GIT_ROUTE}/checkout`) {
        const fields = requireFields(body, ['branch'])
        const cwd = this.requireCwd({ session, ws, wsId })
        await this.backend.checkout(cwd, fields.branch, abort.signal)
        ok(res, { branch: fields.branch })
        return
      }
      if (path === `${GIT_ROUTE}/create`) {
        const fields = requireFields(body, ['name'])
        const base = isRecord(body) ? str(body.base) : undefined
        const pushRemote = isRecord(body) && body.push === true
        const cwd = this.requireCwd({ session, ws, wsId })
        await this.backend.createBranch(cwd, fields.name, base, pushRemote, abort.signal)
        ok(res, { branch: fields.name, pushed: pushRemote })
        return
      }
      if (path === `${GIT_ROUTE}/branch-delete`) {
        const fields = requireFields(body, ['name'])
        const cwd = this.requireCwd({ session, ws, wsId })
        await this.backend.deleteBranch(cwd, fields.name, abort.signal)
        ok(res, { branch: fields.name })
        return
      }
      if (path === `${GIT_ROUTE}/remote-delete`) {
        const fields = requireFields(body, ['name'])
        const cwd = this.requireCwd({ session, ws, wsId })
        await this.backend.deleteRemoteBranch(cwd, fields.name, abort.signal)
        ok(res, { branch: fields.name })
        return
      }
      if (path === `${GIT_ROUTE}/branch-rename`) {
        const fields = requireFields(body, ['name', 'newName'])
        const cwd = this.requireCwd({ session, ws, wsId })
        await this.backend.renameBranch(cwd, fields.name, fields.newName, abort.signal)
        ok(res, { branch: fields.newName })
        return
      }
      if (path === `${GIT_ROUTE}/tag-create`) {
        const fields = requireFields(body, ['name'])
        const message = isRecord(body) && typeof body.message === 'string' ? body.message : undefined
        const ref = isRecord(body) && typeof body.ref === 'string' ? body.ref : undefined
        const cwd = this.requireCwd({ session, ws, wsId })
        await this.backend.createTag(cwd, fields.name, {
          ...(message !== undefined && message.trim() !== '' ? { message } : {}),
          ...(ref !== undefined && ref.trim() !== '' ? { ref } : {}),
          signal: abort.signal,
        })
        ok(res, { tag: fields.name })
        return
      }
      if (path === `${GIT_ROUTE}/tag-delete`) {
        const fields = requireFields(body, ['name'])
        const cwd = this.requireCwd({ session, ws, wsId })
        await this.backend.deleteTag(cwd, fields.name, abort.signal)
        ok(res, { tag: fields.name })
        return
      }
      if (path === `${GIT_ROUTE}/tag-push`) {
        const fields = requireFields(body, ['name'])
        const cwd = this.requireCwd({ session, ws, wsId })
        await this.backend.pushTag(cwd, fields.name, abort.signal)
        ok(res, { tag: fields.name })
        return
      }
    } catch (error) {
      requestFailure(res, error)
      return
    } finally {
      // Any POST may have moved the worktree/index: never let a poller reuse
      // a snapshot taken before the mutation.
      this.backend.invalidate()
    }
    fail(res, 404, 'not-found', 'unknown git endpoint')
  }

  private requireCwd(target: {
    session?: string | undefined
    ws?: string | undefined
    wsId?: string | undefined
  }): string {
    const cwd = this.backend.resolveTargetCwd(target)
    if (cwd === undefined) {
      if (target.session === undefined && target.wsId !== undefined && !this.backend.hasWorkspaceId(target.wsId)) {
        throw new RouteFailure(`workspace "${target.wsId}" was not found`, 404, 'workspace-not-found')
      }
      throw new RouteFailure('no working directory for this session yet', 409, 'no-cwd')
    }
    return cwd
  }
}

/**
 * Attach the Git routes whenever a webServer service is present.
 * @param ctx - plugin context owning route effects.
 * @param backend - Git backend.
 */
export function installGitWeb(ctx: Context, backend: GitBackend): void {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const handler = new GitWebHandler(backend)
      return webCtx.webServer.register({
        kind: 'prefix',
        path: GIT_ROUTE,
        handler: (req, res) => handler.handle(req, res),
      })
    }, 'dsh-ui-tweaks: Git routes')
  })
}
