/**
 * dsh-ui-tweaks — message-flow task cards (browser half).
 *
 * Everything in this module is registered only while `messageFlowEnabled` is
 * on, and torn down again when it is turned off:
 *
 *  - a custom Conversation node (kind `dsh-ui-tweaks-todo-flow`) folds every
 *    durable `todo/write` snapshot and renders the task checklist right in the
 *    chat flow. Every item stays visible with its state: in-progress spinner,
 *    completed tick inside the circle, pending dashed circle. The whole card
 *    only disappears once every task is completed. While this feature is on
 *    it also shadows DSH's own `conversation-todo-dock` in the input dock.
 *  - a `conversation.chat.turnTail` entry adds the model-authored next-step
 *    card after the latest completed turn. The model calls the
 *    `suggest_next_steps` tool (registered on the host while this feature is
 *    on, with its tool row hidden) carrying the turn summary, question and
 *    chosen options. Only the newest turn's card renders: once the user
 *    replies, the previous card hides. Its buttons call the standard
 *    `inputActions.setDraft(prompt)` so the prompt lands in the real
 *    composer; Enter then submits through DSH's native path. With an empty
 *    composer, Tab fills the same prompt while the card is visible.
 *
 * Both are ordinary extension points: `ctx.uiConversation.events.register`
 * plus `conversation.chat.node` for the checklist, and the public
 * `conversation.chat.turnTail` list slot for the suggestion card.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ConversationNodeDefinition,
  ConversationViewNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatConversationViewNode, ChatNodeViewProps, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
// Type-only: activates the `tool.call.toolview` keyed slot this module shadows.
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import type { TodoItem } from '@deepseek-ai/dsh-tool-todo/client'
import { latestTodoFlowKey, parseFlowNextSteps, summarizeFlowTodos } from './flowcards-model.ts'

/** The custom Chat node kind and the two slot-registration ids. */
export const TODO_FLOW_KIND = 'dsh-ui-tweaks-todo-flow'
const NEXT_STEPS_ID = 'dsh-ui-tweaks-next-steps'
/** Wire name of the host tool that carries the model's next-step payload. */
const NEXT_STEPS_TOOL_NAME = 'suggest_next_steps'
const FLOW_LOCALE_NS = 'ui-tweaks'

/** Payload of the custom todo-flow Chat node. */
export interface TodoFlowData {
  readonly todos: readonly TodoItem[]
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    'dsh-ui-tweaks-todo-flow': TodoFlowData
  }
}

/**
 * Newest todo-flow node per materialized-node array. `snapshot.nodes.values()`
 * returns the same cached array until a node changes, so every todo-flow view
 * in one snapshot shares a single scan instead of each scanning every node.
 */
const latestTodoKeyCache = new WeakMap<readonly ChatConversationViewNode[], string | null>()

function latestTodoKey(snapshot: ChatSnapshot): string | undefined {
  const nodes = snapshot.nodes.values()
  const cached = latestTodoKeyCache.get(nodes)
  if (cached !== undefined) return cached ?? undefined
  const latest = latestTodoFlowKey(nodes, TODO_FLOW_KIND) ?? null
  latestTodoKeyCache.set(nodes, latest)
  return latest ?? undefined
}

/**
 * One durable `todo/write` snapshot = one Conversation node in the chat flow.
 * The node keeps the snapshot written by that event; the view reads the live
 * `todos` projection so the newest node always shows the current list.
 */
export const todoFlowDefinition: ConversationNodeDefinition<TodoFlowData> = {
  kind: TODO_FLOW_KIND,
  target: 'chat',
  match: event => event.type === 'todo/write' ? { id: String(event.seq), role: 'start' } : null,
  start: (_context, match) => {
    if (match.event.type !== 'todo/write') throw new Error('todo-flow requires todo/write')
    return { todos: match.event.data.todos }
  },
  update: context => context.state,
  buildViewNode: context => {
    if (context.state === undefined) return null
    const at = context.start ?? context.matches[0]
    if (at === undefined) return null
    return {
      key: context.key,
      kind: context.kind,
      id: context.id,
      target: 'chat',
      anchorSeq: at.event.seq,
      location: at.location,
      visibility: 'visible',
      groupTree: 'turn',
      data: context.state,
    } as unknown as ConversationViewNode
  },
}

