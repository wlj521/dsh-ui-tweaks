/**
 * Subscribe to ONE boolean setting.
 *
 * `useSyncExternalStore` compares snapshots with Object.is: subscribing to the
 * whole settings object re-rendered a panel every time any unrelated toggle
 * changed (theme, chime, cache-hit decimals…). Deriving a primitive means the
 * panel only re-renders when its own flag flips.
 * @module dsh-ui-tweaks/client/settings-flag
 */
import { useCallback, useSyncExternalStore } from 'react'
import type { SettingsClient } from './index.tsx'

/** Read a boolean field off the ui-tweaks snapshot (missing ⇒ false). */
export function useSettingFlag(controller: SettingsClient, field: string): boolean {
  const read = useCallback(() => {
    const value = controller.getSnapshot().value as unknown as Record<string, unknown> | undefined
    return value?.[field] === true
  }, [controller, field])
  return useSyncExternalStore(controller.subscribe, read, read)
}
