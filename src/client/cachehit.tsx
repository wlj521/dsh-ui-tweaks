/**
 * dsh-ui-tweaks — precise cache-hit readout (browser half).
 *
 * Rewrites the cache-hit figure in the composer stats line under the input
 * box ("缓存命中 96%" / "Cache hit 96%") to two decimal places ("96.35%").
 * DSH rounds the share before display (adding decimals only to avoid a false
 * 100%); the exact figure needs the raw token buckets, which this seat reads
 * through the framework's per-session projection hook
 * (`useProjection('tokenUsage')`) — the same durable whole-log totals the
 * stock number is computed from.
 *
 * - Mounted in `conversation.composer.dock` (the band under the composer card
 *   that hosts the shipped stats line), registered only while the
 *   `preciseCacheHitEnabled` toggle is on — off costs nothing. The entry
 *   renders nothing itself: it is a live reader that patches the stock text
 *   in place, so layout, truncation and tooltip behavior stay DSH's own.
 * - Since the stats-line redesign the figure is no longer wrapped in its own
 *   span: the usage pill renders it as a bare text node after a `·` separator
 *   inside the pill label (e.g. `105 tok·Cache hit 90%`), with the full
 *   reading mirrored on the pill button's `aria-label`, and the click-open
 *   usage dialog (portaled to `document.body`) repeats the figure in a
 *   `dl[data-session-stats-usage]` row. All three are patched; the per-turn
 *   `dl[data-turn-usage-details]` dialog is deliberately left alone — it uses
 *   its own per-turn denominator, not the session totals read here.
 * - A MutationObserver re-applies the precise figure whenever React repaints
 *   anything (token updates, pill churn, dialog open); writes are idempotent
 *   — a rewrite only happens when the text actually differs — so the loop
 *   settles after one pass. Toggling off restores the stock texts this seat
 *   still owns; a figure the host repainted in the meantime is left alone
 *   instead of being rolled back to a stale first-seen value.
 * @module dsh-ui-tweaks/client/cachehit
 */