/** Locale keys this module reads from the plugin's own `ui-tweaks` namespace. */
type FlowTranslate = (key: string) => string

/** Slot props of the custom todo-flow node view. */
type TodoFlowNodeViewProps = Omit<ChatNodeViewProps<typeof TODO_FLOW_KIND>, 't'> & { t: FlowTranslate }

type TodoStatus = 'pending' | 'in_progress' | 'completed'

/** Crisp 20px SVG status glyph shared by every message-flow task row. */
function TodoStatusIcon({ status, label }: { status: TodoStatus; label: string }) {
  return (
    <span className={`dut-flow-todo-icon is-${status}`} role="img" aria-label={label}>
      <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
        {status === 'pending' && <circle className="ring" cx="10" cy="10" r="7.6" />}
        {status === 'in_progress' && (
          <>
            <circle className="track" cx="10" cy="10" r="7.6" />
            <circle className="arc" cx="10" cy="10" r="7.6" />
          </>
        )}
        {status === 'completed' && (
          <>
            <circle className="ring" cx="10" cy="10" r="7.6" />
            <path className="check" d="M6.2 10.4l2.5 2.5 5-5.2" />
          </>
        )}
      </svg>
    </span>
  )
}

/**
 * Every todo/write node stays mounted, but only the newest one mounts the
 * card: older snapshots belong to past steps and would duplicate the list.
 * The newest-node lookup itself is shared and cached per snapshot, so this
 * outer view does O(1) work after the first selector of a snapshot.
 */
function TodoFlowNodeView(props: TodoFlowNodeViewProps) {
  const { node, useChat } = props
  const isNewest = useChat(snapshot => latestTodoKey(snapshot) === node.key)
  if (!isNewest) return null
  return <NewestTodoFlowCard {...props} />
}

