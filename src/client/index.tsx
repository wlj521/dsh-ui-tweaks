/**
 * dsh-ui-tweaks — browser half.
 *
 * Reads and writes the `ui-tweaks` settings namespace through the same-origin
 * route served by the server half, applies the chosen theme live
 * via a runtime `<style>` element, and renders the Settings panel section that
 * edits them.
 *
 * Code font size is deliberately absent: DSH ships that control itself in the
 * Appearance settings (ui-theme's `codeFontSize`), so this plugin neither
 * exposes it nor emits code-font tokens — otherwise the two would fight.
 */

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { RefObject } from 'react'
import type { CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only imports activate the client-service Context declarations this
// entry drives: `ctx.sessions` (api-session-controller), `ctx.slots`
// (ui-renderer), `ctx.locale` (locale), `ctx.commandUi` (ui-commands),
// `ctx.conversation` (ui-conversation) and the `settings.section` slot contract.
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
// DSH 0.3.0: the `uiSession.sessionStatus` augmentation moved into the
// session-status Client plugin (it augments `@deepseek-ai/dsh-client-ui-session/client`).
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only import activates the dsh-client-ui-settings slot declarations
// (`settings.section`) and the client-side settings scope contract.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only import activates the dsh-client-ui-conversation slot declarations
// (`conversation.input.dock`) that host the git-bar warmup seat, and the
// Context declaration for
// `ctx.conversation` (the /init command's scope-addressed send / input registry).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only import activates the Context declaration for `ctx.commandUi`
// (client slash-command contributions) and provides the contribution types.
import type { SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client'
// Type-only import activates the Context declarations for
// `ctx.sidebarRightTabs` (right-sidebar tab-type registry) and the
// `sidebar.right.pane.tab` keyed seat the diff body renders into.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
// Type-only import activates the Context declaration for `ctx.uiWorkspace`,
// whose `openSession` replaced the removed `ctx.sessions.open` in DSH
// 0.1.6-alpha.2 — the notification click navigates through it.
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { BranchChipEntry, DiffPanel, DiffTabTitle, GitWarmup, HeroBranchChipEntry, installGitBarStyles } from './gitbar.tsx'
import { DiffIcon } from './icons.tsx'
import { ArchiveSection, installArchiveStyles } from './archive.tsx'
import { SessionDeleteMenuItem, installSessionMenuStyles, SESSION_DELETE_MENU_ID, SESSION_DELETE_MENU_ORDER } from './session-menu.tsx'
import { McpSection, installMcpStyles } from './mcp.tsx'
import { installSearchStyles, SEARCH_ROUTE, SearchSection } from './search.tsx'
import { installSelectMenuStyles } from './select-menu.tsx'
import { PreciseCacheHitEntry } from './cachehit.tsx'
import { disposeNotifierResources, installTaskNotifier, previewAlerts, requestNotifyPermission } from './notifier.ts'
import { NAV_ICON_KEYS, SectionNavIcon } from './nav-icons.tsx'
import { isDesktopShell } from './shell.ts'
import { RouteError, requestJson } from './transport.ts'
import { ToastView, useToast } from './toast.tsx'

const NS = 'ui-tweaks'
const SETTINGS_ROUTE = '/_dsh/ui-tweaks/settings'

/**
 * Conversation skin ids mirrored from `src/config.ts`'s `ThemeStyle` — the two
 * type unions have to be spelled out here because the client bundle cannot
 * import the server module's types.
 */
type ThemeStyleValue = 'default' | 'particles'

/** Particle glow colours mirrored from `src/config.ts`'s `ParticleColor`. */
type ParticleColorValue = 'mint' | 'electric' | 'violet' | 'sky' | 'amber' | 'coral' | 'rose' | 'silver'

/** Default glow colour of the Soft glow skin. Keep in sync with src/config.ts. */
const DEFAULT_PARTICLE_COLOR: ParticleColorValue = 'mint'

/** Ambient-wash strengths mirrored from `src/config.ts`'s `GlowStrength`. */
type GlowStrengthValue = 'off' | 'subtle' | 'soft'

/** Default ambient-wash strength. Keep in sync with src/config.ts. */
const DEFAULT_GLOW_STRENGTH: GlowStrengthValue = 'subtle'

/** Picker order. Keep in sync with src/config.ts's GLOW_STRENGTH_OPTIONS. */
const GLOW_STRENGTHS: readonly GlowStrengthValue[] = ['off', 'subtle', 'soft']

/** Narrow an unknown persisted value to a known wash strength. */
function isGlowStrength(x: unknown): x is GlowStrengthValue {
  return typeof x === 'string' && (GLOW_STRENGTHS as readonly string[]).includes(x)
}

/** Picker order. Keep in sync with src/config.ts's PARTICLE_COLOR_OPTIONS. */
const PARTICLE_COLORS: readonly ParticleColorValue[] = ['mint', 'electric', 'violet', 'sky', 'amber', 'coral', 'rose', 'silver']

/** Narrow an unknown persisted value to a known particle colour. */
function isParticleColor(x: unknown): x is ParticleColorValue {
  return typeof x === 'string' && (PARTICLE_COLORS as readonly string[]).includes(x)
}

/**
 * Normalize a user-typed colour to lowercase `#rrggbb`.
 * Mirrors `normalizeHexColor` in `src/config.ts` — the client bundle cannot
 * import the server module, so the two copies must stay in step.
 * @param value - the raw stored or typed value.
 * @returns the normalized colour, or `undefined` when it is not a hex colour.
 */
function normalizeHexColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim().toLowerCase()
  const short = /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/u.exec(text)
  if (short !== null) {
    const [, r, g, b] = short
    if (r !== undefined && g !== undefined && b !== undefined) return `#${r}${r}${g}${g}${b}${b}`
  }
  const long = /^#?([0-9a-f]{6})$/u.exec(text)
  if (long !== null && long[1] !== undefined) return `#${long[1]}`
  return undefined
}

/** Representative swatch hex per colour (the vivid value, legible on a light panel). */
const PARTICLE_SWATCH: Record<ParticleColorValue, string> = {
  mint: '#2dd4bf',
  electric: '#5b9dff',
  violet: '#a97bff',
  sky: '#38bdf8',
  amber: '#e0a458',
  coral: '#f0835a',
  rose: '#e08a9b',
  silver: '#c7d2e0',
}

/** Localized label key per wash strength. */
const GLOW_STRENGTH_LABEL: Record<GlowStrengthValue, LocaleKey> = {
  off: 'glowOff',
  subtle: 'glowSubtle',
  soft: 'glowSoft',
}

/** Localized label key per colour. */
const PARTICLE_LABEL: Record<ParticleColorValue, LocaleKey> = {
  mint: 'colorMint',
  electric: 'colorElectric',
  violet: 'colorViolet',
  sky: 'colorSky',
  amber: 'colorAmber',
  coral: 'colorCoral',
  rose: 'colorRose',
  silver: 'colorSilver',
}

interface TweaksValue {
  /** Conversation theme: 'default' keeps the stock look, 'particles' applies the Particle skin. Keep in sync with src/config.ts. */
  themeStyle?: ThemeStyleValue
  /** Glow colour of the Soft glow skin. Keep in sync with src/config.ts. */
  particleColor?: ParticleColorValue
  /** Custom glow colour (`#rrggbb`) overriding `particleColor`. Keep in sync with src/config.ts. */
  glowColorCustom?: string
  /** Strength of the Soft glow skin's ambient wash. Keep in sync with src/config.ts. */
  glowStrength?: GlowStrengthValue
  /** Preferred web-search engine (bing | ddg | exa | tavily | keenable | perplexity | deepseek). */
  searchEngine?: string
  /** Bing market code (e.g. zh-CN). */
  bingMarket?: string
  /** Whether the GitBar (branch / diff / commit pills) is shown. */
  gitBarEnabled?: boolean
  /** Whether the Archive manager (sidebar entry above Settings) is shown. */
  archiveManagerEnabled?: boolean
  /** Whether the MCP manager (Settings page listing MCP servers) is shown. */
  mcpManagerEnabled?: boolean
  /** Whether the web-search takeover + 搜索 settings page are enabled. */
  searchEnabled?: boolean
  /** Whether the /init slash command (AGENTS.md bootstrap prompt) is registered. */
  initCommandEnabled?: boolean
  /** Whether the stats-line cache-hit figure keeps two decimals. Keep in sync with src/config.ts. */
  preciseCacheHitEnabled?: boolean
  /** Whether task notifications are active. Keep in sync with src/config.ts. */
  notificationsEnabled?: boolean
  /** Alert only while the tab is hidden or unfocused. */
  notifyOnlyWhenHidden?: boolean
  /** Alert when a session completes its turn. */
  notifyOnComplete?: boolean
  /** Alert when a session blocks on an approval, plan review or question. */
  notifyOnInteraction?: boolean
  /** Blink an unread counter into the tab title. */
  notifyTitleFlash?: boolean
  /** Fire desktop-level Web Notifications. */
  notifySystemNotification?: boolean
  /** Play the synthesized two-note chime. */
  notifySound?: boolean
}

interface ResolvedTweaks {
  themeStyle: ThemeStyleValue
  particleColor: ParticleColorValue
  /** Custom glow colour (`#rrggbb`) overriding `particleColor`; empty when unused. */
  glowColorCustom: string
  glowStrength: GlowStrengthValue
  searchEngine: string
  bingMarket: string
  gitBarEnabled: boolean
  archiveManagerEnabled: boolean
  mcpManagerEnabled: boolean
  searchEnabled: boolean
  initCommandEnabled: boolean
  preciseCacheHitEnabled: boolean
  notificationsEnabled: boolean
  notifyOnlyWhenHidden: boolean
  notifyOnComplete: boolean
  notifyOnInteraction: boolean
  notifyTitleFlash: boolean
  notifySystemNotification: boolean
  notifySound: boolean
}

interface UITweaksSnapshot {
  writable: boolean
  value: TweaksValue
  revision: number
}

const en = {
  nav: 'UI Tweaks',
  settingsTitle: 'UI Tweaks',
  settingsIntro: 'Tune the conversation UI — theme and layout, plus optional features: git bar, archive & MCP managers and the /init command. Changes apply live. Code font size lives in DSH\u2019s own Appearance settings.',
  sectionLayout: 'Layout',
  sectionFeatures: 'Features',
  theme: 'Theme',
  themeHint: 'Conversation skin. Default keeps DSH\u2019s stock look and can always be restored. Soft glow is a static skin: a tinted palette under a single soft accent wash that radiates down from the top of the transcript, selectable among mint, electric blue, violet, sky, amber, coral, rose or silver. No animation, so it costs nothing at runtime. Applied live.',
  themeDefault: 'Default',
  themeParticles: 'Soft glow',
  particleColor: 'Glow colour',
  particleColorHint: 'Glow colour of the accent halos and highlights — pick a preset swatch, or open the colour wheel and choose any colour. Only applies to the Soft glow skin.',
  colorMint: 'Mint',
  colorElectric: 'Electric blue',
  colorViolet: 'Violet',
  colorSky: 'Sky',
  colorAmber: 'Amber',
  colorCoral: 'Coral',
  colorRose: 'Rose',
  colorSilver: 'Silver',
  colorCustom: 'Custom colour',
  colorCustomPlaceholder: '#rrggbb',
  colorCustomReset: 'Back to preset',
  colorCustomMore: 'More colours…',
  colorApply: 'Apply',
  colorCancel: 'Cancel',
  glowStrength: 'Glow strength',
  glowStrengthHint: 'How strong the ambient tint behind the messages is. Subtle keeps it barely visible; Off leaves plain paper (the accent still colours links, code, tables and list markers). Only applies to the Soft glow skin.',
  glowOff: 'Off',
  glowSubtle: 'Subtle',
  glowSoft: 'Soft',
  sectionSearch: 'Web search',
  searchOn: 'On',
  searchOff: 'Off',
  searchEnabled: 'Web search',
  searchEnabledHint: 'Takes over the built-in web_search tool with this plugin\u2019s multi-engine provider, and adds a "搜索" settings page for the engine picker and per-platform API keys. Off restores the stock backend.',
  searchNav: 'Web search',
  searchTitle: 'Web search',
  searchIntro: 'Pick the preferred engine for the built-in web_search tool; any engine that fails falls through to the next one automatically.',
  sectionKeys: 'API keys',
  keyFree: 'FREE',
  keyOptional: 'KEY OPTIONAL',
  keyRequired: 'KEY REQUIRED',
  keyConfigured: 'Configured',
  keyNotConfigured: 'Not configured',
  keyShow: 'Show',
  keyHide: 'Hide',
  keyCopy: 'Copy',
  keyCopied: 'Key copied.',
  keySave: 'Save',
  keyClear: 'Clear',
  keySaved: 'Key saved.',
  keyCleared: 'Key cleared.',
  keyEnvHint: 'Keys are stored in the credentials center, one per line:',
  searchTest: 'Test engine',
  searchTesting: 'Testing…',
  searchTestOk: 'Engine works',
  searchTestFail: 'Engine failed',
  searchEngine: 'Search engine',
  searchEngineHint: 'Backend for the built-in web_search tool. Free engines (Bing, DuckDuckGo) need no key; Exa / Tavily / Keenable use their keyless anonymous quota without one; Perplexity and DeepSeek require a key.',
  searchEngineBing: 'Bing (free)',
  searchEngineDdg: 'DuckDuckGo (free)',
  searchEngineExa: 'Exa',
  searchEngineTavily: 'Tavily',
  searchEngineKeenable: 'Keenable',
  searchEnginePerplexity: 'Perplexity',
  searchEngineDeepseek: 'DeepSeek',
  bingMarket: 'Bing market',
  bingMarketHint: 'Market code for Bing results, e.g. zh-CN or en-US.',
  searchKeysHint: 'API keys live in ~/.dsh/.credentials.yaml, one per line: EXA_API_KEY / TAVILY_API_KEY / KEENABLE_API_KEY / PERPLEXITY_API_KEY / DEEPSEEK_API_KEY: sk-.... Keys resolve from the credentials center first, then environment variables.',
  gitBar: 'Git bar',
  gitBarHint: 'Branch / diff pills above the input inside git repos, with branch management and commit & push; auto-hidden outside git.',
  gitBarOn: 'On',
  gitBarOff: 'Off',
  archiveManager: 'Archive manager',
  archiveManagerHint: 'An Archive settings page to restore or permanently delete archived sessions.',
  archiveManagerOn: 'On',
  archiveManagerOff: 'Off',
  mcpManager: 'MCP manager',
  mcpManagerHint: 'An MCP settings page listing server status and quick actions; edit and restart them.',
  mcpManagerOn: 'On',
  mcpManagerOff: 'Off',
  mcpNav: 'MCP manager',
  mcpTitle: 'MCP servers',
  mcpEmpty: 'No MCP servers configured yet. Add one to get started.',
  mcpStatusActive: 'Running',
  mcpStatusFailed: 'Failed',
  mcpStatusLoading: 'Loading',
  mcpStatusStopped: 'Stopped',
  mcpStatusStopping: 'Stopping',
  mcpStatusDisabled: 'Disabled',
  mcpTools: 'tools',
  mcpAdd: 'Add server',
  mcpAddTitle: 'Add MCP server',
  mcpEditTitle: 'Edit MCP server',
  mcpEdit: 'Edit',
  mcpDelete: 'Delete',
  mcpEnabledAction: 'Enable',
  mcpDisabledAction: 'Disable',
  mcpSaved: 'Saved.',
  mcpRemoved: 'Removed.',
  mcpFormTab: 'Form',
  mcpYamlTab: 'YAML',
  mcpYamlHint: 'Fill in the MCP config directly (serverName / transport / command / args / env / toolCallTimeoutMs / url / headers …). It is validated before saving.',
  mcpYamlPlaceholder: 'serverName: my-server\ntransport: stdio\ncommand: npx\nargs:\n  - "-y"\n  - "@some/mcp-server"\nenv:\n  KEY: value\ntoolCallTimeoutMs: 60000',
  mcpFieldId: 'Instance ID',
  mcpFieldIdHint: 'Loader entry id (letters, digits, - and _ only); it must be unique.',
  mcpFieldName: 'Name',
  mcpFieldNameHint: 'Tool namespace `mcp__<name>__*`; letters, digits, - and _ (1–32).',
  mcpFieldType: 'Type',
  mcpFieldTimeout: 'Timeout (ms)',
  mcpFieldCommand: 'Command',
  mcpFieldCommandPlaceholder: 'e.g. npx',
  mcpFieldArgs: 'Arguments (one per line)',
  mcpFieldEnv: 'Environment variables (optional)',
  mcpFieldUrl: 'URL',
  mcpFieldHeaders: 'Headers (optional)',
  mcpFieldEnabled: 'Enabled',
  mcpSave: 'Save',
  mcpCancel: 'Cancel',
  mcpInvalidId: 'Instance ID may only contain letters, digits, - and _.',
  mcpInvalidName: 'Name may only contain letters, digits, - and _ (1–32 chars).',
  mcpInvalidTimeout: 'Timeout must be a positive integer (ms).',
  mcpInvalidUrl: 'URL must start with http:// or https://.',
  mcpInvalidCommand: 'Command is required.',
  mcpBasicSection: 'Basics',
  mcpConnectionSection: 'Connection',
  mcpEnvHint: 'Passed to the server process. Scroll the list when there are many.',
  mcpHeadersHint: 'Sent with every HTTP request.',
  mcpAddEnv: 'Add variable',
  mcpAddHeader: 'Add header',
  mcpEnvEmpty: 'No environment variables yet',
  mcpHeadersEmpty: 'No headers yet',
  mcpKeyPlaceholder: 'KEY',
  mcpValuePlaceholder: 'value',
  mcpHeaderKeyPlaceholder: 'Header',
  mcpRemoveRow: 'Remove',
  mcpDuplicateKey: 'Duplicate key',
  mcpEmptyKey: 'Variable name cannot be empty',
  mcpEditorHint: 'Changes are written to the profile patch and applied live.',
  mcpUnavailable: 'MCP manager unavailable.',
  mcpDisabledHint: 'MCP management is off. Turn it on in 界面调整 (UI Tweaks) to view and restart MCP servers here.',
  mcpEnable: 'Enable MCP manager',
  initCommand: '/init command',
  initCommandHint: 'The /init slash command: pick a prompt language and the agent analyzes the project and writes AGENTS.md.',
  initCommandOn: 'On',
  initCommandOff: 'Off',
  preciseCacheHit: 'Precise cache hit',
  preciseCacheHitHint: 'Rewrites the cache-hit figure in the stats line under the input box to two decimal places (e.g. 96.35%), computed from the raw cached-read / cached-write / uncached-input token buckets instead of the stock rounded integer.',
  preciseCacheHitOn: 'On',
  preciseCacheHitOff: 'Off',
  sectionNotifications: 'Task alerts',
  notifications: 'Enable alerts',
  notificationsHint: 'Call you back while the tab is in the background: a session finishes its turn, or one starts waiting for your approval, plan review or answer. The switches below apply only while this is on.',
  notifyOn: 'On',
  notifyOff: 'Off',
  notifyOnComplete: 'Alert on finish',
  notifyOnCompleteHint: 'Fire when a session ends its turn — completed, interrupted or failed; the notification says which.',
  notifyOnInteraction: 'Alert on interaction',
  notifyOnInteractionHint: 'Fire when a session waits on you: an approval, a plan review, or a question from the agent.',
  notifyOnlyWhenHidden: 'Only when hidden',
  notifyOnlyWhenHiddenHint: 'Stay quiet while you are looking at this page; alert only once the tab is hidden or unfocused.',
  notifyTitleFlash: 'Tab title flash',
  notifyTitleFlashHint: 'Blink an unread counter into the tab title until you come back.',
  notifySystemNotification: 'System notifications',
  notifySystemNotificationHint: 'Desktop-level notifications; click one to jump straight to that session. Permission is requested when enabled.',
  notifySystemNotificationHintDesktop: 'Desktop-level notifications; click one to jump straight to that session. Inside the desktop app they arrive as native OS notifications — no browser permission prompt appears.',
  notifySound: 'Chime',
  notifySoundHint: 'A soft two-note motif — rising when work finishes, falling when it needs you.',
  notifyTest: 'Test',
  notifyTitleDone: 'Task finished',
  notifyTitleAborted: 'Task interrupted',
  notifyTitleFailed: 'Request failed',
  notifyTitlePending: 'Needs you',
  bodyComplete: '✅ {title} finished its turn.',
  bodyAborted: '⏹ {title} was interrupted before finishing.',
  bodyFailed: '❌ {title} failed: {error}',
  bodyApproval: '⏸ {title} is waiting for your approval.',
  bodyPlan: '📋 {title} has a plan awaiting your review.',
  bodyQuestion: '❓ {title} asked you a question.',
  mcpServerDetail: 'Servers are stored in this profile’s cordis.patch.yml; changes apply live.',
  archiveNav: 'Archive manager',
  archiveTitle: 'Archived sessions',
  archiveEmpty: 'No archived sessions.',
  archiveRestore: 'Restore',
  archiveRestoring: 'Working…',
  archiveDelete: 'Delete',
  archiveDeleteAll: 'Delete all',
  archiveRestoreAll: 'Restore all',
  archiveCount: 'sessions',
  archiveUnavailable: 'Archive unavailable.',
  archiveLiveError: 'This session is running; close it before permanently deleting it.',
  archiveSkipped: 'Deleted {deleted}; {count} could not be removed: {reason}',
  archiveDisabledHint: 'Archive management is off. Turn it on in 界面调整 (UI Tweaks) to restore or permanently delete archived sessions here.',
  archiveEnable: 'Enable archive management',
  archiveRestored: 'Restored.',
  menuDeleteSession: 'Delete session',
  menuDeleteConfirm: 'Delete session?',
  menuDeleting: 'Deleting…',
  menuDeleteRunning: 'This session is running — cannot delete.',
  menuDeleteFailed: 'Delete failed.',
  applied: 'Applied',
  unavailable: 'Settings unavailable.',
  loading: 'Loading…',
  readOnly: 'The active Settings provider is read-only.',
  saved: 'Saved.',
  commitMessage: 'Commit',
  diffFiles: 'files',
  branchLocal: 'Local branches',
  branchRemote: 'Remote branches',
  branchNew: 'New branch',
  branchNewPlaceholder: 'Branch name, e.g. fix/typo',
  branchRename: 'Rename',
  tagsTitle: 'Tag',
  tagCreate: 'New Tag',
  tagCreatePlaceholder: 'Tag name, e.g. v1.2.0',
  tagMessagePlaceholder: 'Message (optional, makes it annotated)',
  tagPush: 'Push Tag',
  tagDelete: 'Delete Tag',
  tagCommitPlaceholder: 'Tag (optional)',
  branchCreate: 'Create',
  diffView: 'File diff',
  diffOnly: 'Hunks',
  diffFull: 'Full file',
  diffResizeFiles: 'Drag to resize the file list (double-click resets)',
  diffResizeCommit: 'Drag to resize the commit area (double-click resets)',
  commitTitle: 'Commit changes',
  commitPlaceholder: 'Describe your changes…',
  commitHint: 'Committing stages the checked files (untracked included) and commits; unchecked files are excluded from this commit. “Commit & push” also pushes; a new branch gets an -u upstream.',
  commitWillCommit: 'To commit',
  commitViewDiff: 'View',
  commitEmpty: 'Write a commit message first',
  commitCancel: 'Cancel',
  commitSubmit: 'Commit',
  commitSubmitPush: 'Commit & push',
  commitBusy: 'Task in progress — commit is unavailable while the agent is working.',
  dirty: 'Uncommitted changes',
  clean: 'Working tree clean',
  noChanges: 'No changes here.',
  branchDelete: 'Delete branch',
  branchDeleteConfirm: 'Confirm?',
  branchRemoteDelete: 'Delete remote branch',
  branchFrom: 'From branch',
  branchFromHead: 'Current HEAD (default)',
  branchGraph: 'Graph',
  branchCancel: 'Cancel',
  branchRefresh: 'Refresh',
  graphTitle: 'Commit graph',
  graphColGraph: 'Graph',
  graphColCommit: 'Commit',
  graphColSubject: 'Description',
  graphColAuthor: 'Author',
  graphColDate: 'Date',
  branchPushRemote: 'Push to remote',
  branchPull: 'Pull',
  includeFile: 'Include in commit',
  excludeFile: 'Exclude from commit',
  diffGuide: 'Review working-tree changes and commit.',
  notRepo: 'Not a git repository.',
  initDesc: 'Analyze this project and generate an AGENTS.md for future coding agents',
  initOptionZh: 'AGENTS.md — Chinese prompt',
  initOptionZhDetail: 'Submit a Chinese prompt asking the agent to analyze the project and write or improve AGENTS.md.',
  initOptionEn: 'AGENTS.md — English prompt',
  initOptionEnDetail: 'Submit an English prompt asking the agent to analyze the project and write or improve AGENTS.md.',
  initFailed: '/init failed to send the prompt',
} as const

type LocaleKey = keyof typeof en

const zh: Record<LocaleKey, string> = {
  nav: '界面调整',
  settingsTitle: '界面调整',
  settingsIntro: '调整对话界面——主题与布局，以及 Git 状态栏、归档 / MCP 管理、/init 命令等功能开关，修改即时生效。代码字号请到 DSH 自带的「外观」设置里调整。',
  sectionLayout: '布局',
  sectionFeatures: '功能',
  theme: '主题',
  themeHint: '对话皮肤。默认保持 DSH 原生外观，随时可恢复。柔光是一种静态皮肤：一套主题色 + 从消息区顶部向下辐射的柔和光晕，发光色可选（薄荷青、电光蓝、紫罗兰、天空青、琥珀、珊瑚橙、玫瑰、月光银）。无动画，运行时几乎零开销。切换即时生效。',
  themeDefault: '默认',
  themeParticles: '柔光',
  particleColor: '光晕颜色',
  particleColorHint: '光晕与强调色的发光色——可直接点预设色块，也可以打开取色盘任意选色。仅对「柔光」生效。',
  colorMint: '薄荷青',
  colorElectric: '电光蓝',
  colorViolet: '紫罗兰',
  colorSky: '天空青',
  colorAmber: '琥珀',
  colorCoral: '珊瑚橙',
  colorRose: '玫瑰',
  colorSilver: '月光银',
  colorCustom: '自定义颜色',
  colorCustomPlaceholder: '#rrggbb',
  colorCustomReset: '用回预设',
  colorCustomMore: '更多颜色…',
  colorApply: '应用',
  colorCancel: '取消',
  glowStrength: '光晕强度',
  glowStrengthHint: '消息区背景那层薄雾的强度。「极淡」几乎看不出来；选「关」只留纯纸色背景，强调色仍会用在链接、代码、表格和列表标记上。仅对「柔光」生效。',
  glowOff: '关',
  glowSubtle: '极淡',
  glowSoft: '柔和',
  sectionSearch: '网络搜索',
  searchOn: '开',
  searchOff: '关',
  searchEnabled: '网络搜索',
  searchEnabledHint: '用本插件的多引擎 provider 接管内置 web_search 工具，并新增「搜索」设置页：选择引擎、按平台填写 API key。关闭后恢复官方搜索后端。',
  searchNav: '网络搜索',
  searchTitle: '网络搜索',
  searchIntro: '为内置 web_search 工具选择首选引擎；任一引擎失败会自动回退到下一个。',
  sectionKeys: 'API 密钥',
  keyFree: '免费',
  keyOptional: '可选',
  keyRequired: '必填',
  keyConfigured: '已配置',
  keyNotConfigured: '未配置',
  keyShow: '显示',
  keyHide: '隐藏',
  keyCopy: '复制',
  keyCopied: '密钥已复制。',
  keySave: '保存',
  keyClear: '清除',
  keySaved: '已保存。',
  keyCleared: '已清除。',
  keyEnvHint: '密钥保存在凭据中心文件中，每行一个：',
  searchTest: '测试引擎',
  searchTesting: '测试中…',
  searchTestOk: '引擎可用',
  searchTestFail: '引擎失败',
  searchEngine: '搜索引擎',
  searchEngineHint: '内置 web_search 工具的后端。免费引擎（Bing、DuckDuckGo）无需 key；Exa / Tavily / Keenable 无 key 时走匿名免费额度；Perplexity 和 DeepSeek 需要配置 key。',
  searchEngineBing: 'Bing（免费）',
  searchEngineDdg: 'DuckDuckGo（免费）',
  searchEngineExa: 'Exa',
  searchEngineTavily: 'Tavily',
  searchEngineKeenable: 'Keenable',
  searchEnginePerplexity: 'Perplexity',
  searchEngineDeepseek: 'DeepSeek',
  bingMarket: 'Bing 市场',
  bingMarketHint: 'Bing 结果的市场代码，如 zh-CN 或 en-US。',
  searchKeysHint: 'API key 存放在 ~/.dsh/.credentials.yaml，每行一个：EXA_API_KEY / TAVILY_API_KEY / KEENABLE_API_KEY / PERPLEXITY_API_KEY / DEEPSEEK_API_KEY: sk-...。解析优先级：凭据中心 → 环境变量。',
  gitBar: 'Git 状态栏',
  gitBarHint: 'git 仓库内时在输入框上方显示 分支 / 差异 胶囊，支持分支管理与提交推送；非 git 目录自动隐藏。',
  gitBarOn: '开启',
  gitBarOff: '关闭',
  archiveManager: '归档管理',
  archiveManagerHint: '在设置中显示「归档」页面：恢复或彻底删除已归档会话。',
  archiveManagerOn: '开启',
  archiveManagerOff: '关闭',
  mcpManager: 'MCP 管理',
  mcpManagerHint: '在设置中显示「MCP 管理」页面：查看服务器状态并进行启停、编辑等操作。',
  mcpManagerOn: '开启',
  mcpManagerOff: '关闭',
  mcpNav: 'MCP 管理',
  mcpTitle: 'MCP 服务器',
  mcpEmpty: '还没有配置 MCP 服务器，点击右上角添加。',
  mcpStatusActive: '运行中',
  mcpStatusFailed: '错误',
  mcpStatusLoading: '加载中',
  mcpStatusStopped: '未运行',
  mcpStatusStopping: '停止中',
  mcpStatusDisabled: '已停用',
  mcpTools: '个工具',
  mcpAdd: '添加服务器',
  mcpAddTitle: '添加 MCP 服务器',
  mcpEditTitle: '编辑 MCP 服务器',
  mcpEdit: '编辑',
  mcpDelete: '删除',
  mcpEnabledAction: '启用',
  mcpDisabledAction: '停用',
  mcpSaved: '已保存。',
  mcpRemoved: '已删除。',
  mcpFormTab: '表单',
  mcpYamlTab: 'YAML',
  mcpYamlHint: '直接填写 MCP 配置（serverName / transport / command / args / env / toolCallTimeoutMs / url / headers …），保存前会校验格式。',
  mcpYamlPlaceholder: 'serverName: my-server\ntransport: stdio\ncommand: npx\nargs:\n  - "-y"\n  - "@some/mcp-server"\nenv:\n  KEY: value\ntoolCallTimeoutMs: 60000',
  mcpFieldId: '实例 ID',
  mcpFieldIdHint: '加载器条目 ID（仅字母、数字、- 和 _），需唯一。',
  mcpFieldName: '名称',
  mcpFieldNameHint: '工具命名空间 `mcp__<名称>__*`；字母、数字、- 和 _（1–32 字符）。',
  mcpFieldType: '类型',
  mcpFieldTimeout: '超时时间 (ms)',
  mcpFieldCommand: '命令',
  mcpFieldCommandPlaceholder: '如 npx',
  mcpFieldArgs: '参数（每行一个）',
  mcpFieldEnv: '环境变量（可选）',
  mcpFieldUrl: 'URL',
  mcpFieldHeaders: '请求头（可选）',
  mcpFieldEnabled: '启用',
  mcpSave: '保存',
  mcpCancel: '取消',
  mcpInvalidId: '实例 ID 只能包含字母、数字、- 和 _。',
  mcpInvalidName: '名称只能包含字母、数字、- 和 _（1–32 字符）。',
  mcpInvalidTimeout: '超时时间必须是正整数（毫秒）。',
  mcpInvalidUrl: 'URL 必须以 http:// 或 https:// 开头。',
  mcpInvalidCommand: '命令不能为空。',
  mcpBasicSection: '基本信息',
  mcpConnectionSection: '连接配置',
  mcpEnvHint: '传递给 MCP 进程；变量较多时可在列表内滚动查看。',
  mcpHeadersHint: '随每个 HTTP 请求发送。',
  mcpAddEnv: '添加变量',
  mcpAddHeader: '添加请求头',
  mcpEnvEmpty: '还没有环境变量',
  mcpHeadersEmpty: '还没有请求头',
  mcpKeyPlaceholder: '变量名',
  mcpValuePlaceholder: '值',
  mcpHeaderKeyPlaceholder: '请求头名',
  mcpRemoveRow: '移除',
  mcpDuplicateKey: '变量名重复',
  mcpEmptyKey: '变量名不能为空',
  mcpEditorHint: '修改会写入 profile 配置并实时生效。',
  mcpUnavailable: 'MCP 管理暂不可用。',
  mcpDisabledHint: 'MCP 管理尚未开启。在「界面调整」中开启“MCP 管理”后，可在此查看并重启 MCP 服务器。',
  mcpEnable: '开启 MCP 管理',
  initCommand: '/init 命令',
  initCommandHint: '注册 /init 斜杠命令：选择提示词语言后，让代理分析项目并生成 AGENTS.md。',
  initCommandOn: '开启',
  initCommandOff: '关闭',
  preciseCacheHit: '缓存命中率两位小数',
  preciseCacheHitHint: '把输入框下方统计条里的缓存命中百分比改写为两位小数（如 96.35%）——用原始 token 数（缓存读取 ÷ 计费输入）计算，而不是 DSH 取整后的整数。',
  preciseCacheHitOn: '开启',
  preciseCacheHitOff: '关闭',
  sectionNotifications: '任务提醒',
  notifications: '启用提醒',
  notificationsHint: '标签页在后台时唤你回来：会话完成了任务，或开始等待你的审批、计划确认或回答。下方开关仅在总开关开启时生效。',
  notifyOn: '开启',
  notifyOff: '关闭',
  notifyOnComplete: '完成提醒',
  notifyOnCompleteHint: '会话结束一轮任务时提醒——完成、被中断或出错都会通知，并注明是哪种情况。',
  notifyOnInteraction: '交互提醒',
  notifyOnInteractionHint: '会话等待你操作时提醒：审批、计划确认，或模型向你提问。',
  notifyOnlyWhenHidden: '仅页面不可见时',
  notifyOnlyWhenHiddenHint: '你正盯着本页时保持安静；切走标签页或最小化窗口后才开始提醒。',
  notifyTitleFlash: '标题闪烁',
  notifyTitleFlashHint: '在浏览器标签页标题中闪烁未读计数，直到你回到页面。',
  notifySystemNotification: '系统通知',
  notifySystemNotificationHint: '桌面级通知；点击通知可直达对应会话。开启时会向浏览器申请通知权限。',
  notifySystemNotificationHintDesktop: '桌面级通知；点击通知可直达对应会话。桌面端下直接以系统原生通知呈现，不会弹出浏览器授权请求。',
  notifySound: '提示音',
  notifySoundHint: '轻柔的双音提示——上行表示完成，下行表示需要你处理。',
  notifyTest: '测试',
  notifyTitleDone: '任务完成',
  notifyTitleAborted: '任务已中断',
  notifyTitleFailed: '请求失败',
  notifyTitlePending: '需要你处理',
  bodyComplete: '✅ 「{title}」的任务已完成。',
  bodyAborted: '⏹ 「{title}」的任务被中断了。',
  bodyFailed: '❌ 「{title}」的任务出错了：{error}',
  bodyApproval: '⏸ 「{title}」正在等待你的审批。',
  bodyPlan: '📋 「{title}」有计划待确认。',
  bodyQuestion: '❓ 「{title}」向你提问了。',
  mcpServerDetail: '服务器配置保存在当前 profile 的 cordis.patch.yml 中，修改会实时生效。',
  archiveNav: '归档管理',
  archiveTitle: '已归档会话',
  archiveEmpty: '暂无归档会话。',
  archiveRestore: '恢复',
  archiveRestoring: '处理中…',
  archiveDelete: '删除',
  archiveDeleteAll: '全部删除',
  archiveRestoreAll: '全部恢复',
  archiveCount: '个会话',
  archiveUnavailable: '归档暂不可用。',
  archiveLiveError: '该会话正在运行，无法彻底删除，请先关闭该会话。',
  archiveSkipped: '已删除 {deleted} 个；{count} 个未能删除：{reason}',
  archiveDisabledHint: '归档管理尚未开启。在「界面调整」中开启“归档管理”后，可在此查看、恢复或彻底删除已归档会话。',
  archiveEnable: '开启归档管理',
  archiveRestored: '已恢复。',
  menuDeleteSession: '删除会话',
  menuDeleteConfirm: '确认删除？',
  menuDeleting: '删除中…',
  menuDeleteRunning: '会话运行中，无法删除。',
  menuDeleteFailed: '删除失败。',
  applied: '已应用',
  unavailable: '设置暂不可用。',
  loading: '加载中…',
  readOnly: '当前设置提供方为只读。',
  saved: '已保存。',
  commitMessage: 'Commit',
  diffFiles: '个文件',
  branchLocal: '本地分支',
  branchRemote: '远程分支',
  branchNew: '新建分支',
  branchNewPlaceholder: '分支名，如 fix/typo',
  branchRename: '重命名',
  tagsTitle: 'Tag',
  tagCreate: '新建 Tag',
  tagCreatePlaceholder: 'Tag 名，如 v1.2.0',
  tagMessagePlaceholder: '说明（可选，填写即 annotated tag）',
  tagPush: '推送 Tag',
  tagDelete: '删除 Tag',
  tagCommitPlaceholder: 'Tag（可选）',
  branchCreate: '创建',
  diffView: '文件差异',
  diffOnly: '仅差异',
  diffFull: '完整文件',
  diffResizeFiles: '拖动调整文件列表高度（双击复位）',
  diffResizeCommit: '拖动调整提交区高度（双击复位）',
  commitTitle: '提交变更',
  commitPlaceholder: '描述你的改动…',
  commitHint: '提交会暂存勾选的文件（含未跟踪新文件）；取消勾选的文件将不包含在本次提交中。「提交并推送」提交后自动 push，新分支自动 -u 设上游。',
  commitWillCommit: '将提交',
  commitViewDiff: '查看',
  commitEmpty: '请先填写提交说明',
  commitCancel: '取消',
  commitSubmit: '提交',
  commitSubmitPush: '提交并推送',
  commitBusy: '任务进行中，暂不能提交。',
  dirty: '有未提交改动',
  clean: '工作区干净',
  noChanges: '这里没有差异。',
  branchDelete: '删除分支',
  branchDeleteConfirm: '确认删除?',
  branchRemoteDelete: '删除远程分支',
  branchFrom: '基于分支',
  branchFromHead: '当前 HEAD（默认）',
  branchGraph: '图谱',
  branchCancel: '取消',
  branchRefresh: '刷新',
  graphTitle: '提交图谱',
  graphColGraph: '图',
  graphColCommit: '提交',
  graphColSubject: '描述',
  graphColAuthor: '作者',
  graphColDate: '日期',
  branchPushRemote: '推送到远程',
  branchPull: '拉取',
  includeFile: '提交包含此文件',
  excludeFile: '提交排除此文件',
  diffGuide: '查看工作区改动并提交。',
  notRepo: '当前目录不是 git 仓库。',
  initDesc: '分析当前项目并生成 AGENTS.md，供未来的 AI 编码代理使用',
  initOptionZh: 'AGENTS.md（中文提示词）',
  initOptionZhDetail: '向会话提交中文提示词，让代理分析项目并生成或改进 AGENTS.md。',
  initOptionEn: 'AGENTS.md（英文提示词）',
  initOptionEnDetail: '向会话提交英文提示词，让代理分析项目并生成或改进 AGENTS.md。',
  initFailed: '/init 提示词发送失败',
}

type Translate = (key: LocaleKey) => string

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** dsh-ui-tweaks Settings copy. */
    'ui-tweaks': LocaleKey
  }
}

