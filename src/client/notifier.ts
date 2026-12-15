/**
 * dsh-ui-tweaks — task notifications (browser half).
 *
 * Watches the sessions list feed together with the unified session-status
 * source (the same facts the sidebar's running flag, amber interaction dot and
 * green "done" reminder project from) and raises a browser-side heads-up when a
 * session finishes its turn or starts blocking on the user — so a backgrounded
 * tab can call you back:
 *
 * - "Finished" = a session's `running` flag drops (true → false) without an
 *   interaction taking over, or its host-tracked `completionUnread` reminder
 *   rises (finished while not selected). The host `dshTurnOutcome` session
 *   projection (`src/turn-outcome.ts`, folded from `turn/end` reasons) says
 *   WHY it finished, so the copy distinguishes a clean completion from a
 *   user abort and from a failed request (with the error text); when the
 *   projection is missing or stale, falls back to a plain-finish announce.
 * - "Interaction" = a session gains `pendingInteraction`
 *   ('approval' | 'plan-review' | 'question') — exactly the sidebar's
 *   amber-dot classification.
 *
 * Three independent channels, each silently degrading when unavailable:
 * - Title flash: alternates `(N) 🔔 <title>` ↔ `(N) <title>` until the page
 *   is visible and focused again, then restores the captured title. DSH may
 *   rewrite `document.title` independently; while flashing our ticks win,
 *   and on stop we restore the pre-flash capture (worst case a stale base).
 * - System notification: the Web Notifications API; permission is requested
 *   from the settings toggle's user gesture (`requestNotifyPermission`).
 *   Clicking one focuses the window and opens that session through the
 *   workspace navigation service. `silent` tracks the chime channel so the
 *   two never double-beep.
 * - Chime: a tiny WebAudio two-note motif (rising = done, falling = needs
 *   you), synthesized in-process — no audio assets. Autoplay policy allows
 *   this once the user has interacted with the origin (sticky activation),
 *   which the settings-toggle clicks provide.
 *
 * Anti-spam: the first snapshot after install only arms the baseline (a page
 * load never fires a burst); events fire on transitions only; a short
 * per-session+kind cooldown absorbs reconnect re-pull flicker. Subagent child
 * rows are skipped — their parent carries the turn, and mid-turn subagent
 * completions would be noise.
 * @module dsh-ui-tweaks/client/notifier
 */

import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
// DSH 0.3.0: `SessionStatusSnapshot` (and the `uiSession.sessionStatus`
// augmentation) live in the session-status Client plugin.
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Client-side view of the host `dshTurnOutcome` fold (see src/turn-outcome.ts). */
interface TurnOutcomeSnapshot {
  /** Literal `TurnEndReason` kind; unknown merged variants stay strings. */
  kind: string
  /** Unix epoch ms of the `turn/end` event. */
  time: number
  /** Truncated failure text; present only on error outcomes. */
  errorMessage?: string
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    dshTurnOutcome: TurnOutcomeSnapshot | null
  }
}

/** List-row key carrying the turn outcome; keep in sync with src/turn-outcome.ts. */
const TURN_OUTCOME_KEY = 'dshTurnOutcome'

/** Interaction kinds the host reports while a session blocks on the user. */
export type NotifyPendingKind = 'approval' | 'plan-review' | 'question'

/** Event classes the notifier can raise. */
type NotifyEventKind = 'complete' | 'aborted' | 'failed' | 'interaction'

/** Terminal-turn announcement kinds — they all answer "your task ended". */
const TERMINAL_KINDS = ['complete', 'aborted', 'failed'] as const