/** The newest todo-flow node is the only one that subscribes to `todos`. */
function NewestTodoFlowCard({ node, useProjection, t }: TodoFlowNodeViewProps) {
  // Read the current projection (not only the event's frozen snapshot): when
  // the latest todo_write changes the list, this newest node carries the
  // current checklist.
  const todos = useProjection('todos')
  const summary = summarizeFlowTodos(todos ?? node.data.todos)
  if (summary === null) return null
  return (
    <section className="dut-flow-todo" data-testid="dut-flow-todo" aria-label={t('flowTodoTitle')}>
      <ul className="dut-flow-todo-list">
        {summary.items.map(item => {
          const status = item.status === 'completed' ? 'completed' : item.status === 'in_progress' ? 'in_progress' : 'pending'
          const statusText = t(status === 'completed' ? 'flowTodoStatusCompleted' : status === 'in_progress' ? 'flowTodoStatusInProgress' : 'flowTodoStatusPending')
          return (
            <li className="dut-flow-todo-item" data-status={status} key={item.content}>
              <TodoStatusIcon status={status} label={statusText} />
              <span className="dut-flow-todo-content">{item.content}</span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** Slot props of the `conversation.chat.turnTail` suggestion card. */
type NextStepsCardProps = PropsRuntime<'conversation.chat.turnTail'> & { t: FlowTranslate }

/** Structural view of one tool-call chat node's root block. */
interface ToolCallRootLike {
  readonly name?: string
  readonly argsRaw?: string
  readonly call?: { readonly name?: string; readonly argsRaw?: string } | null
}

/**
 * The next-step suggestion card rendered after the latest completed turn.
 * Its summary, question and option labels/prompts all come from the
 * `suggest_next_steps` tool call the model made in this turn.
 */
export function NextStepsCard(props: NextStepsCardProps) {
  const { turn, useChat } = props
  // Every loaded turn has a turn-tail, but only the newest turn needs the
  // card's heavier hooks (node lookup, input subscription, keydown listener).
  // Old turns stop at this O(1) selector and mount nothing else.
  const isLatest = useChat(snapshot => snapshot.timeline.turnOrder.at(-1) === turn.turn)
  if (!isLatest) return null
  return <LatestNextStepsCard {...props} />
}

/** The only turn-tail instance that scans nodes and subscribes to the input. */
function LatestNextStepsCard({ turn, useChat, useInput, inputActions, t }: NextStepsCardProps) {
  const readArgsRaw = useCallback((snapshot: ChatSnapshot) => {
    // Only this turn's nodes are relevant: locations.getTurn returns its
    // ordered node keys, so walk backwards to the last suggest_next_steps call
    // instead of scanning every node in the whole loaded conversation.
    const keys = snapshot.locations.getTurn(turn.turn)
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const node = snapshot.nodes.get(keys[index] as string)
      if (node?.kind !== 'tool-call') continue
      const root = (node.data as { readonly root?: ToolCallRootLike }).root
      if (root === undefined) continue
      const name = root.name ?? root.call?.name
      if (name !== NEXT_STEPS_TOOL_NAME) continue
      const raw = root.argsRaw ?? root.call?.argsRaw
      if (typeof raw === 'string' && raw.trim() !== '') return raw
    }
    return ''
  }, [turn.turn])
  // Stable selector: typing in the composer re-renders this card (draft is a
  // hook input) but the unchanged chat snapshot reuses the memoized lookup.
  const argsRaw = useChat(readArgsRaw)
  const next = useMemo(() => parseFlowNextSteps(argsRaw), [argsRaw])
  const draft = useInput(state => state.draft) ?? ''
  const [closed, setClosed] = useState(false)
  // Show the card as soon as the model has made the call; if this turn ends
  // abnormally (error/aborted) the ended-but-not-completed state hides it.
  const endedWell = turn.end === undefined || turn.end.data.reason.kind === 'completed'
  const visible = endedWell && next !== null

  // Tab fills the first suggestion only while (a) this card is showing and
  // (b) the composer is empty and actually focused. It is scoped to the
  // editable element so Tab keeps its normal focus behavior everywhere else.
  useEffect(() => {
    if (!visible || next === null || draft !== '') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
      if (event.defaultPrevented) return
      const active = document.activeElement as HTMLElement | null
      if (active === null || active.isContentEditable !== true) return
      event.preventDefault()
      inputActions.setDraft(next.options[0]?.prompt ?? '')
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => { document.removeEventListener('keydown', onKeyDown, true) }
  }, [visible, draft, inputActions, next])

  if (!visible || next === null || closed) return null

  return (
    <section className="dut-flow-next" data-testid="dut-flow-next-steps" aria-label={next.question || t('flowNextStepQuestion')}>
      <button
        type="button"
        className="dut-flow-next-close"
        aria-label={t('flowNextStepClose')}
        title={t('flowNextStepClose')}
        onClick={() => { setClosed(true) }}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
        </svg>
      </button>
      <p className="dut-flow-next-summary">{next.summary}</p>
      <p className="dut-flow-next-question">{next.question || t('flowNextStepQuestion')}</p>
      <div className="dut-flow-next-offers">
        {next.options.map((option, index) => (
          <button
            key={option.label}
            type="button"
            className={'dut-flow-next-offer' + (index === 0 ? ' is-first' : '')}
            title={option.prompt}
            onClick={() => { inputActions.setDraft(option.prompt) }}
          >
            {option.label}
            {index === 0 && <kbd className="dut-flow-next-key">Tab</kbd>}
          </button>
        ))}
      </div>
    </section>
  )
}

/** Renders nothing: the next-step payload is shown by the turn-tail card, not as a tool row. */
function HiddenNextStepsToolRow() {
  return null
}

/** Renders nothing: shadows DSH's input-dock TodoPanel while message-flow cards are on. */
function HiddenNativeTodoDock() {
  return null
}

/**
 * Register every message-flow piece for one enabling lifetime.
 * Call only while `messageFlowEnabled` is on; the returned disposer removes
 * the event definition and all slot entries (the slot injections dispose
 * their own registration callbacks).
 */
export function installMessageFlowCards(ctx: ClientContext): () => void {
  const disposers: Array<() => void> = []
  const style = document.createElement('style')
  style.setAttribute('data-dsh-ui-tweaks', 'message-flow')
  style.textContent = MESSAGE_FLOW_CSS
  document.head.appendChild(style)
  disposers.push(() => { style.remove() })
  disposers.push(ctx.uiConversation.events.register(todoFlowDefinition))
  disposers.push(ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: TODO_FLOW_KIND,
    locale: FLOW_LOCALE_NS,
  }, TodoFlowNodeView as never)))
  disposers.push(ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail',
    id: NEXT_STEPS_ID,
    order: 40,
    locale: FLOW_LOCALE_NS,
  }, NextStepsCard as never)))
  disposers.push(ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: NEXT_STEPS_TOOL_NAME,
    locale: FLOW_LOCALE_NS,
  }, HiddenNextStepsToolRow as never)))
  disposers.push(ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'todo',
    order: 0,
    priority: -1,
  }, HiddenNativeTodoDock as never)))
  return () => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
  }
}

