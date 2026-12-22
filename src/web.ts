/**
 * dsh-ui-tweaks — optional Web routes.
 *
 * The browser Settings panel reads and writes the `ui-tweaks` namespace through
 * this same-origin route, because the Web settings RPC only exposes a fixed
 * allowlist of namespaces (hardcoded in dsh-host-apiproxy since rc.6). The route
 * proxies to the real `ctx.settings` service, so the settings document
 * (settings.yaml) stays the single source of truth and hand edits keep working.
 * @module dsh-ui-tweaks/web
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
// Type-only import activates the optional webServer Context declaration.
import type {} from '@deepseek-ai/dsh-host-webserver'
import { SettingsConflictError } from '@deepseek-ai/dsh-settings'
import { UI_TWEAKS_SETTINGS_NAMESPACE, withLegacySessionDeleteFlag } from './config.ts'

/** Exact route used by the browser Settings page. */
export const SETTINGS_ROUTE = '/_dsh/ui-tweaks/settings'

/** Public Settings snapshot; no secrets exist in this namespace. */
export interface UITweaksSnapshot {
  writable: boolean
  value: unknown
  revision: number
}

interface SetRequest {
  action: 'set'
  field: string
  value: unknown
  expectedRevision: number
}

interface UnsetRequest {
  action: 'unset'
  field: string
  expectedRevision: number
}

type UITweaksRequest = SetRequest | UnsetRequest

type JsonResponse<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } }

/**
 * Accept state-changing requests only from the DSH Web application.
 *
 * Deliberately the same policy as DSH's own `/api` browser-trust fence
 * (`isTrustedApiRequest` in `@deepseek-ai/dsh-client-connection`):
 *
 * - an explicit `Sec-Fetch-Site: cross-site` marker is refused;
 * - an attached `Origin` must be `http(s)` and match the request `Host`;
 * - an **absent** `Origin` is accepted — the Host fence already bound the
 *   request, and non-browser clients can forge any header anyway.
 *
 * The absent-Origin case is what the Desktop shell produces: it serves the
 * renderer from `dsh-app://app` and forwards non-static requests to the Host
 * with `origin`, `cookie`, `sec-fetch-site` and `host` stripped
 * (`apps/desktop/src/web-document.ts`), so neither browser marker survives.
 * Requiring `sec-fetch-site` there rejected every plugin POST inside the
 * Desktop application with `origin-rejected`.
 */
export function sameOriginPost(req: IncomingMessage): boolean {
  const fetchSite = req.headers['sec-fetch-site']
  if (fetchSite === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  const host = req.headers.host
  if (host === undefined) return false
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host
  } catch {
    return false
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function json<T>(res: ServerResponse, status: number, body: JsonResponse<T>): void {
  const bytes = Buffer.from(JSON.stringify(body))
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(bytes.length))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.writeHead(status)
  res.end(bytes)
}

export function requestError(res: ServerResponse, status: number, code: string, message: string): void {
  json(res, status, { ok: false, error: { code, message } })
}

/**
 * A route failure with the HTTP status and the stable code the browser sees.
 * Thrown where the category is known (bad input vs. state conflict vs.
 * unavailable), instead of letting every catch block answer 400.
 */
export class RouteFailure extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message)
    this.name = 'RouteFailure'
  }
}

/** Status + stable code + browser-facing message for a thrown route error. */
export function describeFailure(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof RouteFailure) {
    return { status: error.status, code: error.code, message: error.message }
  }
  const errno = (error as NodeJS.ErrnoException | null)?.code
  if (errno === 'ENOENT') {
    return { status: 503, code: 'tool-unavailable', message: 'the git executable is not available on this machine' }
  }
  if (errno === 'ABORT_ERR' || (error instanceof Error && error.name === 'AbortError')) {
    return { status: 504, code: 'aborted', message: 'the operation was aborted or timed out' }
  }
  if (error instanceof RangeError) {
    return { status: 413, code: 'payload-too-large', message: messageOf(error) }
  }
  if (error instanceof TypeError) {
    return { status: 400, code: 'invalid-request', message: messageOf(error) }
  }
  // A refused operation (git declined it, a stale revision, a hand-broken
  // patch file). Keep the message: git's own stderr is the most useful thing
  // to show, and it is a conflict rather than a malformed request.
  return { status: 409, code: 'request-refused', message: messageOf(error) }
}

/** Respond with the mapped failure (status + stable code + message). */
export function requestFailure(res: ServerResponse, error: unknown): void {
  const { status, code, message } = describeFailure(error)
  requestError(res, status, code, message)
}