function resolveValue(value: TweaksValue | undefined): ResolvedTweaks {
  return {
    // Only the two known skins are whitelisted: an unknown value falls back to
    // the stock look rather than half-applying a skin.
    themeStyle: value?.themeStyle === 'particles' ? 'particles' : 'default',
    particleColor: isParticleColor(value?.particleColor) ? value.particleColor : DEFAULT_PARTICLE_COLOR,
    glowColorCustom: normalizeHexColor(value?.glowColorCustom) ?? '',
    glowStrength: isGlowStrength(value?.glowStrength) ? value.glowStrength : DEFAULT_GLOW_STRENGTH,
    searchEngine: value?.searchEngine ?? 'bing',
    bingMarket: value?.bingMarket ?? 'zh-CN',
    gitBarEnabled: value?.gitBarEnabled ?? false,
    archiveManagerEnabled: value?.archiveManagerEnabled ?? false,
    mcpManagerEnabled: value?.mcpManagerEnabled ?? false,
    searchEnabled: value?.searchEnabled ?? false,
    initCommandEnabled: value?.initCommandEnabled ?? false,
    preciseCacheHitEnabled: value?.preciseCacheHitEnabled ?? false,
    notificationsEnabled: value?.notificationsEnabled ?? false,
    notifyOnlyWhenHidden: value?.notifyOnlyWhenHidden ?? true,
    notifyOnComplete: value?.notifyOnComplete ?? true,
    notifyOnInteraction: value?.notifyOnInteraction ?? true,
    notifyTitleFlash: value?.notifyTitleFlash ?? true,
    notifySystemNotification: value?.notifySystemNotification ?? true,
    notifySound: value?.notifySound ?? false,
  }
}