/** CSS for both message-flow cards, appended once per enabling lifetime. */
export const MESSAGE_FLOW_CSS = `
.dut-flow-todo,
.dut-flow-next {
  box-sizing: border-box;
  width: 100%;
  margin: 8px 0 6px;
  padding: 16px 20px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 14px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.03);
}
.dut-flow-todo { padding: 12px 18px; }
.dut-flow-todo-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.dut-flow-todo-item { display: flex; align-items: center; gap: 12px; min-width: 0; }
.dut-flow-todo-icon { flex: none; width: 20px; height: 20px; display: inline-flex; align-items: center; justify-content: center; }
.dut-flow-todo-icon svg { display: block; width: 20px; height: 20px; overflow: visible; }
.dut-flow-todo-icon circle { fill: none; }
.dut-flow-todo-icon.is-pending .ring { stroke: var(--dsw-alias-label-tertiary); stroke-width: 1.5; stroke-dasharray: 2.2 3.1; stroke-linecap: round; }
.dut-flow-todo-icon.is-in_progress .track { stroke: color-mix(in srgb, var(--dsw-alias-label-tertiary) 22%, transparent); stroke-width: 1.8; }
.dut-flow-todo-icon.is-in_progress .arc { stroke: var(--dsw-alias-label-secondary); stroke-width: 1.8; stroke-linecap: round; stroke-dasharray: 15 50; }
.dut-flow-todo-icon.is-in_progress svg { animation: dut-flow-todo-spin 1.1s linear infinite; transform-origin: 50% 50%; }
.dut-flow-todo-icon.is-completed .ring { stroke: var(--dsw-alias-label-tertiary); stroke-width: 1.5; }
.dut-flow-todo-icon.is-completed .check { fill: none; stroke: var(--dsw-alias-label-primary); stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
.dut-flow-todo-content { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@keyframes dut-flow-todo-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .dut-flow-todo-icon.is-in_progress svg { animation-duration: 2.4s; } }
.dut-flow-next { position: relative; padding-right: 48px; }
.dut-flow-next-close { position: absolute; top: 14px; right: 14px; display: grid; place-items: center; width: 24px; height: 24px; padding: 0; border: none; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; }
.dut-flow-next-close:hover { background: var(--dsw-alias-bg-hover, rgba(0,0,0,.05)); color: var(--dsw-alias-label-primary); }
.dut-flow-next-close svg { display: block; width: 16px; height: 16px; }
.dut-flow-next-close path { fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; }
.dut-flow-next-summary { margin: 0 0 8px; white-space: pre-wrap; color: var(--dsw-alias-label-secondary); }
.dut-flow-next-question { margin: 0 0 12px; font-weight: 400; }
.dut-flow-next-offers { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.dut-flow-next-offer { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; border: 1px solid transparent; border-radius: 10px; padding: 5px 12px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; line-height: 1.7; }
.dut-flow-next-offer:hover { filter: brightness(0.97); }
.dut-flow-next-offer.is-first { background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); }
.dut-flow-next-key { display: inline-flex; align-items: center; padding: 0 5px; border: 1px solid color-mix(in srgb, currentColor 35%, transparent); border-radius: 5px; font-family: inherit; font-size: 11px; line-height: 16px; font-weight: 400; opacity: 0.85; }
`
