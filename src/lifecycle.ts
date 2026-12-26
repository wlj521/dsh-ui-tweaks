/**
 * dsh-ui-tweaks — small Cordis lifecycle guards shared by host modules.
 *
 * The plugin edits shared profile state (the `searchProvider` override in the
 * profile patch) while it is enabled. These helpers make sure that state is
 * released exactly when the plugin itself retires, never on an ordinary hot
 * reload or dependency restart, and that deferred startup work cannot run
 * against a fiber that was already disposed.
 * @module dsh-ui-tweaks/lifecycle
 */

import type { Context } from '@deepseek-ai/cordis'

/** Structural view of the Cordis loader entry owning a plugin fiber. */
interface LoaderEntryLike {
  readonly options?: { readonly id?: string; readonly disabled?: unknown }
  /** Evaluated effective disabled state (also covers `!!js` expressions and owning groups). */
  readonly disabled?: unknown
  readonly parent?: { readonly tree?: { readonly store?: Record<string, unknown> } }
}

/**
 * Whether the owning plugin is being disabled or removed, as opposed to merely
 * restarted (hot reload, config patch, dependency refresh). Only a retiring
 * plugin may drop shared profile overrides it wrote: a restart-time write
 * would itself trigger another reload and loop.
 */
export function isPluginRetiring(ctx: Context): boolean {
  const entry = (ctx.fiber as unknown as { entry?: LoaderEntryLike | null }).entry
  if (entry === undefined || entry === null) return false
  if (entry.options?.disabled === true) return true
  // The raw option cannot express an evaluated `!!js` expression or an owning
  // group's disable switch; the Loader entry getter folds both in.
  try {
    if (entry.disabled === true) return true
  } catch {
    // An unevaluable expression says nothing about retirement; fall through to
    // the registration check rather than blocking cleanup.
  }
  const id = entry.options?.id
  if (id === undefined) return false
  const store = entry.parent?.tree?.store
  if (store === undefined) return false
  return store[id] !== entry
}

/**
 * Run `run` once the plugin fiber is active, unless the returned disposer ran
 * first (the effect was torn down while startup was still pending). Failures
 * of either activation or `run` reach `onError` only while still alive.
 * @returns disposer that cancels the pending continuation.
 */
export function runAfterFiberActive(
  ctx: Context,
  run: () => void | Promise<void>,
  onError: (error: unknown) => void,
): () => void {
  let disposed = false
  void ctx.fiber.await().then(
    () => { if (!disposed) return run() },
    (error: unknown) => { if (!disposed) onError(error) },
  ).catch((error: unknown) => { if (!disposed) onError(error) })
  return () => { disposed = true }
}
