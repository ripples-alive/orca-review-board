import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { LiveSession, RawAgentState } from './protocol'

import { hashText } from './state'
import { canArchiveClosedTab, isActive, sessionKey, type Availability, type Coverage, type ParentEdge, type Source } from './graph'

export interface SessionCatalog {
  sessions: LiveSession[]
  edges: ParentEdge[]
  coverage: ReadonlyMap<string, ReadonlyMap<Source, Coverage>>
  released: ReadonlyMap<string, string>
  activeWorktreeId: string | null
  warnings: string[]
  canCheckClosure(session: LiveSession): boolean
}

export interface PriorSession {
  session: LiveSession
  edge?: ParentEdge
  humanReplyAt?: number | null
}

export interface OrcaCliAdapter {
  scan(previous?: readonly PriorSession[]): Promise<SessionCatalog>
  getSessionLocation(session: LiveSession): Promise<'located' | 'closed' | 'unknown'>
  focusSession(session: LiveSession, current: () => boolean): Promise<{ ok: boolean; message?: string }>
  focusBotChat(session: LiveSession, current: () => boolean): Promise<{ ok: boolean; message?: string }>
  readBotTabStates(sessions: readonly LiveSession[]): Promise<ReadonlyMap<string, 'open' | 'closed'>>
  selectBotSideChat(session: LiveSession, current: () => boolean): Promise<'focused' | 'closed' | 'unknown'>
  closeSessionTab(session: LiveSession, current: () => boolean): Promise<'closed' | 'other-workspace' | 'unknown'>
  selectNativeChat(session: LiveSession, current: () => boolean, workspaceConfirmed: boolean): Promise<boolean>
  sendReply(session: LiveSession, text: string): Promise<{ ok: boolean; message?: string }>
  readLatestReply(session: LiveSession): Promise<{ ok: boolean; text: string; error?: string }>
}

const ORCA_BUNDLE_ID = 'com.stablyai.orca'
const JUMP_BUTTON = /^\s*(\d+) button (?:搜索 bots、工作区和浏览器标签页|搜索工作树和浏览器标签页|Search bots, workspaces, and browser tabs|Search worktrees and browser tabs)\s*$/m
const JUMP_INPUT = /\bcombo box \(expanded, settable\) (?:跳转到|Jump to)(?:\.\.\.|…)/
const BOT_TAB_ROLES = [
  { home: true, suffix: ', 主聊天：bot 的主要对话。它的记忆、自动化以及他人的请求都会汇集到这里' },
  { home: false, suffix: ', 支线聊天：与此 bot 讨论另一个话题' },
  { home: true, suffix: ", Home: the bot's main chat. Its memory, automations and requests from others land here." },
  { home: false, suffix: ', Side chat: a separate topic with this bot.' },
  { home: true, suffix: ', Home：機器人的主要聊天。它的記憶、自動化和他人的請求都會送到這裡。' },
  { home: false, suffix: ', 旁支聊天：與此機器人討論的另一個獨立主題。' }
]
const CLIPPED_TITLE = /(?:…|\.\.\.)$/

function botTabIdentity(label: string) {
  const role = BOT_TAB_ROLES.find(({ suffix }) => label.endsWith(suffix))
  return role && { home: role.home, title: label.slice(0, -role.suffix.length) }
}

function isClippedPrefixOf(label: string, title: string): boolean {
  if (label === title || !CLIPPED_TITLE.test(label)) return false
  const prefix = label.replace(CLIPPED_TITLE, '').trimEnd()
  return title.length > prefix.length && title.startsWith(prefix)
}

export function canCheckLocationClosure(session: LiveSession): boolean {
  return canArchiveClosedTab(session) && !session.botName && session.botHome === undefined && session.repo !== 'Bots'
}

type TabStrip = {
  args: string[]
  windowId: number
  tree: string
  view: string
  tabs: { index: number; label: string; selected: boolean }[]
}

function parseTabStrip(result: unknown, args: string[], windowId: number): TabStrip | undefined {
  const snapshot = row(row(result).snapshot)
  const window = row(snapshot.window)
  const truncation = row(snapshot.truncation)
  const tree = str(snapshot.treeText)
  if (window.id !== windowId || window.isMinimized !== false || window.isOffscreen !== false ||
      truncation.truncated !== false || truncation.maxDepthReached !== false || snapshot.treeDiff ||
      JUMP_INPUT.test(tree) || /^\s*(?:\d+\s+(?:dialog|alert|sheet|menu|popover|对话框|菜单)(?:\s|$)|\.\.\. .*not shown)/im.test(tree)) {
    return undefined
  }
  // One complete native strip. Other groups or an overflow control make absence inconclusive.
  const lines = tree.split('\n')
  const create = lines.flatMap((line, index) => /^\s*\d+ pop up button (?:新标签页|New Tab)\s*$/i.test(line) ? [index] : [])
  if (create.length !== 1 ||
      /^\s*\d+ (?:pop up )?button (?:显示更多标签页|更多标签页|Show more tabs|More tabs)(?:\s|$)/im.test(tree)) return undefined
  const depth = (line: string) => line.search(/\S/)
  const marker = create[0]
  let parent = marker - 1
  while (parent >= 0 && (!/^\s*\d+ /.test(lines[parent]) || depth(lines[parent]) >= depth(lines[marker]))) parent -= 1
  if (parent < 0 || !/^\s*\d+ container\s*$/.test(lines[parent])) return undefined
  const tabs = [...lines.slice(parent + 1, marker).join('\n').matchAll(/^\s*(\d+) sortable (?:\((selected)\) )?(.+)$/gm)].map((match) => ({
    index: Number(match[1]), label: match[3].trim(),
    selected: match[2] === 'selected' || snapshot.focusedElementId === Number(match[1])
  }))
  const viewStart = lines.findIndex((line, index) => index > marker && /^\s*\d+ /.test(line) && depth(line) <= depth(lines[parent]))
  const viewEnd = viewStart < 0 ? -1 :
    lines.findIndex((line, index) => index > viewStart && /^\s*\d+ /.test(line) && depth(line) <= depth(lines[viewStart]))
  const view = viewStart < 0 ? '' : lines.slice(viewStart, viewEnd < 0 ? undefined : viewEnd)
    .map((line) => line.replace(/^\s*\d+ /, '')).join('\n')
  return { args, windowId, tree, tabs, view }
}

function matchBotSideTab(strip: TabStrip, session: LiveSession, chats: JsonRow[]) {
  const title = session.title
  if (session.botHome !== false || !title) return { kind: 'unknown' } as const
  const directory = chats.map((chat) => ({
    id: formatSessionRef(str(chat.id) || str(chat.chatId)),
    title: str(chat.title).trim(), home: chat.home, closed: chat.closed
  }))
  const sameTitle = directory.filter((chat) => chat.title === title)
  if (sameTitle.length !== 1 || sameTitle[0].id !== nativeId(session) ||
      sameTitle[0].home !== false || sameTitle[0].closed !== false ||
      directory.some((chat) => chat.id !== sameTitle[0].id &&
        (isClippedPrefixOf(title, chat.title) || isClippedPrefixOf(chat.title, title)))) return { kind: 'unknown' } as const

  let homes = 0
  const matching = []
  for (const tab of strip.tabs) {
    const identity = botTabIdentity(tab.label)
    if (!identity) return { kind: 'unknown' } as const
    if (identity.home) {
      homes += 1
      continue
    }
    if (identity.title === title) {
      matching.push(tab)
      continue
    }
    if (isClippedPrefixOf(identity.title, title) ||
        !directory.some((chat) => chat.closed === false && chat.home === false &&
          (chat.title === identity.title || isClippedPrefixOf(identity.title, chat.title)))) {
      return { kind: 'unknown' } as const
    }
  }
  if (homes !== 1) return { kind: 'unknown' } as const
  if (!matching.length) return { kind: 'closed' } as const
  if (matching.length !== 1) return { kind: 'unknown' } as const
  return { kind: 'open', tab: matching[0] } as const
}

function computerSnapshot(result: unknown): { tree: string; windowId?: number } {
  const snapshot = (result as { snapshot?: { treeText?: string; window?: { id?: number } } } | undefined)?.snapshot
  return { tree: snapshot?.treeText || '', windowId: snapshot?.window?.id }
}

function resolveOrcaExecutable(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const candidates: string[] = []
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'bin', process.platform === 'win32' ? 'orca.exe' : 'orca'))
  }
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  }
  candidates.push('/usr/local/bin/orca', '/opt/homebrew/bin/orca')

  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }
  return process.platform === 'linux' ? 'orca-ide' : 'orca'
}

