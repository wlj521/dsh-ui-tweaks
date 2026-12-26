/**
 * dsh-ui-tweaks — GitBar (browser half).
 *
 * Git integration for the conversation UI, all riding DSH-native surfaces:
 *
 * - **branch chip** (`conversation.session.header.actions`, beside the
 *   title): current branch; opens a popup with local/remote branches, a
 *   new-branch field, and the commit graph.
 * - **diff** (right-sidebar tab): the changed-file list and per-file
 *   diff (changed hunks by default, whole file on toggle) in the same
 *   sidebar, keeping its commit band at the foot so committing works from
 *   the tab.
 *
 * Opening the project in external apps is DSH's own `open-in-app` header
 * button now, so this plugin no longer ships one.
 *
 * All colors ride the DSH theme tokens (`--dsw-alias-*`), so light and dark
 * both work. Each entry renders nothing when the setting is off; the diff tab
 * shows a not-a-repo note when the session has no git repository.
 * @module dsh-ui-tweaks/client/gitbar
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SettingsClient } from './index.tsx'
import { RouteError, requestJson } from './transport.ts'
import { layoutDiffRows, visibleDiffRange } from './diffwindow.ts'
import { GRAPH_LANE_W, GRAPH_ROW_H, layoutCommitGraph } from './graphlayout.ts'
import type { GraphRow } from './graphlayout.ts'
import { SelectMenu } from './select-menu.tsx'

/** Route prefix matching the host half (src/git-web.ts). */
const GIT_ROUTE = '/_dsh/ui-tweaks/git'

/** Poll interval for the status snapshot, in ms. */
const POLL_MS = 10000

/** Width and trigger gap of the header branch popup (kept in sync with CSS). */
const BRANCH_POP_WIDTH = 300
const BRANCH_POP_GAP = 8

/** Default cap of the file list while its height is still automatic, in px. */
const FILES_AUTO_MAX = 150
/** Floors for the two resizable diff-panel sections, in px. */
const MIN_FILES_H = 30
const MIN_DIFF_H = 60
const MIN_COMMIT_H = 62
/** Share of the panel a dragged section may never exceed, so the diff survives. */
const SECTION_MAX = '45%'

/** Locale keys the GitBar reads off the `ui-tweaks` dictionary. */
type GitBarLabelKey =
  | 'commitMessage' | 'diffFiles' | 'branchLocal' | 'branchRemote' | 'branchNew'
  | 'branchNewPlaceholder' | 'branchCreate' | 'diffView' | 'diffOnly' | 'diffFull'
  | 'commitTitle' | 'commitPlaceholder' | 'commitHint' | 'commitWillCommit' | 'commitViewDiff'
  | 'commitEmpty' | 'commitCancel' | 'commitSubmit' | 'commitSubmitPush'
  | 'commitBusy'
  | 'diffResizeFiles' | 'diffResizeCommit'
  | 'dirty' | 'clean' | 'noChanges' | 'loading' | 'branchDelete' | 'branchDeleteConfirm'
  | 'includeFile' | 'excludeFile' | 'branchPushRemote' | 'branchPull' | 'branchRename'
  | 'tagsTitle' | 'tagCreate' | 'tagCreatePlaceholder' | 'tagMessagePlaceholder' | 'tagPush' | 'tagDelete' | 'tagCommitPlaceholder'
  | 'branchRemoteDelete' | 'branchFrom' | 'branchFromHead' | 'branchGraph'
  | 'branchRefresh' | 'branchCancel' | 'graphTitle'
  | 'graphColGraph' | 'graphColCommit' | 'graphColSubject' | 'graphColAuthor' | 'graphColDate'
  | 'notRepo'

type Translate = (key: GitBarLabelKey) => string

interface GitFileChange {
  path: string
  status: string
  added: number
  deleted: number
  untracked: boolean
}

interface GitSnapshot {
  isRepo: boolean
  /** Server could not resolve the target to a cwd — transient (the host is
   *  still materializing its session/workspace store right after a restart).
   *  Never cached as final; the client retries on a short backoff. */
  unresolved?: boolean
  cwd?: string
  branch: string | null
  detachedHead?: string
  upstream?: string
  ahead: number
  behind: number
  hasRemote: boolean
  clean: boolean
  files: GitFileChange[]
  totalAdded: number
  totalDeleted: number
}

interface GitBranches {
  current: string | null
  local: string[]
  remote: string[]
}

/** One tag: its name plus the commit it points at. */
interface GitTag {
  name: string
  hash: string
  subject: string
}

/** Tag enumeration returned by the `git/tags` endpoint (newest first). */
interface GitTags {
  tags: GitTag[]
}

/** One commit row of the graph dialog. `parents` is optional: the server half
 *  loads once at host boot while this bundle is served fresh, so a just-updated
 *  client can briefly talk to a pre-parents server. */
interface GitGraphCommit {
  parents?: string[]
  fullHash: string
  hash: string
  subject: string
  author: string
  date: string
  dateRelative: string
  refs: string
}

/** Git commit graph table returned by the `git/graph` endpoint. */
interface GitGraph {
  commits: GitGraphCommit[]
  truncated: boolean
}

/** One row's graph drawing: lane segments plus the commit dot. */
function GraphCell(props: { row: GraphRow; lanes: number }) {
  const width = Math.max(props.lanes, 1) * GRAPH_LANE_W
  const cx = (lane: number): number => lane * GRAPH_LANE_W + GRAPH_LANE_W / 2
  const half = GRAPH_ROW_H / 2
  return (
    <svg width={width} height={GRAPH_ROW_H} viewBox={`0 0 ${width} ${GRAPH_ROW_H}`} aria-hidden focusable="false">
      {props.row.edges.map((edge, index) => {
        const key = `${edge.kind}:${edge.from}>${edge.to}:${index}`
        if (edge.kind === 'pass') {
          return <line key={key} x1={cx(edge.from)} y1={0} x2={cx(edge.to)} y2={GRAPH_ROW_H} stroke={edge.color} strokeWidth={2} />
        }
        if (edge.kind === 'in') {
          return <line key={key} x1={cx(edge.from)} y1={0} x2={cx(edge.to)} y2={half} stroke={edge.color} strokeWidth={2} />
        }
        // 'out' — from the dot down to the parent lane: straight when the edge
        // stays in its lane, an S-curve when it forks or merges across lanes.
        const x1 = cx(edge.from)
        const x2 = cx(edge.to)
        if (x1 === x2) {
          return <line key={key} x1={x1} y1={half} x2={x2} y2={GRAPH_ROW_H} stroke={edge.color} strokeWidth={2} />
        }
        const bend = half + (GRAPH_ROW_H - half) * 0.55
        return (
          <path
            key={key}
            d={`M ${x1} ${half} C ${x1} ${bend}, ${x2} ${bend}, ${x2} ${GRAPH_ROW_H}`}
            fill="none"
            stroke={edge.color}
            strokeWidth={2}
            strokeLinecap="round"
          />
        )
      })}
      <circle
        cx={cx(props.row.dot)}
        cy={half}
        r={4}
        fill={props.row.color}
        style={{ stroke: 'var(--dsw-alias-bg-layer-2)', strokeWidth: 1.5 }}
      />
    </svg>
  )
}

interface DiffLine {
  type: 'hunk' | 'add' | 'del' | 'ctx'
  old: number | null
  new: number | null
  text: string
}

interface GitDiffResult {
  path: string
  mode: 'hunk' | 'full'
  lines: DiffLine[]
  truncated: boolean
}

/**
 * Fixed diff row heights, in px. They MUST match the `.gbar-line` rules in
 * `GITBAR_CSS`: the virtualizer maps scrollTop to a row index with them.
 */
/** `.gbar-diff` vertical padding, in px (see GITBAR_CSS). */
const DIFF_PAD_Y = 8
/** Rows rendered beyond the viewport on each side. */
const DIFF_OVERSCAN = 8

/**
 * Windowed diff body. The full-file view can reach 20000 lines (60000
 * elements), which made the first paint and every scroll janky. Only the
 * visible slice is mounted; the skipped space is held by a spacer so the
 * scrollbar still reflects the whole file.
 */
const DiffView = memo(function DiffView({ lines, truncated, resetKey }: {
  lines: DiffLine[]
  truncated: boolean
  /** File+mode identity: scrolling resets when it changes, but not on refresh. */
  resetKey: string
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const frameRef = useRef(0)
  const resetKeyRef = useRef(resetKey)
  const [range, setRange] = useState<{ start: number; end: number }>({ start: 0, end: 160 })

  const layout = useMemo(() => layoutDiffRows(lines.map(line => line.type)), [lines])
  const { tops, total } = layout
  const footer = truncated ? 40 : 0

  const measure = useCallback(() => {
    const el = scrollRef.current
    if (el === null) return
    const next = visibleDiffRange(layout, lines.length, el.scrollTop, el.clientHeight, DIFF_PAD_Y, DIFF_OVERSCAN)
    setRange(current => (current.start === next.start && current.end === next.end ? current : next))
  }, [layout, lines.length])

  useEffect(() => {
    measure()
    const el = scrollRef.current
    if (el === null) return
    // The panel is resizable (splitter drag) and the sidebar can reflow.
    const observer = new ResizeObserver(() => { measure() })
    observer.observe(el)
    return () => { observer.disconnect() }
  }, [measure])

  useEffect(() => {
    if (resetKeyRef.current === resetKey) return
    resetKeyRef.current = resetKey
    if (scrollRef.current !== null) scrollRef.current.scrollTop = 0
    measure()
  }, [resetKey, measure])

  useEffect(() => () => {
    if (frameRef.current !== 0) window.cancelAnimationFrame(frameRef.current)
  }, [])

  const onScroll = (): void => {
    if (frameRef.current !== 0) return
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = 0
      measure()
    })
  }

  return (
    <div className="gbar-diff" ref={scrollRef} onScroll={onScroll}>
      <div
        style={{
          paddingTop: tops[range.start] ?? 0,
          paddingBottom: Math.max(0, total - (tops[range.end] ?? total)) + footer,
        }}
      >
        {lines.slice(range.start, range.end).map((line, index) => (
          <div key={range.start + index} className={'gbar-line gbar-' + line.type}>
            <span className="gbar-ln">{line.old ?? ''}</span>
            <span className="gbar-ln">{line.new ?? ''}</span>
            <span className="gbar-code">{line.text}</span>
          </div>
        ))}
        {truncated ? <div className="gbar-empty" style={{ minHeight: 0, height: footer }}>…</div> : null}
      </div>
    </div>
  )
})

/**
 * Git reads and mutations. Never retried: `commit` / `push` / `pull` / branch
 * and tag operations are not replayable, so a gateway blip must surface rather
 * than risk running the same mutation twice.
 */
function apiGet<T>(path: string): Promise<T> {
  return requestJson<T>(path)
}

