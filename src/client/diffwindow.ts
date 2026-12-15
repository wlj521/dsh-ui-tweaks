/**
 * Geometry for the windowed diff body.
 *
 * Kept free of React on purpose: the row offsets and the scroll-to-index
 * search are the part of a virtualizer that drifts silently, so they live here
 * and are covered by tests against the real layout numbers.
 * @module dsh-ui-tweaks/client/diffwindow
 */

/** Normal diff row height in px. MUST match `.gbar-line` in GITBAR_CSS. */
export const DIFF_ROW_H = 21

/** Hunk-header row height in px. MUST match `.gbar-line.gbar-hunk`. */
export const DIFF_HUNK_H = 31

export interface DiffRowLayout {
  /** Absolute top of every row, plus one sentinel holding the total height. */
  tops: Float64Array
  /** Total height of all rows. */
  total: number
}

/** Compute every row's top offset (hunk headers are taller than normal rows). */
export function layoutDiffRows(types: readonly (string | undefined)[]): DiffRowLayout {
  const tops = new Float64Array(types.length + 1)
  let y = 0
  for (let i = 0; i < types.length; i += 1) {
    tops[i] = y
    y += types[i] === 'hunk' ? DIFF_HUNK_H : DIFF_ROW_H
  }
  tops[types.length] = y
  return { tops, total: y }
}

/**
 * Rows that must be mounted for one scroll position.
 * @param layout - row offsets from {@link layoutDiffRows}.
 * @param rowCount - number of rows.
 * @param scrollTop - scroller offset (it includes the container's top padding).
 * @param viewportHeight - scroller's client height.
 * @param padY - vertical padding inside the scroller, in px.
 * @param overscan - extra rows mounted on each side.
 */
export function visibleDiffRange(
  layout: DiffRowLayout,
  rowCount: number,
  scrollTop: number,
  viewportHeight: number,
  padY: number,
  overscan: number,
): { start: number; end: number } {
  if (rowCount <= 0) return { start: 0, end: 0 }
  const { tops, total } = layout
  const top = Math.max(0, scrollTop - padY)
  const bottom = top + Math.max(0, viewportHeight)
  // First row whose bottom edge sits at or below `top`.
  let lo = 0
  let hi = rowCount
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((tops[mid + 1] ?? total) <= top) lo = mid + 1
    else hi = mid
  }
  const start = Math.max(0, lo - overscan)
  let end = lo
  while (end < rowCount && (tops[end] ?? total) < bottom) end += 1
  return { start, end: Math.min(rowCount, end + overscan) }
}