/**
 * Soft glow skin — a tinted palette plus a static, soft accent glow behind the
 * conversation (centred under the composer). Neutral surfaces/ink are fixed per
 * scheme; the single accent (and therefore the glow) is chosen by the
 * `particleColor` setting and injected by `buildParticleColorCss` below, which
 * overrides `--dut-accent` on the same sentinel scope. Component rules give
 * inline code, code blocks, tables, links and list markers the accent
 * treatment promoted by the preview. Emitted only while the `particles` skin
 * is active; `default` emits nothing and stays stock.
 *
 * The `:not(#dsh-ui-tweaks-theme-scope)` sentinel lifts these rules above the
 * host's own `body{}` token declarations regardless of <style> order (the id
 * never exists in the DOM). As with the earlier skins, the host's settings
 * dialog (a body-level portal) is excluded so it keeps DSH's stock palette,
 * while the plugin's own settings pages are named back in.
 */
const PARTICLES_CSS = `
/* ---- palette: light ---- */
body:not(#dsh-ui-tweaks-theme-scope){
  color-scheme:light;
  --dut-paper:#ffffff;
  --dut-paper-2:#f5f7fa;
  --dut-paper-3:#ffffff;
  --dut-pop:#ffffff;
  --dut-ink:#10151b;
  --dut-th-bg:#f5f7fa;
  --dut-code:#f2f6f8;
  --dut-text-1:#10151b;
  --dut-text-2:#3c4650;
  --dut-text-3:#68737e;
  --dut-text-4:#8b959f;
  --dut-btn-fg:#ffffff;
  /* accent is overridden per particle colour; mint is the base/default */
  --dut-accent:#0e9e90;
  --dut-accent-soft:color-mix(in srgb, var(--dut-accent) 12%, transparent);
  --dut-accent-pale:color-mix(in srgb, var(--dut-accent) 22%, var(--dut-paper));
  --dut-hover:color-mix(in srgb, var(--dut-accent) 7%, transparent);
  --dut-active:color-mix(in srgb, var(--dut-accent) 13%, transparent);
  --dut-bubble:color-mix(in srgb, var(--dut-accent) 13%, var(--dut-paper));
  --dut-dot:color-mix(in srgb, var(--dut-accent) 45%, transparent);
  --dut-glow:color-mix(in srgb, var(--dut-accent) 14%, transparent);
  --dut-sel-bg:Highlight;
  --dut-sel-fg:HighlightText;
  --dut-faint:rgba(0,0,0,.06);
  --dut-scroll-1:#e3e7ec;
  --dut-scroll-2:#c8cfd6;
  --dut-elev:#10151b;
  --dut-line-1:rgba(16,25,35,.08);
  --dut-line-2:rgba(16,25,35,.14);
  --dut-line-3:rgba(16,25,35,.20);
  --dut-line-4:rgba(16,25,35,.28);
  --dut-error:var(--dsw-static-red-600);
  --dut-error-2:var(--dsw-static-red-400);
  --dut-success:var(--dsw-static-green-500);
  --dut-success-2:var(--dsw-static-green-400);
  --dut-success-3:var(--dsw-static-green-100);
  --dut-warn-3:var(--dsw-static-amber-100);
}
/* ---- palette: dark ---- */
body:not(#dsh-ui-tweaks-theme-scope)[data-ds-dark-theme]{
  color-scheme:dark;
  --dut-paper:#0a0c10;
  --dut-paper-2:#11151c;
  --dut-paper-3:#171c24;
  --dut-pop:#11161d;
  --dut-ink:#e6ecf5;
  --dut-th-bg:#171c24;
  --dut-code:#0e151b;
  --dut-text-1:#e6ecf5;
  --dut-text-2:#b7c1cc;
  --dut-text-3:#87919f;
  --dut-text-4:#6b7686;
  --dut-btn-fg:#0a0c10;
  --dut-accent:#2dd4bf;
  --dut-accent-soft:color-mix(in srgb, var(--dut-accent) 16%, transparent);
  --dut-accent-pale:color-mix(in srgb, var(--dut-accent) 26%, var(--dut-paper));
  --dut-hover:color-mix(in srgb, var(--dut-accent) 14%, transparent);
  --dut-active:color-mix(in srgb, var(--dut-accent) 22%, transparent);
  --dut-bubble:color-mix(in srgb, var(--dut-accent) 18%, var(--dut-paper));
  --dut-dot:color-mix(in srgb, var(--dut-accent) 60%, transparent);
  --dut-glow:color-mix(in srgb, var(--dut-accent) 18%, transparent);
  --dut-sel-bg:Highlight;
  --dut-sel-fg:HighlightText;
  --dut-faint:rgba(255,255,255,.07);
  --dut-scroll-1:#232a33;
  --dut-scroll-2:#333c47;
  --dut-elev:#161b22;
  --dut-line-1:rgba(255,255,255,.07);
  --dut-line-2:rgba(255,255,255,.12);
  --dut-line-3:rgba(255,255,255,.16);
  --dut-line-4:rgba(255,255,255,.20);
  --dut-error:var(--dsw-static-red-400);
  --dut-error-2:var(--dsw-static-red-400);
  --dut-success:var(--dsw-static-green-400);
  --dut-success-2:var(--dsw-static-green-400);
  --dut-success-3:var(--dsw-static-green-900);
  --dut-warn-3:var(--dsw-static-amber-900);
}
::selection{background:var(--dut-sel-bg);color:var(--dut-sel-fg)}

/* ---- host token mapping (settings dialog stays stock) ---- */
body:not(#dsh-ui-tweaks-theme-scope) > :not(:has([data-shortcut-modal="settings"])),
body:not(#dsh-ui-tweaks-theme-scope) :is(.dut-settings,.dut-arc,.dut-mcp,.dut-search){
  --dsw-static-deepseek-200:var(--dut-accent-pale);
  --dsw-static-deepseek-450:var(--dut-accent);
  --dsw-static-deepseek-500:var(--dut-accent);
  --dsw-alias-bg-base:var(--dut-paper);
  --dsw-alias-bg-layer-1:var(--dut-paper);
  --dsw-alias-bg-layer-2:var(--dut-paper-2);
  --dsw-alias-bg-layer-3:var(--dut-paper-3);
  --dsw-alias-bg-mask-1:rgba(0,0,0,.24);
  --dsw-alias-bg-mask-2:rgba(0,0,0,.12);
  --dsw-alias-bg-mask-3:rgba(0,0,0,.48);
  --dsw-alias-bg-mask-photo:rgba(0,0,0,.88);
  --dsw-alias-bg-mask-drop:rgba(255,255,255,.7);
  --dsw-alias-bg-module-platform:var(--dut-paper-3);
  --dsw-alias-bg-multi-select:var(--dut-paper-2);
  --dsw-alias-bg-overlay:var(--dut-paper-3);
  --dsw-alias-bg-skeleton:var(--dut-faint);
  --dsw-alias-border-inverted:rgba(0,0,0,0);
  --dsw-alias-border-inverted2:rgba(0,0,0,0);
  --dsw-alias-border-l1:var(--dut-line-1);
  --dsw-alias-border-l2:var(--dut-line-2);
  --dsw-alias-border-l2-darkmode-thin:var(--dut-line-2);
  --dsw-alias-border-l3:var(--dut-line-3);
  --dsw-alias-border-l4:var(--dut-line-4);
  --dsw-alias-brand-primary:var(--dut-text-1);
  --dsw-alias-brand-primary-invert:var(--dut-paper);
  --dsw-alias-brand-text:var(--dut-text-1);
  --dsw-alias-brand-primary-new-colorprimary-new-color:var(--dut-accent);
  --dsw-alias-button-contrast-fill:var(--dut-text-2);
  --dsw-alias-button-elevated-fill:var(--dut-paper);
  --dsw-alias-button-floating-fill:var(--dut-paper);
  --dsw-alias-button-floating-hover:var(--dut-paper-2);
  --dsw-alias-button-ghost-active-border:var(--dut-line-3);
  --dsw-alias-button-ghost-active-fill:var(--dut-paper-2);
  --dsw-alias-button-ghost-active-hover:var(--dut-paper-2);
  --dsw-alias-button-info-fill:var(--dut-accent);
  --dsw-alias-button-info-hover:var(--dut-accent);
  --dsw-alias-button-primary-dimmed:var(--dut-paper-2);
  --dsw-alias-button-primary-fill:var(--dut-text-1);
  --dsw-alias-button-primary-hover:var(--dut-text-1);
  --dsw-alias-interactive-bg-active:var(--dut-active);
  --dsw-alias-interactive-bg-hover:var(--dut-hover);
  --dsw-alias-interactive-bg-hover-accent:var(--dut-active);
  --dsw-alias-interactive-bg-hover-danger:rgba(236,19,19,.05);
  --dsw-alias-interactive-bg-hover-solid:var(--dut-paper-3);
  --dsw-alias-label-caption:var(--dut-text-3);
  --dsw-alias-label-dimmed:var(--dut-text-4);
  --dsw-alias-label-primary:var(--dut-text-1);
  --dsw-alias-label-primary-bluish:var(--dut-text-1);
  --dsw-alias-label-primary-dimmed:var(--dut-text-1);
  --dsw-alias-label-primary-foreground:var(--dut-btn-fg);
  --dsw-alias-label-primary-inverted:var(--dut-btn-fg);
  --dsw-alias-label-secondary:var(--dut-text-2);
  --dsw-alias-label-tertiary:var(--dut-text-3);
  --dsw-alias-link:var(--dut-accent);
  --dsw-alias-markdown-citation:var(--dut-paper-2);
  --dsw-alias-markdown-code-block:var(--dut-code);
  --dsw-alias-markdown-code-block-banner:var(--dut-paper-3);
  --dsw-alias-markdown-code-segment-selected:var(--dut-paper);
  --dsw-alias-markdown-code-segment-unselected:var(--dut-paper-2);
  --dsw-alias-markdown-placeholder:var(--dut-paper-2);
  --dsw-alias-markdown-tag:var(--dut-paper-2);
  --dsw-alias-scrollbar-bg-l1:var(--dut-scroll-1);
  --dsw-alias-scrollbar-bg-l2:var(--dut-scroll-1);
  --dsw-alias-scrollbar-hover-l1:var(--dut-scroll-2);
  --dsw-alias-scrollbar-hover-l2:var(--dut-scroll-2);
  --dsw-alias-state-business-primary:var(--dut-accent);
  --dsw-alias-state-business-tertiary:var(--dut-accent-soft);
  --dsw-alias-state-error-primary:var(--dut-error);
  --dsw-alias-state-error-secondary:var(--dut-error-2);
  --dsw-alias-state-success-primary:var(--dut-success);
  --dsw-alias-state-success-secondary:var(--dut-success-2);
  --dsw-alias-state-success-tertiary:var(--dut-success-3);
  --dsw-alias-state-warn-label:var(--dsw-static-amber-600);
  --dsw-alias-state-warn-primary:var(--dsw-static-amber-500);
  --dsw-alias-state-warn-secondary:var(--dsw-static-amber-400);
  --dsw-alias-state-warn-tertiary:var(--dut-warn-3);
  --dsw-alias-toast-bg:var(--dut-elev);
  --dsw-alias-tooltip-bg:var(--dut-elev);
  --dsw-specific-bubble:var(--dut-bubble);
  --dsw-specific-bubble-highlight:var(--dut-accent-pale);
  --dsw-specific-input-major:var(--dut-pop);
  --dsw-specific-login-input:var(--dut-paper-2);
  --dsw-specific-selector:var(--dut-pop);
  --dsw-specific-menu:var(--dut-pop);
  --dsw-specific-sidebar-fill:var(--dut-paper);
  --dsw-specific-sidebar-nav-item-active:var(--dut-accent-soft);
  --dsw-specific-sidebar-nav-item-hover:var(--dut-paper-2);
  --dsw-specific-tip:var(--dut-paper-2);
}

/* ---- component accents ---- */
/* Inline code: accent type on a soft code pill. */
div[data-slot="conversation.chat.node"] :not(pre)>code{
  color:var(--dut-accent) !important;
  background:var(--dut-code) !important;
  border:1px solid var(--dut-line-1) !important;
  border-radius:6px !important;
  padding:1px 6px !important;
}
/* Code block: rounded hairline box, no heavy shadow. */
div[data-slot="conversation.chat.node"] pre{
  border:1px solid var(--dut-line-2) !important;
  border-radius:10px !important;
  box-shadow:none !important;
  background:var(--dut-code) !important;
}
/* Table: accent header type with an accent rule under it. */
div[data-slot="conversation.chat.node"] table th{
  background:var(--dut-th-bg);
  color:var(--dut-accent);
  border-bottom:1px solid var(--dut-accent);
}
div[data-slot="conversation.chat.node"] table td{border-bottom:1px solid var(--dut-line-1)}
/* Links and list markers ride the accent. */
div[data-slot="conversation.chat.node"] [class*="_markdown_"] a{
  color:var(--dut-accent);
  text-decoration:none;
  border-bottom:1px solid var(--dut-accent);
}
div[data-slot="conversation.chat.node"] [class*="_markdown_"] a:hover,
div[data-slot="conversation.chat.node"] [class*="_markdown_"] a:focus{text-decoration:underline}
div[data-slot="conversation.chat.node"] [class*="_markdown_"] :where(ul,ol)>li::marker{color:var(--dut-accent)}
/* Composer: soft framed card with an accent-tinted halo. */
div[data-composer-card]{
  border:1px solid var(--dut-line-2) !important;
  border-radius:16px !important;
  background:var(--dut-paper) !important;
  box-shadow:0 10px 30px color-mix(in srgb, var(--dut-accent) 10%, transparent) !important;
}
/* Context-occupancy ring: quiet track, accent arc. */
div[data-composer-card] svg [class*="track"]{stroke:var(--dut-scroll-1)}
div[data-composer-card] svg [class*="fill"]{stroke:var(--dut-accent)}

/* ---- work-area base: one flat paper colour, no wash of its own ----
   Painted on the conversation scroll viewport ([data-conversation-scroll], a
   stable host attribute) so it sits behind the messages, not over them. The
   accent wash itself is strength-dependent and emitted by buildGlowWashCss
   below, appended after this rule.

   A flat base is what keeps the skin seamless in the current host: the host
   paints its own surfaces over this area with opaque --dsw-alias-bg-base
   fills (the composer seat's linear-gradient(transparent, bg-base 36px), dock
   panes, sidebars), and this skin maps bg-base to the same flat paper. Any
   tint that ran under one of those surfaces would be cut off at its edge and
   read as a hard-edged tinted-or-white rectangle instead of a continuous
   base. */
[data-conversation-scroll]{
  background-color:var(--dut-paper);
}
/* The selected Settings-section tab — the stock shell paints a barely-there
   grey; brand-tint it so the selection reads clearly. Skin-only on purpose:
   on the default theme the user has not opted into any host restyling. */
[role="dialog"] nav button[aria-selected="true"],[role="dialog"] nav button[aria-current="true"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary);font-weight:600}
`