function apiPost<T>(path: string, payload: unknown): Promise<T> {
  return requestJson<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

/**
 * Where git ops resolve their working directory: a real session id, or the
 * stable workspace id for the hero/new-session screen (which has no
 * materialized session yet — the server resolves that workspace's path
 * instead). `ws` is the legacy workspace-title fallback for callers that only
 * know the display name.
 */
export interface GitTarget { session?: string; ws?: string; wsId?: string }

/**
 * Subscribe to just `gitBarEnabled`. Subscribing to the whole settings snapshot
 * made every unrelated toggle (chime, theme, cache-hit decimals) re-render all
 * four GitBar seats; a derived primitive is compared with Object.is, so these
 * components now only re-render when the flag itself changes.
 */
function useGitBarEnabled(controller: SettingsClient): boolean {
  const read = useCallback(() => controller.getSnapshot().value?.gitBarEnabled ?? true, [controller])
  return useSyncExternalStore(controller.subscribe, read, read)
}

function targetQuery(t: GitTarget): string {
  if (t.session !== undefined) return `session=${encodeURIComponent(t.session)}`
  if (t.wsId !== undefined) return `wsId=${encodeURIComponent(t.wsId)}`
  if (t.ws !== undefined) return `ws=${encodeURIComponent(t.ws)}`
  return ''
}

// ---------------------------------------------------------------------------
// GitBar styles — DSH theme tokens only (light + dark).
// ---------------------------------------------------------------------------

export const GITBAR_CSS = `
/* DSH does not force border-box globally; normalize it for the whole GitBar
   subtree (including the body-portaled panels/modal), or widths overflow. */
.gbar,.gbar *,.gbar-pop,.gbar-pop *,.gbar-view,.gbar-view *,.gbar-modal-wrap,.gbar-modal-wrap *,.gbar-notice,.gbar-notice *{box-sizing:border-box}
/* Anchor around each pill inside the composer tool row
   (conversation.input.left / .right): the branch pill's containing block, so
   its popup opens from the pill itself. flex:0 1 auto + min-width:0 let the
   pill compress when the row is squeezed instead of spilling over neighbours. */
.gbar{position:relative;display:inline-flex;align-items:center;gap:6px;flex:0 1 auto;min-width:0}
/* Pills match the input bar's resident chrome (access mode / model select):
   28px tall, fully-rounded, transparent at rest with a soft hover fill.
   overflow:hidden clips the pill's content while it compresses. */
.gbar-pill{
  display:inline-flex;align-items:center;gap:6px;
  height:28px;padding:0 8px;min-width:0;overflow:hidden;
  background:transparent;
  border:none;
  border-radius:24px;
  color:var(--dsw-alias-label-secondary);
  font:inherit;font-size:13px;font-weight:500;line-height:20px;
  cursor:pointer;
  transition:background .15s ease;
  white-space:nowrap;
  -webkit-user-select:none;user-select:none;
}
.gbar-pill:hover{background:var(--dsw-alias-interactive-bg-hover)}
.gbar-pill:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}
/* Long branch names ellipsize instead of stretching the row. */
.gbar-pill .gbar-branch{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;max-width:140px}
/* Icons match the resident access-mode trigger exactly: 14px, full color,
   no fade, and box-centered (same vertical centre as the access icon). */
.gbar-pill .gbar-ico{width:14px;height:14px;flex:none;opacity:1}
.gbar-pill .gbar-caret{font-size:8px;color:var(--dsw-alias-label-tertiary);margin-left:1px}
.gbar-pill .gbar-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-warn-primary);flex:none}
.gbar-pill .gbar-add{color:var(--dsw-alias-state-success-primary);font-weight:600;font-variant-numeric:tabular-nums}
.gbar-pill .gbar-del{color:var(--dsw-alias-state-error-primary);font-weight:600;font-variant-numeric:tabular-nums}
.gbar-pill .gbar-meta{color:var(--dsw-alias-label-secondary)}
.gbar-pill .gbar-hint{color:var(--dsw-alias-label-tertiary);font-weight:400}
.gbar-pill.gbar-active{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-state-business-primary)}
.gbar-pill.gbar-active .gbar-hint{color:var(--dsw-alias-state-business-primary)}
.gbar-pill:disabled{opacity:.5;cursor:default}
/* The composer tool row is an inline-size container (DSH sets
   container-type:inline-size on it), so these container queries track the
   row's actual width. When the stretched diff panel pushes the conversation
   column and the row tightens — the same squeeze that makes the resident
   access / model chrome collapse its labels to icons — the pills follow suit
   instead of ever overlapping their neighbours: first drop the "· K 个文件"
   meta, then go icon-only (before the row gets narrow enough for the branch
   name to collide with the access control). */
@container (max-width: 700px){
  .gbar-pill .gbar-meta{display:none}
}
@container (max-width: 620px){
  .gbar-pill .gbar-text{display:none}
  .gbar-pill .gbar-caret{display:none}
}

/* branch popup — the chip lives in the session HEADER now, so the menu opens
   DOWNWARD (top-anchored, small arrow pointing up). Pinned header (current
   branch + worktree state) and pinned action bar surround a freely scrolling
   branch list. */
.gbar-pop{
  position:absolute;left:0;top:calc(100% + 8px);z-index:120;
  width:300px;
  background:var(--dsw-alias-bg-layer-1);
  border:1px solid var(--dsw-alias-border-l2);border-radius:14px;
  box-shadow:var(--dsw-shadow-lv2);
  display:flex;flex-direction:column;overflow:hidden;
  animation:gpop-down .16s cubic-bezier(.32,.72,0,1);
}
/* Header popup is portalled to <body>: the host's titleCluster clips its own
   children (overflow:clip, hit testing included), so anchoring an absolute
   popup inside the header capsule would paint it outside the clip forever. */
.gbar-pop.gbar-pop-fixed{position:fixed;left:auto;top:auto}
@keyframes gpop-down{from{opacity:0;transform:translateY(-5px)}to{opacity:1;transform:none}}
.gbar-pop-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-module-platform)}
.gbar-pop-head .gbar-bicon{width:14px;height:14px;flex:none}
.gbar-pop-head .gbar-curname{display:flex;align-items:center;gap:7px;min-width:0;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.gbar-pop-head .gbar-curname .gbar-bicon{color:var(--dsw-alias-state-business-primary)}
.gbar-pop-head .gbar-curname>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gbar-pop-head .gbar-state{margin-left:auto;flex:none;display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.gbar-pop-head .gbar-dot{width:6px;height:6px;border-radius:50%;flex:none}
.gbar-pop-head .gbar-dot.gbar-dirty{background:var(--dsw-alias-state-warn-primary)}
.gbar-pop-head .gbar-dot.gbar-clean{background:var(--dsw-alias-state-success-primary)}
/* Pull-current-branch icon button at the popup header's right edge; hidden
   entirely when the branch has no upstream (nothing to pull from). */
.gbar-pop-head .gbar-pull{flex:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border:none;border-radius:7px;padding:0;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:background .12s ease,color .12s ease}
.gbar-pop-head .gbar-pull svg{width:13px;height:13px;display:block}
.gbar-pop-head .gbar-pull:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.gbar-pop-head .gbar-pull:disabled{opacity:.5;cursor:default}
.gbar-pop-body{max-height:min(330px,calc(100vh - 250px));overflow-y:auto;padding:3px 6px 5px;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-tertiary) 35%,transparent) transparent}
.gbar-pop-body::-webkit-scrollbar{width:5px}
.gbar-pop-body::-webkit-scrollbar-track{background:transparent}
.gbar-pop-body::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-tertiary) 35%,transparent);border-radius:4px}
.gbar-pop .gbar-sec{display:flex;align-items:center;gap:6px;font-size:10.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);padding:8px 9px 3px}
.gbar-pop .gbar-sec .gbar-count{margin-left:auto;font-size:10px;font-weight:500;letter-spacing:0;line-height:15px;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-module-platform);border-radius:999px;padding:0 7px}
.gbar-pop .gbar-loading{display:flex;align-items:center;justify-content:center;gap:8px;padding:14px 9px;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.gbar-pop .gbar-row{
  display:flex;align-items:center;gap:8px;width:100%;
  padding:6px 8px;border:none;border-radius:8px;
  background:transparent;color:var(--dsw-alias-label-primary);
  font:inherit;font-size:12.5px;cursor:pointer;text-align:left;
  transition:background .12s ease;
}
.gbar-pop .gbar-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.gbar-pop .gbar-row.gbar-cur{color:var(--dsw-alias-state-business-primary);font-weight:600}
.gbar-pop .gbar-row .gbar-bicon{width:13px;height:13px;flex:none;color:var(--dsw-alias-label-tertiary);opacity:.85}
.gbar-pop .gbar-row.gbar-cur .gbar-bicon{color:var(--dsw-alias-state-business-primary);opacity:1}
.gbar-pop .gbar-row .gbar-check{margin-left:auto;color:var(--dsw-alias-state-business-primary);font-weight:700}
.gbar-pop .gbar-row .gbar-rm{flex:none;font-size:10px;line-height:15px;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-module-platform);border-radius:999px;padding:0 7px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:90px}
/* branch row wrapper: main switch button + delete button */
.gbar-pop .gbar-rowwrap{display:flex;align-items:center;gap:2px;border-radius:8px;transition:background .12s ease}
.gbar-pop .gbar-rowwrap:hover{background:var(--dsw-alias-interactive-bg-hover)}
.gbar-pop .gbar-rowwrap .gbar-row{background:transparent}
.gbar-pop .gbar-del{
  flex:none;display:inline-flex;align-items:center;justify-content:center;
  width:26px;height:26px;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);
  font:inherit;font-size:10.5px;cursor:pointer;border-radius:7px;margin-right:4px;
  transition:color .12s ease,background .12s ease;
}
.gbar-pop .gbar-del svg{width:13px;height:13px;display:block}
.gbar-pop .gbar-del:hover{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.gbar-pop .gbar-del.gbar-arm{width:auto;padding:0 8px;color:var(--dsw-alias-state-error-primary);font-weight:600;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
/* rename/create entry beside the delete one — neutral/hover-primary, so the
   eye keeps reading red strictly as "destructive"; also used by the tag rows
   and the graph table (both under .gbar-pop / .gbar-modal scopes) */
.gbar-pop .gbar-ren,.gbar-modal .gbar-ren{
  flex:none;display:inline-flex;align-items:center;justify-content:center;
  width:26px;height:26px;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);
  cursor:pointer;border-radius:7px;margin-right:4px;
  transition:color .12s ease,background .12s ease;
}
.gbar-pop .gbar-ren svg,.gbar-modal .gbar-ren svg{width:13px;height:13px;display:block}
.gbar-pop .gbar-ren:hover,.gbar-modal .gbar-ren:hover{color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent)}
.gbar-pop .gbar-ren:disabled,.gbar-modal .gbar-ren:disabled{opacity:.5;cursor:default}
.gbar-pushrow{display:flex;align-items:center;gap:7px;padding:0 8px 7px}
.gbar-pushrow .gbar-pushlabel{font-size:12px;color:var(--dsw-alias-label-secondary)}
.gbar-pop .gbar-newrow{display:flex;gap:6px;padding:8px 6px 6px}
.gbar-pop input{
  flex:1;min-width:0;height:32px;padding:0 11px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:9px;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);
  font:inherit;font-size:13px;outline:none;
}
.gbar-pop input:focus{border-color:var(--dsw-alias-state-business-primary)}
.gbar-pop input::placeholder{color:var(--dsw-alias-label-tertiary)}
.gbar-mini{
  flex:none;height:32px;padding:0 14px;border:none;border-radius:9px;
  background:var(--dsw-alias-state-business-primary);color:#fff;
  font:inherit;font-size:13px;font-weight:500;cursor:pointer;
}
.gbar-mini:hover{opacity:.92}
.gbar-mini:disabled{opacity:.5;cursor:default}

/* branch popup action entries (new branch / graph) — pinned below the
   scrolling list; the border-top separates it from the body. */
.gbar-actions{display:flex;gap:6px;padding:8px;border-top:1px solid var(--dsw-alias-border-l1)}
.gbar-act{
  flex:1;display:inline-flex;align-items:center;justify-content:center;gap:7px;
  height:34px;border:none;border-radius:10px;
  background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);
  font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;
}
.gbar-act:hover{background:var(--dsw-alias-interactive-bg-hover-solid)}
.gbar-act svg{width:14px;height:14px;opacity:.9;flex:none}
/* base-branch selector (new-branch dialog): the pill stretches across the row
 * (its right edge lines up with the full-width name input above) and its
 * popup pins to the same width. */
.gbar-baserow{display:flex;align-items:center;gap:7px;padding:0}
.gbar-baselabel{font-size:12px;color:var(--dsw-alias-label-secondary);flex:none}
.gbar-modal input{
  width:100%;height:38px;padding:0 13px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:10px;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);
  font:inherit;font-size:13.5px;outline:none;
}
.gbar-modal input:focus{border-color:var(--dsw-alias-state-business-primary)}
.gbar-modal input::placeholder{color:var(--dsw-alias-label-tertiary)}
.gbar-modal .gbar-head{padding-bottom:10px;border-bottom:1px solid var(--dsw-alias-border-l1)}
/* "push to remote" row becomes an inset card so it reads as one option group. */
.gbar-modal .gbar-pushrow{padding:9px 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.gbar-modal .gbar-pushrow .gbar-pushlabel{font-size:12.5px;color:var(--dsw-alias-label-primary)}
.gbar-x:disabled{opacity:.5;cursor:default}
/* commit-graph dialog */
.gbar-modal.gbar-graph-modal{width:min(860px,calc(100vw - 40px));gap:10px}
/* Refresh sits immediately left of close, both pinned to the right edge: the
   refresh takes the auto margin (specificity .gbar-x.gbar-refresh beats the
   .gbar-x override below), close drops it so they stay adjacent. */
.gbar-modal.gbar-graph-modal .gbar-head .gbar-x.gbar-refresh{margin-left:auto}
.gbar-modal.gbar-graph-modal .gbar-head .gbar-x{margin-left:0}
.gbar-modal.gbar-graph-modal .gbar-x svg{width:15px;height:15px;display:block}
.gbar-graph-empty{padding:28px 12px;text-align:center;font-size:13px;color:var(--dsw-alias-label-tertiary)}
.gbar-graph-table{display:flex;flex-direction:column;max-height:min(60vh,540px);overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-2)}
/* Fixed row height so the per-row graph SVGs tile exactly — lane lines must
   read as continuous across rows. Body rows therefore separate by zebra +
   hover only: a 1px border would cut through the lane strokes. */
.gbar-graph-row{display:grid;grid-template-columns:auto 62px 1fr 96px 90px 26px;align-items:center;gap:8px;height:28px;padding:0 12px;transition:background .12s ease}
/* Zebra striping for scanability; the hover rule matches its specificity and
   comes later in the sheet, so pointing at a row still wins. */
.gbar-graph-row:not(.gbar-graph-head):nth-child(odd){background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 35%,transparent)}
.gbar-graph-row:not(.gbar-graph-head):hover{background:var(--dsw-alias-interactive-bg-hover)}
.gbar-graph-head{position:sticky;top:0;background:var(--dsw-alias-bg-module-platform);font-size:10.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);z-index:1;border-bottom:1px solid var(--dsw-alias-border-l1)}
.gbar-c-graph svg{display:block}
.gbar-c-hash code{font-family:var(--dsw-font-markdown-code-font-family,"SF Mono",Consolas,monospace);font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-module-platform);border-radius:6px;padding:2px 6px}
.gbar-c-subject{min-width:0;display:flex;align-items:center;gap:8px}
.gbar-subject{font-size:12.5px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gbar-refs{flex:none;font-size:10.5px;color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);border-radius:999px;padding:1px 8px;white-space:nowrap;max-width:220px;overflow:hidden;text-overflow:ellipsis}
.gbar-c-author{font-size:12px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gbar-c-date{font-size:11.5px;color:var(--dsw-alias-label-tertiary);text-align:right;white-space:nowrap}
/* per-row tag action — hidden until the row is hovered, so the table stays calm */
.gbar-c-tag{display:inline-flex;justify-content:center}
.gbar-c-tag .gbar-ren{opacity:0;transition:opacity .12s ease,color .12s ease,background .12s ease}
.gbar-graph-row:hover .gbar-c-tag .gbar-ren,.gbar-c-tag .gbar-ren:focus-visible{opacity:1}

/* diff view — fills the native conversation-view tab: full height flex
   column; the inner head/body/foot sections keep their own rules. */
.gbar-view{
  position:relative;box-sizing:border-box;height:100%;min-height:0;
  display:flex;flex-direction:column;overflow:hidden;
  /* bg-base instead of bg-layer-1: in dark mode layer-1 (#232324) reads gray
     next to the conversation's base (#151517); base matches it exactly, and in
     light mode both aliases are #fff so nothing changes. */
  background:var(--dsw-alias-bg-base);
  color:var(--dsw-alias-label-primary);
  animation:gbar-in .18s cubic-bezier(.32,.72,0,1);
}
/* empty note (e.g. the diff tab without a git repository) */
.gbar-view-empty{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;
  font-size:12px;color:var(--dsw-alias-label-tertiary)}
/* uncommitted-changes dot in the diff tab chip — warn-primary, the same
   signal the branch chip's tooltip carries, so the dirty state reads on the
   tab strip without opening the tab */
.gbar-tab-dot{display:inline-block;width:6px;height:6px;border-radius:50%;
  background:var(--dsw-alias-state-warn-primary);margin-left:6px;vertical-align:1px;pointer-events:none}
@keyframes gbar-in{from{opacity:0;transform:translateX(14px)}to{opacity:1;transform:none}}
.gbar-side-head{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.gbar-side-head .gbar-title{font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gbar-side-head .gbar-sub{font-size:12px;color:var(--dsw-alias-label-tertiary);flex:none;font-variant-numeric:tabular-nums}
.gbar-side-head .gbar-sub .gbar-a{color:var(--dsw-alias-state-success-primary)}
.gbar-side-head .gbar-sub .gbar-d{color:var(--dsw-alias-state-error-primary)}
.gbar-side-head .gbar-spacer{flex:1}
.gbar-seg{display:inline-flex;padding:3px;gap:2px;border-radius:10px;background:var(--dsw-alias-bg-module-platform);flex:none}
.gbar-seg button{border:none;border-radius:8px;padding:4px 10px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}
.gbar-seg button.gbar-on{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-shadow-lv1)}
.gbar-side-body{flex:1;overflow:hidden;display:flex;flex-direction:column;min-height:0}
/* The three stacked sections (files / diff / commit) are sized by drag: the two
   neighbours carry an explicit inline height and the diff pane absorbs whatever
   is left, so a drag can never overflow the panel. The dividing hairlines are
   painted by the splitters, not by the sections' own borders. */
.gbar-files{flex:none;overflow-y:auto;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-tertiary) 35%,transparent) transparent}
.gbar-files::-webkit-scrollbar{width:5px}
.gbar-files::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-tertiary) 35%,transparent);border-radius:4px}
/* horizontal drag splitters between the sections */
.gbar-vsplit{
  flex:none;position:relative;height:7px;
  cursor:row-resize;touch-action:none;-webkit-user-select:none;user-select:none;
}
.gbar-vsplit::after{
  content:"";position:absolute;left:0;right:0;top:3px;height:1px;
  background:var(--dsw-alias-border-l1);transition:background .15s ease,height .15s ease;
}
.gbar-vsplit:hover::after{background:var(--dsw-alias-border-l2);height:2px}
.gbar-vsplit.gbar-dragging::after{background:var(--dsw-alias-state-business-primary);height:2px}
.gbar-file{
  display:flex;align-items:center;gap:6px;width:100%;
  padding:3px 14px;background:transparent;
}
.gbar-file .gbar-file-main{
  flex:1;min-width:0;display:flex;align-items:center;gap:9px;
  padding:5px 4px;border:none;border-radius:7px;background:transparent;
  color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;cursor:pointer;text-align:left;
}
.gbar-file .gbar-file-main:hover{background:var(--dsw-alias-interactive-bg-hover)}
.gbar-file.gbar-on .gbar-file-main{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 9%,transparent);box-shadow:inset 2px 0 0 var(--dsw-alias-state-business-primary)}
.gbar-file.gbar-excl{opacity:.55}
.gbar-chk{
  flex:none;width:16px;height:16px;padding:0;
  border:1px solid var(--dsw-alias-border-l2);border-radius:5px;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-business-primary);
  font-size:11px;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;
}
.gbar-chk:hover{border-color:var(--dsw-alias-state-business-primary)}
.gbar-chk.gbar-off{color:transparent}
.gbar-file .gbar-st{
  flex:none;min-width:17px;height:17px;padding:0 4px;
  display:inline-flex;align-items:center;justify-content:center;
  font-weight:700;font-size:10.5px;border-radius:5px;
}
.gbar-file .gbar-st.gbar-m{color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 13%,transparent)}
.gbar-file .gbar-st.gbar-a{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 13%,transparent)}
.gbar-file .gbar-st.gbar-d{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}
.gbar-file .gbar-st.gbar-u{color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-module-platform)}
.gbar-file .gbar-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--dsw-font-markdown-code-font-family,"SF Mono",Consolas,monospace);font-size:12px}
/* Directory part dims, filename stays bright — GitHub-style path rendering. */
.gbar-file .gbar-path .gbar-dir{color:var(--dsw-alias-label-tertiary)}
.gbar-file .gbar-nums{flex:none;font-variant-numeric:tabular-nums;font-size:11.5px}
.gbar-file .gbar-nums .gbar-a{color:var(--dsw-alias-state-success-primary)}
.gbar-file .gbar-nums .gbar-d{color:var(--dsw-alias-state-error-primary)}
.gbar-diff{
  flex:1;min-height:0;overflow:auto;
  font-family:var(--dsw-font-markdown-code-font-family,"SF Mono",Consolas,monospace);font-size:12px;line-height:1.7;padding:8px 0;
  scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-tertiary) 35%,transparent) transparent;
}
.gbar-diff::-webkit-scrollbar{width:5px;height:5px}
.gbar-diff::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-tertiary) 35%,transparent);border-radius:4px}
/* Hunk header: a centered pill strip (GitHub-style), gutter numbers hidden but
   still occupying space so the code column stays aligned. */
.gbar-diff .gbar-line.gbar-hunk{background:transparent;height:31px;padding-top:7px;padding-bottom:3px}
.gbar-diff .gbar-line.gbar-hunk .gbar-ln{visibility:hidden}
.gbar-diff .gbar-line.gbar-hunk .gbar-code{color:var(--dsw-alias-state-business-primary)}
/* Fixed heights: DIFF_ROW_H / DIFF_HUNK_H in the virtualizer rely on these. */
.gbar-diff .gbar-line{display:flex;align-items:center;height:21px;line-height:21px;padding:0 14px 0 0;white-space:pre}
.gbar-diff .gbar-line .gbar-ln{flex:none;width:34px;text-align:right;padding-right:8px;color:var(--dsw-alias-label-tertiary);font-size:11px;-webkit-user-select:none;user-select:none}
.gbar-diff .gbar-line .gbar-ln+.gbar-ln{border-right:1px solid var(--dsw-alias-border-l1);margin-right:10px}
.gbar-diff .gbar-line .gbar-code{flex:1;white-space:pre;color:var(--dsw-alias-label-primary);padding-right:14px}
.gbar-diff .gbar-line.gbar-add{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 13%,transparent);box-shadow:inset 2px 0 0 color-mix(in srgb,var(--dsw-alias-state-success-primary) 55%,transparent)}
.gbar-diff .gbar-line.gbar-add .gbar-ln{color:var(--dsw-alias-state-success-primary)}
.gbar-diff .gbar-line.gbar-del{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);box-shadow:inset 2px 0 0 color-mix(in srgb,var(--dsw-alias-state-error-primary) 50%,transparent)}
.gbar-diff .gbar-line.gbar-del .gbar-ln{color:var(--dsw-alias-state-error-primary)}
.gbar-diff .gbar-line.gbar-ctx .gbar-code{color:var(--dsw-alias-label-secondary)}
.gbar-diff .gbar-empty{display:flex;align-items:center;justify-content:center;min-height:140px;font-size:12px;color:var(--dsw-alias-label-tertiary)}
/* The hairline above the foot is drawn by the commit splitter that precedes it. */
.gbar-side-foot{flex:none;padding:8px 14px;font-size:11.5px;color:var(--dsw-alias-label-tertiary);display:flex;gap:8px;align-items:center}
.gbar-side-foot .gbar-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-warn-primary);flex:none}
/* commit row inside the diff panel — height is drag-adjustable, so the message
   field stretches to fill whatever the user gives this section. */
.gbar-side-commit{flex:none;min-height:0;overflow:hidden;display:flex;flex-direction:column;gap:7px;padding:9px 12px;border-top:1px solid var(--dsw-alias-border-l1)}
.gbar-side-commit .gbar-crow{flex:1;min-height:0;display:flex;align-items:stretch;gap:6px}
.gbar-side-commit textarea{
  flex:1;min-width:0;min-height:30px;padding:6px 10px;resize:none;
  border:1px solid var(--dsw-alias-border-l2);border-radius:8px;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);
  font:inherit;font-size:12px;line-height:1.6;outline:none;overflow-y:auto;
}
.gbar-side-commit textarea:focus{border-color:var(--dsw-alias-state-business-primary)}
.gbar-side-commit textarea::placeholder{color:var(--dsw-alias-label-tertiary)}
/* optional tag input riding the commit buttons — same chrome as the textarea */
.gbar-taginput{
  flex:none;width:118px;height:28px;padding:0 10px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:8px;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);
  font:inherit;font-size:12px;outline:none;
}
.gbar-taginput:focus{border-color:var(--dsw-alias-state-business-primary)}
.gbar-taginput::placeholder{color:var(--dsw-alias-label-tertiary)}
.gbar-side-commit .gbar-actions{flex:none;display:flex;align-items:center;justify-content:flex-end;gap:6px}
.gbar-side-commit .gbar-btn{height:28px;padding:0 12px;font-size:12px;border-radius:8px}

/* commit modal */
.gbar-modal-wrap{
  position:fixed;inset:0;z-index:120;
  display:flex;align-items:center;justify-content:center;
  background:rgba(0,0,0,.35);
}
.gbar-modal{
  width:min(520px,calc(100vw - 40px));max-height:calc(100vh - 48px);overflow:hidden auto;
  background:var(--dsw-alias-bg-layer-1);
  border:1px solid var(--dsw-alias-border-l2);border-radius:16px;
  box-shadow:var(--dsw-shadow-lv2);
  padding:18px;
  display:flex;flex-direction:column;gap:12px;
  animation:gbar-in .18s cubic-bezier(.32,.72,0,1);
}
.gbar-modal .gbar-head{display:flex;align-items:center;gap:10px}
.gbar-modal .gbar-head .gbar-title{font-size:15px;font-weight:600}
.gbar-modal .gbar-head .gbar-branch{font-size:12px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-module-platform);border-radius:999px;padding:3px 10px}
.gbar-modal .gbar-head .gbar-x{margin-left:auto;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);font-size:16px;cursor:pointer;width:28px;height:28px;border-radius:8px}
.gbar-modal .gbar-head .gbar-x:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.gbar-modal textarea{
  width:100%;min-height:64px;height:auto;max-height:220px;resize:none;
  overflow-y:auto;scrollbar-width:none;
  border:1px solid var(--dsw-alias-border-l2);border-radius:12px;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);
  font:inherit;font-size:14px;line-height:1.6;padding:10px 14px;outline:none;
}
.gbar-modal textarea::-webkit-scrollbar{display:none}
.gbar-modal textarea:focus{border-color:var(--dsw-alias-state-business-primary)}
.gbar-modal textarea::placeholder{color:var(--dsw-alias-label-tertiary)}
.gbar-modal .gbar-hint{font-size:12px;color:var(--dsw-alias-label-tertiary);line-height:1.6}
/* tag manager dialog — mirrors the popup row chrome inside a centered dialog */
.gbar-modal .gbar-rowwrap{display:flex;align-items:center;gap:2px;border-radius:8px;transition:background .12s ease}
.gbar-modal .gbar-rowwrap:hover{background:var(--dsw-alias-interactive-bg-hover)}
.gbar-modal .gbar-rowwrap .gbar-row{background:transparent}
.gbar-modal .gbar-row .gbar-bicon{width:13px;height:13px;flex:none;color:var(--dsw-alias-label-tertiary);opacity:.85}
.gbar-modal .gbar-row .gbar-rm{flex:none;font-size:10px;line-height:15px;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-module-platform);border-radius:999px;padding:0 7px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:90px}
.gbar-modal .gbar-loading{display:flex;align-items:center;justify-content:center;gap:8px;padding:14px 9px;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.gbar-modal .gbar-del{flex:none;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:10.5px;cursor:pointer;border-radius:7px;margin-right:4px;transition:color .12s ease,background .12s ease}
.gbar-modal .gbar-del svg{width:13px;height:13px;display:block}
.gbar-modal .gbar-del:hover{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.gbar-modal .gbar-del.gbar-arm{width:auto;padding:0 8px;color:var(--dsw-alias-state-error-primary);font-weight:600;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.gbar-tags-modal .gbar-tags-list{display:flex;flex-direction:column;gap:1px;max-height:280px;overflow-y:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2);padding:4px}
.gbar-tags-modal .gbar-tags-list .gbar-rowwrap .gbar-row{flex:1;min-width:0}
.gbar-modal .gbar-files-head{display:flex;align-items:center;gap:8px;font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);margin-top:2px}
.gbar-modal .gbar-files-head .gbar-hint{font-size:11px;font-weight:400;text-transform:none;letter-spacing:0}
.gbar-modal .gbar-files{
  display:flex;flex-direction:column;gap:1px;max-height:132px;overflow-y:auto;
  border:1px solid var(--dsw-alias-border-l1);border-radius:10px;
  background:var(--dsw-alias-bg-layer-2);padding:4px;
}
.gbar-modal .gbar-file{
  display:flex;align-items:center;gap:6px;width:100%;
  padding:2px 6px;border-radius:7px;background:transparent;
}
.gbar-modal .gbar-file .gbar-file-main{
  padding:4px 4px;font-size:12px;border-radius:6px;
}
.gbar-modal .gbar-file .gbar-file-main:hover{background:var(--dsw-alias-interactive-bg-hover)}
.gbar-modal .gbar-file.gbar-on .gbar-file-main{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent)}
.gbar-modal .gbar-file .gbar-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--dsw-font-markdown-code-font-family,"SF Mono",Consolas,monospace);font-size:11.5px}
.gbar-modal .gbar-file .gbar-goto{flex:none;color:var(--dsw-alias-label-tertiary);font-size:10px}
.gbar-modal .gbar-file.gbar-on .gbar-goto{color:var(--dsw-alias-state-business-primary)}
.gbar-modal .gbar-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:2px;flex-wrap:wrap}
.gbar-btn{
  height:34px;padding:0 16px;border:none;border-radius:10px;
  font:inherit;font-size:13.5px;cursor:pointer;
  display:inline-flex;align-items:center;gap:6px;
}
.gbar-btn.gbar-ghost{background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary)}
.gbar-btn.gbar-ghost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid)}
.gbar-btn.gbar-soft{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary)}
.gbar-btn.gbar-soft:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,transparent)}
.gbar-btn.gbar-primary{background:var(--dsw-alias-state-business-primary);color:#fff;font-weight:500}
.gbar-btn.gbar-primary:hover:not(:disabled){opacity:.92}
/* Disabled buttons (e.g. while a task is running) must NOT light up on hover —
   they keep their muted look, though the tooltip hint still shows. */
.gbar-btn:disabled{opacity:.5;cursor:default}
.gbar-btn:disabled:hover{opacity:.5}
.gbar-notice{
  position:fixed;z-index:150;left:50%;bottom:28px;transform:translateX(-50%);
  max-width:min(520px,90vw);padding:9px 16px;border-radius:10px;font-size:12.5px;line-height:1.5;
  box-shadow:var(--dsw-shadow-lv2);animation:gbar-in .18s cubic-bezier(.32,.72,0,1);
}
.gbar-notice.gbar-ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 16%,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-state-success-primary)}
.gbar-notice.gbar-err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-state-error-primary)}
.gbar-spin{width:12px;height:12px;border-radius:50%;border:2px solid color-mix(in srgb,var(--dsw-alias-label-tertiary) 30%,transparent);border-top-color:currentColor;animation:gbar-spin .7s linear infinite}
@keyframes gbar-spin{to{transform:rotate(360deg)}}

/* branch capsule — the only interactive half of the header seat: 22px tall
   like the resident agent-preset badge (same 12px type), fully-rounded,
   quiet fill on hover, active tint while the popup is open. */
.gbar-chip{position:relative;display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 9px;
  border:none;border-radius:16px;background:transparent;color:var(--dsw-alias-label-secondary);
  font:inherit;font-size:12px;font-weight:400;line-height:22px;cursor:pointer;white-space:nowrap;
  -webkit-user-select:none;user-select:none;transition:background .15s ease}
.gbar-chip:hover,.gbar-chip:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}
.gbar-chip.gbar-open{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-state-business-primary)}
.gbar-chip svg{width:14px;height:14px;flex:none;opacity:.9}
.gbar-chip-dot{width:6px;height:6px;border-radius:50%;flex:none;pointer-events:none;
  background:var(--dsw-alias-state-warn-primary)}
.gbar-chip .gbar-bname{max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* wraps the interactive branch capsule so its popup anchors to the capsule */
.gbar-bwrap{position:relative;display:inline-flex;align-items:center}

/* icon buttons in side-panel heads (half-screen toggle, diff refresh) */
.gbar-side-half{border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-tertiary);
  width:28px;height:28px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;
  cursor:pointer;flex:none;transition:background .15s ease,color .15s ease,border-color .15s ease}
.gbar-side-half:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.gbar-side-half:disabled{opacity:.5;cursor:default}
.gbar-side-half.gbar-on{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);
  color:var(--dsw-alias-state-business-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 40%,transparent)}
.gbar-side-half svg{width:15px;height:15px;display:block}

/* Hero (new-session) row seat: the hero options list slot right-aligns its
   entries after the workspace and preset controls, so the chip is a plain
   inline-flex sibling and its popup opens leftward to stay inside the row. */
.gbar-hero{position:relative;z-index:110}
.gbar-hero .gbar-pop{left:auto;right:0}
@media (prefers-reduced-motion:reduce){.gbar-view,.gbar-modal,.gbar-notice,.gbar-pop{animation:none}}
`

/** Install the GitBar stylesheet once (idempotent); returns the disposer. */
export function installGitBarStyles(): () => void {
  const id = 'dsh-ui-tweaks-gitbar'
  const existing = document.querySelector(`style[data-plugin-css="${id}"]`)
  if (existing !== null) return () => {}
  const style = document.createElement('style')
  style.dataset.plugin = 'dsh-ui-tweaks'
  style.dataset.pluginCss = id
  style.textContent = GITBAR_CSS
  document.head.appendChild(style)
  return () => { style.remove() }
}

// ---------------------------------------------------------------------------
// Status / data plumbing.
// ---------------------------------------------------------------------------

/** Extract a short branch name for display (origin/main → main). */
function shortBranch(name: string): string {
  const idx = name.lastIndexOf('/')
  return idx >= 0 && name.startsWith('origin/') ? name.slice(idx + 1) : name
}

/** Branch names that must never be deletable (main/master). */
function isProtectedBranch(name: string): boolean {
  return name === 'main' || name === 'master'
}

function statusLetter(status: string): string {
  if (status === 'U') return 'U'
  return status.length > 1 ? status[0] ?? 'M' : status
}

function statusClass(status: string): string {
  const s = statusLetter(status)
  if (s === 'A') return 'gbar-a'
  if (s === 'D') return 'gbar-d'
  if (s === 'U') return 'gbar-u'
  return 'gbar-m'
}

// ---------------------------------------------------------------------------
// Git status polling hook (shared by both pills and both panels).
// ---------------------------------------------------------------------------

/**
 * Module-level snapshot cache keyed by target. Every useGitStatus instance
 * (branch chip, diff view) reads and writes through it, so
 * a view mounting on tab switch starts from the warm snapshot the header
 * poller already fetched instead of a blank state — this is what makes the
 * diff view paint instantly instead of waiting for its own /status
 * round-trip.
 */
const snapshotCache = new Map<string, GitSnapshot>()
/** Upper bound for the cache; least-recently-updated targets are evicted. */
const SNAPSHOT_CACHE_MAX = 50

function rememberSnapshot(key: string, snapshot: GitSnapshot): void {
  snapshotCache.delete(key)
  snapshotCache.set(key, snapshot)
  while (snapshotCache.size > SNAPSHOT_CACHE_MAX) {
    const oldest = snapshotCache.keys().next().value
    if (oldest === undefined) break
    snapshotCache.delete(oldest)
  }
}

// A localStorage mirror of this cache existed briefly and was retired; sweep
// away any copy an older build left behind in this browser.
try { window.localStorage.removeItem('dsh-ui-tweaks.git.snapshots.v1') } catch { /* storage unavailable */ }

/**
 * Fetch a target's status into the shared cache WITHOUT rendering anything.
 *
 * The session-header chips mount only after the conversation projection
 * finishes loading — seconds on large inactive sessions — so their own fetch
 * would start just as late. This warmup runs from the input dock, which mounts
 * immediately on session switch: by the time the header chip appears it reads
 * a warm cache and paints the branch instantly.
 */
export function warmGitStatus(target: GitTarget): void {
  const key = target.session ?? target.wsId ?? target.ws ?? ''
  if (key === '' || snapshotCache.has(key)) return
  const poller = pollerFor(key)
  // An unresolved answer (host still starting up) must not poison the cache
  // as a final "not a repo"; the shared poller re-fetches on demand.
  if (poller.inflight === undefined) void fetchGitStatus(key, target, poller)
}

/** Input-dock seat for {@link warmGitStatus}: mounts immediately on session
 *  switch (long before the session header does) and kicks off the prefetch. */
export function GitWarmup({ sessionId }: { sessionId: SessionId }) {
  useEffect(() => {
    warmGitStatus({ session: String(sessionId) })
  }, [sessionId])
  return null
}

/** Fast retry steps (ms) for the startup race: right after a restart the host
 *  has not materialized its session/workspace store yet, so the first /status
 *  answers `unresolved`. Without these the UI sat blank for a full POLL_MS. */
const RETRY_DELAYS_MS = [400, 800, 1600, 3200] as const
/** Upper bound on fast retries before falling back to the steady poll. */
const FAST_RETRY_MAX = 6

// ---------------------------------------------------------------------------
// Shared status poller: ONE timer and ONE in-flight request per target, no
// matter how many components read the snapshot (header chip, diff tab, diff
// panel, hero chip). Before this, each `useGitStatus` ran its own 10s
// `setInterval` and the same target was fetched 2–4 times per tick.
// ---------------------------------------------------------------------------

/** Listener receiving the shared snapshot (or null when unavailable). */
type GitStatusListener = (snapshot: GitSnapshot | null) => void

interface GitStatusPoller {
  listeners: Set<GitStatusListener>
  timer: number | undefined
  retryTimer: number | undefined
  attempt: number
  /** Whether a resolved snapshot is available (cache or fetched) — drives the cold-start chase. */
  haveGood: boolean
  /** Permanent target failure (unknown workspace id): no timer may retry it. */
  terminal: boolean
  inflight: Promise<boolean> | undefined
  target: GitTarget | undefined
}

const statusPollers = new Map<string, GitStatusPoller>()

function pollerFor(key: string): GitStatusPoller {
  let poller = statusPollers.get(key)
  if (poller === undefined) {
    poller = {
      listeners: new Set(),
      timer: undefined,
      retryTimer: undefined,
      attempt: 0,
      haveGood: snapshotCache.has(key),
      terminal: false,
      inflight: undefined,
      target: undefined,
    }
    statusPollers.set(key, poller)
  }
  return poller
}

/** Push a snapshot to every subscriber of this target. */
function publishStatus(poller: GitStatusPoller, snapshot: GitSnapshot | null): void {
  for (const listener of poller.listeners) listener(snapshot)
}

/**
 * One shared `/status` round-trip. Concurrent callers (several components
 * mounting at once, a refresh during a poll) await the same request, so the
 * host sees exactly one batch per target per interval.
 */
function fetchGitStatus(key: string, target: GitTarget, poller: GitStatusPoller): Promise<boolean> {
  if (poller.inflight !== undefined) return poller.inflight
  poller.target = target
  const run = (async (): Promise<boolean> => {
    try {
      const next = await apiGet<GitSnapshot>(`${GIT_ROUTE}/status?${targetQuery(target)}`)
      if (next.unresolved === true) {
        // Transient (host still starting): never cache, never regress a good snapshot.
        poller.terminal = false
        if (!poller.haveGood) publishStatus(poller, null)
        return false
      }
      poller.haveGood = true
      poller.terminal = false
      poller.attempt = 0
      rememberSnapshot(key, next)
      publishStatus(poller, next)
      return true
    } catch (error) {
      if (error instanceof RouteError && error.status === 404 && error.code === 'workspace-not-found') {
        // An unknown stable workspace id will never resolve. Forget the stale
        // snapshot, stop timers, and let the next explicit refresh try once more.
        poller.terminal = true
        poller.haveGood = false
        poller.attempt = 0
        snapshotCache.delete(key)
        stopStatusPolling(poller)
        publishStatus(poller, null)
        return true
      }
      // Transport/transient git failure: keep the old snapshot for a while.
      return poller.haveGood
    }
  })().finally(() => {
    if (poller.inflight === run) poller.inflight = undefined
  })
  poller.inflight = run
  return run
}

/** Cold-start chase: short backoff instead of idling a whole poll period. */
function scheduleStatusRetry(key: string, poller: GitStatusPoller): void {
  if (poller.listeners.size === 0 || poller.haveGood || poller.terminal || poller.attempt >= FAST_RETRY_MAX) return
  const delay = RETRY_DELAYS_MS[Math.min(poller.attempt, RETRY_DELAYS_MS.length - 1)] ?? 3200
  poller.attempt += 1
  poller.retryTimer = window.setTimeout(() => {
    poller.retryTimer = undefined
    if (poller.listeners.size === 0) return
    void fetchGitStatus(key, poller.target ?? {}, poller).then((settled) => {
      if (!settled) scheduleStatusRetry(key, poller)
    })
  }, delay)
}

function startStatusPolling(key: string, target: GitTarget, poller: GitStatusPoller): void {
  poller.target = target
  poller.attempt = 0
  void fetchGitStatus(key, target, poller).then((settled) => {
    if (!settled) scheduleStatusRetry(key, poller)
  })
  poller.timer = window.setInterval(() => {
    if (!poller.terminal && document.visibilityState === 'visible') void fetchGitStatus(key, poller.target ?? target, poller)
  }, POLL_MS)
}

function stopStatusPolling(poller: GitStatusPoller): void {
  if (poller.timer !== undefined) {
    window.clearInterval(poller.timer)
    poller.timer = undefined
  }
  if (poller.retryTimer !== undefined) {
    window.clearTimeout(poller.retryTimer)
    poller.retryTimer = undefined
  }
}

/** Join the shared poller for `key`; the first subscriber starts it, the last stops it. */
function subscribeGitStatus(key: string, target: GitTarget, listener: GitStatusListener): () => void {
  const poller = pollerFor(key)
  poller.listeners.add(listener)
  if (poller.listeners.size === 1) startStatusPolling(key, target, poller)
  return () => {
    poller.listeners.delete(listener)
    if (poller.listeners.size === 0) stopStatusPolling(poller)
  }
}

/** Load the git snapshot on session change, then poll; returns [snapshot, refresh]. */
function useGitStatus(enabled: boolean, target: GitTarget): [GitSnapshot | null, () => Promise<void>] {
  const key = target.session ?? target.wsId ?? target.ws ?? ''
  // Lazy initializer: a freshly mounted panel is warm on its very first render.
  const [snapshot, setSnapshot] = useState<GitSnapshot | null>(() => snapshotCache.get(key) ?? null)

  useEffect(() => {
    if (!enabled || key === '') {
      setSnapshot(null)
      return
    }
    // A remount (panel open) must not regress to blank when the cache is warm.
    setSnapshot(snapshotCache.get(key) ?? null)
    return subscribeGitStatus(key, target, setSnapshot)
    // `target` is rebuilt on every render; `key` is its stable identity.
  }, [enabled, key])

  const refresh = useCallback(async (): Promise<void> => {
    if (key === '') return
    const poller = statusPollers.get(key)
    if (poller === undefined) return
    await fetchGitStatus(key, poller.target ?? target, poller)
  }, [key, target.session, target.wsId, target.ws])

  return [snapshot, refresh]
}

// ---------------------------------------------------------------------------
// Branch chip — `conversation.session.header.actions` (beside the title,
// before the mode badge). Native header-seat styling; the menu opens DOWNWARD
// from the chip.
// ---------------------------------------------------------------------------

/** Viewport coordinates for the portalled header branch popup. */
interface BranchPopBox {
  left: number
  top: number
}

export interface BranchChipProps {
  /** Framework session kit: the definite current session id. */
  sessionId: SessionId
  /** Injected: the ui-tweaks settings store (reads `gitBarEnabled`). */
  controller: SettingsClient
  /** Locale-bound translator for the GitBar labels. */
  t: Translate
}

export function BranchChipEntry({ sessionId, controller, t }: BranchChipProps) {
  const enabled = useGitBarEnabled(controller)
  const sessionStr = String(sessionId)
  const target: GitTarget = { session: sessionStr }

  const [snapshot, refresh] = useGitStatus(enabled, target)
  const [branchOpen, setBranchOpen] = useState(false)
  const [branchPopBox, setBranchPopBox] = useState<BranchPopBox | null>(null)
  const [branches, setBranches] = useState<GitBranches | null>(null)
  const [newBranchName, setNewBranchName] = useState('')
  const [pushToRemote, setPushToRemote] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [baseBranch, setBaseBranch] = useState('')
  const [newBranchOpen, setNewBranchOpen] = useState(false)
  const [renameTarget, setRenameTarget] = useState<string | null>(null)
  const [renameName, setRenameName] = useState('')
  const [tags, setTags] = useState<GitTags | null>(null)
  const [tagName, setTagName] = useState('')
  const [tagMessage, setTagMessage] = useState('')
  const [tagsOpen, setTagsOpen] = useState(false)
  const [confirmTagDelete, setConfirmTagDelete] = useState<string | null>(null)
  // Back-tag dialog: create a tag on an arbitrary commit picked from the graph.
  const [tagDialog, setTagDialog] = useState<{ ref: string; hash: string } | null>(null)
  const [tagDialogName, setTagDialogName] = useState('')
  const [tagDialogMessage, setTagDialogMessage] = useState('')
  const [graphOpen, setGraphOpen] = useState(false)
  const [graph, setGraph] = useState<GitGraph | null>(null)
  const [graphBusy, setGraphBusy] = useState(false)
  // Lane layout is pure derived state — recompute only when a new graph lands.
  const graphLayout = useMemo(() => (graph === null ? null : layoutCommitGraph(graph.commits)), [graph])
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const branchRef = useRef<HTMLButtonElement | null>(null)
  const branchPopRef = useRef<HTMLDivElement | null>(null)

  // Drop any open popup/dialog when the session or the toggle changes.
  useEffect(() => {
    if (!enabled || sessionStr === undefined) {
      setBranchOpen(false)
      setNewBranchOpen(false)
      setRenameTarget(null)
      setTagsOpen(false)
      setTagDialog(null)
      setConfirmTagDelete(null)
      setGraphOpen(false)
    }
  }, [enabled, sessionStr])

  const showNotice = (kind: 'ok' | 'err', text: string): void => {
    setNotice({ kind, text })
    window.setTimeout(() => setNotice(null), 4000)
  }

  const run = async (label: string, fn: () => Promise<void>): Promise<boolean> => {
    if (busy !== null) return false
    setBusy(label)
    try {
      await fn()
      return true
    } catch (cause) {
      showNotice('err', cause instanceof Error ? cause.message : String(cause))
      return false
    } finally {
      setBusy(null)
    }
  }

  const loadBranches = (): void => {
    if (sessionStr === undefined) return
    void apiGet<GitBranches>(`${GIT_ROUTE}/branches?${targetQuery(target)}`)
      .then(setBranches)
      .catch(cause => { showNotice('err', cause instanceof Error ? cause.message : String(cause)) })
  }

  const loadTags = (): void => {
    if (sessionStr === undefined) return
    void apiGet<GitTags>(`${GIT_ROUTE}/tags?${targetQuery(target)}`)
      .then(setTags)
      .catch(cause => { showNotice('err', cause instanceof Error ? cause.message : String(cause)) })
  }

  /** Anchor the portalled popup under the branch chip, clamped to the viewport. */
  const placeBranchPop = useCallback((): void => {
    const chip = branchRef.current
    if (chip === null) return
    const rect = chip.getBoundingClientRect()
    const left = Math.min(
      Math.max(8, rect.left),
      Math.max(8, window.innerWidth - BRANCH_POP_WIDTH - 8),
    )
    setBranchPopBox({
      left,
      top: rect.bottom + BRANCH_POP_GAP,
    })
  }, [])

  const toggleBranch = (): void => {
    const next = !branchOpen
    if (next) placeBranchPop()
    setBranchOpen(next)
    if (next) { loadBranches(); loadTags() }
  }

  const pickBranch = (name: string): void => {
    if (sessionStr === undefined || name === branches?.current) return
    void run('checkout', async () => {
      await apiPost(`${GIT_ROUTE}/checkout`, { session: sessionStr, branch: name })
      setBranchOpen(false)
      await refresh()
      showNotice('ok', `→ ${name}`)
    })
  }

  // Pull the branch shown in the popup header — the button only renders when
  // an upstream exists, so what gets pulled is never ambiguous.
  const pullBranch = (): void => {
    if (sessionStr === undefined) return
    const target = snapshot?.upstream ?? snapshot?.branch ?? ''
    void run('pull', async () => {
      await apiPost(`${GIT_ROUTE}/pull`, { session: sessionStr })
      setBranchOpen(false)
      await refresh()
      showNotice('ok', `⬇ ${target}`)
    })
  }

  const createBranch = (): void => {
    if (sessionStr === undefined || newBranchName.trim() === '') return
    void run(pushToRemote ? 'create-push' : 'create', async () => {
      await apiPost(`${GIT_ROUTE}/create`, {
        session: sessionStr,
        name: newBranchName.trim(),
        base: baseBranch === '' ? undefined : baseBranch,
        push: pushToRemote,
      })
      setBranchOpen(false)
      setNewBranchOpen(false)
      setNewBranchName('')
      setPushToRemote(false)
      setBaseBranch('')
      await refresh()
      if (pushToRemote) showNotice('ok', `☁ ${newBranchName.trim()}`)
    })
  }

  const openNewBranch = (): void => {
    setNewBranchName('')
    setBaseBranch('')
    setPushToRemote(false)
    setNewBranchOpen(true)
  }

  // Rename dialog: the input starts as the old name, preselected so typing
  // replaces it. The current branch may be renamed (HEAD moves with it);
  // protected branches are rejected server-side and the entry is not drawn.
  const openRename = (name: string): void => {
    setConfirmDelete(null)
    setRenameName(name)
    setRenameTarget(name)
  }

  const renameBranch = (): void => {
    if (sessionStr === undefined || renameTarget === null) return
    const from = renameTarget
    const to = renameName.trim()
    if (to === '' || to === from) { setRenameTarget(null); return }
    void run('branch-rename', async () => {
      await apiPost(`${GIT_ROUTE}/branch-rename`, { session: sessionStr, name: from, newName: to })
      setRenameTarget(null)
      loadBranches()
      await refresh()
      showNotice('ok', `✎ ${from} → ${to}`)
    })
  }

  // --- tags -------------------------------------------------------------------
  // Created on HEAD from the Tag manager dialog, or on any graph row's commit
  // via the back-tag dialog. A filled message creates an annotated tag, an
  // empty one a lightweight pointer. Tags never ride a plain push — pushing
  // one is its own explicit action, mirroring git.
  const openTags = (): void => {
    loadTags()
    setTagsOpen(true)
  }

  const createTagOnHead = (): void => {
    if (sessionStr === undefined) return
    const name = tagName.trim()
    if (name === '') return
    const message = tagMessage.trim()
    void run('tag-create', async () => {
      await apiPost(`${GIT_ROUTE}/tag-create`, {
        session: sessionStr,
        name,
        ...(message !== '' ? { message } : {}),
      })
      setTagName('')
      setTagMessage('')
      loadTags()
      showNotice('ok', `🏷 ${name}`)
    })
  }

  const openTagDialog = (ref: string, hash: string): void => {
    setTagDialogName('')
    setTagDialogMessage('')
    setTagDialog({ ref, hash })
  }

  const createTagOnRef = (): void => {
    if (sessionStr === undefined || tagDialog === null) return
    const name = tagDialogName.trim()
    if (name === '') return
    const message = tagDialogMessage.trim()
    void run('tag-create', async () => {
      await apiPost(`${GIT_ROUTE}/tag-create`, {
        session: sessionStr,
        name,
        ref: tagDialog.ref,
        ...(message !== '' ? { message } : {}),
      })
      setTagDialog(null)
      loadTags()
      fetchGraph()
      showNotice('ok', `🏷 ${name}`)
    })
  }

  const pushTag = (name: string): void => {
    if (sessionStr === undefined) return
    void run('tag-push', async () => {
      await apiPost(`${GIT_ROUTE}/tag-push`, { session: sessionStr, name })
      showNotice('ok', `☁ ${name}`)
    })
  }

  // Two-step tag deletion, same pattern as branch deletion.
  const deleteTag = (name: string): void => {
    if (sessionStr === undefined) return
    if (confirmTagDelete === name) {
      setConfirmTagDelete(null)
      void run('tag-delete', async () => {
        await apiPost(`${GIT_ROUTE}/tag-delete`, { session: sessionStr, name })
        loadTags()
        showNotice('ok', `🗑 ${name}`)
      })
    } else {
      setConfirmTagDelete(name)
      window.setTimeout(() => { setConfirmTagDelete(current => (current === name ? null : current)) }, 3000)
    }
  }

  // Two-step branch deletion: first click arms a confirm, second click deletes.
  const deleteBranch = (name: string): void => {
    if (sessionStr === undefined) return
    if (confirmDelete === name) {
      setConfirmDelete(null)
      void run('branch-delete', async () => {
        await apiPost(`${GIT_ROUTE}/branch-delete`, { session: sessionStr, name })
        loadBranches()
        await refresh()
        showNotice('ok', `🗑 ${name}`)
      })
    } else {
      setConfirmDelete(name)
      window.setTimeout(() => {
        setConfirmDelete(current => (current === name ? null : current))
      }, 3000)
    }
  }

  // Two-step remote-branch deletion (`git push origin --delete <branch>`).
  const deleteRemoteBranch = (name: string): void => {
    if (sessionStr === undefined) return
    if (confirmDelete === name) {
      setConfirmDelete(null)
      void run('remote-delete', async () => {
        await apiPost(`${GIT_ROUTE}/remote-delete`, { session: sessionStr, name })
        loadBranches()
        await refresh()
        showNotice('ok', `🗑 ${name}`)
      })
    } else {
      setConfirmDelete(name)
      window.setTimeout(() => {
        setConfirmDelete(current => (current === name ? null : current))
      }, 3000)
    }
  }

  // --- git commit graph dialog ------------------------------------------------
  const fetchGraph = (): void => {
    if (sessionStr === undefined) return
    setGraphBusy(true)
    void apiGet<GitGraph>(`${GIT_ROUTE}/graph?session=${encodeURIComponent(sessionStr)}&limit=150`)
      .then(setGraph)
      .catch(cause => { showNotice('err', cause instanceof Error ? cause.message : String(cause)) })
      .finally(() => { setGraphBusy(false) })
  }

  const openGraph = (): void => {
    setGraphOpen(true)
    fetchGraph()
  }

  // Close the branch popup when clicking outside it or pressing Escape.
  useEffect(() => {
    if (!branchOpen) return
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (branchRef.current?.contains(target) || branchPopRef.current?.contains(target)) return
      setBranchOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setBranchOpen(false)
    }
    const reposition = (): void => { placeBranchPop() }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', reposition)
    window.addEventListener('scroll', reposition, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
    }
  }, [branchOpen, placeBranchPop])

  if (!enabled || sessionStr === undefined) return null
  // A genuine non-repo directory hides the chip entirely. While the host has
  // not resolved the target yet, or the first /status round-trip is still in
  // flight, render nothing: the chip has no branch to show yet.
  if (snapshot === null || snapshot.unresolved === true || !snapshot.isRepo) return null

  const dirty = !snapshot.clean

  return (
    <span className="gbar" data-slot-plugin="dsh-ui-tweaks-gitbar">
      {/* Branch capsule — clickable, opens the branch popup */}
      <span className="gbar-bwrap">
        <button
          type="button"
          ref={branchRef}
          className={'gbar-chip' + (branchOpen ? ' gbar-open' : '')}
          onClick={toggleBranch}
          title={dirty ? t('dirty') : t('clean')}
          aria-expanded={branchOpen}
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <circle cx="4.5" cy="3.5" r="1.8" />
            <circle cx="4.5" cy="12.5" r="1.8" />
            <circle cx="12" cy="5.5" r="1.8" />
            <path d="M4.5 5.3v5.4" />
            <path d="M12 7.3c0 3-3.5 4.8-7.5 3.4" />
          </svg>
          <span className="gbar-bname">{snapshot.branch ?? snapshot.detachedHead ?? '—'}</span>
          {/* Uncommitted-changes dot — the old diff-icon dot, moved here so
              the dirty state reads in the session header without opening
              anything. */}
          {dirty ? <span className="gbar-chip-dot" aria-hidden /> : null}
        </button>

        {/* Branch popup — pinned header (current branch + worktree state),
            scrolling local/remote lists, pinned action entries. Portalled to
            the body because the host titleCluster clips its descendants. */}
        {branchOpen && branchPopBox !== null ? createPortal(
          <div
            className="gbar-pop gbar-pop-fixed"
            role="menu"
            aria-label={snapshot.branch ?? 'git'}
            ref={branchPopRef}
            style={{
              left: branchPopBox.left,
              top: branchPopBox.top,
            }}
          >
          <div className="gbar-pop-head">
            <span className="gbar-curname" title={dirty ? t('dirty') : t('clean')}>
              <svg className="gbar-bicon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <circle cx="4.5" cy="3.5" r="1.8" />
                <circle cx="4.5" cy="12.5" r="1.8" />
                <circle cx="12" cy="5.5" r="1.8" />
                <path d="M4.5 5.3v5.4" />
                <path d="M12 7.3c0 3-3.5 4.8-7.5 3.4" />
              </svg>
              <span>{snapshot.branch ?? snapshot.detachedHead ?? '—'}</span>
            </span>
            <span className="gbar-state">
              <span className={'gbar-dot ' + (dirty ? 'gbar-dirty' : 'gbar-clean')} aria-hidden />
              {snapshot.ahead > 0 ? <span>↑{snapshot.ahead}</span> : null}
              {snapshot.behind > 0 ? <span>↓{snapshot.behind}</span> : null}
            </span>
            {snapshot.branch !== null && snapshot.upstream !== undefined ? (
              <button type="button" className="gbar-pull" onClick={pullBranch} disabled={busy !== null} title={t('branchPull')} aria-label={t('branchPull')}>
                {busy === 'pull' ? <span className="gbar-spin" /> : (
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M8 2.5v7.5" />
                    <path d="M4.6 6.9 8 10.3l3.4-3.4" />
                    <path d="M2.5 13.5h11" />
                  </svg>
                )}
              </button>
            ) : null}
          </div>
          <div className="gbar-pop-body">
            <div className="gbar-sec">{t('branchLocal')}{branches !== null ? <span className="gbar-count">{branches.local.length}</span> : null}</div>
            {branches === null ? (
              <div className="gbar-loading"><span className="gbar-spin" />{t('loading')}</div>
            ) : branches.local.map(name => (
              <div key={name} className="gbar-rowwrap">
                <button
                  type="button"
                  className={'gbar-row' + (name === branches.current ? ' gbar-cur' : '')}
                  onClick={() => { pickBranch(name) }}
                >
                  <svg className="gbar-bicon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <circle cx="4.5" cy="3.5" r="1.8" />
                    <circle cx="4.5" cy="12.5" r="1.8" />
                    <path d="M4.5 5.3v5.4" />
                    <path d="M11.5 3.7v3a2.6 2.6 0 0 1-2.6 2.6H4.5" />
                  </svg>
                  <span>{name}</span>
                  {name === branches.current ? <span className="gbar-check" aria-hidden>✓</span> : null}
                </button>
                {!isProtectedBranch(name) ? (
                  <button
                    type="button"
                    className="gbar-ren"
                    onClick={() => { openRename(name) }}
                    title={t('branchRename')}
                  >
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M11.3 2a1.9 1.9 0 0 1 2.7 2.7L6.4 12.3l-3.9 1.2 1.2-3.9L11.3 2Z" />
                    </svg>
                  </button>
                ) : null}
                {name !== branches.current && !isProtectedBranch(name) ? (
                  <button
                    type="button"
                    className={'gbar-del' + (confirmDelete === name ? ' gbar-arm' : '')}
                    onClick={() => { deleteBranch(name) }}
                    title={t('branchDelete')}
                  >
                    {confirmDelete === name ? t('branchDeleteConfirm') : (
                      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <path d="M2.5 4.5h11" />
                        <path d="M5.5 4.5V3.3c0-.44.36-.8.8-.8h3.4c.44 0 .8.36.8.8v1.2" />
                        <path d="M4 4.5l.6 8.2c.04.5.45.8.95.8h4.9c.5 0 .91-.3.95-.8l.6-8.2" />
                      </svg>
                    )}
                  </button>
                ) : null}
              </div>
            ))}
            <div className="gbar-sec">{t('branchRemote')}{branches !== null ? <span className="gbar-count">{branches.remote.length}</span> : null}</div>
            {branches?.remote.map(name => (
              <div key={name} className="gbar-rowwrap">
                <button
                  type="button"
                  className={'gbar-row' + (name === branches.current ? ' gbar-cur' : '')}
                  onClick={() => { pickBranch(name) }}
                >
                  <svg className="gbar-bicon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M5.2 13a3.2 3.2 0 1 1 .5-6.36 4 4 0 0 1 7.75 1.06 2.65 2.65 0 0 1-.55 5.3H5.2Z" />
                  </svg>
                  <span>{shortBranch(name)}</span>
                  <span className="gbar-rm">{name.split('/')[0]}</span>
                </button>
                {!isProtectedBranch(shortBranch(name)) ? (
                  <button
                    type="button"
                    className={'gbar-del' + (confirmDelete === name ? ' gbar-arm' : '')}
                    onClick={() => { deleteRemoteBranch(name) }}
                    title={t('branchRemoteDelete')}
                  >
                    {confirmDelete === name ? t('branchDeleteConfirm') : (
                      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <path d="M2.5 4.5h11" />
                        <path d="M5.5 4.5V3.3c0-.44.36-.8.8-.8h3.4c.44 0 .8.36.8.8v1.2" />
                        <path d="M4 4.5l.6 8.2c.04.5.45.8.95.8h4.9c.5 0 .91-.3.95-.8l.6-8.2" />
                      </svg>
                    )}
                  </button>
                ) : null}
              </div>
            ))}
          </div>
          <div className="gbar-actions">
            <button type="button" className="gbar-act" onClick={openNewBranch}>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M4 2v8" />
                <circle cx="12" cy="4" r="2" />
                <circle cx="4" cy="12" r="2" />
                <path d="M12 6a6 6 0 0 1-6 6" />
                <path d="M12.5 10.5v4" />
                <path d="M10.5 12.5h4" />
              </svg>
              {t('branchNew')}
            </button>
            <button type="button" className="gbar-act" onClick={openGraph}>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M4 2v12" />
                <path d="M12 5.2C12 8.4 4 8.4 4 11.5" />
                <circle cx="4" cy="5" r="1.7" fill="currentColor" stroke="none" />
                <circle cx="12" cy="3.5" r="1.7" fill="currentColor" stroke="none" />
              </svg>
              {t('branchGraph')}
            </button>
            <button type="button" className="gbar-act" onClick={openTags}>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M2.5 6.8V3.5a1 1 0 0 1 1-1h3.3c.27 0 .52.1.71.3l5.9 5.9a1 1 0 0 1 0 1.4l-3.9 3.9a1 1 0 0 1-1.4 0l-5.9-5.9a1 1 0 0 1-.3-.71Z" />
                <circle cx="5.4" cy="5.4" r="0.5" fill="currentColor" stroke="none" />
              </svg>
              {t('tagsTitle')}
            </button>
          </div>
        </div>,
        document.body,
      ) : null}
      </span>

      {/* New-branch dialog */}
      {newBranchOpen ? createPortal(
        <div className="gbar-modal-wrap" onMouseDown={event => { if (event.target === event.currentTarget) setNewBranchOpen(false) }}>
          <div className="gbar-modal" role="dialog" aria-label={t('branchNew')}>
            <div className="gbar-head">
              <span className="gbar-title">{t('branchNew')}</span>
              <span className="gbar-branch">{snapshot.branch ?? snapshot.detachedHead ?? '—'}</span>
              <button type="button" className="gbar-x" onClick={() => { setNewBranchOpen(false) }} aria-label="✕">✕</button>
            </div>
            <input
              value={newBranchName}
              onChange={event => { setNewBranchName(event.target.value) }}
              onKeyDown={event => { if (event.key === 'Enter') createBranch() }}
              placeholder={t('branchNewPlaceholder')}
              aria-label={t('branchNew')}
              autoFocus
            />
            <div className="gbar-baserow">
              <span className="gbar-baselabel">{t('branchFrom')}</span>
              <SelectMenu
                fill
                ariaLabel={t('branchFrom')}
                value={baseBranch}
                entries={[
                  { value: '', label: t('branchFromHead') },
                  ...(branches?.local ?? []).map(name => ({ value: name, label: name })),
                  ...(branches?.remote ?? []).map(name => ({ value: name, label: name })),
                ]}
                onChange={value => { setBaseBranch(value) }}
              />
            </div>
            <div className="gbar-pushrow">
              <button
                type="button"
                className={'gbar-chk' + (pushToRemote ? '' : ' gbar-off')}
                onClick={() => { setPushToRemote(value => !value) }}
                aria-label={t('branchPushRemote')}
              >
                {pushToRemote ? '✓' : '✕'}
              </button>
              <span className="gbar-pushlabel">{t('branchPushRemote')}</span>
            </div>
            <div className="gbar-foot">
              <button type="button" className="gbar-btn gbar-ghost" onClick={() => { setNewBranchOpen(false) }}>{t('branchCancel')}</button>
              <button type="button" className="gbar-btn gbar-primary" onClick={createBranch} disabled={busy !== null || newBranchName.trim() === ''}>
                {busy === 'create' || busy === 'create-push' ? <span className="gbar-spin" /> : null} {t('branchCreate')}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}

      {/* Rename-branch dialog — input starts as the old name, preselected */}
      {renameTarget !== null ? createPortal(
        <div className="gbar-modal-wrap" onMouseDown={event => { if (event.target === event.currentTarget) setRenameTarget(null) }}>
          <div className="gbar-modal" role="dialog" aria-label={t('branchRename')}>
            <div className="gbar-head">
              <span className="gbar-title">{t('branchRename')}</span>
              <span className="gbar-branch">{renameTarget}</span>
              <button type="button" className="gbar-x" onClick={() => { setRenameTarget(null) }} aria-label="✕">✕</button>
            </div>
            <input
              value={renameName}
              onChange={event => { setRenameName(event.target.value) }}
              onKeyDown={event => { if (event.key === 'Enter') renameBranch() }}
              placeholder={t('branchNewPlaceholder')}
              aria-label={t('branchRename')}
              autoFocus
              onFocus={event => { event.target.select() }}
            />
            <div className="gbar-foot">
              <button type="button" className="gbar-btn gbar-ghost" onClick={() => { setRenameTarget(null) }}>{t('branchCancel')}</button>
              <button type="button" className="gbar-btn gbar-primary" onClick={renameBranch} disabled={busy !== null || renameName.trim() === '' || renameName.trim() === renameTarget}>
                {busy === 'branch-rename' ? <span className="gbar-spin" /> : null} {t('branchRename')}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}

      {/* Tag manager dialog — list / push / delete, plus create-on-HEAD; a
          filled message makes the tag annotated. Stays open after creating so
          the fresh list is visible. */}
      {tagsOpen ? createPortal(
        <div className="gbar-modal-wrap" onMouseDown={event => { if (event.target === event.currentTarget) setTagsOpen(false) }}>
          <div className="gbar-modal gbar-tags-modal" role="dialog" aria-label={t('tagsTitle')}>
            <div className="gbar-head">
              <span className="gbar-title">{t('tagsTitle')}</span>
              <span className="gbar-branch">{snapshot.branch ?? snapshot.detachedHead ?? '—'}</span>
              <button type="button" className="gbar-x" onClick={() => { setTagsOpen(false) }} aria-label="✕">✕</button>
            </div>
            <div className="gbar-tags-list">
              {tags === null ? (
                <div className="gbar-loading"><span className="gbar-spin" />{t('loading')}</div>
              ) : tags.tags.length === 0 ? (
                <div className="gbar-graph-empty">{t('noChanges')}</div>
              ) : tags.tags.map(tag => (
                <div key={tag.name} className="gbar-rowwrap">
                  <div className="gbar-row" title={tag.subject !== '' ? `${tag.hash} ${tag.subject}` : tag.hash}>
                    <svg className="gbar-bicon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M2.5 6.8V3.5a1 1 0 0 1 1-1h3.3c.27 0 .52.1.71.3l5.9 5.9a1 1 0 0 1 0 1.4l-3.9 3.9a1 1 0 0 1-1.4 0l-5.9-5.9a1 1 0 0 1-.3-.71Z" />
                      <circle cx="5.4" cy="5.4" r="0.5" fill="currentColor" stroke="none" />
                    </svg>
                    <span>{tag.name}</span>
                    <span className="gbar-rm">{tag.hash}</span>
                  </div>
                  <button type="button" className="gbar-ren" onClick={() => { pushTag(tag.name) }} title={t('tagPush')}>
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M5.2 13a3.2 3.2 0 1 1 .5-6.36 4 4 0 0 1 7.75 1.06 2.65 2.65 0 0 1-.55 5.3H5.2Z" />
                      <path d="M8 9.5V3" /><path d="M5.4 5.1 8 2.5l2.6 2.6" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className={'gbar-del' + (confirmTagDelete === tag.name ? ' gbar-arm' : '')}
                    onClick={() => { deleteTag(tag.name) }}
                    title={t('tagDelete')}
                  >
                    {confirmTagDelete === tag.name ? t('branchDeleteConfirm') : (
                      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <path d="M2.5 4.5h11" />
                        <path d="M5.5 4.5V3.3c0-.44.36-.8.8-.8h3.4c.44 0 .8.36.8.8v1.2" />
                        <path d="M4 4.5l.6 8.2c.04.5.45.8.95.8h4.9c.5 0 .91-.3.95-.8l.6-8.2" />
                      </svg>
                    )}
                  </button>
                </div>
              ))}
            </div>
            <input
              value={tagName}
              onChange={event => { setTagName(event.target.value) }}
              onKeyDown={event => { if (event.key === 'Enter') createTagOnHead() }}
              placeholder={t('tagCreatePlaceholder')}
              aria-label={t('tagCreate')}
            />
            <input
              value={tagMessage}
              onChange={event => { setTagMessage(event.target.value) }}
              onKeyDown={event => { if (event.key === 'Enter') createTagOnHead() }}
              placeholder={t('tagMessagePlaceholder')}
              aria-label={t('tagMessagePlaceholder')}
            />
            <div className="gbar-foot">
              <button type="button" className="gbar-btn gbar-ghost" onClick={() => { setTagsOpen(false) }}>{t('branchCancel')}</button>
              <button type="button" className="gbar-btn gbar-primary" onClick={createTagOnHead} disabled={busy !== null || tagName.trim() === ''}>
                {busy === 'tag-create' ? <span className="gbar-spin" /> : null} {t('tagCreate')}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}

      {/* Tag-on-commit dialog — opened from a graph row */}
      {tagDialog !== null ? createPortal(
        <div className="gbar-modal-wrap" onMouseDown={event => { if (event.target === event.currentTarget) setTagDialog(null) }}>
          <div className="gbar-modal" role="dialog" aria-label={t('tagCreate')}>
            <div className="gbar-head">
              <span className="gbar-title">{t('tagCreate')}</span>
              <span className="gbar-branch">#{tagDialog.hash}</span>
              <button type="button" className="gbar-x" onClick={() => { setTagDialog(null) }} aria-label="✕">✕</button>
            </div>
            <input
              value={tagDialogName}
              onChange={event => { setTagDialogName(event.target.value) }}
              onKeyDown={event => { if (event.key === 'Enter') createTagOnRef() }}
              placeholder={t('tagCreatePlaceholder')}
              aria-label={t('tagCreate')}
              autoFocus
            />
            <input
              value={tagDialogMessage}
              onChange={event => { setTagDialogMessage(event.target.value) }}
              onKeyDown={event => { if (event.key === 'Enter') createTagOnRef() }}
              placeholder={t('tagMessagePlaceholder')}
              aria-label={t('tagMessagePlaceholder')}
            />
            <div className="gbar-foot">
              <button type="button" className="gbar-btn gbar-ghost" onClick={() => { setTagDialog(null) }}>{t('branchCancel')}</button>
              <button type="button" className="gbar-btn gbar-primary" onClick={createTagOnRef} disabled={busy !== null || tagDialogName.trim() === ''}>
                {busy === 'tag-create' ? <span className="gbar-spin" /> : null} {t('tagCreate')}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}

      {/* Commit-graph dialog */}
      {graphOpen ? createPortal(
        <div className="gbar-modal-wrap" onMouseDown={event => { if (event.target === event.currentTarget) setGraphOpen(false) }}>
          <div className="gbar-modal gbar-graph-modal" role="dialog" aria-label={t('graphTitle')}>
            <div className="gbar-head">
              <span className="gbar-title">{t('graphTitle')}</span>
              <span className="gbar-branch">{snapshot.branch ?? snapshot.detachedHead ?? '—'}</span>
              <span className="gbar-spacer" />
              <button type="button" className="gbar-x gbar-refresh" onClick={fetchGraph} aria-label={t('branchRefresh')} title={t('branchRefresh')} disabled={graphBusy}>
                {graphBusy ? <span className="gbar-spin" /> : (
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M13.4 8a5.4 5.4 0 1 1-1.6-3.8" />
                    <path d="M13.4 1.5v3h-3" />
                  </svg>
                )}
              </button>
              <button type="button" className="gbar-x" onClick={() => { setGraphOpen(false) }} aria-label="✕">✕</button>
            </div>
            {graph === null ? (
              <div className="gbar-graph-empty">{graphBusy ? t('loading') : t('noChanges')}</div>
            ) : graphLayout === null || graphLayout.rows.length === 0 ? (
              <div className="gbar-graph-empty">{t('noChanges')}</div>
            ) : (
              <div className="gbar-graph-table" role="table" aria-label={t('graphTitle')}>
                <div className="gbar-graph-row gbar-graph-head" role="row">
                  <span className="gbar-c-graph" role="columnheader">{t('graphColGraph')}</span>
                  <span className="gbar-c-hash" role="columnheader">{t('graphColCommit')}</span>
                  <span className="gbar-c-subject" role="columnheader">{t('graphColSubject')}</span>
                  <span className="gbar-c-author" role="columnheader">{t('graphColAuthor')}</span>
                  <span className="gbar-c-date" role="columnheader">{t('graphColDate')}</span>
                  <span className="gbar-c-tag" role="columnheader" />
                </div>
                {graphLayout.rows.map((row, index) => {
                  const commit = graph.commits[index]
                  if (commit === undefined) return null
                  return (
                    <div key={commit.fullHash} className="gbar-graph-row" role="row">
                      <span className="gbar-c-graph" role="cell"><GraphCell row={row} lanes={graphLayout.lanes} /></span>
                      <span className="gbar-c-hash" role="cell"><code className="gbar-hash">{commit.hash}</code></span>
                      <span className="gbar-c-subject" role="cell">
                        <span className="gbar-subject">{commit.subject}</span>
                        {commit.refs !== '' ? <span className="gbar-refs">{commit.refs}</span> : null}
                      </span>
                      <span className="gbar-c-author" role="cell">{commit.author}</span>
                      <span className="gbar-c-date" role="cell" title={commit.date}>{commit.dateRelative}</span>
                      <span className="gbar-c-tag" role="cell">
                        <button type="button" className="gbar-ren" onClick={() => { openTagDialog(commit.fullHash, commit.hash) }} title={t('tagCreate')}>
                          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                            <path d="M2.5 6.8V3.5a1 1 0 0 1 1-1h3.3c.27 0 .52.1.71.3l5.9 5.9a1 1 0 0 1 0 1.4l-3.9 3.9a1 1 0 0 1-1.4 0l-5.9-5.9a1 1 0 0 1-.3-.71Z" />
                            <circle cx="5.4" cy="5.4" r="0.5" fill="currentColor" stroke="none" />
                          </svg>
                        </button>
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>,
        document.body,
      ) : null}

      {/* Transient notice */}
      {notice !== null ? createPortal(
        <div className={'gbar-notice gbar-' + notice.kind} role="status">{notice.text}</div>,
        document.body,
      ) : null}
    </span>
  )
}

// ---------------------------------------------------------------------------
// Diff view — a right-sidebar tab beside 文件 (always available,
// even on a clean tree). File list + per-file diff with the commit band at
// the foot, filling the whole tab.
// ---------------------------------------------------------------------------

export interface DiffPanelProps {
  /** Framework session kit: the definite current session id. */
  sessionId: SessionId
  /** Framework session kit: live conversation snapshot selector. */
  useSession: <T>(selector: (snapshot: SessionSnapshot) => T) => T
  /** Injected: the ui-tweaks settings store (reads `gitBarEnabled`). */
  controller: SettingsClient
  /** Locale-bound translator for the GitBar labels. */
  t: Translate
}

export function DiffPanel({ sessionId, useSession, controller, t }: DiffPanelProps) {
  const enabled = useGitBarEnabled(controller)
  const sessionStr = String(sessionId)
  const agentRunning = useSession(snapshot => snapshot.running) ?? false

  const [snapshot, refresh] = useGitStatus(enabled, { session: sessionStr })
  const [diff, setDiff] = useState<GitDiffResult | null>(null)
  const [diffMode, setDiffMode] = useState<'hunk' | 'full'>('hunk')
  const [diffPath, setDiffPath] = useState<string | null>(null)
  // Bumped by the header refresh button: the diff effect below reruns only on
  // selection/mode changes, so a manual refresh needs its own trigger.
  const [diffNonce, setDiffNonce] = useState(0)
  const [message, setMessage] = useState('')
  // Optional tag for the commit band — with "commit & push" the whole
  // release sequence (commit → tag → push code → push tag) is one click.
  const [tagInput, setTagInput] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set())
  const [filesHeight, setFilesHeight] = useState<number | null>(null)
  const [commitHeight, setCommitHeight] = useState<number | null>(null)
  const [dragging, setDragging] = useState<'files' | 'commit' | null>(null)
  /** This panel's root — never `document.querySelector('.gbar-view')`, which
   *  picks the first mounted panel when several are alive. */
  const viewRef = useRef<HTMLDivElement | null>(null)

  const showNotice = (kind: 'ok' | 'err', text: string): void => {
    setNotice({ kind, text })
    window.setTimeout(() => setNotice(null), 4000)
  }

  const run = async (label: string, fn: () => Promise<void>): Promise<boolean> => {
    if (busy !== null) return false
    setBusy(label)
    try {
      await fn()
      return true
    } catch (cause) {
      showNotice('err', cause instanceof Error ? cause.message : String(cause))
      return false
    } finally {
      setBusy(null)
    }
  }

  const toggleExclude = (path: string): void => {
    setExcluded(current => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  // Auto-select the first changed file so the panel opens with a diff. Runs
  // when the snapshot first arrives (it is null on mount), and again only if
  // the user has not picked a file yet.
  useEffect(() => {
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    setDiffPath(current => current ?? snapshot?.files[0]?.path ?? null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot])

  const selectDiffFile = (path: string): void => {
    setDiffPath(path)
  }

  const switchDiffMode = (mode: 'hunk' | 'full'): void => {
    setDiffMode(mode)
  }

  // Header refresh: re-pull the status snapshot (file list, ±nums) and bump the
  // nonce so the selected file's diff refetches even though selection and mode
  // are unchanged.
  const refreshPanel = (): void => {
    void run('refresh', async () => {
      await refresh()
      setDiffNonce(n => n + 1)
    })
  }

  // Load the selected file's diff when the selection/mode changes, or when the
  // header refresh button bumps `diffNonce` — a file edited outside the panel
  // (or by the agent) keeps its stale diff until one of these fires.
  useEffect(() => {
    if (sessionStr === undefined || diffPath === null) return
    let cancelled = false
    setDiff(null)
    void apiGet<GitDiffResult>(
      `${GIT_ROUTE}/diff?${targetQuery({ session: sessionStr })}&file=${encodeURIComponent(diffPath)}&mode=${diffMode}`,
    ).then(result => {
      if (!cancelled) setDiff(result)
    }).catch(cause => {
      if (!cancelled) showNotice('err', cause instanceof Error ? cause.message : String(cause))
    })
    return () => { cancelled = true }
  }, [sessionStr, diffPath, diffMode, diffNonce])

  const doCommit = (push: boolean): void => {
    if (agentRunning) return
    void run(push ? 'commit-push' : 'commit', async () => {
      const msg = message.trim()
      if (msg === '') {
        showNotice('err', t('commitEmpty'))
        return
      }
      const tag = tagInput.trim()
      const result = await apiPost<{ hash?: string; pushed: boolean; tag?: string }>(`${GIT_ROUTE}/commit`, {
        session: sessionStr,
        message: msg,
        push,
        exclude: [...excluded],
        ...(tag !== '' ? { tag } : {}),
      })
      setMessage('')
      setTagInput('')
      setExcluded(new Set())
      await refresh()
      const tagged = result.tag !== undefined ? ` · 🏷 ${result.tag}` : ''
      showNotice('ok', push
        ? `✓ ${result.hash ?? 'committed'} · pushed${tagged}`
        : `✓ ${result.hash ?? 'committed'}${tagged}`)
    })
  }

  // Drag a horizontal splitter to redistribute height between the view's
  // sections. Only the dragged section gets an explicit height; the diff pane is
  // the flexible one, so every pixel a neighbour gains comes out of the diff and
  // the total never exceeds the panel. Double-click restores automatic sizing.
  const startVResize = (
    target: 'files' | 'commit',
    event: { clientY: number; preventDefault: () => void },
  ): void => {
    event.preventDefault()
    const panel = viewRef.current
    const measure = (selector: string): number => {
      const el = panel?.querySelector(selector) ?? null
      return el === null ? 0 : el.getBoundingClientRect().height
    }
    const startY = event.clientY
    const startFiles = measure('.gbar-files')
    const startCommit = measure('.gbar-side-commit')
    const startDiff = measure('.gbar-diff')
    setDragging(target)
    let frame = 0
    let lastY = event.clientY
    const apply = (): void => {
      frame = 0
      const delta = lastY - startY
      if (target === 'files') {
        // Dragging down grows the file list and shrinks the diff.
        const ceiling = Math.max(MIN_FILES_H, startFiles + startDiff - MIN_DIFF_H)
        setFilesHeight(Math.round(Math.min(ceiling, Math.max(MIN_FILES_H, startFiles + delta))))
      } else {
        // Dragging up grows the commit band and shrinks the diff.
        const ceiling = Math.max(MIN_COMMIT_H, startCommit + startDiff - MIN_DIFF_H)
        setCommitHeight(Math.round(Math.min(ceiling, Math.max(MIN_COMMIT_H, startCommit - delta))))
      }
    }
    const onMove = (move: PointerEvent): void => {
      lastY = move.clientY
      // pointermove fires far more often than the display refreshes: coalesce
      // to at most one state update per animation frame.
      if (frame === 0) frame = window.requestAnimationFrame(apply)
    }
    const onUp = (): void => {
      if (frame !== 0) {
        window.cancelAnimationFrame(frame)
        frame = 0
        apply()
      }
      setDragging(null)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  if (!enabled || sessionStr === undefined) return null
  // Not a repo: the tab keeps its place and says so (tabs cannot hide
  // per-session the way the old pills did).
  if (snapshot !== null && !snapshot.isRepo) {
    return (
      <div className="gbar-view">
        <div className="gbar-view-empty">{t('notRepo')}</div>
      </div>
    )
  }

  // Cold start (no cached snapshot yet): paint the view SHELL at once with a
  // loading body instead of returning null. With the shared snapshot cache
  // this state is rare and brief.
  if (snapshot === null) {
    return (
      <div className="gbar-view">
        <div className="gbar-side-head">
          <span className="gbar-title">{t('diffView')}</span>
          <span className="gbar-spacer" />
        </div>
        <div className="gbar-side-body">
          <div className="gbar-diff"><div className="gbar-empty"><span className="gbar-spin" /> {t('loading')}</div></div>
        </div>
      </div>
    )
  }

  const dirty = !snapshot.clean

  return (
    <div className="gbar-view" ref={viewRef}>
      <div className="gbar-side-head">
        <span className="gbar-title">{diffPath ?? t('diffView')}</span>
        <span className="gbar-sub">
          {snapshot.files.length} {t('diffFiles')} · <span className="gbar-a">+{snapshot.totalAdded}</span> <span className="gbar-d">−{snapshot.totalDeleted}</span>
        </span>
        <span className="gbar-spacer" />
        <div className="gbar-seg" role="group">
          <button type="button" className={diffMode === 'hunk' ? 'gbar-on' : ''} onClick={() => { switchDiffMode('hunk') }}>{t('diffOnly')}</button>
          <button type="button" className={diffMode === 'full' ? 'gbar-on' : ''} onClick={() => { switchDiffMode('full') }}>{t('diffFull')}</button>
        </div>
        <button type="button" className="gbar-side-half" onClick={refreshPanel} disabled={busy !== null} title={t('branchRefresh')} aria-label={t('branchRefresh')}>
          {busy === 'refresh' ? <span className="gbar-spin" /> : (
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M13.4 8a5.4 5.4 0 1 1-1.6-3.8" />
              <path d="M13.4 1.5v3h-3" />
            </svg>
          )}
        </button>
      </div>
          <div className="gbar-side-body">
            <div
              className="gbar-files"
              style={filesHeight === null
                ? { maxHeight: FILES_AUTO_MAX }
                : { height: filesHeight, maxHeight: SECTION_MAX }}
            >
              {snapshot.files.map(file => {
                const isExcluded = excluded.has(file.path)
                // Split the path so the directory renders dim and the filename
                // bright — the eye scans by filename, not by folder.
                const slash = file.path.lastIndexOf('/')
                const dir = slash >= 0 ? file.path.slice(0, slash + 1) : ''
                const base = slash >= 0 ? file.path.slice(slash + 1) : file.path
                return (
                  <div key={file.path} className={'gbar-file' + (diffPath === file.path ? ' gbar-on' : '') + (isExcluded ? ' gbar-excl' : '')}>
                    <button
                      type="button"
                      className={'gbar-chk' + (isExcluded ? ' gbar-off' : '')}
                      onClick={() => { toggleExclude(file.path) }}
                      aria-label={isExcluded ? t('excludeFile') : t('includeFile')}
                    >
                      {isExcluded ? '✕' : '✓'}
                    </button>
                    <button
                      type="button"
                      className="gbar-file-main"
                      onClick={() => { selectDiffFile(file.path) }}
                      title={file.path}
                    >
                      <span className={'gbar-st ' + statusClass(file.status)}>{statusLetter(file.status)}</span>
                      <span className="gbar-path">{dir !== '' ? <span className="gbar-dir">{dir}</span> : null}<span>{base}</span></span>
                      <span className="gbar-nums">
                        <span className="gbar-a">+{file.added}</span> <span className="gbar-d">−{file.deleted}</span>
                      </span>
                    </button>
                  </div>
                )
              })}
            </div>
            <div
              className={'gbar-vsplit' + (dragging === 'files' ? ' gbar-dragging' : '')}
              role="separator"
              aria-orientation="horizontal"
              title={t('diffResizeFiles')}
              onPointerDown={event => { startVResize('files', event) }}
              onDoubleClick={() => { setFilesHeight(null) }}
            />
            {diff === null ? (
              <div className="gbar-diff"><div className="gbar-empty">{snapshot.clean || snapshot.files.length === 0 ? t('clean') : t('loading')}</div></div>
            ) : diff.lines.length === 0 ? (
              <div className="gbar-diff"><div className="gbar-empty">{t('noChanges')}</div></div>
            ) : (
              <DiffView
                lines={diff.lines}
                truncated={diff.truncated}
                resetKey={`${diff.path}\u0000${diff.mode}`}
              />
            )}
            {dirty ? (
              <div
                className={'gbar-vsplit' + (dragging === 'commit' ? ' gbar-dragging' : '')}
                role="separator"
                aria-orientation="horizontal"
                title={t('diffResizeCommit')}
                onPointerDown={event => { startVResize('commit', event) }}
                onDoubleClick={() => { setCommitHeight(null) }}
              />
            ) : null}
          </div>
          <div className="gbar-side-foot">
            <span className="gbar-dot" />
            {snapshot.branch ?? '—'} · {dirty ? t('dirty') : t('clean')}
          </div>
          {dirty ? (
            <div
              className="gbar-side-commit"
              style={commitHeight === null ? undefined : { height: commitHeight, maxHeight: SECTION_MAX }}
            >
              <div className="gbar-crow">
                <textarea
                  value={message}
                  onChange={event => { setMessage(event.target.value) }}
                  onKeyDown={event => {
                    // Enter commits; Shift+Enter adds a line, now that this field
                    // can be dragged tall enough for a multi-line message.
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault()
                      doCommit(false)
                    }
                  }}
                  placeholder={t('commitPlaceholder')}
                  aria-label={t('commitMessage')}
                  rows={1}
                />
              </div>
              <div className="gbar-actions">
                <input
                  className="gbar-taginput"
                  value={tagInput}
                  onChange={event => { setTagInput(event.target.value) }}
                  onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); doCommit(false) } }}
                  placeholder={t('tagCommitPlaceholder')}
                  aria-label={t('tagCommitPlaceholder')}
                />
                <button
                  type="button"
                  className="gbar-btn gbar-soft"
                  onClick={() => { doCommit(false) }}
                  disabled={busy !== null || agentRunning}
                  title={agentRunning ? t('commitBusy') : undefined}
                >
                  {busy === 'commit' ? <span className="gbar-spin" /> : null} {t('commitSubmit')}
                </button>
                <button
                  type="button"
                  className="gbar-btn gbar-primary"
                  onClick={() => { doCommit(true) }}
                  disabled={busy !== null || agentRunning}
                  title={agentRunning ? t('commitBusy') : undefined}
                >
                  {busy === 'commit-push' ? <span className="gbar-spin" /> : null} {t('commitSubmitPush')}
                </button>
              </div>
            </div>
          ) : null}
        {/* Transient notice */}
        {notice !== null ? (
          <div className={'gbar-notice gbar-' + notice.kind} role="status">{notice.text}</div>
        ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Diff tab title — `sidebar.right.pane.tab.title`: the chip text plus the
// uncommitted-changes dot, so the dirty state reads on the tab strip without
// opening the tab (the old header icon's dot, moved onto the chip).
// ---------------------------------------------------------------------------

export function DiffTabTitle({ sessionId, controller, t }: {
  sessionId: SessionId
  controller: SettingsClient
  t: Translate
}) {
  const enabled = useGitBarEnabled(controller)
  const [snapshot] = useGitStatus(enabled, { session: String(sessionId) })
  const dirty = snapshot !== null && snapshot.isRepo && !snapshot.clean
  return (
    <span>{t('diffView')}{dirty ? <span className="gbar-tab-dot" aria-hidden /> : null}</span>
  )
}

// ---------------------------------------------------------------------------
// Hero (new-session) branch chip — the session header does not mount on the
// blank/new-session screen, so the chip rides that row's own extension seat:
// `conversation.hero.options`, a root-scoped list slot the Conversation renders
// right-aligned in the hero row after the workspace and preset controls.
//
// Everything it needs arrives as props: the slot's standard share carries the
// Session id and the Workspace snapshot, so the git target resolves from data
// rather than by scraping the workspace chip out of the DOM, and the chip is an
// ordinary flex sibling instead of a body-mounted React root pinned to a
// measured rectangle. Git ops resolve through the workspace's stable id
// (`wsId` target, which survives duplicate titles); when that workspace is not
// a repository the chip renders nothing.
// ---------------------------------------------------------------------------

/** Slot props: the hero row's standard share + the injected settings store + locale. */
export type HeroBranchChipProps = PropsRuntime<'conversation.hero.options'> & {
  /** Injected: the ui-tweaks settings store (reads `gitBarEnabled`). */
  controller: SettingsClient
  /** Locale-bound translator for the GitBar labels. */
  t: Translate
}

export function HeroBranchChipEntry({ sessionId, controller, t, useWorkspaces }: HeroBranchChipProps) {
  const enabled = useGitBarEnabled(controller)
  // The hero row is the New Session surface, so the Session is blank and the
  // only usable target is the Workspace it will run in.
  const wsId = useWorkspaces(state => state.items.find(workspace => workspace.sessionIds.includes(sessionId))?.workspaceId ?? '')
  const [snapshot, refresh] = useGitStatus(enabled, { wsId })
  const [branchOpen, setBranchOpen] = useState(false)
  const [branches, setBranches] = useState<GitBranches | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [renameTarget, setRenameTarget] = useState<string | null>(null)
  const [renameName, setRenameName] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const chipRef = useRef<HTMLButtonElement | null>(null)
  const popRef = useRef<HTMLDivElement | null>(null)

  const showNotice = (kind: 'ok' | 'err', text: string): void => {
    setNotice({ kind, text })
    window.setTimeout(() => setNotice(null), 4000)
  }

  const run = async (label: string, fn: () => Promise<void>): Promise<boolean> => {
    if (busy !== null) return false
    setBusy(label)
    try {
      await fn()
      return true
    } catch (cause) {
      showNotice('err', cause instanceof Error ? cause.message : String(cause))
      return false
    } finally {
      setBusy(null)
    }
  }

  const loadBranches = (): void => {
    void apiGet<GitBranches>(`${GIT_ROUTE}/branches?${targetQuery({ wsId })}`)
      .then(setBranches)
      .catch(cause => { showNotice('err', cause instanceof Error ? cause.message : String(cause)) })
  }

  const pickBranch = (name: string): void => {
    if (name === branches?.current) return
    void run('checkout', async () => {
      await apiPost(`${GIT_ROUTE}/checkout`, { wsId, branch: name })
      setBranchOpen(false)
      await refresh()
      loadBranches()
      showNotice('ok', `→ ${name}`)
    })
  }

  // Pull the branch shown in the popup header (upstream required).
  const pullBranch = (): void => {
    const target = snapshot?.upstream ?? snapshot?.branch ?? ''
    void run('pull', async () => {
      await apiPost(`${GIT_ROUTE}/pull`, { wsId })
      setBranchOpen(false)
      await refresh()
      showNotice('ok', `⬇ ${target}`)
    })
  }

  const deleteLocal = (name: string): void => {
    if (confirmDelete === name) {
      setConfirmDelete(null)
      void run('branch-delete', async () => {
        await apiPost(`${GIT_ROUTE}/branch-delete`, { wsId, name })
        loadBranches()
        showNotice('ok', `🗑 ${name}`)
      })
    } else {
      setConfirmDelete(name)
      window.setTimeout(() => { setConfirmDelete(current => (current === name ? null : current)) }, 3000)
    }
  }

  const deleteRemote = (name: string): void => {
    if (confirmDelete === name) {
      setConfirmDelete(null)
      void run('remote-delete', async () => {
        await apiPost(`${GIT_ROUTE}/remote-delete`, { wsId, name })
        loadBranches()
        showNotice('ok', `🗑 ${name}`)
      })
    } else {
      setConfirmDelete(name)
      window.setTimeout(() => { setConfirmDelete(current => (current === name ? null : current)) }, 3000)
    }
  }

  const openRename = (name: string): void => {
    setConfirmDelete(null)
    setRenameName(name)
    setRenameTarget(name)
  }

  const renameBranch = (): void => {
    if (renameTarget === null) return
    const from = renameTarget
    const to = renameName.trim()
    if (to === '' || to === from) { setRenameTarget(null); return }
    void run('branch-rename', async () => {
      await apiPost(`${GIT_ROUTE}/branch-rename`, { wsId, name: from, newName: to })
      setRenameTarget(null)
      loadBranches()
      await refresh()
      showNotice('ok', `✎ ${from} → ${to}`)
    })
  }

  // Close on outside click / Escape.
  useEffect(() => {
    if (!branchOpen) return
    const onDown = (event: MouseEvent): void => {
      const node = event.target as Node | null
      if (node === null) return
      if (chipRef.current?.contains(node) || popRef.current?.contains(node)) return
      setBranchOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setBranchOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [branchOpen])

  if (snapshot === null || !snapshot.isRepo) return null

  const dirty = !snapshot.clean

  return (
    <span className="gbar gbar-hero">
      <span className="gbar-bwrap">
        <button
          type="button"
          ref={chipRef}
          className={'gbar-chip' + (branchOpen ? ' gbar-open' : '')}
          onClick={() => { setBranchOpen(value => { if (!value) loadBranches(); return !value }) }}
          title={dirty ? t('dirty') : t('clean')}
          aria-expanded={branchOpen}
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <circle cx="4.5" cy="3.5" r="1.8" />
            <circle cx="4.5" cy="12.5" r="1.8" />
            <circle cx="12" cy="5.5" r="1.8" />
            <path d="M4.5 5.3v5.4" />
            <path d="M12 7.3c0 3-3.5 4.8-7.5 3.4" />
          </svg>
          <span className="gbar-bname">{snapshot.branch ?? snapshot.detachedHead ?? '—'}</span>
        </button>
        {branchOpen ? (
          <div className="gbar-pop" ref={popRef} role="menu">
          <div className="gbar-pop-head">
            <svg style={{ width: 14, height: 14, color: 'var(--dsw-alias-state-business-primary)', flex: 'none' }} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"><circle cx="4.5" cy="3.5" r="1.8" /><circle cx="4.5" cy="12.5" r="1.8" /><circle cx="12" cy="5.5" r="1.8" /><path d="M4.5 5.3v5.4" /><path d="M12 7.3c0 3-3.5 4.8-7.5 3.4" /></svg>
            <span className="cname">{snapshot.branch ?? snapshot.detachedHead ?? '—'}</span>
            <span className="state">
              <span style={{ width: 6, height: 6, borderRadius: 999, background: dirty ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-state-success-primary)' }} />
              {snapshot.ahead > 0 ? <span>↑{snapshot.ahead}</span> : null}
              {snapshot.behind > 0 ? <span>↓{snapshot.behind}</span> : null}
            </span>
            {snapshot.branch !== null && snapshot.upstream !== undefined ? (
              <button
                type="button"
                className="gbar-pull"
                style={{ marginLeft: 'auto' }}
                onClick={pullBranch}
                disabled={busy !== null}
                title={t('branchPull')}
                aria-label={t('branchPull')}
              >
                {busy === 'pull' ? <span className="gbar-spin" /> : (
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M8 2.5v7.5" />
                    <path d="M4.6 6.9 8 10.3l3.4-3.4" />
                    <path d="M2.5 13.5h11" />
                  </svg>
                )}
              </button>
            ) : null}
          </div>
          <div className="gbar-pop-body">
            <div className="gbar-sec">{t('branchLocal')}{branches !== null ? <span className="gbar-count">{branches.local.length}</span> : null}</div>
            {branches === null ? (
              <div className="gbar-loading"><span className="gbar-spin" />{t('loading')}</div>
            ) : branches.local.map(name => (
              <div key={name} className="gbar-rowwrap">
                <button type="button" className={'gbar-row' + (name === branches.current ? ' gbar-cur' : '')} onClick={() => { pickBranch(name) }}>
                  <span>{name}</span>
                  {name === branches.current ? <span className="gbar-check" aria-hidden>✓</span> : null}
                </button>
                {!isProtectedBranch(name) ? (
                  <button type="button" className="gbar-ren" onClick={() => { openRename(name) }} title={t('branchRename')}>
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M11.3 2a1.9 1.9 0 0 1 2.7 2.7L6.4 12.3l-3.9 1.2 1.2-3.9L11.3 2Z" />
                    </svg>
                  </button>
                ) : null}
                {name !== branches.current && !isProtectedBranch(name) ? (
                  <button type="button" className={'gbar-del' + (confirmDelete === name ? ' gbar-arm' : '')} onClick={() => { deleteLocal(name) }} title={t('branchDelete')}>
                    {confirmDelete === name ? t('branchDeleteConfirm') : '🗑'}
                  </button>
                ) : null}
              </div>
            ))}
            <div className="gbar-sec">{t('branchRemote')}{branches !== null ? <span className="gbar-count">{branches.remote.length}</span> : null}</div>
            {branches?.remote.map(name => (
              <div key={name} className="gbar-rowwrap">
                <button type="button" className="gbar-row" onClick={() => { pickBranch(shortBranch(name)) }}>
                  <span>{shortBranch(name)}</span>
                  <span className="gbar-rm">{name.split('/')[0]}</span>
                </button>
                {!isProtectedBranch(shortBranch(name)) ? (
                  <button type="button" className={'gbar-del' + (confirmDelete === name ? ' gbar-arm' : '')} onClick={() => { deleteRemote(name) }} title={t('branchRemoteDelete')}>
                    {confirmDelete === name ? t('branchDeleteConfirm') : '🗑'}
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}
      </span>
      {notice !== null ? createPortal(
        <div className={'gbar-notice gbar-' + notice.kind} role="status">{notice.text}</div>,
        document.body,
      ) : null}
      {renameTarget !== null ? createPortal(
        <div className="gbar-modal-wrap" onMouseDown={event => { if (event.target === event.currentTarget) setRenameTarget(null) }}>
          <div className="gbar-modal" role="dialog" aria-label={t('branchRename')}>
            <div className="gbar-head">
              <span className="gbar-title">{t('branchRename')}</span>
              <span className="gbar-branch">{renameTarget}</span>
              <button type="button" className="gbar-x" onClick={() => { setRenameTarget(null) }} aria-label="✕">✕</button>
            </div>
            <input
              value={renameName}
              onChange={event => { setRenameName(event.target.value) }}
              onKeyDown={event => { if (event.key === 'Enter') renameBranch() }}
              placeholder={t('branchNewPlaceholder')}
              aria-label={t('branchRename')}
              autoFocus
              onFocus={event => { event.target.select() }}
            />
            <div className="gbar-foot">
              <button type="button" className="gbar-btn gbar-ghost" onClick={() => { setRenameTarget(null) }}>{t('branchCancel')}</button>
              <button type="button" className="gbar-btn gbar-primary" onClick={renameBranch} disabled={busy !== null || renameName.trim() === '' || renameName.trim() === renameTarget}>
                {busy === 'branch-rename' ? <span className="gbar-spin" /> : null} {t('branchRename')}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
    </span>
  )
}
