/**
 * dsh-ui-tweaks — pure model helpers for the message-flow task cards.
 *
 * The `todo_write` projection is a whole-list snapshot maintained by
 * @deepseek-ai/dsh-tool-todo. The message-flow task list keeps every item
 * visible with its state (in progress → spinner, completed → tick, pending →
 * dashed circle) and renders nothing only after every item is completed.
 *
 * The next-step card reads the arguments of the model's `suggest_next_steps`
 * tool call for this turn: the summary, the question, and the model-chosen
 * options. These pure parsers are unit-tested.
 */

/** One item as it appears in the `todos` session projection. */
export interface FlowTodoItem {
  readonly content: string
  readonly status?: string
}

/** The full visible snapshot: every item stays until the whole list is done. */
export interface FlowTodoSummary {
  readonly items: readonly FlowTodoItem[]
  readonly total: number
  readonly completed: number
  readonly inProgress: number
  readonly pending: number
}

/**
 * Prepare one todo snapshot for the message-flow card.
 * Returns null when there is nothing to show: an empty/absent list or a list
 * whose every item is completed ("所有任务完成之后才会整体消失").
 */
export function summarizeFlowTodos(
  todos: readonly FlowTodoItem[] | null | undefined,
): FlowTodoSummary | null {
  const items = todos ?? []
  if (items.length === 0) return null
  let completed = 0
  let inProgress = 0
  let pending = 0
  for (const item of items) {
    if (item.status === 'completed') completed += 1
    else if (item.status === 'in_progress') inProgress += 1
    else pending += 1
  }
  if (completed === items.length) return null
  return { items, total: items.length, completed, inProgress, pending }
}

/** Minimal chat-node fields needed to pick the newest todo-flow node. */
export interface FlowTodoNodeRef {
  readonly key: string
  readonly kind: string
  readonly anchorSeq: number
}

/**
 * Pick the key of the newest todo-flow node among the materialized chat nodes.
 * The browser half caches this per `nodes.values()` array, so every todo-flow
 * view shares one scan per snapshot instead of scanning all nodes itself.
 */
export function latestTodoFlowKey(
  nodes: readonly FlowTodoNodeRef[],
  kind: string,
): string | undefined {
  let newest: FlowTodoNodeRef | undefined
  for (const candidate of nodes) {
    if (candidate.kind !== kind) continue
    if (newest === undefined || candidate.anchorSeq >= newest.anchorSeq) newest = candidate
  }
  return newest?.key
}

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