/** Light/dark accent pair per particle colour. */
const PARTICLE_ACCENTS: Record<ParticleColorValue, { light: string; dark: string }> = {
  mint: { light: '#0e9e90', dark: '#2dd4bf' },
  electric: { light: '#2f6be0', dark: '#5b9dff' },
  violet: { light: '#7a4fe0', dark: '#a97bff' },
  sky: { light: '#0e8fc9', dark: '#38bdf8' },
  amber: { light: '#c07a2e', dark: '#e0a458' },
  coral: { light: '#d0603a', dark: '#f0835a' },
  rose: { light: '#c05f76', dark: '#e08a9b' },
  silver: { light: '#7e8ca0', dark: '#c7d2e0' },
}

/**
 * Emit the two `--dut-accent` overrides (light / dark) that recolour the whole
 * Soft glow skin, accent glow included. Appended after PARTICLES_CSS so it
 * wins on the same sentinel scope; every derived `--dut-accent-*` variable is
 * computed from this value at use time.
 *
 * A custom colour replaces the preset pair outright: the picked value is the
 * dark-scheme accent as-is (it is already the vivid form), and the light-scheme
 * accent deepens it toward ink so links and markers stay legible on the white
 * paper. `color-mix` is already the basis of every derived token here, so the
 * nested mix costs nothing extra.
 */
function buildParticleColorCss(color: ParticleColorValue, customHex: string): string {
  const custom = normalizeHexColor(customHex)
  const pair = custom === undefined
    ? (PARTICLE_ACCENTS[color] ?? PARTICLE_ACCENTS.mint)
    : { light: `color-mix(in srgb, ${custom} 76%, #0b1016)`, dark: custom }
  return `body:not(#dsh-ui-tweaks-theme-scope){--dut-accent:${pair.light}}\nbody:not(#dsh-ui-tweaks-theme-scope)[data-ds-dark-theme]{--dut-accent:${pair.dark}}`
}

/**
 * Emit the accent wash that `glowStrength` selects, appended after
 * PARTICLES_CSS. `off` emits nothing at all, leaving the flat paper base.
 *
 * One wash only: it radiates down from the top edge and is spent before the
 * message area ends, which is the skin's signature. The ellipse is sized in
 * plain percentages — gradient sizes reject calc()/min(), so the composer band
 * is kept clear by keeping the reach short (62% of the vertical radius: a
 * third of the scrollport at most) rather than by arithmetic against
 * --dsh-composer-height. The band therefore always keeps its own opaque
 * --dsw-alias-bg-base surface, and the host's surfaces never cut an edge into
 * the tint. Dark mode scales the accent up so it still reads on dark paper.
 */
function buildGlowWashCss(strength: GlowStrengthValue): string {
  if (strength === 'off') return ''
  // [light alpha %, dark alpha %, vertical radius %]
  const [alpha, darkAlpha, span] = strength === 'soft' ? [9, 12, 60] : [5, 7, 46]
  /** The same ellipse for both schemes, so the two rules cannot drift apart. */
  const wash = (percent: number): string =>
    `radial-gradient(78% ${span}% at 50% -8%, color-mix(in srgb, var(--dut-accent) ${percent}%, transparent), transparent 78%)`
  return `[data-conversation-scroll]{
  background-image:${wash(alpha)};
  background-repeat:no-repeat;
}
body:not(#dsh-ui-tweaks-theme-scope)[data-ds-dark-theme] [data-conversation-scroll]{
  background-image:${wash(darkAlpha)};
  background-repeat:no-repeat;
}`
}

/** Stylesheet id carrying the bulk of the skin: palette, component rules, wash. */
const RUNTIME_STYLE_ID = 'dsh-ui-tweaks-runtime'

/** Stylesheet id carrying nothing but the `--dut-accent` overrides. */
const ACCENT_STYLE_ID = 'dsh-ui-tweaks-accent'

/**
 * The bulk stylesheet: everything that does not depend on the chosen colour.
 * Kept apart from the accent overrides so recolouring never re-parses it.
 */
function buildSkinCss(value: ResolvedTweaks): string {
  if (value.themeStyle !== 'particles') return ''
  return [PARTICLES_CSS, buildGlowWashCss(value.glowStrength)].join('\n')
}

/** The accent stylesheet: the two overrides the colour picker rewrites. */
function buildAccentCss(value: ResolvedTweaks): string {
  if (value.themeStyle !== 'particles') return ''
  return buildParticleColorCss(value.particleColor, value.glowColorCustom)
}

/**
 * Get (or create) one runtime stylesheet by id.
 * @param id - the `data-plugin-css` id to address.
 * @returns the stylesheet element, created on first use.
 */
function runtimeStyleElement(id: string): HTMLStyleElement {
  let style = document.querySelector<HTMLStyleElement>(`style[data-plugin-css="${id}"]`)
  if (style === null) {
    style = document.createElement('style')
    style.dataset.plugin = 'dsh-ui-tweaks'
    style.dataset.pluginCss = id
    document.head.appendChild(style)
  }
  return style
}

