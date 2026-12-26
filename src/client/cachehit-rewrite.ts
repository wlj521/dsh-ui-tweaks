/**
 * dsh-ui-tweaks — pure DOM-patch bookkeeping for the precise cache-hit readout.
 *
 * The cache-hit figure lives in host-owned React text nodes. We rewrite those
 * nodes in place, but React keeps repainting them as token usage grows. The
 * record we keep must therefore distinguish "the host's current stock value"
 * from "the value we last wrote": restoring a stale first-seen original after
 * a repaint would roll the figure backwards.
 * @module dsh-ui-tweaks/client/cachehit-rewrite
 */

/** Cache-hit label with its percentage, matched inside any host text. */
export const CACHE_HIT_TEXT_PATTERN = /(?:缓存命中|Cache hit)\s*\d+(?:\.\d+)?%/
/** The trailing percentage of such a label — the only part rewritten. */
const PERCENT_TAIL_PATTERN = /\d+(?:\.\d+)?%(?=\s*$)/

/**
 * Rewrite the cache-hit figure inside a host string, preserving the label,
 * spacing and surrounding text (pill labels concatenate the token total in
 * front of the figure). Returns the input unchanged when it carries no
 * cache-hit label.
 */
export function rewriteCacheHitText(current: string, precise: string): string {
  if (!CACHE_HIT_TEXT_PATTERN.test(current)) return current
  return current.replace(PERCENT_TAIL_PATTERN, `${precise}%`)
}

/** One host value we rewrote: what the host had, and what we put in its place. */
export interface PatchedValue {
  readonly original: string
  readonly written: string
}

/** What to do with one host-owned string during an apply pass. */
export type CacheHitPatchAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'write'; readonly value: string; readonly entry: PatchedValue }
  | { readonly kind: 'restore'; readonly value: string }
  | { readonly kind: 'drop' }

/**
 * Decide the next action for one host-owned string.
 *
 * @param current - the value currently in the DOM.
 * @param desired - the value we want shown, or `null` to undo our rewrite.
 * @param entry - our previous rewrite record, when we still track the node.
 */
export function planCacheHitPatch(
  current: string,
  desired: string | null,
  entry: PatchedValue | undefined,
): CacheHitPatchAction {
  if (desired === null) {
    if (entry === undefined) return { kind: 'none' }
    if (current === entry.written) {
      return entry.original === current ? { kind: 'drop' } : { kind: 'restore', value: entry.original }
    }
    // The host replaced the value after our write: nothing of ours is left to
    // undo, and restoring the stale original would roll the figure backwards.
    return { kind: 'drop' }
  }
  // When the host changed the value after our write, its new value becomes the
  // baseline to restore later; when it is still our write, the original holds.
  const original = entry === undefined ? current : (current === entry.written ? entry.original : current)
  if (current === desired) {
    // Already showing the wanted value: keep ownership only when the value is
    // our own earlier write; if the host produced it, drop any stale record.
    if (entry !== undefined && current === entry.written) return { kind: 'none' }
    return entry === undefined ? { kind: 'none' } : { kind: 'drop' }
  }
  return { kind: 'write', value: desired, entry: { original, written: desired } }
}

/** Minimal writable face of a host text node used by the cleanup helpers. */
export interface CacheHitTextNodeLike {
  data: string
}

/** Minimal attribute face of an aria-label host element used by cleanup. */
export interface CacheHitAriaElementLike {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
}

/** Minimal content face of a usage-dialog value cell used by cleanup. */
export interface CacheHitContentElementLike {
  textContent: string | null
}

/**
 * Restore tracked text nodes that still hold exactly our write. A host repaint
 * is newer and stays untouched; a stale original is never written back.
 */
export function restoreCacheHitTextNodes(
  entries: Iterable<readonly [CacheHitTextNodeLike, PatchedValue]>,
): void {
  for (const [node, entry] of entries) {
    const action = planCacheHitPatch(node.data, null, entry)
    if (action.kind === 'restore') node.data = action.value
  }
}

/**
 * Restore tracked aria-labels. An attribute the host removed is left removed
 * rather than resurrected from the old original value.
 */
export function restoreCacheHitAriaLabels(
  entries: Iterable<readonly [CacheHitAriaElementLike, PatchedValue]>,
): void {
  for (const [el, entry] of entries) {
    const current = el.getAttribute('aria-label')
    if (current === null) continue
    const action = planCacheHitPatch(current, null, entry)
    if (action.kind === 'restore') el.setAttribute('aria-label', action.value)
  }
}

/** Restore tracked usage-dialog cells that still show our exact write. */
export function restoreCacheHitDialogCells(
  entries: Iterable<readonly [CacheHitContentElementLike, PatchedValue]>,
): void {
  for (const [el, entry] of entries) {
    const action = planCacheHitPatch(el.textContent ?? '', null, entry)
    if (action.kind === 'restore') el.textContent = action.value
  }
}

/**
 * Undo every cache-hit DOM rewrite this seat still owns, touching real text,
 * attribute and content nodes. Host repaints and removed attributes are newer
 * state, so they are preserved unchanged.
 */
export function cleanupCacheHitDom(
  text: Iterable<readonly [CacheHitTextNodeLike, PatchedValue]>,
  aria: Iterable<readonly [CacheHitAriaElementLike, PatchedValue]>,
  cells: Iterable<readonly [CacheHitContentElementLike, PatchedValue]>,
): void {
  restoreCacheHitTextNodes(text)
  restoreCacheHitAriaLabels(aria)
  restoreCacheHitDialogCells(cells)
}
