/**
 * dsh-ui-tweaks — settings navigation glyphs (browser half).
 *
 * DSH 0.3.0 opens a real seat for these: the `settings.section.icon` list slot
 * renders one glyph per Settings nav row, addressed by the section's own id,
 * and keeps the shell's generic gear only for ids with nothing registered. So
 * each of this plugin's four sections (`ui-tweaks` / `archive` / `mcp` /
 * `search`) registers its own artwork here. An icon whose section is currently
 * switched off is harmless: the shell only renders an icon whose id has a live
 * section row, and an unmatched id never renders.
 *
 * The archive and globe d-attributes are the host's own `IconArchiveOutline` /
 * `IconGlobeOutline` artwork, copied because `@deepseek-ai/dsh-client-ui-primitives`
 * is outside this plugin's `dsh.client.inject` whitelist. The sliders are a
 * THREE-track variant — the host's `IconSlidersTwoOutline` is what the
 * neighbouring 内置插件 / Plugins row already shows, and two identical glyphs
 * side by side would read as one icon twice — and the plug (no host
 * equivalent) follows the same 16px / 1.3px-stroke recipe, so all four read as
 * shipped glyphs.
 * @module dsh-ui-tweaks/client/nav-icons
 */

import type { ReactElement } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

/** The nav rows this plugin paints, keyed by the `settings.section` id they address. */
export type NavIconKey = 'ui-tweaks' | 'archive' | 'mcp' | 'search'

/** One registration per owned section id, in nav order. */
export const NAV_ICON_KEYS: readonly NavIconKey[] = ['ui-tweaks', 'archive', 'mcp', 'search']

/**
 * Path data of each glyph on the host's 16px grid: stroke-only shapes painted
 * in the row's own `currentColor`, so the shell keeps ownership of the
 * active/inactive ink and the 16px box.
 */
const GLYPHS: Record<NavIconKey, ReactElement> = {
  'ui-tweaks': (
    <>
      <path d="M2.2 4h1.7M6.7 4h7.1" />
      <circle cx="5.3" cy="4" r="1.4" />
      <path d="M2.2 8h6.9M11.9 8h1.9" />
      <circle cx="10.5" cy="8" r="1.4" />
      <path d="M2.2 12h2.8M7.8 12h6" />
      <circle cx="6.4" cy="12" r="1.4" />
    </>
  ),
  archive: (
    <>
      <path d="M13.5 2.5H2.5C1.94772 2.5 1.5 2.94772 1.5 3.5V4.5C1.5 5.05228 1.94772 5.5 2.5 5.5H13.5C14.0523 5.5 14.5 5.05228 14.5 4.5V3.5C14.5 2.94772 14.0523 2.5 13.5 2.5Z" />
      <path d="M2.5 5.5V13.5C2.5 13.7652 2.60536 14.0196 2.79289 14.2071C2.98043 14.3946 3.23478 14.5 3.5 14.5H12.5C12.7652 14.5 13.0196 14.3946 13.2071 14.2071C13.3946 14.0196 13.5 13.7652 13.5 13.5V5.5" />
      <path d="M6.5 9.5H9.5" />
    </>
  ),
  mcp: (
    <>
      <path d="M5.9 1.8v2.4M10.1 1.8v2.4" />
      <rect x="4.2" y="4.2" width="7.6" height="4.2" rx="1.3" />
      <path d="M8 8.4v2.4c0 1.1-.9 2-2 2H4.5" />
    </>
  ),
  search: (
    <>
      <path d="M7.99986 14.0887C11.3626 14.0887 14.0886 11.3627 14.0886 7.99998C14.0886 4.63727 11.3626 1.91125 7.99986 1.91125C4.63715 1.91125 1.91113 4.63727 1.91113 7.99998C1.91113 11.3627 4.63715 14.0887 7.99986 14.0887Z" />
      <path d="M2.34619 8H13.6538" />
      <path d="M7.99976 14.0889C9.23509 14.0889 10.1743 11.3629 10.1743 8.00006C10.1743 4.63739 9.23509 1.91138 7.99976 1.91138" />
      <path d="M7.99973 14.0889C6.76445 14.0889 5.8252 11.3629 5.8252 8.00006C5.8252 4.63739 6.76445 1.91138 7.99973 1.91138" />
    </>
  ),
}

/** Business share this entry's own inject face hands the component. */
export interface SectionNavIconInjected {
  /** Which of this plugin's glyphs the registration paints. */
  glyph: NavIconKey
}

/** Slot props: the row's `size` / `active` share, standard props, and the injected glyph key. */
export type SectionNavIconProps = PropsRuntime<'settings.section.icon'> & SectionNavIconInjected

/**
 * One Settings nav glyph. The shell owns the button, the label and the 16px
 * cell; this only paints artwork into it at the requested edge.
 * @param props - the nav row's requested square size plus the glyph this entry owns.
 * @returns the glyph svg.
 */
export function SectionNavIcon({ size, glyph }: SectionNavIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {GLYPHS[glyph]}
    </svg>
  )
}