/** Localized copy snapshot the notifier needs (resolved once at install). */
export interface NotifierText {
  /** System-notification heading for completion events. */
  notifyTitleDone: string
  /** System-notification heading for user-interrupted turns. */
  notifyTitleAborted: string
  /** System-notification heading for failed requests. */
  notifyTitleFailed: string
  /** System-notification heading for interaction events. */
  notifyTitlePending: string
  /** Completion body template; `{title}` becomes the session display title. */
  bodyComplete: string
  /** Interruption body template. */
  bodyAborted: string
  /** Failure body template; `{error}` becomes the truncated failure message. */
  bodyFailed: string
  /** Approval body template. */
  bodyApproval: string
  /** Plan-review body template. */
  bodyPlan: string
  /** Question body template. */
  bodyQuestion: string
}

/**
 * Live-read behavior switches — read through {@link TaskNotifierInput.readState}
 * on every feed tick so settings-panel flips apply without reinstalling.
 */
export interface NotifierOptions {
  /** Raise alerts only while the page is hidden or unfocused. */
  onlyWhenHidden: boolean
  /** Alert when a session finishes its turn. */
  onComplete: boolean
  /** Alert when a session starts waiting on the user. */
  onInteraction: boolean
}

/** Output channels, each independently toggleable. */
export interface NotifierChannels {
  titleFlash: boolean
  systemNotification: boolean
  sound: boolean
}

/** Install-time wiring for {@link installTaskNotifier}. */
export interface TaskNotifierInput {
  /** The client sessions service whose list feed carries the rows' identity, title and turn-outcome projection. */
  sessionsService: ISessions
  /** Localized copy snapshot used across the notifier's lifetime. */
  text: NotifierText
  /** Fresh behavior switches + channel toggles, read on every tick. */
  readState(): { options: NotifierOptions; channels: NotifierChannels }
  /**
   * Unified per-session UI status (DSH 0.1.6-alpha.2): running, the
   * highest-precedence pending interaction, and the unread completion
   * reminder. Replaces the alpha.1 `uiSession.pendingInteractions` map and
   * the list row's removed `completed` flag.
   */
  sessionStatus: {
    getSnapshot(): SessionStatusSnapshot
    subscribe(listener: () => void): () => void
  }
  /** Select a session and show its conversation — the notification click target. */
  openSession(target: SessionId): void
}

/** Per-session state the transition detector compares against. */
interface WatchState {
  running: boolean
  pending: NotifyPendingKind | undefined
  completed: boolean
  outcome: TurnOutcomeSnapshot | undefined
}

/**
 * Map a logged `turn/end` reason onto an announcement kind. Unknown or absent
 * outcomes (older host, projection lag) degrade to a plain completion.
 */
const classifyFinish = (outcome: TurnOutcomeSnapshot | undefined): 'complete' | 'aborted' | 'failed' => {
  switch (outcome?.kind) {
    case 'aborted':
    case 'interrupted':
      return 'aborted'
    case 'error':
      return 'failed'
    default:
      return 'complete'
  }
}

/** Same event kind for one session never repeats inside this window. */
const COOLDOWN_MS = 2000
/**
 * A background session's finish usually announces via the running-drop; the
 * host's green `completed` reminder often lands a re-pull later — treat it as
 * the SAME completion inside this window instead of re-toasting it.
 */
const COMPLETE_RENOTIFY_MS = 30000
/** Title-flash blink period. */
const FLASH_INTERVAL_MS = 900
/**
 * Shape of a title THIS module wrote (`(3) 🔔 Session`). Anything else is the
 * host's own title, which may change while we blink (session rename, streaming
 * counter) and must become the new restore base — restoring a snapshot taken
 * when the flash started used to yank the title back to a stale session name.
 */
const OUR_TITLE_PATTERN = /^\(\d+\) (?:\u{1F514} )?/u

/** Strip our flash decoration from a title, when present. */
function withoutFlashDecoration(title: string): string {
  return OUR_TITLE_PATTERN.test(title) ? title.replace(OUR_TITLE_PATTERN, '') : title
}

/**
 * `NotificationOptions` plus Chrome's `renotify` (re-alert on tag replace).
 * The option is real and supported at runtime, but this project's DOM lib
 * predates its type declaration, so it is declared locally.
 */
