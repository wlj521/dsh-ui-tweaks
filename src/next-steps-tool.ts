/**
 * dsh-ui-tweaks — host half of the message-flow next-step card.
 *
 * Instead of trusting the model to append a hidden fenced block to its prose
 * (a prompt convention it can silently skip), the host exposes a real tool,
 * `suggest_next_steps`. When the model finishes a turn with a useful next step
 * it calls this tool with the turn summary, its follow-up question and 1–4
 * concrete options derived from what actually happened. The browser half reads
 * that call from the conversation flow and renders the card.
 *
 * The tool exists only while `messageFlowEnabled` is on: toggling the setting
 * registers or removes it live (via the settings document event).
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { UI_TWEAKS_SETTINGS_NAMESPACE } from './config.ts'

/** Wire name shared with the browser half (`flowcards.tsx`). */
export const NEXT_STEPS_TOOL_NAME = 'suggest_next_steps'

const TOOL_DESCRIPTION = [
  'Propose next steps for the user after you finish a turn. Call this once at the end of a completed turn when a sensible follow-up exists; the UI shows the summary and options as a "What next?" card. Base every option on what actually happened in this turn, never on generic templates.',
  'Provide: summary (one or two sentences about what you did and what you found), question (what to ask the user, e.g. "接下来想让我先做什么？"), and options (1–4 concrete next steps; the first is the most likely). Each option needs a short button label (≤ 12 characters) and a prompt: the complete request inserted into the input box when the user picks it. Skip the call when the turn failed, was interrupted, or has no meaningful next step.',
].join('\n')

const OPTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    label: { type: 'string', required: true, description: 'Short button label, at most 12 characters.' },
    prompt: { type: 'string', required: true, description: 'Complete follow-up request inserted into the composer when this option is picked.' },
  },
} as const

/** Read the live `messageFlowEnabled` switch from the active settings document. */
function messageFlowEnabled(ctx: Context): boolean {
  const row = ctx.settings.describe().find(candidate => candidate.ns === UI_TWEAKS_SETTINGS_NAMESPACE)
  const value = row?.value as { messageFlowEnabled?: unknown } | undefined
  return value?.messageFlowEnabled === true
}

/** The model-facing tool definition. */
export const nextStepsTool = defineTool({
  name: NEXT_STEPS_TOOL_NAME,
  host: 'independent',
  description: TOOL_DESCRIPTION,
  parameters: {
    summary: { type: 'string', required: true, description: 'One or two sentences summarizing what this turn did and found.' },
    question: { type: 'string', required: true, description: 'The question shown above the options, e.g. 接下来想让我先做什么？' },
    options: {
      type: 'array',
      required: true,
      description: '1–4 concrete next-step options, most likely first.',
      items: OPTION_SCHEMA,
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { shown: { type: 'boolean', required: true } },
    },
    render: (_args, value) => [{
      type: 'text',
      text: value.shown ? 'Next-step options shown to the user.' : 'No next-step options shown.',
    }],
  },
  execute: async (args) => {
    const options = args.options.filter(option => option.label.trim() !== '' && option.prompt.trim() !== '')
    return { shown: args.summary.trim() !== '' && options.length > 0 }
  },
  presentCall: () => ({ card: 'generic', title: 'Suggest next steps', kind: 'other' }),
})

/**
 * Register the next-step tool while `messageFlowEnabled` is on and remove it
 * when the switch is turned off. The returned disposer unregisters everything.
 */
export function installNextStepsTool(ctx: Context): void {
  ctx.inject(['tools'], (toolsCtx) => {
    toolsCtx.effect(() => {
      let disposeTool: (() => void) | undefined
      let disposed = false
      const sync = (): void => {
        if (disposed) return
        const enabled = messageFlowEnabled(ctx)
        if (enabled && disposeTool === undefined) {
          disposeTool = toolsCtx.tools.register(nextStepsTool)
        } else if (!enabled && disposeTool !== undefined) {
          disposeTool()
          disposeTool = undefined
        }
      }
      const off = ctx.on('settings/document-updated', () => { sync() })
      sync()
      // settings.describe() only lists ACTIVE plugin entries: inside apply()
      // our own fiber is still LOADING, so the first synchronous read sees
      // "off". Reconcile once the plugin fiber is active, but ignore the
      // continuation if this effect was disposed while the await was pending.
      void ctx.fiber.await().then(
        () => { sync() },
        (error: unknown) => {
          if (disposed) return
          ctx.logger.warn('[dsh-ui-tweaks] next-steps tool initial sync failed: %s', error instanceof Error ? error.message : String(error))
        },
      )
      return () => {
        disposed = true
        off()
        disposeTool?.()
        disposeTool = undefined
      }
    }, 'dsh-ui-tweaks: next-steps tool')
  })
}