/** Strip structured-session caller tokens so plugin worker CLI calls act as normal local host calls. */
function cleanCliEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  delete env.ORCA_STRUCTURED_SESSION
  delete env.ORCA_SHARED_TOOL_PROCESS_PROVIDER
  delete env.ORCA_AGENT_SESSION_TOOL_TOKEN
  return env
}

export type OrcaJsonRunner = (
  args: string[],
  timeoutMs?: number,
  cwd?: string
) => Promise<{ ok: boolean; result?: unknown; error?: string }>

function runOrcaJson(
  args: string[],
  timeoutMs = 15000,
  cwd?: string
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const exe = resolveOrcaExecutable()
  return new Promise((resolve) => {
    execFile(
      exe,
      args,
      { cwd: cwd ?? tmpdir(), timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: cleanCliEnv() },
      (err, stdout, stderr) => {
        if (stdout && stdout.trim()) {
          try {
            const parsed = JSON.parse(stdout) as { ok?: boolean; result?: unknown; error?: { message?: string } }
            if (parsed && typeof parsed === 'object') {
              if (parsed.ok === false) {
                resolve({ ok: false, error: parsed.error?.message || stderr.trim() || 'Orca 命令执行失败' })
                return
              }
              if (parsed.ok !== true || !Object.prototype.hasOwnProperty.call(parsed, 'result')) {
                resolve({ ok: false, error: 'Orca 返回了无法识别的数据，已保留上次状态' })
                return
              }
              resolve({ ok: true, result: parsed.result })
              return
            }
          } catch {
            // Fall through to error handling.
          }
        }
        if (err) {
          resolve({ ok: false, error: stderr.trim() || err.message || '无法连接 Orca 运行时' })
          return
        }
        resolve({ ok: false, error: 'Orca 未返回有效 JSON，已保留上次状态' })
      }
    )
  })
}

function normalizeState(raw: unknown): RawAgentState {
  if (raw === 'working' || raw === 'blocked' || raw === 'waiting' || raw === 'done') return raw
  return 'unknown'
}

export function bareSessionId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

export function formatSessionRef(sessionId: string): string {
  const bare = bareSessionId(sessionId)
  return `orca_session_id:${bare}`
}

/** Extracts `<orcaSessionId>` from a structured pane key (`structured-agent-session-<uuid>:<convId>`). */
export function extractSessionIdFromPaneKey(paneKey: string | null | undefined): string {
  const m = (paneKey || '').trim().match(/^structured-agent-session-([a-f0-9-]+)(?::|$)/i)
  return m ? m[1].toLowerCase() : ''
}

/**
 * Match only complete native tab titles. Accessibility sidebar rows concatenate status,
 * title and reply preview without an unambiguous boundary, so they cannot safely identify a chat.
 * The live catalog can also disambiguate a literal title that happens to resemble tab chrome.
 */
export function findChatElementsInTree(
  treeText: string,
  title: string,
  knownTitles: readonly string[] = []
): { index: number; via: 'tab' | 'sidebar' }[] {
  const cleanTitle = (title || '').trim()
  if (!cleanTitle || !treeText) return []
  const catalog = [...new Set([cleanTitle, ...knownTitles.map((item) => item.trim())])]
  const tabs: number[] = []
  const matches = (label: string, candidate: string): boolean => {
    const repeated = label.match(/(?:关闭选项卡|Close tab)\s+(.+)$/i)
    const repeatedTitle = repeated?.[1]?.trim()
    const beforeClose = repeated ? label.slice(0, repeated.index).trim() : ''
    const homeTitle = label.match(/^(.+?),\s*(?:主聊天|Home Chat)(?:[：:]|$)/i)?.[1]?.trim()
    return label === candidate || homeTitle === candidate ||
      (repeatedTitle === candidate && (beforeClose === candidate || beforeClose.endsWith(` ${candidate}`)))
  }
  for (const line of treeText.split(/\r?\n/)) {
    const tab = line.match(/^\s*(\d+)\s+sortable\s+(.+)$/)
    if (!tab) continue
    const label = tab[2].trim()
    if (!/(?:关闭选项卡|Close tab|主聊天|Home Chat)/i.test(label)) continue
    const titleMatches = catalog.filter((candidate) => matches(label, candidate))
    if (titleMatches.length === 1 && titleMatches[0] === cleanTitle) tabs.push(Number(tab[1]))
  }
  if (tabs.length !== 1) return []
  return [{ index: tabs[0], via: 'tab' }]
}

export function findChatElementInTree(
  treeText: string,
  title: string
): { index: number; via: 'tab' | 'sidebar' } | null {
  return findChatElementsInTree(treeText, title)[0] ?? null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

type RawInboxMessage = {
  id: string
  type: string
  from_handle: string
  to_handle: string
  sender_pane_key: string
  run_id: string
  delivered_at: string
  body: string
  subject: string
  payload: string
}

interface InterAgentPrompt {
  mailType: string
  fromHandleRaw: string
  body: string
  replyMessageId?: string
  replyHandle?: string
}

function parseInterAgentPrompt(prompt: string): InterAgentPrompt | null {
  const text = prompt.replace(/\r\n/g, '\n').trimStart()
  const envelope = text.match(/^─{2,}\s*From:\s*(.+?)\s*\(([a-zA-Z0-9_-]+)\)\s*─{2,}/)
  if (!envelope) return null
  const footer = text.match(/\[Reply: [^\n]*?orchestration\s+reply\s+--id\s+(msg_[a-z0-9_]+)[^\n]*\]\s*\n─{60}\s*$/i)
  const replyHandle = footer?.[0].match(/\s--from\s+(?:"([^"]+)"|'([^']+)'|([^\s\]]+))/)
  return {
    mailType: envelope[2].toLowerCase(),
    fromHandleRaw: envelope[1].trim(),
    body: text.slice(envelope[0].length).trim(),
    replyMessageId: footer?.[1],
    replyHandle: replyHandle?.[1] ?? replyHandle?.[2] ?? replyHandle?.[3]
  }
}

/** Compare only known host envelope framing; appended human instructions are not part of a mail body. */
function matchesInboxBody(parsed: InterAgentPrompt, message: RawInboxMessage): boolean {
  let tail = (parsed.body || '').trim().replace(/\n─{60}\s*$/, '').trim()
  if (tail.startsWith('Subject: ')) {
    const firstNewline = tail.indexOf('\n')
    if (firstNewline < 0 || tail.slice(9, firstNewline) !== (message.subject || '')) return false
    tail = tail.slice(firstNewline + 1).trim()
  }
  const replyFooter = tail.match(/(?:^|\n)\[Reply: [^\n]*?orchestration reply --id (msg_[a-z0-9_]+)(?: --from ([^\n]+?))? --body '\.\.\.'\]$/i)
  if (replyFooter) {
    if (replyFooter[1] !== message.id || (replyFooter[2] && replyFooter[2] !== message.to_handle)) return false
    tail = tail.slice(0, replyFooter.index).trim()
  }
  if (message.payload) {
    const suffix = `[Payload: ${message.payload}]`
    if (tail.endsWith(suffix)) tail = tail.slice(0, -suffix.length).trim()
  }
  const body = (message.body || '').trim().replace(/\r\n/g, '\n')
  return Boolean(body && tail.replace(/\r\n/g, '\n') === body)
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0
  const ms = Date.parse(iso.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?)$/, '$1T$2Z'))
  return Number.isFinite(ms) ? ms : 0
}

type JsonRow = Record<string, unknown>

function row(value: unknown): JsonRow {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRow : {}
}