interface RealertableNotificationOptions extends NotificationOptions {
  renotify?: boolean
}

/** Replace the `{title}` / `{error}` placeholders (split/join — no regex escaping worries). */
function fill(template: string, title: string, error: string | undefined): string {
  return template.split('{error}').join(error ?? '').split('{title}').join(title)
}

/**
 * Ask the browser for desktop-notification permission. Must run inside a user
 * gesture (the settings toggle's click) to avoid a denied or ignored prompt;
 * repeated calls are cheap no-ops once decided. Inside the DSH desktop shell
 * the app's session auto-grants non-media permissions, so this resolves
 * 'granted' without any visible prompt — harmless there, needed in a browser.
 */
export function requestNotifyPermission(): void {
  try {
    if (typeof Notification === 'undefined') return
    // Safari rejects instead of resolving when the prompt is unavailable.
    if (Notification.permission === 'default') void Notification.requestPermission().catch(() => undefined)
  } catch {
    // Notifications unsupported — the other channels carry on.
  }
}

/**
 * Forced title-flash preview for the settings panel's 测试 button: the real
 * flash auto-clears the moment its page is visible AND focused — which is
 * exactly the tester's situation, so a plain preview would heal instantly and
 * show nothing. Instead this blinks unconditionally for a few seconds, then
 * restores whatever title was current at click time.
 */
let previewBlinkTimer: number | undefined
let previewStopTimer: number | undefined
/** Title the running preview restores to; `null` while no preview is active. */
let previewBase: string | null = null

export function previewTitleFlash(durationMs = 6000): void {
  // Restart cleanly on rapid re-clicks, restoring the title before re-basing.
  stopNotifierPreview()
  previewBase = withoutFlashDecoration(document.title)
  let tick = false
  const blink = (): void => {
    // Follow the host if it repainted its own title while we blink.
    if (previewBase !== null && !OUR_TITLE_PATTERN.test(document.title)) previewBase = document.title
    tick = !tick
    const base = previewBase ?? ''
    document.title = tick ? `(1) 🔔 ${base}` : `(1) ${base}`
  }
  blink()
  previewBlinkTimer = window.setInterval(blink, FLASH_INTERVAL_MS)
  previewStopTimer = window.setTimeout(() => {
    previewStopTimer = undefined
    stopNotifierPreview()
  }, durationMs)
}

/**
 * Stop the settings "test" preview: clear its timers and put the host title
 * back. Exported because the timers are module-level — a plugin hot reload
 * used to leave a preview blinking over a title nobody would ever restore.
 */
export function stopNotifierPreview(): void {
  if (previewBlinkTimer !== undefined) {
    window.clearInterval(previewBlinkTimer)
    previewBlinkTimer = undefined
  }
  if (previewStopTimer !== undefined) {
    window.clearTimeout(previewStopTimer)
    previewStopTimer = undefined
  }
  if (previewBase !== null) {
    if (OUR_TITLE_PATTERN.test(document.title)) document.title = previewBase
    previewBase = null
  }
}

/**
 * One-shot self-test for the settings panel's 测试 button: previews every
 * enabled channel — a forced ~6s title-flash blink (the real one would clear
 * instantly on a focused page), the falling (needs-you) chime, and, when
 * permission is already granted, one sample system notification.
 */
export function previewAlerts(channels: NotifierChannels, text: NotifierText): void {
  requestNotifyPermission()
  if (channels.titleFlash) previewTitleFlash()
  if (channels.sound) {
    playChime('down')
    // Preview is one-shot: don't keep a live AudioContext for the session.
    scheduleAudioClose()
  }
  if (!channels.systemNotification || typeof Notification === 'undefined') return
  if (Notification.permission !== 'granted') return
  try {
    const sample = fill(text.bodyComplete, 'dsh-ui-tweaks', undefined)
    new Notification(text.notifyTitleDone, { body: sample, tag: 'dsh-ui-tweaks:preview', silent: true })
  } catch {
    // Construction can throw on some platforms — degrade quietly.
  }
}