export async function readJson(req: IncomingMessage, maxBytes = 16 * 1024): Promise<unknown> {
  const contentType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') throw new TypeError('Content-Type must be application/json')
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += part.length
    if (bytes > maxBytes) throw new RangeError(`request body exceeds ${maxBytes} bytes`)
    chunks.push(part)
  }
  if (chunks.length === 0) throw new TypeError('request body is empty')
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

function parseRequest(value: unknown): UITweaksRequest {
  if (!isRecord(value) || typeof value.action !== 'string') throw new TypeError('action is required')
  if (typeof value.expectedRevision !== 'number' || !Number.isSafeInteger(value.expectedRevision) || (value.expectedRevision as number) < 0) {
    throw new TypeError('expectedRevision must be a non-negative integer')
  }
  const field = value.field
  if (typeof field !== 'string' || field.length === 0) throw new TypeError('field must be a non-empty string')
  if (value.action === 'unset') {
    return { action: 'unset', field, expectedRevision: value.expectedRevision as number }
  }
  if (value.action === 'set') {
    return { action: 'set', field, value: value.value, expectedRevision: value.expectedRevision as number }
  }
  throw new TypeError(`unsupported action: ${value.action}`)
}

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Same-origin Settings read/write handler. */
export class UITweaksWebBackend {
  constructor(private readonly ctx: Context) {}

  private descriptor() {
    const row = this.ctx.settings.describe().find(candidate => candidate.ns === UI_TWEAKS_SETTINGS_NAMESPACE)
    if (row === undefined) throw new Error('ui-tweaks settings namespace is not registered')
    return row
  }

  private snapshot(): UITweaksSnapshot {
    const descriptor = this.descriptor()
    return {
      writable: this.ctx.settings.writable,
      // Fold the retired archiveManagerEnabled key into sessionDeleteEnabled
      // when the new field was never explicitly set, so existing profiles keep
      // their chosen switch state after the rename.
      value: withLegacySessionDeleteFlag(descriptor.value, descriptor.user),
      revision: descriptor.revision,
    }
  }

  /** Handle the exact Settings route. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'GET') {
      try {
        json(res, 200, { ok: true, value: this.snapshot() })
      } catch (error) {
        this.ctx.logger.warn('dsh-ui-tweaks Settings snapshot failed: %s', messageOf(error))
        requestError(res, 503, 'settings-unavailable', 'UI Tweaks settings are unavailable')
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
    let parsed: UITweaksRequest
    try {
      parsed = parseRequest(await readJson(req))
    } catch (error) {
      requestError(res, error instanceof RangeError ? 413 : 400, 'invalid-request', messageOf(error))
      return
    }
    try {
      if (parsed.action === 'set' && parsed.field === 'sessionDeleteEnabled') {
        // Write the new field and retire the deprecated archiveManagerEnabled
        // alias in the same mutation, so the profile keeps a single switch key.
        await this.ctx.settings.mutate(UI_TWEAKS_SETTINGS_NAMESPACE, [
          { op: 'set', path: ['sessionDeleteEnabled'], value: parsed.value },
          { op: 'unset', path: ['archiveManagerEnabled'] },
        ], parsed.expectedRevision)
      } else if (parsed.action === 'set') {
        await this.ctx.settings.update(UI_TWEAKS_SETTINGS_NAMESPACE, { [parsed.field]: parsed.value }, parsed.expectedRevision)
      } else {
        await this.ctx.settings.mutate(UI_TWEAKS_SETTINGS_NAMESPACE, [{ op: 'unset', path: [parsed.field] }], parsed.expectedRevision)
      }
      json(res, 200, { ok: true, value: this.snapshot() })
    } catch (error) {
      const conflict = error instanceof SettingsConflictError
      if (conflict) requestError(res, 409, 'settings-conflict', messageOf(error))
      else {
        // This client reads 409 as "another writer moved the revision, re-read
        // and replay", so a validation refusal must never borrow that status.
        const failure = describeFailure(error)
        requestError(
          res,
          failure.status === 409 ? 400 : failure.status,
          failure.code === 'request-refused' ? 'settings-rejected' : failure.code,
          failure.message,
        )
      }
    }
  }
}

/**
 * Attach the Settings route whenever a webServer service is present.
 * @param ctx - plugin context owning route effects.
 * @param backend - Settings handler.
 */
export function installUITweaksWeb(ctx: Context, backend: UITweaksWebBackend): void {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      return webCtx.webServer.register({
        kind: 'exact',
        path: SETTINGS_ROUTE,
        handler: (req, res) => backend.handle(req, res),
      })
    }, 'dsh-ui-tweaks: Web routes')
  })
}