import { useEffect, useRef } from 'react'
import type { UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
// Type-only import: pulls dsh-token-meter's `tokenUsage` key into the shared
// projection type table (and the value shape) without a runtime dependency.
import type { TokenUsageProjection } from '@deepseek-ai/dsh-token-meter/client'
import {
  CACHE_HIT_TEXT_PATTERN,
  cleanupCacheHitDom,
  planCacheHitPatch,
  rewriteCacheHitText,
  type PatchedValue,
} from './cachehit-rewrite.ts'

/**
 * Sum the three disjoint prompt-side billing buckets — DSH's own denominator
 * for the cache-hit share (`uncachedInput + cacheRead + cacheWrite`).
 */
function billedInputTokens(usage: TokenUsageProjection): number {
  return usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
}

export interface PreciseCacheHitEntryProps {
  /** Framework seat (PropsRuntime): key-addressed per-session projection reader. */
  useProjection: UseProjection
}

/** Session-scoped composer-dock seat that keeps the stock cache-hit figure at two decimals. */
export function PreciseCacheHitEntry({ useProjection }: PreciseCacheHitEntryProps) {
  // The raw cumulative usage; undefined until the host's baseline/frame
  // carries the key — exactly when the stock line first shows the group.
  const usage = useProjection('tokenUsage')
  /** Latest projection value, read by the long-lived `apply`. The observer
   *  effect below installs ONCE instead of re-creating its observers on
   *  every token update. */
  const usageRef = useRef(usage)
  usageRef.current = usage
  /** `schedule` of the installed patcher, so the usage effect can poke it. */
  const scheduleRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    const bands = document.querySelectorAll<HTMLElement>('[data-slot="conversation.composer.dock"]')
    if (bands.length === 0) return

    /** What we replace on each rewritten text node, and what we wrote last. */
    const patchedText = new Map<CharacterData, PatchedValue>()
    /** Same record for the aria-labels of pill buttons. */
    const patchedAria = new Map<Element, PatchedValue>()
    /** Same record for usage-dialog cells. */
    const patchedCells = new Map<Element, PatchedValue>()

    /** Drop entries whose nodes React has since replaced. */
    const prune = (): void => {
      for (const node of [...patchedText.keys()]) {
        if (!node.isConnected) patchedText.delete(node)
      }
      for (const el of [...patchedAria.keys()]) {
        if (!el.isConnected) patchedAria.delete(el)
      }
      for (const el of [...patchedCells.keys()]) {
        if (!el.isConnected) patchedCells.delete(el)
      }
    }

    /**
     * Two-decimal share over the raw buckets; null while there is nothing
     * precise to show (projection absent, or no billed input — the stock line
     * omits the group in that case too).
     */
    const precisePercent = (): string | null => {
      const current = usageRef.current
      if (current === undefined) return null
      const billed = billedInputTokens(current)
      if (!(billed > 0)) return null
      return ((current.cacheReadTokens / billed) * 100).toFixed(2)
    }

    const applyToTextNode = (node: CharacterData, precise: string | null): void => {
      const current = node.data
      const entry = patchedText.get(node)
      // Leave unrelated text alone; a recorded node is revisited even when its
      // label disappeared so the stale ownership record can be dropped.
      if (!CACHE_HIT_TEXT_PATTERN.test(current) && entry === undefined) return
      // Projection gone (session switch race): undo our rewrite so the stock
      // figure shows again. If the host repainted since, only forget the
      // record — restoring the old baseline would roll the figure backwards.
      const desired = precise === null ? null : rewriteCacheHitText(current, precise)
      const action = planCacheHitPatch(current, desired, entry)
      if (action.kind === 'write') {
        node.data = action.value
        patchedText.set(node, action.entry)
      } else if (action.kind === 'restore') {
        node.data = action.value
        patchedText.delete(node)
      } else if (action.kind === 'drop') {
        patchedText.delete(node)
      }
    }

    const applyToAria = (el: Element, precise: string | null): void => {
      const current = el.getAttribute('aria-label') ?? ''
      const entry = patchedAria.get(el)
      if (!CACHE_HIT_TEXT_PATTERN.test(current) && entry === undefined) return
      const desired = precise === null ? null : rewriteCacheHitText(current, precise)
      const action = planCacheHitPatch(current, desired, entry)
      if (action.kind === 'write') {
        el.setAttribute('aria-label', action.value)
        patchedAria.set(el, action.entry)
      } else if (action.kind === 'restore') {
        el.setAttribute('aria-label', action.value)
        patchedAria.delete(el)
      } else if (action.kind === 'drop') {
        patchedAria.delete(el)
      }
    }

    const applyToDialog = (precise: string | null): void => {
      // The usage dialog is portaled to document.body, outside the dock
      // bands. Its `缓存命中` / `Cache hit` row shows the same session-total
      // figure as the pill, so it gets the same rewrite. Per-turn dialogs
      // (`data-turn-usage-details`) are skipped: they use a per-turn
      // denominator this seat never reads.
      for (const dl of document.querySelectorAll('dl[data-session-stats-usage]')) {
        for (const dt of dl.querySelectorAll('dt')) {
          const label = (dt.textContent ?? '').trim()
          if (label !== '缓存命中' && label !== 'Cache hit') continue
          const dd = dt.nextElementSibling
          if (dd === null || dd.tagName !== 'DD') continue
          const current = dd.textContent ?? ''
          const desired = precise === null ? null : `${precise}%`
          const entry = patchedCells.get(dd)
          const action = planCacheHitPatch(current, desired, entry)
          if (action.kind === 'write') {
            dd.textContent = action.value
            patchedCells.set(dd, action.entry)
          } else if (action.kind === 'restore') {
            dd.textContent = action.value
            patchedCells.delete(dd)
          } else if (action.kind === 'drop') {
            patchedCells.delete(dd)
          }
        }
      }
    }

    const apply = (): void => {
      prune()
      const precise = precisePercent()
      for (const band of bands) {
        // Walk text nodes, not spans: the redesigned pills render the figure
        // as a bare text node after the `·` separator (older DSH wrapped the
        // whole group in its own span — its text node matches just the same).
        const walker = document.createTreeWalker(band, NodeFilter.SHOW_TEXT)
        let node = walker.nextNode() as CharacterData | null
        while (node !== null) {
          applyToTextNode(node, precise)
          node = walker.nextNode() as CharacterData | null
        }
        for (const el of band.querySelectorAll('[aria-label]')) {
          applyToAria(el, precise)
        }
      }
      applyToDialog(precise)
    }

    let queued = false
    let frame = 0
    const schedule = (): void => {
      if (queued) return
      queued = true
      frame = window.requestAnimationFrame(() => {
        queued = false
        frame = 0
        apply()
      })
    }
    scheduleRef.current = schedule

    apply()
    // React owns these text nodes: every repaint re-triggers us, and our own
    // idempotent writes settle after a single extra pass. Observe the dock
    // bands only — NOT the whole document: the transcript streams there on
    // every frame and `apply()` would re-walk the entire body each time.
    // The usage dialog is portaled to body, so body childList (cheap, direct
    // children only) tells us when it appears.
    const observers: MutationObserver[] = []
    const observe = (target: Node, options: MutationObserverInit): void => {
      const observer = new MutationObserver(schedule)
      observer.observe(target, options)
      observers.push(observer)
    }
    for (const band of bands) observe(band, { childList: true, characterData: true, subtree: true })
    observe(document.body, { childList: true })
    return () => {
      scheduleRef.current = null
      if (frame !== 0) window.cancelAnimationFrame(frame)
      for (const observer of observers) observer.disconnect()
      // Toggle-off/unmount must not leave a stale precise figure behind, but
      // only a value we still own is restored: a repaint by the host is newer.
      cleanupCacheHitDom(patchedText, patchedAria, patchedCells)
      patchedText.clear()
      patchedAria.clear()
      patchedCells.clear()
    }
  }, [])

  // Projection updates re-apply through the same rAF-coalesced scheduler.
  useEffect(() => {
    scheduleRef.current?.()
  }, [usage])

  return null
}