// ---------------------------------------------------------------------------
// Chime — WebAudio two-note motif, synthesized, no assets.
// ---------------------------------------------------------------------------

let audioCtx: AudioContext | undefined
/** Pending close of a context that was created for a one-shot preview. */
let audioCloseTimer: number | undefined

/**
 * Close a context created only for a preview. Chrome caps live AudioContexts
 * (around six); every preview click used to leak one because only the notifier
 * disposer closed it — and that disposer never runs while notifications are off.
 */
function scheduleAudioClose(delayMs = 900): void {
  if (audioCloseTimer !== undefined) window.clearTimeout(audioCloseTimer)
  audioCloseTimer = window.setTimeout(() => {
    audioCloseTimer = undefined
    const ctx = audioCtx
    audioCtx = undefined
    if (ctx !== undefined) void ctx.close().catch(() => undefined)
  }, delayMs)
}

/**
 * Release the module-level browser resources the notifier owns (preview timers
 * and the chime context). Safe to call when nothing is active.
 */
export function disposeNotifierResources(): void {
  stopNotifierPreview()
  if (audioCloseTimer !== undefined) {
    window.clearTimeout(audioCloseTimer)
    audioCloseTimer = undefined
  }
  const ctx = audioCtx
  audioCtx = undefined
  if (ctx !== undefined) void ctx.close().catch(() => undefined)
}

function playChime(shape: 'up' | 'down'): void {
  // A real sound cancels the pending close of a preview-only context.
  if (audioCloseTimer !== undefined) {
    window.clearTimeout(audioCloseTimer)
    audioCloseTimer = undefined
  }
  try {
    // A teardown/reload may have closed it: recreate instead of staying silent.
    if (audioCtx !== undefined && audioCtx.state === 'closed') audioCtx = undefined
    audioCtx ??= new AudioContext()
    const ctx = audioCtx
    // Sticky activation from earlier clicks usually suffices; resume is best effort.
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
    const now = ctx.currentTime
    const notes = shape === 'up' ? [880, 1318.51] : [1174.66, 783.99]
    // 240ms between notes with a long decay each: tight spacing read as ONE
    // blip in listening tests; this wide a gap keeps the two tones distinct
    // (rising = done, falling = needs you).
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.value = freq
      const t0 = now + i * 0.24
      gain.gain.setValueAtTime(0.0001, t0)
      gain.gain.exponentialRampToValueAtTime(0.22, t0 + 0.03)
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.2)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(t0)
      osc.stop(t0 + 0.24)
    })
  } catch {
    // Audio unavailable (autoplay policy, missing AudioContext) — stay silent.
  }
}

// ---------------------------------------------------------------------------
// Installer.
// ---------------------------------------------------------------------------

/**
 * Install the task notifier against the sessions list feed.
 * @returns disposer — unsubscribes, restores the tab title and tears the channels down.
 */