function rows(value: unknown): JsonRow[] {
  return Array.isArray(value) ? value.map(row) : []
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function epoch(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : parseIsoMs(str(value))
}

function nativeId(session: LiveSession): string {
  return formatSessionRef(session.nativeSessionId ?? session.id)
}

function onHost(host?: string): string[] {
  return ['--environment', host || 'local']
}

function unique<T>(values: readonly T[]): T | undefined {
  const distinct = new Set(values)
  return distinct.size === 1 ? values[0] : undefined
}

function coverageOf(result: JsonRow, bounded = false): Coverage {
  const hasErrors = (value: unknown) => Object.keys(row(value)).length > 0 || (Array.isArray(value) && value.length > 0)
  if (hasErrors(result.partialHostErrors) || hasErrors(result.hostErrors)) return 'partial'
  return bounded || result.truncated === true || row(result.scope).source === 'bound' ? 'bounded' : 'complete'
}

function inboxMessages(result: JsonRow): RawInboxMessage[] {
  return rows(result.messages).map((m) => ({
    id: str(m.id), type: str(m.type), from_handle: str(m.from_handle), to_handle: str(m.to_handle),
    sender_pane_key: str(m.sender_pane_key), run_id: str(m.run_id), delivered_at: str(m.delivered_at),
    body: str(m.body), subject: str(m.subject), payload: typeof m.payload === 'string' ? m.payload :
      m.payload ? JSON.stringify(m.payload) : ''
  }))
}

export function verifyDispatchInput(
  input: string, taskSpec: string, sessionId: string, dispatchId: string, taskId: string
): { coordinator: string } | null {
  const normalized = input.replace(/\r\n/g, '\n').trim()
  const marker = '\n=== TASK ===\n'
  const offset = normalized.indexOf(marker)
  if (!/^You are working inside Orca, a multi-agent IDE\.(?: You are a dispatched worker\.)?\n/.test(normalized) || offset < 0) return null
  const header = normalized.slice(0, offset).split('\n')
  if (!header.includes(`Your task ID is: ${taskId}`) ||
      !header.includes(`Your Orca session ID is: ${formatSessionRef(sessionId)}`) ||
      !header.some((line) => line.split(/\s+/).includes(dispatchId)) ||
      normalized.slice(offset + marker.length).trim() !== taskSpec.replace(/\r\n/g, '\n').trim()) return null
  const coordinator = header.find((line) => line.startsWith("Your coordinator's Orca session ID is: "))
  return { coordinator: coordinator?.split(' is: ')[1]?.trim() ?? '' }
}

interface WorkerOwner {
  host: string
  id: string
  dispatch: string
  task: string
  run: string
  incarnation: string
  handle: string
  state: string
  released: boolean
  releaseAt: number
}

function workerOwners(workers: readonly JsonRow[]): WorkerOwner[] {
  return workers.flatMap((worker) => {
    const resource = row(worker.resource)
    const incarnation = str(resource.endpointIncarnation)
    const bareId = incarnation.match(/^structured:([a-f0-9-]+)$/i)?.[1]
    const dispatch = str(worker.dispatchId)
    const task = str(worker.taskId)
    const run = str(worker.runId)
    const handle = str(worker.agentTerminalHandle)
    const host = str(row(worker.server).id) || str(row(row(worker.projection).host).hostId) || 'local'
    if (!bareId || !dispatch || dispatch !== str(resource.ownerDispatchId) || !task || !run ||
        !handle || str(resource.terminalHandle) !== handle) return []
    return [{
      host, id: sessionKey(host, formatSessionRef(bareId)), incarnation, dispatch, task, run, handle,
      state: str(worker.dispatchStatus), releaseAt: epoch(resource.releaseCompletedAt),
      released: worker.terminalState === 'released' && resource.releaseState === 'released' &&
        epoch(resource.releaseCompletedAt) > 0 && row(resource.archive).status === 'captured'
    }]
  })
}

function dispatchScope(owner: WorkerOwner): string {
  return JSON.stringify([owner.incarnation, owner.dispatch])
}

export function createOrcaCliAdapter(run: OrcaJsonRunner = runOrcaJson): OrcaCliAdapter {
  let lastSessions: LiveSession[] = []
  let catalogComplete = false
  const inputProofs = new Map<string, { key: string; coordinator: string; verified: boolean; independent: boolean; revision?: string }>()
  const mailProofs = new Map<string, { key: string; parent: string; message: string }>()
  let probeOffset = 0
  const DIRECT_MAIL = new Set(['handoff', 'dispatch', 'directive', 'question'])

  async function activeWorkspace(session: LiveSession): Promise<'same' | 'other' | 'unknown'> {
    const reply = await run(['worktree', 'ps', '--limit', '10000', '--json', ...onHost()], 3500)
    const data = row(reply.result)
    const active = rows(data.worktrees).filter((workspace) => workspace.isActive === true)
    if (!reply.ok || coverageOf(data) !== 'complete' || active.length !== 1) return 'unknown'
    const workspace = active[0]
    return workspace.worktreeId === session.worktreeId &&
      (str(workspace.hostId) || 'local') === (session.hostId || 'local') &&
      (session.botName ? workspace.bot === session.botName && workspace.repo === 'Bots' : workspace.repo !== 'Bots')
      ? 'same' : 'other'
  }

  async function readTabStrip(session: LiveSession, purpose: 'scan' | 'focus' | 'close'): Promise<TabStrip | undefined> {
    if ((session.hostId || 'local') !== 'local' || await activeWorkspace(session) !== 'same') return undefined
    const common = ['--app', ORCA_BUNDLE_ID, '--session', `review-board-tabs-${purpose}`, '--no-screenshot', '--json', ...onHost()]
    const listed = await run(['computer', 'list-windows', '--app', ORCA_BUNDLE_ID, '--json', ...onHost()], 3500)
    const windows = rows(row(listed.result).windows)
    if (!listed.ok || windows.length !== 1) return undefined
    const window = windows[0]
    if (typeof window.id !== 'number' || !Number.isSafeInteger(window.id) || window.id <= 0 ||
        window.isMinimized !== false || window.isOffscreen !== false) return undefined
    const args = [...common, '--window-id', String(window.id)]
    const reply = await run(['computer', 'get-app-state', ...args], 3500)
    if (!reply.ok || await activeWorkspace(session) !== 'same') return undefined
    return parseTabStrip(reply.result, args, window.id)
  }

  async function readBotDirectory(session: LiveSession): Promise<JsonRow[]> {
    const reply = await run(['bot', 'chats', `--bot=${session.botName}`, '--all', '--json', ...onHost(session.hostId)], 5000)
    const data = row(reply.result)
    return reply.ok && coverageOf(data) === 'complete' ? rows(data.chats) : []
  }

  async function clickTab(strip: TabStrip, index: number, close: boolean): Promise<TabStrip | undefined> {
    const clicked = await run(['computer', 'click', ...strip.args, '--element-index', String(index),
      ...(close ? ['--mouse-button', 'middle'] : ['--modifiers', 'Shift']), '--full-tree'], 5000)
    const action = row(row(clicked.result).action)
    if (!clicked.ok || action.targetWindowId !== strip.windowId || action.path !== 'synthetic' ||
        action.delivery !== 'background') return undefined
    return parseTabStrip(clicked.result, strip.args, strip.windowId)
  }

  async function listTerminals(session: LiveSession) {
    const selector = /^(?:folder:|id:|identity:)/.test(session.worktreeId) ? session.worktreeId : `id:${session.worktreeId}`
    return run(['terminal', 'list', '--worktree', selector, '--json', ...onHost(session.hostId)])
  }

  function exactTerminal(session: LiveSession, result: Awaited<ReturnType<typeof listTerminals>>) {
    const data = row(result.result)
    if (!result.ok || coverageOf(data) !== 'complete') return undefined
    const matches = rows(data.terminals).filter((item) => item.connected === true && str(item.ptyId) &&
      item.worktreeId === session.worktreeId && str(item.tabId) && str(item.leafId) &&
      `${item.tabId}:${item.leafId}` === session.paneKey && str(item.handle))
    return matches.length === 1 ? matches[0] : undefined
  }

  async function readPlaces(session: LiveSession): Promise<JsonRow | undefined> {
    const res = await run(['agent', 'show', '--id', nativeId(session), '--json', ...onHost(session.hostId)], 3000)
    const data = row(res.result)
    return res.ok && formatSessionRef(str(data.orcaSessionId)) === nativeId(session) && Array.isArray(data.places)
      ? data : undefined
  }

  async function readIdlePlace(session: LiveSession): Promise<JsonRow | undefined> {
    const data = await readPlaces(session)
    const places = rows(data?.places)
    const [place] = places
    return data?.state !== 'working' && places.length === 1 && place.state === 'done' &&
      place.paneKey === session.paneKey && place.worktreeId === session.worktreeId &&
      (str(place.hostId) || 'local') === (session.hostId || 'local') ? place : undefined
  }

  function uniqueChatTitle(session: LiveSession, title: string): boolean {
    return Boolean(catalogComplete && title.trim() && !lastSessions.some((other) =>
      other.id !== session.id && other.kind === 'chat' &&
      [other.title, other.activityTitle].some((label) => label === title || label?.startsWith(`${title} `))))
  }

  async function readPaged(command: 'worker-list' | 'run-list', key: string): Promise<{ data: JsonRow[]; coverage: Coverage }> {
    const data: JsonRow[] = []
    const seen = new Set<string>()
    let cursor = ''
    let coverage: Coverage = 'complete'
    for (let page = 0; page < 20; page += 1) {
      const res = await run(['orchestration', command, '--limit', '100', '--full', '--json', ...(cursor ? ['--cursor', cursor] : [])])
      const result = row(res.result)
      if (!res.ok || !Array.isArray(result[key])) return { data, coverage: page ? 'partial' : 'unavailable' }
      data.push(...rows(result[key]))
      const boundary = command === 'worker-list' ? row(result.page) : result
      const next = str(boundary.nextCursor)
      const bounded = !next && (boundary.hasMore === true || (!('nextCursor' in boundary) && rows(result[key]).length >= 100))
      const pageCoverage = coverageOf(result, bounded)
      if (pageCoverage === 'partial' || coverage === 'complete') coverage = pageCoverage
      if (!next) return { data, coverage }
      if (seen.has(next)) return { data, coverage: 'partial' }
      seen.add(next)
      cursor = next
    }
    return { data, coverage: 'partial' }
  }

  async function history(session: LiveSession): Promise<JsonRow[]> {
    const result = await run(['agent', 'read', '--id', nativeId(session), '--limit', '100', '--json', ...onHost(session.hostId)], 5000)
    const data = row(result.result)
    return result.ok && formatSessionRef(str(data.orcaSessionId)) === nativeId(session) ? rows(data.entries) : []
  }

  function inputMatchesPreview(input: string, preview: string, hostPreview = false): boolean {
    const actual = input.replace(/\s+/g, ' ').trim()
    const observed = preview.replace(/\s+/g, ' ').trim()
    if (!observed || !actual) return false
    if (actual === observed) return true
    const truncated = /(?:…|\.\.\.)$/.test(observed) || [...preview].length === 200
    const prefix = observed.replace(/(?:…|\.\.\.)$/, '').trimEnd()
    return Boolean(prefix && (hostPreview || truncated) && actual.startsWith(prefix))
  }

  async function focusThroughJumpPalette(session: LiveSession, current: () => boolean): Promise<boolean> {
    const title = session.title.trim()
    if (!uniqueChatTitle(session, title) || !session.repo) return false

    const common = ['--app', ORCA_BUNDLE_ID, '--session', `review-board-${session.id}`, '--no-screenshot', '--json']
    const before = await run(['computer', 'get-app-state', ...common, '--max-elements', '180'], 3500)
    const { tree, windowId } = computerSnapshot(before.result)
    const button = tree.match(JUMP_BUTTON)
    if (!current() || !before.ok || !button || !windowId || JUMP_INPUT.test(tree)) return false

    const window = [...common, '--window-id', String(windowId)]
    const pickerArgs = ['computer', 'get-app-state', ...window, `--query=${button[0].includes('搜索') ? '跳转到' : 'Jump to'}`]
    const opened = await run(['computer', 'click', ...window, '--element-index', button[1]], 3500)
    if (!opened.ok) return false

    let selected = false
    try {
      const picker = await run(pickerArgs, 3500)
      const pickerTree = computerSnapshot(picker.result).tree
      if (!picker.ok) return false
      const input = pickerTree.split(/\r?\n/).find((line) => JUMP_INPUT.test(line) && !line.includes(', Value: '))
      const index = input?.trimStart().match(/^\d+/)?.[0]
      if (!current() || !index) return false
      const typed = await run(['computer', 'set-value', ...window, '--element-index', index, `--value=${title}`], 3500)
      if (!typed.ok) return false
      const results = await run(['computer', 'get-app-state', ...window, `--query=${title}`], 3500)
      const resultTree = computerSnapshot(results.result).tree
      if (!results.ok || !resultTree.split(/\r?\n/).some((line) =>
        JUMP_INPUT.test(line) && line.trimEnd().endsWith(`, Value: ${title}`)
      )) return false
      const matches = resultTree.split(/\r?\n/).flatMap((line) => {
        const hit = line.match(/^\s*(\d+) text(?: \(selected\))? (.+)$/)
        if (!hit) return []
        const [, index, label] = hit
        return label.startsWith(`${title} `) && label.endsWith(` ${session.repo} ${session.workspace}`) &&
          / (?:主机：|Host: )/.test(label.slice(title.length)) ? [index] : []
      })
      if (!current() || matches.length !== 1) return false
      const clicked = await run(['computer', 'click', ...window, '--element-index', matches[0], '--full-tree'], 3500)
      if (!clicked.ok) return false
      const knownTitles = lastSessions.map((row) => row.title)
      let after = computerSnapshot(clicked.result).tree
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (!JUMP_INPUT.test(after) && findChatElementsInTree(after, title, knownTitles).length === 1) {
          selected = true
          return true
        }
        if (attempt < 2) {
          const applied = await run(['computer', 'get-app-state', ...window, `--query=${title}`], 2500)
          if (!applied.ok) break
          after = computerSnapshot(applied.result).tree
        }
      }
      return false
    } finally {
      if (!selected) {
        const latest = await run(pickerArgs, 2500)
        const openPicker = computerSnapshot(latest.result).tree.split(/\r?\n/).some((line) =>
          JUMP_INPUT.test(line) && (!line.includes(', Value: ') || line.trimEnd().endsWith(`, Value: ${title}`))
        )
        if (latest.ok && openPicker) {
          await run(['computer', 'press-key', ...window, '--key', 'Escape'], 2500)
        }
      }
    }
  }

  return {
    async scan(previous = []): Promise<SessionCatalog> {
      const orchestration = Promise.all([
        run(['orchestration', 'inbox', '--limit', '1000', '--full', '--json']),
        readPaged('worker-list', 'workers'),
        readPaged('run-list', 'runs')
      ]).then((result) => ({ result }), (error: unknown) => ({ error }))
      const [agents, ps] = await Promise.all([
        run(['agent', 'list', '--json']),
        run(['worktree', 'ps', '--limit', '10000', '--json'])
      ])
      const agentResult = row(agents.result)
      const psResult = row(ps.result)
      if (!agents.ok || !Array.isArray(agentResult.agents)) {
        catalogComplete = false
        throw new Error('读取 Orca 会话列表失败，已保留上次状态')
      }
      const worktrees = rows(psResult.worktrees)
      const workspaceRows = new Map<string, JsonRow>()
      const agentsById = new Map<string, { worker: JsonRow; worktree: JsonRow }[]>()
      const paneIds = new Map<string, string[]>()
      function registerPane(host: string, pane: string, id: string) {
        if (!pane) return
        const key = sessionKey(host, pane)
        const ids = paneIds.get(key) ?? []
        ids.push(id)
        paneIds.set(key, ids)
      }
      for (const worktree of worktrees) {
        const host = str(worktree.hostId) || 'local'
        workspaceRows.set(sessionKey(host, str(worktree.worktreeId)), worktree)
        for (const worker of rows(worktree.agents)) {
          const sourceId = str(worker.orcaSessionId)
          if (!sourceId) continue
          const id = sessionKey(host, formatSessionRef(sourceId))
          const locations = agentsById.get(id) ?? []
          locations.push({ worker, worktree })
          agentsById.set(id, locations)
          registerPane(host, str(worker.paneKey), id)
        }
      }
      const sessions = new Map<string, LiveSession>()
      const anonymousChildren = new Map<string, number>()
      const botCandidates = new Map<string, string>()
      const botDirectories = new Map<string, Promise<JsonRow[]>>()
      function botDirectory(host: string, bot: string): Promise<JsonRow[]> {
        const key = sessionKey(host, bot.toLowerCase())
        const cached = botDirectories.get(key)
        if (cached) return cached
        const query = run(['bot', 'chats', `--bot=${bot}`, '--all', '--json', ...onHost(host)], 5000)
          .then((result) => result.ok ? rows(row(result.result).chats) : [])
        botDirectories.set(key, query)
        return query
      }
      for (const agent of rows(agentResult.agents)) {
        if (!str(agent.orcaSessionId)) continue
        const nativeSessionId = formatSessionRef(str(agent.orcaSessionId))
        const hostId = str(agent.hostId) || 'local'
        const id = sessionKey(hostId, nativeSessionId)
        const paneKey = str(agent.paneKey)
        registerPane(hostId, paneKey, id)
        const existing = sessions.get(id)
        if (existing && paneKey) existing.places?.push(paneKey)
        if (existing && (existing.updatedAt > epoch(agent.updatedAt) ||
          (existing.updatedAt === epoch(agent.updatedAt) && existing.paneKey <= paneKey))) continue
        const locations = agentsById.get(id) ?? []
        const match = locations.find((record) => record.worker.paneKey === paneKey) ??
          (locations.length === 1 ? locations[0] : undefined)
        const psAgent = match?.worker ?? {}
        const worktreeId = str(agent.worktreeId) || str(match?.worktree.worktreeId)
        const repo = str(agent.repo) || str(match?.worktree.repo)
        const workspace = str(agent.workspace) || str(match?.worktree.displayName) || '未分组工作区'
        const botName = str(match?.worktree.bot) || (repo === 'Bots' ? workspace : '')
        if (botName && agent.kind !== 'terminal') botCandidates.set(id, botName)
        const kids = rows(psAgent.children).filter((kid) => !['completed', 'exited', 'stopped'].includes(str(kid.membership)) &&
          /^(working|running|queued|starting|blocked|waiting|pending|active)$/.test(str(kid.state)))
        const named = new Set<string>()
        let anonymous = false
        for (const child of kids) {
          const childId = str(child.orcaSessionId)
          const childPane = str(child.paneKey)
          if ((childId && agentsById.has(sessionKey(hostId, formatSessionRef(childId)))) ||
              (childPane && paneIds.has(sessionKey(hostId, childPane)))) continue
          const identity = str(child.id) || childPane || childId
          if (identity) named.add(identity)
          else anonymous = true
        }
        anonymousChildren.set(id, named.size + Number(anonymous))
        sessions.set(id, {
          id, nativeSessionId, hostId, paneKey, worktreeId, repo, workspace,
          places: [...new Set([...(existing?.places ?? []), ...(paneKey ? [paneKey] : [])])],
          kind: agent.kind === 'terminal' ? 'terminal' : 'chat',
          agent: str(agent.agent) || 'agent',
          title: str(agent.title).trim() || workspace, activityTitle: str(row(psAgent.activity).title),
          lastAssistantMessage: str(agent.lastAssistantMessage).trim(),
          rawState: normalizeState(agent.state), updatedAt: epoch(agent.updatedAt),
          stateStartedAt: epoch(psAgent.stateStartedAt), prompt: str(psAgent.prompt),
          scope: JSON.stringify([id, worktreeId, epoch(match?.worktree.createdAt)]),
          availability: !paneKey ? 'unknown' : agent.sleeping === true || agent.state === 'sleeping' ? 'background' : 'open'
        })
      }
      const candidates = [...botCandidates]
      for (let i = 0; i < candidates.length; i += 4) {
        await Promise.all(candidates.slice(i, i + 4).map(async ([id, bot]) => {
          const session = sessions.get(id)
          if (!session) return
          session.botName = bot
          const chats = await botDirectory(session.hostId || 'local', bot)
          const chat = chats.find((chat) => chat.closed !== true &&
            formatSessionRef(str(chat.id) || str(chat.chatId)) === nativeId(session))
          if (!chat) return
          session.botHome = typeof chat.home === 'boolean' ? chat.home : undefined
          const title = str(chat.title).trim()
          session.title = title && !/^\(untitled\)$/i.test(title) && !(chat.home === true && title === 'Home') ? title : bot
        }))
      }
      const orchestrationResult = await orchestration
      if ('error' in orchestrationResult) throw orchestrationResult.error
      const [initialInbox, workerPages, runPages] = orchestrationResult.result
      let inbox = initialInbox
      const inboxLimit = inbox.ok ? 1000 : 100
      if (!inbox.ok) inbox = await run(['orchestration', 'inbox', '--limit', '100', '--full', '--json'])
      const inboxResult = row(inbox.result)
      const statuses = new Map<Source, Coverage>([
        ['agents', coverageOf(agentResult)],
        ['worktrees', ps.ok && Array.isArray(psResult.worktrees) ? coverageOf(psResult) : 'unavailable'],
        ['workers', workerPages.coverage],
        ['runs', runPages.coverage],
        ['inbox', inbox.ok && Array.isArray(inboxResult.messages)
          ? coverageOf(inboxResult, inboxLimit < 1000 || rows(inboxResult.messages).length >= inboxLimit)
          : 'unavailable']
      ])
      const warnings = [...statuses].flatMap(([source, status]) =>
        status === 'complete' ? [] : [`${{ agents: '会话', worktrees: '工作区', workers: '编排工作者', runs: '编排运行', inbox: '编排消息' }[source]}覆盖不全`])
      const coverage = new Map<string, Map<Source, Coverage>>()
      for (const [source, facts] of [['agents', agentResult], ['worktrees', psResult]] as const) {
        const scope = row(facts.hostScope)
        const ids = Array.isArray(scope.hostIds) ? scope.hostIds.map(str).filter(Boolean) : ['local']
        const omitted = Array.isArray(scope.omittedHostIds) ? scope.omittedHostIds.map(str).filter(Boolean) : []
        for (const [host, status] of [
          ...ids.map((id) => [id, statuses.get(source) ?? 'unavailable'] as const),
          ...omitted.map((id) => [id, 'unavailable'] as const)
        ]) {
          const known = coverage.get(host) ?? new Map<Source, Coverage>()
          known.set(source, status)
          coverage.set(host, known)
        }
      }
      const notObserved = [...coverage].filter(([, sources]) =>
        sources.get('agents') === 'unavailable' || sources.get('worktrees') === 'unavailable').length
      if (notObserved) warnings.push(`${notObserved} 个主机的会话或工作区未被本次同步覆盖`)
      const local = coverage.get('local') ?? new Map<Source, Coverage>()
      for (const [source, status] of statuses) if (source !== 'agents' && source !== 'worktrees') local.set(source, status)
      coverage.set('local', local)
      const ownersById = new Map<string, WorkerOwner[]>()
      const owners = workerOwners(workerPages.data)
      for (const owner of owners) {
        const list = ownersById.get(owner.id) ?? []
        if (!list.some((item) => item.dispatch === owner.dispatch)) list.push(owner)
        ownersById.set(owner.id, list)
      }
      const currentOwners = new Map<string, WorkerOwner>()
      const released = new Map<string, string>()
      for (const [id, list] of ownersById) {
        const active = list.filter((owner) => !owner.released)
        if (active.length > 1) continue
        const session = sessions.get(id)
        const previewTask = session?.prompt?.match(/^(?:You are working inside Orca, a multi-agent IDE\..*?)Your task ID is:\s*(task_[a-z0-9_-]+)/is)?.[1]
        const matching = previewTask ? list.filter((owner) => owner.task === previewTask) : []
        const byRelease = [...list].sort((a, b) => b.releaseAt - a.releaseAt)
        const owner = active[0] ?? (matching.length === 1 ? matching[0] :
          byRelease.length === 1 || byRelease[0].releaseAt > byRelease[1].releaseAt ? byRelease[0] : undefined)
        if (!owner) continue
        currentOwners.set(id, owner)
        if (owner.released && workerPages.coverage === 'complete') released.set(id, dispatchScope(owner))
      }

      const edges: ParentEdge[] = []
      function addEdge(child: LiveSession, parent: string, evidence: ParentEdge['evidence'], sourceId: string) {
        if (!child.scope) return
        child.delegated = true
        edges.push({ child: child.id, parent, evidence, scope: child.scope, sourceId })
      }

      const byHandle = new Map<string, string[]>()
      function indexHandle(host: string, handle: string, id: string) {
        if (!handle) return
        const key = sessionKey(host, handle.toLowerCase())
        const ids = byHandle.get(key) ?? []
        ids.push(id)
        byHandle.set(key, ids)
      }
      for (const owner of currentOwners.values()) {
        indexHandle(owner.host, owner.handle, owner.id)
        indexHandle(owner.host, `dispatch:${owner.dispatch}`, owner.id)
      }
      function fromHandle(host: string, handle: string): string | undefined {
        if (/^(?:chat:)?orca_session_id:[a-f0-9-]+$/i.test(handle)) {
          return sessionKey(host, formatSessionRef(handle))
        }
        return unique(byHandle.get(sessionKey(host, handle.toLowerCase())) ?? [])
      }
      function fromPane(host: string, pane: string): string | undefined {
        const byPane = paneIds.get(sessionKey(host, pane))
        if (byPane) return unique(byPane)
        const bare = extractSessionIdFromPaneKey(pane)
        return bare ? sessionKey(host, formatSessionRef(bare)) : undefined
      }

      for (const session of sessions.values()) {
        const host = session.hostId || 'local'
        const owner = currentOwners.get(session.id)
        const locations = agentsById.get(session.id) ?? []
        session.activeChildCount = anonymousChildren.get(session.id) ?? 0
        if (ownersById.has(session.id) || /^You are working inside Orca, a multi-agent IDE\./.test(session.prompt || '')) {
          session.delegated = true
        }
        if (owner) {
          session.dispatchId = owner.dispatch
          session.scope = dispatchScope(owner)
          session.queued = /^(queued|pending|starting)$/.test(owner.state)
          if (session.rawState === 'unknown' && owner.state === 'completed') session.rawState = 'done'
          // A currently live pane wins over any historical contradictory release row.
          if (released.has(session.id) && !session.paneKey) session.availability = 'released'
        }
        for (const { worker } of locations) {
          const parentPane = str(worker.parentPaneKey)
          if (!parentPane) continue
          session.delegated = true
          const parent = fromPane(host, parentPane)
          if (parent) addEdge(session, parent, 'parent-pane', parentPane)
        }
        if (owner && !owner.released && host === 'local') {
          const coordinator = unique(runPages.data.filter((run) => run.id === owner.run)
            .map((run) => fromHandle(host, str(run.coordinator_handle))).filter((id): id is string => Boolean(id)))
          if (coordinator) addEdge(session, coordinator, 'run-coordinator', owner.run)
        }
      }

      const prior = new Map(previous.map((record) => [record.session.id, record]))
      const mail = inboxMessages(inboxResult)
      const delegatedMailById = new Map(mail.filter((message) => DIRECT_MAIL.has(message.type)).map((message) => [message.id, message]))
      const possibleMail = [...delegatedMailById.values()]
      const tasksByRun = new Map<string, Promise<JsonRow[]>>()
      async function tasks(owner: WorkerOwner) {
        const key = sessionKey(owner.host, owner.run)
        const pending = tasksByRun.get(key)
        if (pending) return pending
        const fetch = run(['orchestration', 'task-list', '--run', owner.run, '--full', '--json', ...onHost(owner.host)], 5000)
          .then((reply) => reply.ok ? rows(row(reply.result).tasks) : [])
        tasksByRun.set(key, fetch)
        return fetch
      }

      async function probeDispatch(session: LiveSession, owner: WorkerOwner, key: string) {
        const [result, entries, taskList] = await Promise.all([
          run(['orchestration', 'worker-show', '--dispatch', owner.dispatch, '--full', '--json', ...onHost(owner.host)], 5000),
          history(session),
          tasks(owner)
        ])
        if (!result.ok) return
        const detail = row(result.result)
        const dispatch = row(detail.dispatch)
        const resource = row(detail.terminalResource)
        const pane = str(dispatch.assigneePaneKey)
        if (dispatch.id !== owner.dispatch || dispatch.taskId !== owner.task || dispatch.runId !== owner.run ||
            dispatch.assigneeHandle !== owner.handle || dispatch.processIncarnation !== owner.incarnation ||
            resource.ownerDispatchId !== owner.dispatch || resource.endpointIncarnation !== owner.incarnation ||
            fromPane(owner.host, pane) !== session.id || !epoch(dispatch.dispatchedAt) ||
            (session.updatedAt > 0 && session.updatedAt < epoch(dispatch.dispatchedAt))) return
        const creator = fromHandle(owner.host, `dispatch:${str(dispatch.creatorDispatchId)}`)
        const spec = unique(taskList.filter((task) => task.id === owner.task && typeof task.spec === 'string' &&
          (!task.run_id || task.run_id === owner.run) && (!task.dispatch_id || task.dispatch_id === owner.dispatch))
          .map((task) => str(task.spec)))
        const userEntries = entries.filter((item) => item.kind === 'message' && item.role === 'user')
        const latest = userEntries.at(-1)
        const text = str(latest?.text)
        const briefs = spec ? userEntries.flatMap((entry) => {
          const brief = verifyDispatchInput(str(entry.text), spec, nativeId(session), owner.dispatch, owner.task)
          return brief ? [{ entry, brief }] : []
        }) : []
        const header = `You are working inside Orca, a multi-agent IDE. Your task ID is: ${owner.task} === TASK ===`
        const summary = `${header} ${spec ?? ''}`
        const preview = session.prompt || ''
        const brief = briefs.length === 1 ? briefs[0] : undefined
        const nativeSummary = preview.replace(/\s+/g, ' ').trim().startsWith(header)
        const verified = Boolean(brief && brief.entry === latest &&
          (inputMatchesPreview(text, preview, preview.includes(`Your task ID is: ${owner.task}`)) ||
            inputMatchesPreview(summary, preview, nativeSummary)))
        const finishedAt = epoch(dispatch.completedAt) || owner.releaseAt
        const timestamp = epoch(latest?.createdAt) || epoch(latest?.timestamp)
        const answeredBrief = brief && latest && brief.entry !== latest &&
          entries.slice(entries.indexOf(brief.entry) + 1, entries.indexOf(latest))
            .some((entry) => entry.kind === 'message' && entry.role === 'assistant' && str(entry.text).trim())
        const startedAt = timestamp || (answeredBrief ? session.stateStartedAt ?? 0 : 0)
        const independentlyStarted = !verified && finishedAt > 0 && startedAt > finishedAt &&
          inputMatchesPreview(text, preview) && !parseInterAgentPrompt(text) &&
          !text.includes('=== TASK ===') && latest?.source !== 'agent'
        const coordinator = creator || (brief ? fromHandle(owner.host, brief.brief.coordinator) : undefined)
        if (coordinator || verified || independentlyStarted) {
          inputProofs.set(session.id, {
            key,
            coordinator: coordinator ?? '',
            verified, independent: independentlyStarted,
            revision: startedAt ? hashText(JSON.stringify([startedAt, text])) : undefined
          })
        }
      }

      const pending: (() => Promise<void>)[] = []
      async function resolveMailHandle(host: string, handle: string): Promise<string | undefined> {
        const runMatch = handle.match(/^run:(run_[a-z0-9_-]+)$/i)
        if (runMatch && host === 'local') {
          const coordinator = unique(runPages.data.filter((item) => item.id === runMatch[1])
            .map((item) => str(item.coordinator_handle)).filter(Boolean))
          if (!coordinator || /^run:/i.test(coordinator)) return undefined
          return resolveMailHandle(host, coordinator)
        }
        if (!/^bot:/i.test(handle)) return fromHandle(host, handle)
        const bot = handle.slice(4)
        const chats = await botDirectory(host, bot)
        const home = unique(chats.filter((chat) => chat.home === true && chat.closed === false)
          .map((chat) => str(chat.id) || str(chat.chatId)).filter(Boolean))
        return home ? sessionKey(host, formatSessionRef(home)) : undefined
      }

      function questionFromWorker(sender: string | undefined): boolean {
        if (!sender) return false
        const previous = prior.get(sender)?.edge
        return ownersById.has(sender) || edges.some((edge) => edge.child === sender) ||
          Boolean(previous && previous.scope === sessions.get(sender)?.scope)
      }

      function envelopeHandle(envelope: InterAgentPrompt): string {
        return envelope.fromHandleRaw.match(/\(([^()]*)\)\s*$/)?.[1]?.trim() || envelope.fromHandleRaw
      }

      const unresolvedMail = new Map<string, string>()
      const alreadyAssigned = new Set(edges.map((edge) => edge.child))
      const independentTurns = new Map<string, string>()
      for (const session of sessions.values()) {
        const owner = currentOwners.get(session.id)
        if (!owner || owner.released || owner.host !== 'local' || alreadyAssigned.has(session.id)) continue
        const handle = unique(runPages.data.filter((item) => item.id === owner.run)
          .map((item) => str(item.coordinator_handle)).filter(Boolean))
        if (handle && /^bot:/i.test(handle)) {
          pending.push(async () => {
            const coordinator = await resolveMailHandle(owner.host, handle)
            if (coordinator) addEdge(session, coordinator, 'run-coordinator', owner.run)
          })
        }
      }
      for (const s of sessions.values()) {
        const owner = currentOwners.get(s.id)
        const host = s.hostId || 'local'
        const prompt = s.prompt || ''
        const envelope = parseInterAgentPrompt(prompt)
        const key = JSON.stringify([s.scope, s.paneKey, s.stateStartedAt, hashText(prompt)])
        if (owner && (!owner.released || s.availability === 'open') && inputProofs.get(s.id)?.key !== key) {
          pending.push(() => probeDispatch(s, owner, key))
        }
        const old = prior.get(s.id)
        if (!owner && !envelope && old?.edge?.evidence === 'addressed-mail' &&
            old.session.rawState === 'done' && s.rawState === 'working' &&
            s.stateStartedAt && s.stateStartedAt > old.session.updatedAt && prompt) {
          pending.push(async () => {
            const entries = (await history(s)).filter((item) => item.kind === 'message' && item.role === 'user')
            const body = str(entries.at(-1)?.text)
            const knownDelivery = entries.slice(0, -1).some((entry) =>
              parseInterAgentPrompt(str(entry.text))?.replyMessageId === old.edge?.sourceId)
            if (knownDelivery && inputMatchesPreview(body, prompt) && !parseInterAgentPrompt(body) &&
                !body.includes('=== TASK ===') && entries.at(-1)?.source !== 'agent') {
              independentTurns.set(s.id, hashText(JSON.stringify([s.stateStartedAt, body])))
            }
          })
        }
        if (!envelope || !DIRECT_MAIL.has(envelope.mailType) || alreadyAssigned.has(s.id) ||
            (old?.humanReplyAt && !old.edge)) continue
        const hasNativeSender = /(?:^|[ (])(?:orca_session_id:|bot:|run:|dispatch:|structworker_)[^ )]+/i
          .test(envelope.fromHandleRaw)
        const question = envelope.mailType === 'question'
        if (question && questionFromWorker(fromHandle(host, envelopeHandle(envelope)))) {
          mailProofs.delete(s.id)
          continue
        }
        if (hasNativeSender) unresolvedMail.set(s.id, envelope.mailType)
        if (mailProofs.get(s.id)?.key === key) continue
        pending.push(async () => {
          const transcript = await history(s)
          const user = transcript.filter((item) => item.kind === 'message' && item.role === 'user')
          const previousUser = user.at(-2)
          const latestUser = user.at(-1)
          const previousText = str(previousUser?.text)
          if (previousUser && latestUser && previousText && !parseInterAgentPrompt(previousText) &&
              !previousText.startsWith('You are working inside Orca, a multi-agent IDE.') &&
              !transcript.slice(transcript.indexOf(previousUser) + 1, transcript.indexOf(latestUser))
                .some((item) => item.kind === 'message' && item.role === 'assistant' && str(item.text).trim())) {
            unresolvedMail.delete(s.id)
            return
          }
          const input = str(latestUser?.text)
          if (!inputMatchesPreview(input, prompt, hasNativeSender)) {
            if (s.botName && input && !parseInterAgentPrompt(input) && latestUser?.source !== 'agent') {
              unresolvedMail.delete(s.id)
            }
            return
          }
          const full = parseInterAgentPrompt(input)
          if (!full) return
          if (question && questionFromWorker(await resolveMailHandle(host, envelopeHandle(full)))) {
            unresolvedMail.delete(s.id)
            return
          }
          if (!full.replyMessageId && full.body.includes('[Reply:') && full.body.includes('─'.repeat(60))) {
            unresolvedMail.delete(s.id)
            return
          }
          const message = full.replyMessageId ? delegatedMailById.get(full.replyMessageId) : undefined
          const identifiesSender = (m: RawInboxMessage) => {
            const sender = m.from_handle.toLowerCase()
            return Boolean(sender && (full.fromHandleRaw.toLowerCase() === sender ||
              envelopeHandle(full).toLowerCase() === sender))
          }
          let candidates = message ? [message] : full.replyMessageId ? [] :
            possibleMail.filter((m) => m.type === full.mailType && identifiesSender(m))
          if (!candidates.length && (full.replyMessageId || statuses.get('inbox') !== 'complete')) {
            const runHandle = full.replyHandle?.match(/^run:(run_[a-z0-9_]+)$/i)?.[1] ||
              full.fromHandleRaw.match(/\brun:(run_[a-z0-9_]+)/i)?.[1] || owner?.run
            const targets = [...(runHandle ? [['--run', runHandle]] : []), ['--terminal', owner?.handle || nativeId(s)]]
            for (const target of targets) {
              const recovered = await run(['orchestration', 'inbox', ...target, '--full', '--limit', '100', '--json', ...onHost(host)], 5000)
              if (recovered.ok) candidates = inboxMessages(row(recovered.result)).filter((m) =>
                m.type === full.mailType && (full.replyMessageId ? m.id === full.replyMessageId : identifiesSender(m)))
              if (candidates.length) break
            }
          }
          const verified = new Map<string, string>()
          for (const m of candidates) {
            const delivered = epoch(m.delivered_at)
            const latest = user.at(-1)
            const started = epoch(latest?.createdAt) || epoch(latest?.timestamp) || s.stateStartedAt || 0
            if (!delivered || !started || Math.abs(started - delivered) > 5000 ||
                m.type !== full.mailType || !identifiesSender(m) || !matchesInboxBody(full, m) ||
                user.filter((entry) => str(entry.text).trim() === input.trim()).length !== 1) continue
            if (owner && m.run_id !== owner.run) continue
            const [recipient, sender] = await Promise.all([
              resolveMailHandle(host, m.to_handle), resolveMailHandle(host, m.from_handle)
            ])
            const senderPane = fromPane(host, m.sender_pane_key)
            if (recipient !== s.id || !sender || sender === recipient || (senderPane && senderPane !== sender)) continue
            // An upstream question must neither create a reverse edge nor hide the recipient.
            if (m.type === 'question') {
              if (questionFromWorker(sender)) {
                unresolvedMail.delete(s.id)
                continue
              }
              if (senderPane !== sender) continue
            }
            verified.set(m.id, sender)
          }
          if (verified.size !== 1 || !s.scope) return
          for (const [id, parent] of verified) mailProofs.set(s.id, { key, parent, message: id })
        })
      }

      if (pending.length) {
        const count = Math.min(pending.length, 24)
        const selected = Array.from({ length: count }, (_, index) => pending[(probeOffset + index) % pending.length])
        probeOffset = (probeOffset + count) % pending.length
        let next = 0
        await Promise.all(Array.from({ length: Math.min(6, selected.length) }, async () => {
          while (next < selected.length) {
            const probe = selected[next]
            next += 1
            await probe()
          }
        }))
      }

      for (const s of sessions.values()) {
        const scope = s.scope
        const key = JSON.stringify([scope, s.paneKey, s.stateStartedAt, hashText(s.prompt || '')])
        const proof = inputProofs.get(s.id)
        if (proof && proof.key === key) {
          s.verifiedDelegatedInput = proof.verified
          s.inputRevision = proof.revision
          if (proof.independent) {
            s.verifiedIndependentInput = true
            s.delegated = false
            s.scope = `human:${proof.revision}`
          } else if (proof.coordinator) {
            addEdge(s, proof.coordinator, 'assigned-delegator', s.dispatchId || '')
          }
        }
        const mailProof = mailProofs.get(s.id)
        const independent = independentTurns.get(s.id)
        if (independent) {
          s.scope = `human:${independent}`
          s.verifiedIndependentInput = true
          s.inputRevision = independent
        }
        if (mailProof?.key === key && scope && !alreadyAssigned.has(s.id)) {
          if (!s.dispatchId) s.scope = JSON.stringify([scope, mailProof.message])
          s.verifiedDelegatedInput = true
          s.inputRevision = mailProof.message
          addEdge(s, mailProof.parent, 'addressed-mail', mailProof.message)
          unresolvedMail.delete(s.id)
        }
      }
      // A question with missing evidence cannot invalidate a known active coordinator.
      const activeCoordinators = new Set(edges.flatMap((edge) => {
        const child = sessions.get(edge.child)
        return child && isActive(child) ? [edge.parent] : []
      }))
      for (const [id, type] of unresolvedMail) {
        const session = sessions.get(id)
        if (session && !session.verifiedIndependentInput &&
            !(type === 'question' && activeCoordinators.has(id))) session.delegated = true
      }
      for (const proofs of [inputProofs, mailProofs]) {
        for (const id of proofs.keys()) if (!sessions.has(id)) proofs.delete(id)
      }
      lastSessions = [...sessions.values()]
      catalogComplete = statuses.get('agents') === 'complete'
      const active = worktrees.filter((worktree) =>
        worktree.isActive === true && (str(worktree.hostId) || 'local') === 'local')
      return {
        sessions: lastSessions, edges, released, warnings,
        coverage,
        activeWorktreeId: unique(active.map((worktree) => str(worktree.worktreeId))) || null,
        canCheckClosure(session) {
          const workspace = workspaceRows.get(sessionKey(session.hostId || 'local', session.worktreeId))
          // A missing terminal can still be asleep. Only an active workspace supplies a
          // safe closure check for terminals. Bot tabs require a separate surface check.
          return Boolean(canCheckLocationClosure(session) && catalogComplete && statuses.get('worktrees') === 'complete' &&
            (session.hostId || 'local') === 'local' && workspace && workspace.isArchived !== true &&
            workspace.status !== 'sleeping' && session.availability !== 'background' &&
            (session.kind === 'chat' || workspace.isActive === true))
        }
      }
    },

    async getSessionLocation(session) {
      const data = await readPlaces(session)
      if (!data || !Array.isArray(data.places)) return 'unknown'
      if (data.places.length === 0 && data.sleeping !== true && data.state !== 'sleeping') {
        return canCheckLocationClosure(session) && data.state !== 'working' ? 'closed' : 'unknown'
      }
      return rows(data.places).some((place) => str(place.paneKey) &&
        str(place.worktreeId) === session.worktreeId &&
        (str(place.hostId) || 'local') === (session.hostId || 'local')) ? 'located' : 'unknown'
    },

    async readBotTabStates(sessions) {
      const verified = new Map<string, 'open' | 'closed'>()
      const workspace = sessions[0]
      if (!workspace?.botName) return verified
      const strip = await readTabStrip(workspace, 'scan')
      if (!strip) return verified
      const chats = await readBotDirectory(workspace)
      if (!chats.length || await activeWorkspace(workspace) !== 'same') return verified
      for (const session of sessions) {
        if (session.worktreeId !== workspace.worktreeId || session.botName !== workspace.botName) continue
        const { kind } = matchBotSideTab(strip, session, chats)
        if (kind !== 'unknown') verified.set(session.id, kind)
      }
      return verified
    },

    async selectBotSideChat(session, current) {
      if (!current() || !session.botName || session.botHome !== false) return 'unknown'
      const chats = await readBotDirectory(session)
      const strip = await readTabStrip(session, 'focus')
      if (!strip || !current()) return 'unknown'
      const presence = matchBotSideTab(strip, session, chats)
      if (presence.kind !== 'open') return presence.kind
      // A plain AXPress does not activate 1.4.293's sortable. Shift sends a
      // target-checked pointer click and only activates that existing tab.
      const after = await clickTab(strip, presence.tab.index, false)
      if (!after || !current() || await activeWorkspace(session) !== 'same') return 'unknown'
      const visible = matchBotSideTab(after, session, chats)
      return visible.kind === 'open' && (visible.tab.selected || Boolean(after.view && after.view !== strip.view))
        ? 'focused' : 'unknown'
    },

    async closeSessionTab(session, current) {
      if (!current() || session.rawState !== 'done' || isActive(session) ||
          session.botHome === true || (session.botName && session.botHome !== false)) return 'unknown'
      const scope = await activeWorkspace(session)
      if (scope !== 'same') return scope === 'other' ? 'other-workspace' : 'unknown'
      const place = await readIdlePlace(session)
      if (!place || !current()) return 'unknown'
      if (session.kind === 'terminal') {
        const terminal = exactTerminal(session, await listTerminals(session))
        if (!terminal || !current() || await activeWorkspace(session) !== 'same') return 'unknown'
        const confirmed = current() && await readIdlePlace(session)
        if (!confirmed || !current()) return 'unknown'
        // The SDK method requires terminal:send. The official CLI closes the
        // same exact pane by runtime handle without broadening plugin grants.
        const reply = await run(['terminal', 'close', '--terminal', str(terminal.handle), '--json', ...onHost(session.hostId)])
        const closed = row(row(reply.result).close)
        return reply.ok && closed.handle === terminal.handle && closed.tabId === terminal.tabId && closed.ptyKilled === true
          ? 'closed' : 'unknown'
      }
      const chats = session.botName ? await readBotDirectory(session) : []
      const strip = await readTabStrip(session, 'close')
      if (!strip || !current()) return 'unknown'
      const bot = session.botName ? matchBotSideTab(strip, session, chats) : undefined
      const liveTitle = str(place.title).trim()
      const git = !session.botName && !strip.tabs.some(({ label }) => botTabIdentity(label)?.home) &&
        liveTitle && !CLIPPED_TITLE.test(liveTitle) && (liveTitle === session.title || liveTitle === session.activityTitle) &&
        uniqueChatTitle(session, liveTitle)
        ? findChatElementsInTree(strip.tree, liveTitle, lastSessions.flatMap((s) => [s.title, s.activityTitle || '']))[0]
        : undefined
      const target = bot?.kind === 'open' ? bot.tab : strip.tabs.find(({ index }) => index === git?.index)
      if (!target) return 'unknown'
      const confirmed = await readIdlePlace(session)
      if (!confirmed || !current() || str(confirmed.title).trim() !== liveTitle) return 'unknown'
      const after = await clickTab(strip, target.index, true)
      if (!after || await activeWorkspace(session) !== 'same') return 'unknown'
      const expected = strip.tabs.filter(({ index }) => index !== target.index).map(({ label }) => label)
      const removedOnlyTarget = (observed: TabStrip) => JSON.stringify(observed.tabs.map(({ label }) => label)) === JSON.stringify(expected)
      if (removedOnlyTarget(after)) return 'closed'
      const settled = await readTabStrip(session, 'close')
      return settled?.windowId === strip.windowId && removedOnlyTarget(settled) ? 'closed' : 'unknown'
    },

    async selectNativeChat(session, current, workspaceConfirmed) {
      const titles = [...new Set([session.title, session.activityTitle || ''])].filter((title) => uniqueChatTitle(session, title))
      if (!titles.length || !current()) return false
      // Only the Jump palette identifies a chat outside the currently shown workspace.
      if (!workspaceConfirmed) return focusThroughJumpPalette(session, current)
      const args = ['--app', ORCA_BUNDLE_ID, '--session', `review-board-${session.id}`, '--no-screenshot', '--json']
      for (const title of titles) {
        const snap = await run(['computer', 'get-app-state', ...args, `--query=${title}`], 3500)
        const { tree, windowId } = computerSnapshot(snap.result)
        const [tab] = findChatElementsInTree(tree, title, lastSessions.flatMap((s) => [s.title, s.activityTitle || '']).filter(Boolean))
        if (!current()) return false
        if (!snap.ok || !tab || !windowId) continue
        const clicked = await run(['computer', 'click', ...args, '--window-id', String(windowId),
          '--element-index', String(tab.index)], 3500)
        if (clicked.ok && row(row(row(clicked.result).action).verification).state === 'verified') return true
      }
      return current() && focusThroughJumpPalette(session, current)
    },

    async focusBotChat(session, current) {
      if (!session.botName || session.botHome !== true || !current()) return { ok: false }
      const res = await run(['bot', 'chats', 'open', `--bot=${session.botName}`, `--chat=${bareSessionId(nativeId(session))}`,
        '--focus', '--json', ...onHost(session.hostId)], 10000)
      const result = row(res.result)
      const returnedId = str(result.id) || str(result.chatId) || str(row(result.chat).id)
      return res.ok && result.focused === true && (!returnedId || formatSessionRef(returnedId) === nativeId(session))
        ? { ok: true } : { ok: false, message: 'Orca 未确认 Bot 对话获得焦点' }
    },

    async focusSession(session, current) {
      if (session.kind !== 'terminal' || !session.worktreeId || !current()) return { ok: false }
      const environment = onHost(session.hostId)
      const terminal = exactTerminal(session, await listTerminals(session))
      if (!terminal || !current()) return { ok: false, message: '无法唯一定位已连接的终端' }
      const switched = await run(['terminal', 'switch', '--terminal', str(terminal.handle), '--json', ...environment])
      const focus = row(row(switched.result).focus)
      // The 1.4.293 receipt identifies the exact CLI handle selected above, without activeLeafId.
      const sameDestination = focus.worktreeId === terminal.worktreeId ||
        (focus.worktreeId === undefined && focus.activeLeafId === terminal.leafId)
      const sameLeaf = focus.activeLeafId === undefined || focus.activeLeafId === terminal.leafId
      return switched.ok && focus.navigated === true && focus.handle === terminal.handle && focus.tabId === terminal.tabId &&
        sameDestination && sameLeaf
        ? { ok: true } : { ok: false, message: 'Orca 未确认目标终端窗格，请在原工作区查看' }
    },

    async sendReply(session, text) {
      const body = text.trim()
      if (!body) return { ok: false, message: '请输入回复内容' }
      if (session.kind !== 'chat') return { ok: false, message: '请在终端中回复' }
      const res = await run(['agent', 'send', '--json', '--id', nativeId(session), `--text=${body}`, ...onHost(session.hostId)], 20000)
      return res.ok ? { ok: true } : { ok: false, message: res.error || '发送回复失败' }
    },

    async readLatestReply(session) {
      const entries = await history(session)
      const latest = entries.reverse().find((entry) => entry.kind === 'message' && entry.role === 'assistant' && str(entry.text).trim())
      if (!entries.length) return { ok: false, text: '', error: '未找到该对话的记录' }
      const full = str(latest?.text).trim()
      return { ok: true, text: full.length > 4000 ? `${full.slice(0, 4000).trimEnd()}\n\n…（请在原对话中阅读全文）` :
        full || '暂未读到助手正文回复。' }
    }
  }
}