const BASE_CSS = `
.dut-settings{display:grid;gap:12px;max-width:680px;padding:4px 2px 24px;color:var(--dsw-alias-label-primary)}
.dut-settings-header{display:flex;align-items:center;gap:14px;padding:16px 18px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent),transparent 62%),var(--dsw-alias-bg-layer-1)}
.dut-logo{flex:none;display:grid;place-items:center;width:38px;height:38px;border-radius:12px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 24%,var(--dsw-alias-border-l1));background-image:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 20%,transparent),transparent);font-size:19px;line-height:1}
.dut-hero-logo{flex:none;display:grid;place-items:center;width:38px;height:38px;border-radius:12px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 24%,var(--dsw-alias-border-l1));background-image:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 20%,transparent),transparent);font-size:19px;line-height:1}
.dut-hero-tint{background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 8%,transparent),transparent 62%)}
.dut-settings-header h2{font-size:18px;letter-spacing:-.015em;margin:0 0 3px;font-weight:650}
.dut-settings-header p{max-width:600px;margin:0;color:var(--dsw-alias-label-secondary);font-size:12.5px;line-height:1.55}
.dut-panel{display:grid;gap:0;border:1px solid var(--dsw-alias-border-l1);border-radius:14px;background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-shadow-lv1);overflow:hidden}
.dut-section-label{display:flex;align-items:center;gap:7px;font-size:10.5px;font-weight:650;letter-spacing:.08em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);padding:13px 18px 6px}
.dut-section-label::before{content:'';flex:none;width:3px;height:11px;border-radius:2px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 70%,transparent)}
.dut-field{display:grid;gap:6px;padding:12px 18px 12px;transition:background .15s ease}
.dut-field+.dut-field{border-top:1px solid var(--dsw-alias-border-l1)}
/* Two-column toggle grid: hairline dividers come from the 1px gap painting the
   panel's border color through; cells repaint the panel background above it. */
.dut-grid{grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:1px;background:var(--dsw-alias-border-l1)}
.dut-grid>.dut-section-label{grid-column:1/-1;background:var(--dsw-alias-bg-layer-1)}
.dut-grid .dut-field{background:var(--dsw-alias-bg-layer-1);padding:10px 14px 12px}
.dut-grid .dut-field+.dut-field{border-top:none}
/* Subordinate rows (task-alert sub-toggles under the master switch): dimmed
   whole-row so the dependency reads at a glance; buttons disable separately. */
.dut-grid .dut-field.dut-sub-off{opacity:.5}
/* Task-alerts section packs its six sub-toggle cells TWO per row (the master
   row and the section label span all columns); very narrow panels fall back
   to a single column so nothing squeezes. */
.dut-grid.dut-grid-half{grid-template-columns:repeat(2,minmax(0,1fr))}
.dut-grid-half .dut-field-top{flex-wrap:nowrap;gap:10px}
.dut-grid-half .dut-field-top>.dut-label{min-width:0}
.dut-grid .dut-field.dut-span-all{grid-column:1/-1}
@media (max-width:640px){.dut-grid.dut-grid-half{grid-template-columns:minmax(0,1fr)}}
.dut-field-top{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.dut-field-top>span{font-size:13.5px;font-weight:600}
.dut-sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
.dut-label{display:inline-flex;align-items:center;gap:6px}
.dut-hint{flex:none;display:inline-grid;place-items:center;width:15px;height:15px;border-radius:50%;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-tertiary);font-size:9.5px;font-weight:600;font-style:normal;line-height:1;cursor:help;user-select:none;transition:color .15s ease,border-color .15s ease}
.dut-hint:hover,.dut-hint:focus-visible{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary)}
.dut-hint-pop{position:fixed;z-index:9999;width:max-content;max-width:300px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:11.5px;line-height:1.5;box-shadow:0 4px 16px rgba(0,0,0,.14);pointer-events:none}
.dut-controls{display:flex;align-items:center;gap:8px}
/* The glow-colour field is deliberately two rows: label on its own line, then a
   full-width control row. The reset action keeps its slot even while no custom
   colour is set (visibility, not display), so switching between a preset and a
   custom colour never changes the row's width and never reflows the swatches. */
.dut-field-colors .dut-field-top{flex-direction:column;align-items:flex-start;gap:8px}
.dut-controls-slot{visibility:hidden;pointer-events:none}
.dut-seg{display:inline-flex;padding:3px;gap:3px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.dut-seg button{border:none;border-radius:7px;padding:5px 12px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;cursor:pointer;transition:background .15s ease,color .15s ease,transform .1s ease}
/* Press feedback outranks the round trip: the button dips on mousedown, so a
   switch reads as taken even before the value comes back. */
.dut-seg button:active:not(:disabled){transform:scale(.96)}
.dut-seg button:hover:not(:disabled){color:var(--dsw-alias-label-primary)}
.dut-seg button.dut-seg-active{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary);font-weight:600;box-shadow:none}
.dut-seg button.dut-seg-active:hover:not(:disabled){color:var(--dsw-alias-state-business-primary)}
.dut-seg button:disabled{opacity:.45;cursor:default}
.dut-swatches{display:inline-flex;gap:8px;flex-wrap:wrap;align-items:center}
.dut-sw{width:28px;height:28px;box-sizing:border-box;border-radius:50%;border:1px solid var(--dsw-alias-border-l2);padding:3px;background:transparent;cursor:pointer;display:grid;place-items:center;transition:box-shadow .15s ease,border-color .15s ease,transform .12s ease}
.dut-sw:active:not(:disabled){transform:scale(.94)}
.dut-sw>span{position:relative;display:block;width:100%;height:100%;border-radius:50%;box-shadow:inset 0 1px 1px rgba(255,255,255,.28),inset 0 -1px 2px rgba(0,0,0,.10)}
.dut-sw:hover:not(:disabled){border-color:var(--dsw-alias-label-tertiary);transform:translateY(-1px)}
/* Selected chip: a frame in the swatch's own colour (drawn inline, see
   swatchFrame) plus a white tick inside the dot. The rule below is only the
   fallback outline for a chip whose colour the caller could not resolve. */
.dut-sw.active{border-color:var(--dsw-alias-label-secondary)}
/* The tick is drawn with two borders rotated 45° rather than a text glyph: it
   stays crisp at any zoom, needs no font, and keeps the bundle free of escapes. */
.dut-sw.active>span::after{content:'';position:absolute;left:50%;top:50%;box-sizing:border-box;width:4px;height:7.5px;border:1.6px solid #fff;border-top:none;border-left:none;transform:translate(-50%,-58%) rotate(45deg);filter:drop-shadow(0 1px 1px rgba(0,0,0,.35))}
.dut-sw:disabled{opacity:.45;cursor:default}
/* Custom glow colour: a native wheel next to the presets, plus a hex box for
   an exact value. The wheel renders as a plain round swatch (its own chrome is
   stripped) so the row reads as one set of colours. */
.dut-swatches-sep{width:1px;height:18px;margin:0 2px;background:var(--dsw-alias-border-l1)}
/* The colour-wheel trigger: a conic rainbow until a custom colour is chosen,
   then the chosen colour itself, so the row always shows what is applied. */
.dut-sw-wheel>span{transition:background .15s ease}
/* The open wheel already shows its own frame once a custom colour is applied,
   so the "editing" outline is only for the rainbow state. */
.dut-sw-wheel.open:not(.active){outline:1px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.dut-hex{box-sizing:border-box;width:90px;height:28px;padding:0 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:inherit;font:inherit;font-size:12px;font-variant-numeric:tabular-nums;font-family:var(--dsw-font-markdown-code-block-font-family,Consolas,monospace)}
.dut-hex:focus{outline:none;border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent)}
.dut-hex.invalid{border-color:var(--dsw-alias-state-error-primary)}
.dut-hex:disabled{opacity:.45}
.dut-sw-clear{border:none;border-radius:7px;padding:4px 8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;cursor:pointer;transition:background .15s ease,color .15s ease}
.dut-sw-clear:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dut-sw-clear:disabled{opacity:.45;cursor:default}
/* Colour wheel popover: body-portalled so the Settings panel's own scrolling
   cannot clip it, and laid out as one 12-column ramp so a colour is picked by
   eye rather than typed. */
.dut-wheel{position:fixed;z-index:9999;display:grid;gap:12px;padding:14px;border:1px solid var(--dsw-alias-border-l2);border-radius:16px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 18px 46px rgba(0,0,0,.22);animation:dut-fadein .12s ease}
.dut-wheel-head{display:flex;align-items:center;justify-content:space-between;font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dut-wheel-grid{display:grid;grid-template-columns:repeat(12,20px);gap:4px}
.dut-wheel-chip{width:20px;height:20px;padding:0;border:1px solid rgba(0,0,0,.12);border-radius:5px;cursor:pointer;transition:transform .1s ease,box-shadow .15s ease}
.dut-wheel-chip:hover{transform:scale(1.22);z-index:1}
.dut-wheel-chip:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.dut-wheel-chip.active{box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1),0 0 0 3px var(--dsw-alias-label-primary)}
.dut-wheel-foot{display:flex;align-items:center;gap:10px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1);font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
.dut-wheel-dot{flex:none;width:24px;height:24px;border-radius:50%;border:1px solid var(--dsw-alias-border-l2);background:transparent}
.dut-wheel-hex{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);font-family:var(--dsw-font-markdown-code-block-font-family,Consolas,monospace);font-size:12px}
.dut-wheel-actions{display:flex;gap:6px;margin-left:auto}
.dut-wheel-btn{border:none;border-radius:9px;padding:6px 14px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;cursor:pointer;transition:background .15s ease,color .15s ease}
.dut-wheel-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dut-wheel-btn.dut-wheel-apply{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);color:var(--dsw-alias-state-business-primary);font-weight:600}
.dut-wheel-btn.dut-wheel-apply:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 22%,transparent);color:var(--dsw-alias-state-business-primary)}
.dut-wheel-btn:disabled{opacity:.45;cursor:default}
.dut-wheel-native{appearance:none;-webkit-appearance:none;box-sizing:border-box;width:24px;height:24px;padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:50%;background:transparent;cursor:pointer}
.dut-wheel-native::-webkit-color-swatch-wrapper{padding:0}
.dut-wheel-native::-webkit-color-swatch{border:none;border-radius:50%}
.dut-text-input{height:28px;width:110px;padding:0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-layer-2);color:inherit;font:inherit;font-size:12.5px}
.dut-text-input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.dut-text-input:disabled{opacity:.45}
.dut-note{padding:8px 16px 12px;font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-tertiary)}
.dut-btn{display:inline-flex;align-items:center;height:26px;padding:0 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;cursor:pointer;transition:background .15s ease,color .15s ease,border-color .15s ease}
.dut-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dut-btn.dut-btn-active{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);color:var(--dsw-alias-state-business-primary)}
.dut-btn.dut-btn-active:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,transparent);color:var(--dsw-alias-state-business-primary)}
.dut-btn:disabled{opacity:.4;cursor:default}
/* Toast: a fixed body-portalled layer — showing it never moves the layout. */
.dut-toast-region{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:9999;display:flex;justify-content:center;max-width:min(560px,calc(100vw - 48px));pointer-events:none}
.dut-toast{display:inline-flex;align-items:center;gap:8px;max-width:100%;padding:9px 18px;border-radius:999px;font-size:12.5px;font-weight:550;line-height:1.5;text-align:left;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);box-shadow:0 8px 24px rgba(0,0,0,.16);animation:dut-toast-in .22s cubic-bezier(.2,.7,.3,1)}
.dut-toast::before{content:'';flex:none;width:6px;height:6px;border-radius:50%;background:currentColor}
.dut-toast-ok{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 40%,transparent)}
.dut-toast-err{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent);border-radius:14px}
@keyframes dut-toast-in{from{opacity:0;transform:translateY(8px) scale(.97)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.dut-toast{animation:none}}
.dut-field:hover{background:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover) 55%,transparent)}
@keyframes dut-fadein{from{opacity:0;transform:translateY(-2px)}to{opacity:1;transform:none}}
.dut-loading{padding:16px;border-radius:12px;background:var(--dsw-alias-bg-layer-2);font-size:12px;color:var(--dsw-alias-label-secondary)}
.dut-alert{padding:10px 12px;border-radius:10px;font-size:12px;line-height:1.5}
.dut-alert.warning{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);color:var(--dsw-alias-state-warn-label)}
.dut-alert.error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary)}
`

function installBaseStyles(): () => void {
  const id = 'dsh-ui-tweaks-base'
  const existing = document.querySelector<HTMLStyleElement>(`style[data-plugin-css="${id}"]`)
  if (existing !== null) return () => {}
  const style = document.createElement('style')
  style.dataset.plugin = 'dsh-ui-tweaks'
  style.dataset.pluginCss = id
  style.textContent = BASE_CSS
  document.head.appendChild(style)
  return () => { style.remove() }
}

/**
 * Settings requests ride out the restart a profile-patch write triggers: the
 * patch watcher reloads the `web` node this plugin injects, so a toggle click
 * can land inside that window. A 409 keeps failing fast — `RouteError.status`
 * is what the write path below uses to adopt the new revision and replay once.
 */
function apiRequest<T>(init?: RequestInit): Promise<T> {
  return requestJson<T>(SETTINGS_ROUTE, init, { retryOnRestart: true })
}

/** Client-side snapshot store fed by the same-origin Settings route. */
interface SettingsState {
  status: 'loading' | 'ready' | 'error'
  writable: boolean
  value: TweaksValue | undefined
  revision: number | undefined
  error?: string
}

/**
 * Small external store shared by the Settings route and the CSS engine.
 *
 * Round trips run strictly one at a time. Toggle clicks outrun the patch write
 * they trigger, and two overlapping writes would carry the same
 * `expectedRevision`; the server refuses the later one with a 409 and the page
 * would stay pinned to a stale revision — every further click conflicting —
 * until a reload. A 409 still happens when the revision moves underneath the
 * page (the search toggle restarts this plugin, another tab writes, or the
 * patch is edited by hand), so a refused write refreshes the snapshot and
 * replays once against the new revision instead of locking the form.
 */
export class SettingsClient {
  private state: SettingsState = { status: 'loading', writable: false, value: undefined, revision: undefined }
  private listeners = new Set<() => void>()
  private operations: Promise<unknown> = Promise.resolve()
  /**
   * Field values already shown locally but not yet confirmed by the server. An
   * authoritative snapshot is overlaid with these before it is published, so a
   * slow reply — or an older reply landing after a newer click — can never make
   * the panel jump back to a value the user already left.
   */
  private pending = new Map<string, unknown>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): SettingsState => this.state

  private publish(next: SettingsState): void {
    this.state = next
    for (const listener of this.listeners) listener()
  }

  private accept(snapshot: UITweaksSnapshot): void {
    let value = snapshot.value
    if (this.pending.size > 0) {
      const merged: Record<string, unknown> = { ...value }
      for (const [field, pendingValue] of this.pending) merged[field] = pendingValue
      value = merged as unknown as TweaksValue
    }
    this.publish({
      status: 'ready',
      writable: snapshot.writable,
      value,
      revision: snapshot.revision,
    })
  }

  /**
   * Publish a field value locally before the server confirms it. Everything
   * fed by this store — the panel itself, the runtime skin stylesheet, the
   * conditional Settings sections, the GitBar — reacts on click instead of
   * after a round trip.
   * @param field - the settings field being written.
   * @param value - the value shown (and later sent) for that field.
   */
  private applyOptimistic(field: string, value: unknown): void {
    this.pending.set(field, value)
    const current = this.state.value
    if (current === undefined) return
    this.publish({ ...this.state, value: { ...current, [field]: value } as unknown as TweaksValue })
  }

  /** Re-read the authoritative snapshot after a write was rejected. */
  private async resync(): Promise<void> {
    try {
      this.accept(await this.fetchSnapshot())
    } catch {
      // Keep the last known state; the next interaction retries on its own.
    }
  }

  /** Serialize one round trip behind every earlier one. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.operations.then(operation, operation)
    this.operations = next.then(() => undefined, () => undefined)
    return next
  }

  private fetchSnapshot(): Promise<UITweaksSnapshot> {
    return apiRequest<UITweaksSnapshot>()
  }

  async load(): Promise<void> {
    await this.enqueue(async () => {
      if (this.state.status === 'loading') this.publish({ ...this.state, status: 'loading' })
      try {
        this.accept(await this.fetchSnapshot())
      } catch (error) {
        this.publish({ ...this.state, status: 'error', error: error instanceof Error ? error.message : String(error) })
      }
    })
  }

  /**
   * Queue one field write. Must run inside {@link enqueue}: the conflict path
   * refreshes and replays while no other client write can interleave.
   */
  private async write(build: (expectedRevision: number) => unknown): Promise<void> {
    const send = (expectedRevision: number): Promise<UITweaksSnapshot> => apiRequest<UITweaksSnapshot>({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(build(expectedRevision)),
    })
    let snapshot: UITweaksSnapshot
    try {
      snapshot = await send(this.state.revision ?? 0)
    } catch (error) {
      if (!(error instanceof RouteError) || error.status !== 409) throw error
      // Another writer moved the revision: adopt the server snapshot, then
      // replay the click against it.
      const fresh = await this.fetchSnapshot()
      this.accept(fresh)
      snapshot = await send(fresh.revision)
    }
    this.accept(snapshot)
  }

  async set(field: string, value: unknown): Promise<void> {
    this.applyOptimistic(field, value)
    try {
      await this.enqueue(async () => {
        // A newer click on the same field already superseded this value: skip
        // the round trip, so flipping a switch back and forth costs one write
        // instead of one per click — and cannot resurrect the stale value.
        if (this.pending.get(field) !== value) return
        await this.write(revision => ({ action: 'set', field, value, expectedRevision: revision }))
      })
      if (this.pending.get(field) === value) this.pending.delete(field)
    } catch (error) {
      this.pending.delete(field)
      // Show what the server actually holds, so a rejected write never leaves a
      // value on screen that was not saved.
      await this.enqueue(() => this.resync())
      throw error
    }
  }

  async unset(field: string): Promise<void> {
    await this.enqueue(() => this.write(revision => ({ action: 'unset', field, expectedRevision: revision })))
    this.pending.delete(field)
  }
}