export function installTaskNotifier(input: TaskNotifierInput): () => void {
  const { sessionsService, text, readState, sessionStatus, openSession } = input
  const list = sessionsService.list
  /** Pending-user-interaction kind for a session, absent when it is not waiting on the user. */
  const pendingOf = (id: SessionId): NotifyPendingKind | undefined => {
    const kind = sessionStatus.getSnapshot().get(id)?.pendingInteraction?.kind
    return kind === 'approval' || kind === 'plan-review' || kind === 'question' ? kind : undefined
  }
  /** Unread completion reminder for a session — the sidebar's green "done" dot. */
  const completedOf = (id: SessionId): boolean => sessionStatus.getSnapshot().get(id)?.completionUnread === true

  // --- detector state ------------------------------------------------------
  const watch = new Map<SessionId, WatchState>()
  const lastFired = new Map<string, number>()

  // --- title flash ---------------------------------------------------------
  let originalTitle: string | null = null
  let flashTimer: number | undefined
  let flashTick = false
  let unread = 0

  const visibleAndFocused = (): boolean => document.visibilityState === 'visible' && document.hasFocus()

  const startTitleFlash = (): void => {
    // Never flash a title the user is already looking at: `stopTitleFlash`
    // only runs on a focus/visibilitychange event, and on an already-focused
    // page that event never comes — the title would flash forever.
    if (flashTimer !== undefined || visibleAndFocused()) return
    originalTitle = document.title
    flashTimer = window.setInterval(() => {
      // The host repaints its own title (session rename, streaming counter);
      // adopt that as the new base instead of restoring the flash-start value.
      if (!OUR_TITLE_PATTERN.test(document.title)) originalTitle = document.title
      flashTick = !flashTick
      const base = originalTitle ?? ''
      document.title = flashTick ? `(${unread}) 🔔 ${base}` : `(${unread}) ${base}`
    }, FLASH_INTERVAL_MS)
  }

  const stopTitleFlash = (): void => {
    if (flashTimer !== undefined) {
      window.clearInterval(flashTimer)
      flashTimer = undefined
    }
    if (originalTitle !== null) document.title = originalTitle
    originalTitle = null
    unread = 0
  }

  /** Coming back to a visible, focused page acknowledges everything. */
  const settleIfBack = (): void => {
    if (visibleAndFocused()) stopTitleFlash()
  }
  const onVisibilityChange = (): void => {
    settleIfBack()
  }
  window.addEventListener('focus', settleIfBack)
  document.addEventListener('visibilitychange', onVisibilityChange)

  // --- system notification -------------------------------------------------
  const fireSystemNotification = (
    kind: NotifyEventKind,
    sessionId: SessionId,
    heading: string,
    body: string,
    chimeOn: boolean,
  ): void => {
    if (typeof Notification === 'undefined') return
    if (Notification.permission !== 'granted') return
    try {
      // `silent` mirrors the chime channel: our motif is THE sound, so mute
      // the OS bark while it will play; otherwise let the platform ring.
      // `renotify` forces a fresh banner when this tag REPLACES an existing
      // toast — without it Chrome swaps the old toast silently and Windows
      // collapses it into the notification center.
      const options: RealertableNotificationOptions = {
        body,
        tag: `dsh-ui-tweaks:${sessionId}:${kind}`,
        silent: chimeOn,
        renotify: true,
      }
      const n = new Notification(heading, options)
      n.onclick = (): void => {
        try { window.focus() } catch { /* ignore */ }
        try { openSession(sessionId) } catch { /* session already gone — focus alone is fine */ }
        n.close()
      }
    } catch {
      // Construction can throw on some platforms — degrade quietly.
    }
  }

  // --- delivery ------------------------------------------------------------
  const deliver = (
    sessionId: SessionId,
    displayTitle: string,
    kind: NotifyEventKind,
    pending: NotifyPendingKind | undefined,
    detail: string | undefined,
    channels: NotifierChannels,
    now: number,
  ): void => {
    const cooldownKey = `${sessionId}:${kind}`
    const last = lastFired.get(cooldownKey)
    if (last !== undefined && now - last < COOLDOWN_MS) return
    lastFired.set(cooldownKey, now)

    if (channels.titleFlash) {
      unread += 1
      startTitleFlash()
    }
    if (!channels.systemNotification && !channels.sound) return

    const heading = kind === 'complete'
      ? text.notifyTitleDone
      : kind === 'aborted'
        ? text.notifyTitleAborted
        : kind === 'failed'
          ? text.notifyTitleFailed
          : text.notifyTitlePending
    let body = kind === 'aborted'
      ? text.bodyAborted
      : kind === 'failed'
        ? text.bodyFailed
        : text.bodyComplete
    if (kind === 'interaction') {
      body = pending === 'approval'
        ? text.bodyApproval
        : pending === 'plan-review'
          ? text.bodyPlan
          : text.bodyQuestion
    }
    fireSystemNotification(kind, sessionId, heading, fill(body, displayTitle, detail), channels.sound)
    if (channels.sound) playChime(kind === 'complete' ? 'up' : 'down')
  }

  // --- baseline arming -----------------------------------------------------
  /** Seed the watch map without firing: fresh installs and reloads stay quiet. */
  const armBaseline = (): void => {
    watch.clear()
    for (const row of Object.values(list.getSnapshot().byId)) {
      if (row.parentId !== undefined || row.blank) continue
      const outcome = row.projectionValues?.[TURN_OUTCOME_KEY] ?? undefined
      watch.set(row.id, { running: row.running, pending: pendingOf(row.id), completed: completedOf(row.id), outcome })
    }
  }

  // --- feed tick -----------------------------------------------------------
  const check = (): void => {
    const { options, channels } = readState()
    const deliverable = !options.onlyWhenHidden || !visibleAndFocused()
    const now = Date.now()
    const snap = list.getSnapshot()
    const seen = new Set<SessionId>()

    for (const row of Object.values(snap.byId)) {
      if (row.parentId !== undefined || row.blank) continue
      seen.add(row.id)
      const prev = watch.get(row.id)
      const outcome = row.projectionValues?.[TURN_OUTCOME_KEY] ?? undefined
      watch.set(row.id, { running: row.running, pending: pendingOf(row.id), completed: completedOf(row.id), outcome })
      if (prev === undefined) continue

      // Interaction outranks completion: a turn ending ON a question must
      // announce the question, not a completion.
      if (prev.pending === undefined && pendingOf(row.id) !== undefined) {
        if (options.onInteraction && deliverable) {
          deliver(row.id, row.displayTitle, 'interaction', pendingOf(row.id), undefined, channels, now)
        }
        continue
      }

      const finished = prev.running && !row.running && pendingOf(row.id) === undefined
      const completedReminder = !prev.completed && completedOf(row.id)
      if (finished || completedReminder) {
        // The green `completed` reminder often arrives a re-pull AFTER the
        // running-drop already announced the same finish — inside the
        // re-notify window it is a duplicate, not a new completion.
        let shouldFire = finished
        if (!shouldFire) {
          // Any recent terminal announcement (of any outcome kind) makes the
          // green-dot reminder a duplicate of the same finish.
          shouldFire = TERMINAL_KINDS.every((kind) => {
            const last = lastFired.get(`${row.id}:${kind}`)
            return last === undefined || now - last >= COMPLETE_RENOTIFY_MS
          })
        }
        if (shouldFire && options.onComplete && deliverable) {
          // Trust the outcome only when it CHANGED on this very transition —
          // a stale value from an earlier turn would mislabel the announce.
          const fresh = prev.outcome === undefined
            || outcome?.time !== prev.outcome.time
            || outcome?.kind !== prev.outcome.kind
          const announcement = fresh && outcome !== undefined ? classifyFinish(outcome) : 'complete'
          deliver(row.id, row.displayTitle, announcement, undefined, outcome?.errorMessage, channels, now)
        }
      }
    }

    // Forget removed sessions so a re-added id arms fresh instead of comparing
    // against stale pre-removal state.
    for (const id of watch.keys()) {
      if (!seen.has(id)) watch.delete(id)
    }
    // A delivery while the page is visible+focused (notifyOnlyWhenHidden off)
    // must not leave the title flashing: no focus/visibility event will ever
    // arrive to clear it.
    if (visibleAndFocused()) stopTitleFlash()
  }

  armBaseline()
  const disposeFeed = list.subscribe(check)
  const disposeStatus = sessionStatus.subscribe(check)

  return () => {
    disposeFeed()
    disposeStatus()
    stopTitleFlash()
    window.removeEventListener('focus', settleIfBack)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    watch.clear()
    lastFired.clear()
    disposeNotifierResources()
  }
}
