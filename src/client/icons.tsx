/**
 * dsh-ui-tweaks — sidebar guide entry glyphs (browser half).
 *
 * Outline icon for the diff guide box in DSH's right sidebar, drawn in the
 * stock `ic_ds_*` style (16px viewBox, `currentColor` stroke, round caps) so
 * the box matches the shipped 文件 entry. The glyph bundles
 * with the plugin and need no host module beyond what the tab registry
 * already requires.
 * @module dsh-ui-tweaks/client/icons
 */

/**
 * Glyph props, structurally identical to the host's `IconProps`
 * (`@deepseek-ai/dsh-client-ui-primitives`): declared locally so the icons
 * need no new dependency — the sidebar guide entry only requires a component
 * taking these props.
 */
export interface GuideIconProps {
  /** Square edge in px; defaults to the glyph's own drawn size. */
  size?: number | undefined
  /** Extra class for layout placement; color rides currentColor. */
  className?: string | undefined
}

/**
 * File-diff glyph for the right-sidebar guide entry: a folded-corner page
 * carrying a green plus and a red minus — a file whose changes are under
 * review. Same stock outline language as the shipped guide icons (16px
 * viewBox, currentColor stroke, round caps).
 */
export function DiffIcon({ size = 16, className }: GuideIconProps) {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M4.1 1.6h4.9l4.3 4.3v7.5a1.5 1.5 0 0 1-1.5 1.5H4.1a1.5 1.5 0 0 1-1.5-1.5V3.1a1.5 1.5 0 0 1 1.5-1.5Z"
        stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round"
      />
      <path d="M9 1.6v4.3h4.3" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M5 8.2h2.1M6.05 7.15v2.1" style={{ stroke: 'var(--dsw-alias-state-success-primary)' }} strokeWidth="1.3" strokeLinecap="round" />
      <path d="M5 11.2h2.1" style={{ stroke: 'var(--dsw-alias-state-error-primary)' }} strokeWidth="1.3" strokeLinecap="round" />
      <path d="M8.4 8.2h2.9M8.4 11.2h2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" opacity=".45" />
    </svg>
  )
}
