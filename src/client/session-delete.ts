/**
 * dsh-ui-tweaks — permanent session deletion (browser half).
 *
 * Transport helpers shared by the "删除会话" row in the sidebar session menu
 * (`./session-menu.tsx`): one same-origin request shape, server error-code
 * extraction, and the session-list re-pull after a delete. Deliberately NOT
 * retried on 502/503: a permanent delete must never be replayed, and this
 * route never rewrites the profile patch (so there is no restart window).
 * @module dsh-ui-tweaks/client/session-delete
 */

import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import { RouteError, requestJson } from './transport.ts'

/** Route matching the host half (src/session-delete.ts). */
export const SESSION_DELETE_ROUTE = '/_dsh/ui-tweaks/session-delete'

/**
 * Permanently delete one session through the plugin's same-origin route.
 * @param sessionId - session to delete; a running one is refused with `session-live`.
 * @returns a promise settling when the server finished the delete.
 */
export async function deleteSessionForever(sessionId: string): Promise<void> {
  await requestJson<{ deleted: boolean }>(SESSION_DELETE_ROUTE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  })
}

/** Server error code of a failed session-delete request, when the server reported one. */
export function sessionDeleteErrorCode(error: unknown): string | undefined {
  return error instanceof RouteError ? error.code : undefined
}

/** Re-pull the host session list after a permanent delete (the outward
 * ISessions face omits refresh; the concrete runtime provides it). */
export function refreshSessions(sessionsService: ISessions): void {
  void (sessionsService as unknown as { refresh(): Promise<void> }).refresh()
}
