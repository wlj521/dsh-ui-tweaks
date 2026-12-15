/**
 * Shared transient toast for the settings panels.
 *
 * The old per-panel banners were layout rows: showing "已应用" inserted a div
 * between the page header and the content, pushing everything below it down
 * for a moment, then collapsing it again on timeout (a visible layout shift).
 * A toast lives in a fixed, body-portalled layer, so showing a message never
 * moves anything.
 * @module dsh-ui-tweaks/client/toast
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { createPortal } from 'react-dom'

export type ToastKind = 'ok' | 'err'

export interface ToastMessage {
  /** Monotonic id: a repeated identical message restarts its timer/animation. */
  id: number
  kind: ToastKind
  text: string
}

export interface ToastApi {
  toast: ToastMessage | null
  /** Show (or replace) the current message. `err` stays longer than `ok`. */
  show: (kind: ToastKind, text: string, durationMs?: number) => void
  dismiss: () => void
}

/** Per-panel transient message state for one {@link ToastView}. */
export function useToast(): ToastApi {
  const [toast, setToast] = useState<ToastMessage | null>(null)
  const nextId = useRef(0)
  const timer = useRef<number | undefined>(undefined)
  const clear = useCallback(() => {
    if (timer.current !== undefined) {
      window.clearTimeout(timer.current)
      timer.current = undefined
    }
  }, [])
  const dismiss = useCallback(() => {
    clear()
    setToast(null)
  }, [clear])
  const show = useCallback((kind: ToastKind, text: string, durationMs?: number) => {
    clear()
    nextId.current += 1
    setToast({ id: nextId.current, kind, text })
    const ms = durationMs ?? (kind === 'err' ? 5000 : 2200)
    timer.current = window.setTimeout(() => {
      timer.current = undefined
      setToast(null)
    }, ms)
  }, [clear])
  useEffect(() => clear, [clear])
  return { toast, show, dismiss }
}

/**
 * The toast itself: a fixed layer portalled to `document.body`, so it is not
 * part of any panel's layout flow and cannot shift its content.
 * `role="status"` + `aria-live="polite"` let assistive tech announce it
 * without stealing focus.
 */
export function ToastView({ toast }: { toast: ToastMessage | null }): ReactElement | null {
  if (toast === null) return null
  return createPortal(
    <div className="dut-toast-region" role="status" aria-live="polite">
      <div key={toast.id} className={'dut-toast dut-toast-' + toast.kind}>{toast.text}</div>
    </div>,
    document.body,
  )
}