/** Required client services: slots (settings.section), locale, sessions (git bar, archive, notifier), the slash-command registry, the scope-addressed conversation face, the unified session-status source, and workspace navigation. The right-sidebar tab registry (diff tab) is resolved lazily — older hosts without it still load everything else. */
export const inject = ['slots', 'locale', 'sessions', 'commandUi', 'conversation', 'uiSession', 'uiSession.sessionStatus', 'uiWorkspace']

/**
 * Hover/focus hint: a small ⓘ next to the field label; the hint text renders
 * in a fixed-position bubble portaled to <body> (so panel `overflow:hidden`
 * can never clip it), measured in a layout effect to prefer the space above
 * the anchor and flip below near the viewport top. No layout shift: hints
 * never occupy flow height.
 */
function Hint({ text }: { text: string }) {
  const anchorRef = useRef<HTMLSpanElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: -9999, left: -9999 })
  useLayoutEffect(() => {
    if (!open) return
    const anchor = anchorRef.current?.getBoundingClientRect()
    const pop = popRef.current
    if (anchor === undefined || pop === null) return
    let left = Math.min(Math.max(8, anchor.left), window.innerWidth - pop.offsetWidth - 8)
    let top = anchor.top - pop.offsetHeight - 8
    if (top < 8) top = anchor.bottom + 8
    setPos({ top, left })
  }, [open])
  return (
    <>
      {/* Decorative: the text below carries the same content for assistive
          tech, so the icon does not need to be a (16th, 17th…) tab stop. */}
      <span
        ref={anchorRef}
        className="dut-hint"
        aria-hidden="true"
        onMouseEnter={() => { setOpen(true) }}
        onMouseLeave={() => { setOpen(false) }}
      >i</span>
      <span className="dut-sr-only">{text}</span>
      {open && createPortal(
        <div ref={popRef} className="dut-hint-pop" aria-hidden="true" style={{ top: pos.top, left: pos.left }}>{text}</div>,
        document.body,
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// Colour wheel for the custom glow colour.
//
// A curated twelve-hue / five-tone ramp rendered as a clickable grid in a
// body-portalled popover (the Settings panel clips its own overflow, so the
// wheel has to escape it). The native colour input stays available as "more
// colours…" for anything outside the ramp, and the row's hex box covers exact
// values.
// ---------------------------------------------------------------------------

/** Vertical axis of the ramp: saturation and lightness per tone row. */
const PALETTE_TONES: ReadonlyArray<{ s: number; l: number }> = [
  { s: 74, l: 56 }, // vivid
  { s: 64, l: 40 }, // deep
  { s: 80, l: 70 }, // soft
  { s: 62, l: 84 }, // pale
  { s: 20, l: 58 }, // muted
]

/** Horizontal axis of the ramp: twelve evenly spaced hues. */
const PALETTE_HUES: readonly number[] = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330]

/**
 * Convert an HSL triple to `#rrggbb`, the only colour form this plugin stores.
 * @param h - hue in degrees.
 * @param s - saturation percentage.
 * @param l - lightness percentage.
 * @returns the lowercase hex colour.
 */
function hslToHex(h: number, s: number, l: number): string {
  const sat = s / 100
  const light = l / 100
  const a = sat * Math.min(light, 1 - light)
  const channel = (n: number): string => {
    const k = (n + h / 30) % 12
    const value = light - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    return Math.round(value * 255).toString(16).padStart(2, '0')
  }
  return `#${channel(0)}${channel(8)}${channel(4)}`
}

/** The ramp, row-major: five tone rows of twelve hues. */
const PALETTE_COLORS: readonly string[] = PALETTE_TONES.flatMap(
  tone => PALETTE_HUES.map(hue => hslToHex(hue, tone.s, tone.l)),
)

/**
 * Frame for the selected glow swatch: its own 1px border plus a flush 1.5px ring
 * of the same colour, which reads as one ~2.5px frame. Both are mixed with the UI
 * ink so pale swatches (silver on white) still show an edge and saturated ones
 * stay a deeper tint of themselves. A flush ring rather than a wider border keeps
 * the inner dot the same size as the unselected chips, so the row stays even.
 * @param hex - the swatch colour the frame is drawn in.
 * @returns the inline style for the selected chip.
 */
function swatchFrame(hex: string): CSSProperties {
  const edge = `color-mix(in srgb, ${hex} 55%, var(--dsw-alias-label-primary))`
  return { borderColor: edge, boxShadow: `0 0 0 1.5px ${edge}, 0 2px 8px color-mix(in srgb, ${hex} 40%, transparent)` }
}

/**
 * The colour-wheel popover. Fixed-position and portalled to `<body>` so the
 * Settings panel's own scrolling can never clip it; it flips above the anchor
 * when there is no room below, and closes on outside click or Escape.
 * @param props - the anchor button, the current custom colour, the pick and
 * close callbacks, and the translator.
 * @returns the portalled wheel.
 */
function GlowColorWheel({ anchorRef, current, onApply, onClose, t }: {
  anchorRef: RefObject<HTMLButtonElement | null>
  current: string
  onApply: (value: string) => void
  onClose: () => void
  t: Translate
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: -9999, left: -9999 })
  /**
   * Pending pick. Nothing is written while the wheel is open: sweeping across
   * the grid only repaints this popover, so trying colours costs no round trip
   * and no restyle of the conversation. "Apply" commits the draft once.
   */
  const [draft, setDraft] = useState(current)

  useLayoutEffect(() => {
    const anchor = anchorRef.current?.getBoundingClientRect()
    const box = ref.current
    if (anchor === undefined || box === null) return
    const left = Math.min(Math.max(8, anchor.left), Math.max(8, window.innerWidth - box.offsetWidth - 8))
    const below = anchor.bottom + 8
    const top = below + box.offsetHeight > window.innerHeight - 8
      ? Math.max(8, anchor.top - box.offsetHeight - 8)
      : below
    setPos({ top, left })
  }, [anchorRef])

  useEffect(() => {
    const onDown = (event: MouseEvent): void => {
      const node = event.target as Node | null
      if (node === null) return
      if (ref.current?.contains(node) || anchorRef.current?.contains(node)) return
      onClose()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [anchorRef, onClose])

  return createPortal(
    <div ref={ref} className="dut-wheel" style={{ top: pos.top, left: pos.left }} role="dialog" aria-label={t('colorCustom')}>
      <div className="dut-wheel-head">{t('colorCustom')}</div>
      <div className="dut-wheel-grid">
        {PALETTE_COLORS.map(color => (
          <button
            key={color}
            type="button"
            className={'dut-wheel-chip' + (draft === color ? ' active' : '')}
            style={{ background: color }}
            title={color}
            aria-label={color}
            aria-pressed={draft === color}
            onClick={() => { setDraft(color) }}
          />
        ))}
      </div>
      <div className="dut-wheel-foot">
        <span
          className="dut-wheel-dot"
          style={draft === '' ? undefined : { background: draft }}
          aria-hidden
        />
        <span className="dut-wheel-hex">{draft === '' ? t('colorCustomPlaceholder') : draft}</span>
        <input
          type="color"
          className="dut-wheel-native"
          value={draft === '' ? '#808080' : draft}
          aria-label={t('colorCustomMore')}
          title={t('colorCustomMore')}
          onChange={event => { setDraft(event.target.value) }}
        />
        <div className="dut-wheel-actions">
          <button type="button" className="dut-wheel-btn" onClick={onClose}>{t('colorCancel')}</button>
          <button
            type="button"
            className="dut-wheel-btn dut-wheel-apply"
            disabled={draft === ''}
            onClick={() => { onApply(draft) }}
          >{t('colorApply')}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

type SettingsSectionProps = PropsRuntime<'settings.section'> & {
  controller: SettingsClient
  t: Translate
}

function SettingsSection({ controller, t }: SettingsSectionProps) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  const resolved = resolveValue(state.value)
  const writable = state.writable
  const toast = useToast()
  /** Transient feedback: a fixed toast, so showing it never shifts the page. */
  const setStatus = (key: LocaleKey): void => { toast.show(key === 'applied' ? 'ok' : 'err', t(key)) }
  /** Hex text being typed in the custom-colour box; `null` mirrors the store. */
  const [hexDraft, setHexDraft] = useState<string | null>(null)
  /** Whether the colour wheel is open. */
  const [wheelOpen, setWheelOpen] = useState(false)
  const wheelAnchor = useRef<HTMLButtonElement>(null)

  useEffect(() => { if (state.status === 'loading' && state.value === undefined) void controller.load() }, [controller, state.status, state.value])

  const setGitBar = (value: boolean): void => {
    void controller.set('gitBarEnabled', value).then(() => { setStatus('applied') }).catch(() => { setStatus('unavailable') })
  }

  const setArchiveManager = (value: boolean): void => {
    void controller.set('archiveManagerEnabled', value).then(() => { setStatus('applied') }).catch(() => { setStatus('unavailable') })
  }

  const setMcpManager = (value: boolean): void => {
    void controller.set('mcpManagerEnabled', value).then(() => { setStatus('applied') }).catch(() => { setStatus('unavailable') })
  }

  const setSearchEnabled = (value: boolean): void => {
    void controller.set('searchEnabled', value).then(() => {
      setStatus('applied')
      // Mirror the toggle into the profile patch AFTER the settings write
      // lands; the explicit `enabled` avoids racing the server-side read.
      // The patch write hot-reloads the web node (the plugin restarts with
      // it); the settings route's own retry absorbs the downtime.
      void requestJson(SEARCH_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync-patch', enabled: value }),
      }, { retryOnRestart: true }).catch(() => { /* the startup reconcile also covers this */ })
    }).catch(() => { setStatus('unavailable') })
  }

  const setInitCommand = (value: boolean): void => {
    void controller.set('initCommandEnabled', value).then(() => { setStatus('applied') }).catch(() => { setStatus('unavailable') })
  }

  const setPreciseCacheHit = (value: boolean): void => {
    void controller.set('preciseCacheHitEnabled', value).then(() => { setStatus('applied') }).catch(() => { setStatus('unavailable') })
  }

  const setTheme = (value: ThemeStyleValue): void => {
    void controller.set('themeStyle', value).then(() => { setStatus('applied') }).catch(() => { setStatus('unavailable') })
  }

  /**
   * Picking a preset also drops a custom override: both writes are issued in the
   * same tick, so their optimistic publishes land in one render and the swatch
   * row never shows "custom still wins" for a frame.
   */
  const setParticleColor = (value: ParticleColorValue): void => {
    if (resolved.glowColorCustom !== '') void controller.set('glowColorCustom', '').catch(() => { /* reported below */ })
    setHexDraft(null)
    void controller.set('particleColor', value).then(() => { setStatus('applied') }).catch(() => { setStatus('unavailable') })
  }

  /** Commit a custom glow colour (`#rrggbb`, or '' to go back to the preset). */
  const setCustomGlowColor = (value: string): void => {
    const normalized = normalizeHexColor(value) ?? ''
    setHexDraft(null)
    void controller.set('glowColorCustom', normalized).then(() => { setStatus('applied') }).catch(() => { setStatus('unavailable') })
  }

  /**
   * Commit whatever the hex box holds. An empty box clears the override; an
   * unparseable draft is kept (and flagged) so it can be fixed in place.
   */
  const commitHex = (): void => {
    if (hexDraft === null) return
    if (hexDraft.trim() === '') { setCustomGlowColor(''); return }
    if (normalizeHexColor(hexDraft) === undefined) return
    setCustomGlowColor(hexDraft)
  }

  const setGlowStrength = (value: GlowStrengthValue): void => {
    void controller.set('glowStrength', value).then(() => { setStatus('applied') }).catch(() => { setStatus('unavailable') })
  }

  /** Master switch; enabling also asks for notification permission inside this click gesture (a no-op in the desktop shell, which auto-grants it). */
  const setNotifications = (value: boolean): void => {
    if (value) requestNotifyPermission()
    void controller.set('notificationsEnabled', value).then(() => { setStatus('applied') }).catch(() => { setStatus('unavailable') })
  }

  /** Channel/event toggles share one setter shape; the system-notification one requests permission too. */
  const setNotifyField = (field: 'notifyOnlyWhenHidden' | 'notifyOnComplete' | 'notifyOnInteraction' | 'notifyTitleFlash' | 'notifySystemNotification' | 'notifySound', value: boolean): void => {
    if (field === 'notifySystemNotification' && value) requestNotifyPermission()
    void controller.set(field, value).then(() => { setStatus('applied') }).catch(() => { setStatus('unavailable') })
  }

  const testNotifications = (): void => {
    requestNotifyPermission()
    previewAlerts(
      {
        titleFlash: resolved.notifyTitleFlash,
        systemNotification: resolved.notifySystemNotification,
        sound: resolved.notifySound,
      },
      {
        notifyTitleDone: t('notifyTitleDone'),
        notifyTitleAborted: t('notifyTitleAborted'),
        notifyTitleFailed: t('notifyTitleFailed'),
        notifyTitlePending: t('notifyTitlePending'),
        bodyComplete: t('bodyComplete'),
        bodyAborted: t('bodyAborted'),
        bodyFailed: t('bodyFailed'),
        bodyApproval: t('bodyApproval'),
        bodyPlan: t('bodyPlan'),
        bodyQuestion: t('bodyQuestion'),
      },
    )
  }

  if (state.status === 'loading' && state.value === undefined) {
    return <div className="dut-settings"><div className="dut-loading">{t('loading')}</div></div>
  }
  if (state.status === 'error') {
    return <div className="dut-settings"><div className="dut-alert error">{t('unavailable')}</div></div>
  }

  return (
    <div className="dut-settings">
      <header className="dut-settings-header">
        <div className="dut-logo">🎨</div>
        <div>
          <h2>{t('settingsTitle')}</h2>
          <p>{t('settingsIntro')}</p>
        </div>
      </header>
      {!writable ? <div className="dut-alert warning">{t('readOnly')}</div> : null}
      <ToastView toast={toast.toast} />

      <section className="dut-panel">
        <div className="dut-section-label">{t('sectionLayout')}</div>
        <div className="dut-field">
          <div className="dut-field-top">
            <span className="dut-label">{t('theme')}<Hint text={t('themeHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.themeStyle === 'default' ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setTheme('default') }}>{t('themeDefault')}</button>
                <button type="button" className={resolved.themeStyle === 'particles' ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setTheme('particles') }}>{t('themeParticles')}</button>
              </div>
            </div>
          </div>
        </div>
        {resolved.themeStyle === 'particles' ? (
          <>
            <div className="dut-field dut-field-colors">
              <div className="dut-field-top">
                <span className="dut-label">{t('particleColor')}<Hint text={t('particleColorHint')} /></span>
                <div className="dut-controls">
                  <div className="dut-swatches">
                    {PARTICLE_COLORS.map(color => {
                      const isActive = resolved.glowColorCustom === '' && resolved.particleColor === color
                      return (
                        <button
                          key={color}
                          type="button"
                          className={'dut-sw' + (isActive ? ' active' : '')}
                          style={isActive ? swatchFrame(PARTICLE_SWATCH[color]) : undefined}
                          disabled={!writable}
                          title={t(PARTICLE_LABEL[color])}
                          aria-label={t(PARTICLE_LABEL[color])}
                          aria-pressed={isActive}
                          onClick={() => { setParticleColor(color) }}
                        ><span style={{ background: PARTICLE_SWATCH[color] }} /></button>
                      )
                    })}
                    <span className="dut-swatches-sep" aria-hidden />
                    {/* Colour wheel: the trigger doubles as the current custom
                        colour's preview, so the row shows what is applied. */}
                    <button
                      type="button"
                      ref={wheelAnchor}
                      className={'dut-sw dut-sw-wheel'
                        + (resolved.glowColorCustom !== '' ? ' active' : '')
                        + (wheelOpen ? ' open' : '')}
                      style={resolved.glowColorCustom === '' ? undefined : swatchFrame(resolved.glowColorCustom)}
                      disabled={!writable}
                      title={t('colorCustom')}
                      aria-label={t('colorCustom')}
                      aria-expanded={wheelOpen}
                      onClick={() => { setWheelOpen(open => !open) }}
                    ><span style={resolved.glowColorCustom === ''
                      ? { background: 'conic-gradient(#f87171,#fbbf24,#34d399,#38bdf8,#a78bfa,#f472b6,#f87171)' }
                      : { background: resolved.glowColorCustom }} /></button>
                    <input
                      type="text"
                      className={'dut-hex' + (hexDraft !== null && hexDraft.trim() !== '' && normalizeHexColor(hexDraft) === undefined ? ' invalid' : '')}
                      value={hexDraft ?? resolved.glowColorCustom}
                      placeholder={t('colorCustomPlaceholder')}
                      disabled={!writable}
                      spellCheck={false}
                      aria-label={t('colorCustom')}
                      onChange={event => { setHexDraft(event.target.value) }}
                      onBlur={commitHex}
                      onKeyDown={event => {
                        if (event.key === 'Enter') event.currentTarget.blur()
                        else if (event.key === 'Escape') setHexDraft(null)
                      }}
                    />
                    {/* Always mounted so the row keeps a constant width: it only
                        becomes visible once a custom colour is in play. */}
                    <button
                      type="button"
                      className={'dut-sw-clear' + (resolved.glowColorCustom === '' ? ' dut-controls-slot' : '')}
                      disabled={!writable}
                      tabIndex={resolved.glowColorCustom === '' ? -1 : 0}
                      aria-hidden={resolved.glowColorCustom === ''}
                      onClick={() => { setCustomGlowColor('') }}
                    >{t('colorCustomReset')}</button>
                    {wheelOpen ? (
                      <GlowColorWheel
                        anchorRef={wheelAnchor}
                        current={resolved.glowColorCustom}
                        onApply={value => { setCustomGlowColor(value); setWheelOpen(false) }}
                        onClose={() => { setWheelOpen(false) }}
                        t={t}
                      />
                    ) : null}
                  </div>
                </div>
              </div>
            </div>
            <div className="dut-field">
              <div className="dut-field-top">
                <span className="dut-label">{t('glowStrength')}<Hint text={t('glowStrengthHint')} /></span>
                <div className="dut-controls">
                  <div className="dut-seg">
                    {GLOW_STRENGTHS.map(strength => (
                      <button
                        key={strength}
                        type="button"
                        className={resolved.glowStrength === strength ? 'dut-seg-active' : ''}
                        disabled={!writable}
                        onClick={() => { setGlowStrength(strength) }}
                      >{t(GLOW_STRENGTH_LABEL[strength])}</button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </>
        ) : null}
        <div className="dut-field">
          <div className="dut-field-top">
            <span className="dut-label">{t('preciseCacheHit')}<Hint text={t('preciseCacheHitHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.preciseCacheHitEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setPreciseCacheHit(true) }}>{t('preciseCacheHitOn')}</button>
                <button type="button" className={!resolved.preciseCacheHitEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setPreciseCacheHit(false) }}>{t('preciseCacheHitOff')}</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="dut-panel">
        <div className="dut-section-label">{t('sectionSearch')}</div>
        <div className="dut-field">
          <div className="dut-field-top">
            <span className="dut-label">{t('searchEnabled')}<Hint text={t('searchEnabledHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.searchEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setSearchEnabled(true) }}>{t('searchOn')}</button>
                <button type="button" className={!resolved.searchEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setSearchEnabled(false) }}>{t('searchOff')}</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="dut-panel dut-grid">
        <div className="dut-section-label">{t('sectionFeatures')}</div>
        <div className="dut-field">
          <div className="dut-field-top">
            <span className="dut-label">{t('gitBar')}<Hint text={t('gitBarHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.gitBarEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setGitBar(true) }}>{t('gitBarOn')}</button>
                <button type="button" className={!resolved.gitBarEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setGitBar(false) }}>{t('gitBarOff')}</button>
              </div>
            </div>
          </div>
        </div>
        <div className="dut-field">
          <div className="dut-field-top">
            <span className="dut-label">{t('archiveManager')}<Hint text={t('archiveManagerHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.archiveManagerEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setArchiveManager(true) }}>{t('archiveManagerOn')}</button>
                <button type="button" className={!resolved.archiveManagerEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setArchiveManager(false) }}>{t('archiveManagerOff')}</button>
              </div>
            </div>
          </div>
        </div>
        <div className="dut-field">
          <div className="dut-field-top">
            <span className="dut-label">{t('mcpManager')}<Hint text={t('mcpManagerHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.mcpManagerEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setMcpManager(true) }}>{t('mcpManagerOn')}</button>
                <button type="button" className={!resolved.mcpManagerEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setMcpManager(false) }}>{t('mcpManagerOff')}</button>
              </div>
            </div>
          </div>
        </div>
        <div className="dut-field">
          <div className="dut-field-top">
            <span className="dut-label">{t('initCommand')}<Hint text={t('initCommandHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.initCommandEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setInitCommand(true) }}>{t('initCommandOn')}</button>
                <button type="button" className={!resolved.initCommandEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setInitCommand(false) }}>{t('initCommandOff')}</button>
              </div>
            </div>
          </div>
        </div>
      </section>
      <section className="dut-panel dut-grid dut-grid-half">
        <div className="dut-section-label">{t('sectionNotifications')}</div>
        <div className="dut-field dut-span-all">
          <div className="dut-field-top">
            <span className="dut-label">{t('notifications')}<Hint text={t('notificationsHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.notificationsEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setNotifications(true) }}>{t('notifyOn')}</button>
                <button type="button" className={!resolved.notificationsEnabled ? 'dut-seg-active' : ''} disabled={!writable} onClick={() => { setNotifications(false) }}>{t('notifyOff')}</button>
              </div>
              <button type="button" className="dut-btn" disabled={!resolved.notificationsEnabled} onClick={() => { testNotifications() }}>{t('notifyTest')}</button>
            </div>
          </div>
        </div>
        <div className={'dut-field' + (!resolved.notificationsEnabled ? ' dut-sub-off' : '')}>
          <div className="dut-field-top">
            <span className="dut-label">{t('notifyOnComplete')}<Hint text={t('notifyOnCompleteHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.notifyOnComplete ? 'dut-seg-active' : ''} disabled={!writable || !resolved.notificationsEnabled} onClick={() => { setNotifyField('notifyOnComplete', true) }}>{t('notifyOn')}</button>
                <button type="button" className={!resolved.notifyOnComplete ? 'dut-seg-active' : ''} disabled={!writable || !resolved.notificationsEnabled} onClick={() => { setNotifyField('notifyOnComplete', false) }}>{t('notifyOff')}</button>
              </div>
            </div>
          </div>
        </div>
        <div className={'dut-field' + (!resolved.notificationsEnabled ? ' dut-sub-off' : '')}>
          <div className="dut-field-top">
            <span className="dut-label">{t('notifyOnInteraction')}<Hint text={t('notifyOnInteractionHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.notifyOnInteraction ? 'dut-seg-active' : ''} disabled={!writable || !resolved.notificationsEnabled} onClick={() => { setNotifyField('notifyOnInteraction', true) }}>{t('notifyOn')}</button>
                <button type="button" className={!resolved.notifyOnInteraction ? 'dut-seg-active' : ''} disabled={!writable || !resolved.notificationsEnabled} onClick={() => { setNotifyField('notifyOnInteraction', false) }}>{t('notifyOff')}</button>
              </div>
            </div>
          </div>
        </div>
        <div className={'dut-field' + (!resolved.notificationsEnabled ? ' dut-sub-off' : '')}>
          <div className="dut-field-top">
            <span className="dut-label">{t('notifyOnlyWhenHidden')}<Hint text={t('notifyOnlyWhenHiddenHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.notifyOnlyWhenHidden ? 'dut-seg-active' : ''} disabled={!writable || !resolved.notificationsEnabled} onClick={() => { setNotifyField('notifyOnlyWhenHidden', true) }}>{t('notifyOn')}</button>
                <button type="button" className={!resolved.notifyOnlyWhenHidden ? 'dut-seg-active' : ''} disabled={!writable || !resolved.notificationsEnabled} onClick={() => { setNotifyField('notifyOnlyWhenHidden', false) }}>{t('notifyOff')}</button>
              </div>
            </div>
          </div>
        </div>
        <div className={'dut-field' + (!resolved.notificationsEnabled ? ' dut-sub-off' : '')}>
          <div className="dut-field-top">
            <span className="dut-label">{t('notifyTitleFlash')}<Hint text={t('notifyTitleFlashHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.notifyTitleFlash ? 'dut-seg-active' : ''} disabled={!writable || !resolved.notificationsEnabled} onClick={() => { setNotifyField('notifyTitleFlash', true) }}>{t('notifyOn')}</button>
                <button type="button" className={!resolved.notifyTitleFlash ? 'dut-seg-active' : ''} disabled={!writable || !resolved.notificationsEnabled} onClick={() => { setNotifyField('notifyTitleFlash', false) }}>{t('notifyOff')}</button>
              </div>
            </div>
          </div>
        </div>
        <div className={'dut-field' + (!resolved.notificationsEnabled ? ' dut-sub-off' : '')}>
          <div className="dut-field-top">
            <span className="dut-label">{t('notifySystemNotification')}<Hint text={t(isDesktopShell() ? 'notifySystemNotificationHintDesktop' : 'notifySystemNotificationHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.notifySystemNotification ? 'dut-seg-active' : ''} disabled={!writable || !resolved.notificationsEnabled} onClick={() => { setNotifyField('notifySystemNotification', true) }}>{t('notifyOn')}</button>
                <button type="button" className={!resolved.notifySystemNotification ? 'dut-seg-active' : ''} disabled={!writable || !resolved.notificationsEnabled} onClick={() => { setNotifyField('notifySystemNotification', false) }}>{t('notifyOff')}</button>
              </div>
            </div>
          </div>
        </div>
        <div className={'dut-field' + (!resolved.notificationsEnabled ? ' dut-sub-off' : '')}>
          <div className="dut-field-top">
            <span className="dut-label">{t('notifySound')}<Hint text={t('notifySoundHint')} /></span>
            <div className="dut-controls">
              <div className="dut-seg">
                <button type="button" className={resolved.notifySound ? 'dut-seg-active' : ''} disabled={!writable || !resolved.notificationsEnabled} onClick={() => { setNotifyField('notifySound', true) }}>{t('notifyOn')}</button>
                <button type="button" className={!resolved.notifySound ? 'dut-seg-active' : ''} disabled={!writable || !resolved.notificationsEnabled} onClick={() => { setNotifyField('notifySound', false) }}>{t('notifyOff')}</button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}

/**
 * The /init bootstrap prompts, submitted verbatim into the current session on
 * pick. Modeled after the classic coding-agent `/init`: explore the project,
 * then write (or improve) a root AGENTS.md addressed to future AI agents.
 */
const INIT_PROMPT_ZH = [
  '请为本项目生成一份面向 AI 编码代理的 AGENTS.md，放在仓库根目录：',
  '',
  '1. 先自行探索项目——阅读 README、清单文件（package.json / pyproject.toml 等）、构建脚本与关键源码目录，不要向我追问这些信息；',
  '2. AGENTS.md 用中文撰写，包含：项目简介、常用命令（安装 / 构建 / 测试 / 检查）、代码风格与约定、目录结构导览、已知注意事项；',
  '3. 只写从代码中验证过的事实，保持简洁（建议不超过 150 行），不要臆测；',
  '4. 如果已存在 AGENTS.md，在其基础上改进补充，不要丢失已有内容；',
  '5. 完成后简要汇报你写了什么。',
].join('\n')

const INIT_PROMPT_EN = [
  'Generate an AGENTS.md for this project at the repository root, addressed to future AI coding agents:',
  '',
  '1. Explore the project first — read the README, manifest files (package.json / pyproject.toml etc.), build scripts and key source directories; do not ask me about them.',
  '2. Write the AGENTS.md in English covering: project overview, common commands (install / build / test / lint), code style and conventions, a directory guide, and known gotchas.',
  '3. Only state facts verified from the code; keep it concise (~150 lines max); no speculation.',
  '4. If an AGENTS.md already exists, improve it in place without losing existing content.',
  '5. Briefly report what you wrote when done.',
].join('\n')

/**
 * Register the `/init` slash command: a client-owned contribution that pops a
 * language picker and submits the matching AGENTS.md bootstrap prompt into
 * the picked session via the scope-addressed conversation face
 * (`ctx.sessions.scope(id).conversation.send` — the same hop DSH's own
 * packages use). Contribution rows merge into the host catalog by name; the
 * description is a thunk so a mid-session language switch re-renders it live.
 */
function registerInitCommand(ctx: ClientContext): () => void {
  const t = ctx.locale.bind(NS)
  return ctx.commandUi.register({
    name: 'init',
    description: () => t('initDesc'),
    available: () => true,
    ui: {
      kind: 'popupSelect',
      options: (): Promise<readonly SelectOption[]> => Promise.resolve([
        { id: 'zh', label: t('initOptionZh'), detail: t('initOptionZhDetail') },
        { id: 'en', label: t('initOptionEn'), detail: t('initOptionEnDetail') },
      ]),
      onSelect: async (option, session) => {
        const prompt = option.id === 'en' ? INIT_PROMPT_EN : INIT_PROMPT_ZH
        const scoped = ctx.sessions.scope(session.sessionId)
        if (scoped === undefined) {
          console.error(`[dsh-ui-tweaks] ${t('initFailed')}: session ${session.sessionId} is not scoped`)
          return
        }
        // Route through the session's input facade (draft + submit) instead of
        // a bare conversation.send: the hub's own send choreography then
        // handles first-message materialization for a brand-new session, plus
        // queue/steer policy while a turn is running. A direct send cannot
        // start an unmaterialized session and fails silently there.
        const input = ctx.conversation.input.for(scoped)
        input.setDraft(prompt)
        input.submit()
      },
    },
  })
}

/**
 * Register a Settings section only while its enable flag is on, so the
 * Settings nav row appears / disappears live with the toggle in the UI Tweaks
 * section. Waits for the `settings.section` declaration (like the static
 * inject), then keeps the section registered exactly while
 * `isEnabled(controller value)` holds: toggling the switch in the UI Tweaks
 * section mounts or disposes the section, and the settings shell's nav
 * (projected from the section ledger) updates in place.
 */
function installConditionalSection(
  ctx: ClientContext,
  controller: SettingsClient,
  isEnabled: (value: TweaksValue | undefined) => boolean,
  registerSection: () => () => void,
): void {
  ctx.slots.inject('settings.section', () => {
    let dispose: (() => void) | undefined
    const sync = (): void => {
      const enabled = isEnabled(controller.getSnapshot().value)
      if (enabled && dispose === undefined) {
        dispose = registerSection()
      } else if (!enabled && dispose !== undefined) {
        dispose()
        dispose = undefined
      }
    }
    sync()
    const unsubscribe = controller.subscribe(sync)
    return () => {
      unsubscribe()
      dispose?.()
    }
  })
}

export function apply(ctx: ClientContext): void {
  ctx.effect(installBaseStyles, 'dsh-ui-tweaks: base styles')
  ctx.effect(installGitBarStyles, 'dsh-ui-tweaks: gitbar styles')
  ctx.effect(installArchiveStyles, 'dsh-ui-tweaks: archive styles')
  ctx.effect(installMcpStyles, 'dsh-ui-tweaks: mcp styles')
  ctx.effect(installSearchStyles, 'dsh-ui-tweaks: search styles')
  ctx.effect(installSelectMenuStyles, 'dsh-ui-tweaks: select menu styles')
  // The settings "test" buttons and the chime own module-level browser
  // resources (title-blink timers, an AudioContext). Dispose them with the
  // plugin: a hot reload otherwise left a blink nobody could ever stop.
  ctx.effect(() => {
    return () => { disposeNotifierResources() }
  }, 'dsh-ui-tweaks: notifier resources')
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-ui-tweaks: locale')
  const t = ctx.locale.bind(NS)
  // DSH 0.3.0 gives nav glyphs a real seat (`settings.section.icon`, a list
  // slot addressed by the section's own id), so each of this plugin's sections
  // supplies its own artwork instead of the shell's generic gear. Icons are
  // registered for all four ids unconditionally: an id with no live section row
  // simply never renders, which keeps this independent of the conditional
  // section choreography below.
  ctx.slots.inject('settings.section.icon', () => {
    const disposers = NAV_ICON_KEYS.map(glyph => ctx.slots.register({
      name: 'settings.section.icon',
      id: glyph,
      order: 10,
      inject: () => ({ glyph }),
    }, SectionNavIcon))
    return () => { for (const dispose of disposers) dispose() }
  })

  const controller = new SettingsClient()

  ctx.effect(() => {
    // Every settings write republishes the whole snapshot, but only the three
    // skin fields change the stylesheet, and they change different halves of it.
    // Replacing a stylesheet's `textContent` re-parses its rule set and forces a
    // full style recalculation, so the skin is split in two:
    //
    //   - `RUNTIME_STYLE_ID`  the bulk (palette + component rules + wash), rewritten
    //     only when the skin or the wash strength changes;
    //   - `ACCENT_STYLE_ID`   the two `--dut-accent` overrides (~200 bytes),
    //     rewritten on every colour change and created after the bulk sheet so it
    //     keeps winning the cascade.
    //
    // Picking a colour therefore never re-parses the large sheet; each half is
    // additionally gated on its emitted text, so unrelated switches cost nothing
    // but the React render.
    let emittedSkin = ''
    let emittedAccent = ''
    const applyCss = (): void => {
      const state = controller.getSnapshot()
      if (state.status !== 'ready') return
      const value = resolveValue(state.value)
      const skin = buildSkinCss(value)
      if (skin !== emittedSkin) {
        emittedSkin = skin
        runtimeStyleElement(RUNTIME_STYLE_ID).textContent = skin
      }
      const accent = buildAccentCss(value)
      if (accent !== emittedAccent) {
        emittedAccent = accent
        runtimeStyleElement(ACCENT_STYLE_ID).textContent = accent
      }
    }
    applyCss()
    const dispose = controller.subscribe(applyCss)
    void controller.load()
    return dispose
  }, 'dsh-ui-tweaks: runtime css')

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: NS,
    order: 40,
    label: () => t('nav'),
    inject: () => ({ controller, t }),
  }, SettingsSection))

  // GitBar v3: the branch chip lives in the session header's action row
  // (beside the title, AFTER the mode badge); the diff tab below takes the
  // native right sidebar. Opening the project in
  // external apps is DSH's own open-in-app header button, so this plugin no
  // longer ships one.
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'gitbar-branch',
    order: 10,
    locale: NS,
    inject: () => ({ controller }),
  }, BranchChipEntry))

  // Warmup: the header chips mount only after the conversation projection
  // finishes loading (seconds on large inactive sessions). The input dock
  // mounts immediately on session switch, so a null-rendering seat there
  // prefetches the status into the shared cache right away — the chips then
  // paint folder+branch from the warm cache the moment they appear.
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'gitbar-warmup',
    order: 41,
    inject: () => ({}),
  }, GitWarmup))

  // Diff as a native right-sidebar tab (guide entry beside 文件; picking it
  // opens the tab in the sidebar), registered only while the gitBarEnabled
  // toggle in the UI Tweaks section is on. The tab is a page type (no address
  // patterns): stage one registers the type with its guide capsule
  // (description shows while the guide lists ≤4 entries), stage two the body
  // under the type's id. The diff tab keeps its commit band. The tab registry
  // is resolved lazily: hosts predating the right sidebar simply skip this tab
  // while everything else keeps working.
  ctx.effect(() => {
    // Optional service: absent on hosts without the right sidebar (and on
    // plain version skew), in which case this whole effect is a no-op.
    // NOTE: must go through `ctx.get` — a direct `ctx.sidebarRightTabs`
    // property read throws "cannot get property without inject" when the
    // service is not listed in this entry's `inject` (and listing it there
    // would hard-require the sidebar on older hosts).
    const tabs = ctx.get('sidebarRightTabs') as typeof ctx.sidebarRightTabs | undefined
    if (tabs === undefined) return () => { /* no right sidebar on this host */ }
    const disposers: Array<() => void> = []
    const sync = (): void => {
      const enabled = controller.getSnapshot().value?.gitBarEnabled === true
      if (enabled && disposers.length === 0) {
        disposers.push(tabs.register({
          id: 'dsh-ui-tweaks/diff',
          kind: 'ui-tweaks-diff',
          title: () => t('diffView'),
          guide: [{ id: 'dsh-ui-tweaks/diff', order: 30, title: () => t('diffView'), description: () => t('diffGuide'), icon: DiffIcon }],
        }))
        disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: 'dsh-ui-tweaks/diff',
          locale: NS,
          inject: () => ({ controller }),
        }, DiffPanel)))
        disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: 'dsh-ui-tweaks/diff',
          locale: NS,
          inject: () => ({ controller }),
        }, DiffTabTitle)))
      } else if (!enabled && disposers.length > 0) {
        for (const dispose of disposers.splice(0).reverse()) dispose()
      }
    }
    sync()
    const unsubscribe = controller.subscribe(sync)
    // The tab registry outlives this plugin: every id registered here must be
    // released on teardown, or the next apply (e.g. after a web hot-reload)
    // re-registers the same ids and the host throws "already registered".
    return () => {
      unsubscribe()
      for (const dispose of disposers.splice(0).reverse()) dispose()
    }
  }, 'dsh-ui-tweaks: sidebar tabs')

  // Hero (new-session screen): the session header does not mount there, so the
  // branch chip takes that row's own extension seat (`conversation.hero.options`,
  // right-aligned after the workspace and preset controls) — only when the
  // picked workspace is a git repo.
  ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
    name: 'conversation.hero.options',
    id: 'gitbar-hero-branch',
    order: 10,
    locale: NS,
    inject: () => ({ controller }),
  }, HeroBranchChipEntry))

  // Archive manager: a Settings section ("归档") that lists archived sessions
  // and can restore or permanently delete them. Registered only while the
  // archiveManagerEnabled toggle in the UI Tweaks section is on, so the nav
  // row appears / disappears live with the switch (the settings shell
  // projects its nav from the section ledger).
  installConditionalSection(ctx, controller, (value) => value?.archiveManagerEnabled === true, () => ctx.slots.register({
    name: 'settings.section',
    id: 'archive',
    order: 50,
    label: () => t('archiveNav'),
    locale: NS,
    inject: () => ({ controller, t, sessionsService: ctx.sessions }),
  }, ArchiveSection))

  // Session row "..." menu: a "删除会话" row that permanently deletes the
  // session with a two-click confirm, registered into the host's
  // `sidebar.workspaces.session.menu.item` list so it sits right after the
  // shipped pin / rename / fork / archive rows. It is the same delete the
  // Archive section performs (the host has no session-delete API), and it
  // rides the SAME `archiveManagerEnabled` switch, so the two entry points
  // come and go together.
  ctx.effect(() => {
    let disposeEntry: (() => void) | undefined
    let disposeStyles: (() => void) | undefined
    const sync = (): void => {
      const enabled = controller.getSnapshot().value?.archiveManagerEnabled === true
      if (enabled && disposeEntry === undefined) {
        disposeStyles = installSessionMenuStyles()
        // The slot is declared by ui-workspace; on a host without it the
        // callback simply never runs, and everything else keeps working.
        disposeEntry = ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: SESSION_DELETE_MENU_ID,
          order: SESSION_DELETE_MENU_ORDER,
          locale: NS,
          inject: () => ({ controller, sessionsService: ctx.sessions }),
        }, SessionDeleteMenuItem))
      } else if (!enabled && disposeEntry !== undefined) {
        disposeEntry()
        disposeEntry = undefined
        disposeStyles?.()
        disposeStyles = undefined
      }
    }
    sync()
    const unsubscribe = controller.subscribe(sync)
    return () => {
      unsubscribe()
      disposeEntry?.()
      disposeEntry = undefined
      disposeStyles?.()
      disposeStyles = undefined
    }
  }, 'dsh-ui-tweaks: session delete row')

  // MCP manager: a Settings section ("MCP 管理") that lists the configured MCP
  // servers with their status and tools, and restarts them. Registered only
  // while the mcpManagerEnabled toggle in the UI Tweaks section is on, so the
  // nav row appears / disappears live with the switch.
  installConditionalSection(ctx, controller, (value) => value?.mcpManagerEnabled === true, () => ctx.slots.register({
    name: 'settings.section',
    id: 'mcp',
    order: 60,
    label: () => t('mcpNav'),
    locale: NS,
    inject: () => ({ controller, t }),
  }, McpSection))

  // Web search manager: a Settings section ("搜索") with the engine picker and
  // per-engine API keys (credentials center). Mounted only while the
  // searchEnabled toggle in the UI Tweaks section is on.
  installConditionalSection(ctx, controller, (value) => value?.searchEnabled === true, () => ctx.slots.register({
    name: 'settings.section',
    id: 'search',
    order: 70,
    label: () => t('searchNav'),
    locale: NS,
    inject: () => ({ controller, t }),
  }, SearchSection))

  // /init slash command: registered only while the initCommandEnabled toggle
  // in the UI Tweaks section is on, so `/init` appears in the slash menu only
  // while the feature is enabled — same live register/dispose choreography as
  // the conditional Settings sections above.
  ctx.effect(() => {
    let dispose: (() => void) | undefined
    const sync = (): void => {
      const enabled = controller.getSnapshot().value?.initCommandEnabled === true
      if (enabled && dispose === undefined) {
        dispose = registerInitCommand(ctx)
      } else if (!enabled && dispose !== undefined) {
        dispose()
        dispose = undefined
      }
    }
    sync()
    const unsubscribe = controller.subscribe(sync)
    return () => {
      unsubscribe()
      dispose?.()
      dispose = undefined
    }
  }, 'dsh-ui-tweaks: /init command')

  // Precise cache hit: rewrites the stats line's cache-hit figure to two
  // decimals from the raw tokenUsage projection. The composer-dock entry
  // renders nothing itself — it is a live reader that patches the stock span
  // in place — and it is registered only while the preciseCacheHitEnabled
  // toggle is on, so off costs nothing and toggling restores the stock text.
  ctx.effect(() => {
    let disposeEntry: (() => void) | undefined
    const sync = (): void => {
      const enabled = controller.getSnapshot().value?.preciseCacheHitEnabled === true
      if (enabled && disposeEntry === undefined) {
        disposeEntry = ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'precise-cache-hit',
          order: 90,
          inject: () => ({}),
        }, PreciseCacheHitEntry))
      } else if (!enabled && disposeEntry !== undefined) {
        disposeEntry()
        disposeEntry = undefined
      }
    }
    sync()
    const unsubscribe = controller.subscribe(sync)
    return () => {
      unsubscribe()
      disposeEntry?.()
      disposeEntry = undefined
    }
  }, 'dsh-ui-tweaks: precise cache hit')

  // Task notifications: watch every session on the list feed and raise
  // tab-title / system-notification / chime alerts when one finishes its turn
  // or starts blocking on the user. Registered only while the master toggle
  // is on; sub-toggles are re-read live through readState, so flipping them
  // never reinstalls the watcher.
  ctx.effect(() => {
    let disposeNotifier: (() => void) | undefined
    const sync = (): void => {
      const enabled = controller.getSnapshot().value?.notificationsEnabled === true
      if (enabled && disposeNotifier === undefined) {
        disposeNotifier = installTaskNotifier({
          sessionsService: ctx.sessions,
          sessionStatus: ctx.uiSession.sessionStatus,
          openSession: (target) => { ctx.uiWorkspace.openSession(target) },
          text: {
            notifyTitleDone: t('notifyTitleDone'),
            notifyTitleAborted: t('notifyTitleAborted'),
            notifyTitleFailed: t('notifyTitleFailed'),
            notifyTitlePending: t('notifyTitlePending'),
            bodyComplete: t('bodyComplete'),
            bodyAborted: t('bodyAborted'),
            bodyFailed: t('bodyFailed'),
            bodyApproval: t('bodyApproval'),
            bodyPlan: t('bodyPlan'),
            bodyQuestion: t('bodyQuestion'),
          },
          readState: () => {
            const value = controller.getSnapshot().value
            return {
              options: {
                onlyWhenHidden: value?.notifyOnlyWhenHidden ?? true,
                onComplete: value?.notifyOnComplete ?? true,
                onInteraction: value?.notifyOnInteraction ?? true,
              },
              channels: {
                titleFlash: value?.notifyTitleFlash ?? true,
                systemNotification: value?.notifySystemNotification ?? true,
                sound: value?.notifySound ?? false,
              },
            }
          },
        })
      } else if (!enabled && disposeNotifier !== undefined) {
        disposeNotifier()
        disposeNotifier = undefined
      }
    }
    sync()
    const unsubscribe = controller.subscribe(sync)
    return () => {
      unsubscribe()
      disposeNotifier?.()
      disposeNotifier = undefined
    }
  }, 'dsh-ui-tweaks: task notifications')
}
