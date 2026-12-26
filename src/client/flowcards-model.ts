/**
 * dsh-ui-tweaks — pure model helpers for the message-flow next-step card.
 *
 * The next-step card reads the arguments of the model's `suggest_next_steps`
 * tool call for this turn: the summary, the question, and the model-chosen
 * options. These pure parsers are unit-tested.
 */

/** One clickable next-step option supplied by the model. */
export interface FlowNextStepOption {
  readonly label: string
  readonly prompt: string
}

/** The model-authored next-step payload read from its `suggest_next_steps` tool call. */
export interface FlowNextSteps {
  readonly summary: string
  /** The model's question, empty when it did not supply one. */
  readonly question: string
  readonly options: readonly FlowNextStepOption[]
}

/**
 * Parse the JSON arguments of the `suggest_next_steps` tool call.
 * Returns null when the raw text is absent, malformed, or carries no usable
 * summary/option. Malformed input is ignored rather than guessed.
 */
export function parseFlowNextSteps(rawText: string | null | undefined): FlowNextSteps | null {
  if (typeof rawText !== 'string' || rawText.trim() === '') return null
  let raw: unknown
  try {
    raw = JSON.parse(rawText)
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const summary = typeof record.summary === 'string' ? record.summary.trim() : ''
  const question = typeof record.question === 'string' ? record.question.trim() : ''
  if (summary === '' || !Array.isArray(record.options)) return null
  const options: FlowNextStepOption[] = []
  for (const candidate of record.options) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue
    const option = candidate as Record<string, unknown>
    const label = typeof option.label === 'string' ? option.label.trim() : ''
    const prompt = typeof option.prompt === 'string' ? option.prompt.trim() : ''
    if (label === '' || prompt === '') continue
    options.push({ label, prompt })
  }
  if (options.length === 0) return null
  return { summary, question, options }
}
