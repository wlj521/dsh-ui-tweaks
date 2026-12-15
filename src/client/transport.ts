/**
 * One same-origin JSON transport for every plugin route.
 *
 * Each of the four panels had grown its own copy: five identical
 * `ApiSuccess`/`ApiFailure` shapes, four `fetch` wrappers and two error
 * classes. The retry behavior had drifted apart as a result —
 *
 * - Settings and MCP rode out the plugin-restart window (502/503) that a
 *   profile-patch write causes, while Search and Archive surfaced the raw
 *   gateway body;
 * - only Settings kept the HTTP status on the thrown error, which its 409
 *   conflict recovery depends on (`error.status === 409`);
 * - `archive.tsx` bolted the server error code onto a plain `Error` as an
 *   extra property, so nothing else could read it.
 *
 * `requestJson` gives every route the same guarantees: a `RouteError` carrying
 * `status` and `code`, a non-JSON body turned into a readable error instead of
 * a JSON parse exception, and an explicit opt-in to the restart-window retry
 * (never for git mutations, which are not replayable).
 * @module dsh-ui-tweaks/client/transport
 */

/** Successful route envelope (`{ ok: true, value }`). */
export interface ApiSuccess<T> { ok: true; value: T }

/** Failed route envelope (`{ ok: false, error: { code, message } }`). */
export interface ApiFailure { ok: false; error: { code: string; message: string } }

/** Route failure carrying the HTTP status and the server's stable error code. */
export class RouteError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(message)
    this.name = 'RouteError'
  }
}

export interface RequestOptions {
  /**
   * Ride out the plugin restart that a profile-patch write triggers: retry
   * 502/503 (and transport failures) with a short backoff. Only for idempotent
   * calls — never for a git mutation, which must not be replayed.
   */
  retryOnRestart?: boolean
  /** Optional cancellation (unmount, superseded request). */
  signal?: AbortSignal | undefined
}

/** Upper bound on attempts for the restart window (~3.75s of backoff). */
const RESTART_ATTEMPTS = 6

/**
 * Perform one same-origin JSON request against a plugin route.
 * @throws {RouteError} on any non-`ok` envelope, non-JSON body or non-2xx status.
 */
export async function requestJson<T>(
  route: string,
  init: RequestInit = {},
  options: RequestOptions = {},
): Promise<T> {
  const attempts = options.retryOnRestart === true ? RESTART_ATTEMPTS : 1
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(route, {
        credentials: 'same-origin',
        ...init,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      let body: ApiSuccess<T> | ApiFailure | undefined
      try {
        body = await response.json() as ApiSuccess<T> | ApiFailure
      } catch {
        // A gateway/reload answers with HTML, not JSON: keep the status but
        // drop the useless parse exception.
        body = undefined
      }
      if (response.ok && body !== undefined && body.ok) return body.value
      const failure = body === undefined ? undefined : body as ApiFailure
      const error = new RouteError(
        failure?.error?.message
          ?? (body === undefined
            ? `UI Tweaks route unavailable (HTTP ${response.status}; if this persists, restart DSH)`
            : `UI Tweaks request failed with HTTP ${response.status}`),
        response.status,
        failure?.error?.code,
      )
      // Only a restart window is worth replaying; a 400/409 would fail again.
      if (error.status !== 502 && error.status !== 503) throw error
      lastError = error
    } catch (error) {
      if (error instanceof RouteError) throw error
      // Cancellation is not a restart blip: never replay it.
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      lastError = error
    }
    if (attempt < attempts) await new Promise((resolve) => { setTimeout(resolve, attempt * 250) })
  }
  throw lastError ?? new Error('UI Tweaks request failed')
}
