// Local Orca CLI adapter for reading live sessions across all workspaces,
// switching directly into a specific native chat tab or terminal, reading full last reply, and sending quick replies.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { LiveSession, RawAgentState } from './protocol'

export interface ChatWorkspaceNavigation {
  open(): Promise<void>
  isFocused(): Promise<boolean>
}

export type SessionLocation = 'located' | 'closed' | 'unknown'

export interface OrcaCliAdapter {
  listSessions(): Promise<LiveSession[]>
  hasCompleteSessionList(): boolean
  getSessionLocation(sessionId: string): Promise<SessionLocation>
  getWarnings?(): string[]
  focusChatSession(session: LiveSession, workspace: ChatWorkspaceNavigation): Promise<{ ok: boolean; error?: string }>
  focusSession(session: LiveSession): Promise<{ ok: boolean; message?: string }>
  focusBotChat(botName: string, sessionId: string): Promise<{ ok: boolean; error?: string }>
  sendReply(session: LiveSession, text: string): Promise<{ ok: boolean; message?: string }>
  readLatestReply(sessionId: string): Promise<{ ok: boolean; text: string; error?: string }>
}

const ORCA_BUNDLE_ID = 'com.stablyai.orca'
const JUMP_BUTTON = /^\s*(\d+) button (?:搜索 bots、工作区和浏览器标签页|搜索工作树和浏览器标签页|Search bots, workspaces, and browser tabs|Search worktrees and browser tabs)\s*$/m
const JUMP_INPUT = /\bcombo box \(expanded, settable\) (?:跳转到|Jump to)(?:\.\.\.|…)/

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
  return 'done'
}

export function bareSessionId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

export function formatSessionRef(sessionId: string): string {
  const bare = sessionId.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim()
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

type RawAgentRow = {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  worktreeId?: string
  workspace?: string
  repo?: string
  paneKey?: string
  title?: string | null
  lastAssistantMessage?: string | null
  updatedAt?: number | null
}

type TranscriptEntry = { kind?: string; role?: string; text?: string }

type RawTerminalRow = {
  handle?: string
  tabId?: string
  leafId?: string
  worktreeId?: string
  connected?: boolean
  ptyId?: string | null
}

type RawPsChild = {
  state?: string
  membership?: string
}

type RawPsAgent = {
  orcaSessionId?: string
  paneKey?: string
  parentPaneKey?: string | null
  state?: string
  prompt?: string | null
  stateStartedAt?: number | null
  children?: RawPsChild[]
  activity?: { title?: string | null } | null
}

type RawPsWorktree = {
  repo?: string | null
  bot?: string | null
  displayName?: string | null
  agents?: RawPsAgent[]
}

export type RawInboxMessage = {
  id?: string
  type?: string
  from_handle?: string | null
  to_handle?: string | null
  thread_id?: string | null
  sender_pane_key?: string | null
  read?: number | boolean | null
  created_at?: string | null
  body?: string | null
  subject?: string | null
  payload?: string | null
}

export type RawWorkerRow = {
  dispatchId?: string | null
  taskId?: string | null
  runId?: string | null
  workerState?: string | null
  state?: string | null
  dispatchStatus?: string | null
  agentTerminalHandle?: string | null
  terminal?: string | null
  resource?: {
    terminalHandle?: string | null
    endpointIncarnation?: string | null
    originDispatchId?: string | null
    ownerDispatchId?: string | null
    priorOwnerDispatchIds?: string[] | null
  } | null
}

export type RawRunRow = {
  id?: string | null
  objective?: string | null
  coordinator_handle?: string | null
}

export interface ParsedInterAgentPrompt {
  mailType: string
  fromSessionId?: string
  fromBotName?: string
  fromRunId?: string
  fromStructWorkerHandle?: string
  fromDispatchHandle?: string
  fromHandleRaw: string
  body?: string
  replyMessageId?: string
}

export interface ParsedDelegatedLaunchPrompt {
  targetHandle?: string
  replyMessageId?: string
}

/**
 * Parses Orca's native inter-agent mail delivery envelope in `worktree ps` prompt text, e.g.:
 * - `──── From: ORCA_SESSION_ID:5A3B... (orca_session_id:5a3b...) (status) ──── ...`
 * - `──── From: STRUCTWORKER_DE85... (structworker_de85...) (worker_done) ──── ...`
 * - `──── From: RUN:RUN_B2F79DB7D5D4 (run:run_b2f79db7d5d4) (status) ──── ...`
 */
export function parseInterAgentPrompt(prompt: string): ParsedInterAgentPrompt | null {
  const text = (prompt || '').trimStart()
  const m = text.match(/^─{2,}\s*From:\s*(.+?)\s*\(([a-zA-Z0-9_-]+)\)\s*─{2,}/)
  if (!m) return null
  const fromPart = m[1].trim()
  const mailType = m[2].trim().toLowerCase()
  const sidMatch = fromPart.match(/orca_session_id:([a-f0-9-]+)/i)
  const botMatch = fromPart.match(/bot:([^)\r\n]+)/i)
  const runMatch = fromPart.match(/run:(run_[a-z0-9_-]+)/i)
  const swMatch = fromPart.match(/(structworker_[a-f0-9-]+)/i)
  const dispMatch = fromPart.match(/(dispatch:[a-z0-9_-]+)/i)
  return {
    mailType,
    fromSessionId: sidMatch ? sidMatch[1].toLowerCase() : undefined,
    fromBotName: botMatch ? botMatch[1].trim() : undefined,
    fromRunId: runMatch ? runMatch[1].toLowerCase() : undefined,
    fromStructWorkerHandle: swMatch ? swMatch[1].toLowerCase() : undefined,
    fromDispatchHandle: dispMatch ? dispMatch[1].toLowerCase() : undefined,
    fromHandleRaw: fromPart,
    body: text.slice(m[0].length).trim(),
    replyMessageId: text.match(/\[Reply: [^\n]*?orchestration\s+reply\s+--id\s+(msg_[a-z0-9_]+)[^\n]*\]\s*\n─{60}\s*$/i)?.[1]
  }
}

function workerPromptTaskId(prompt: string): string | undefined {
  return prompt.match(/^You are working inside Orca, a multi-agent IDE\.\s*Your task ID is:\s*(task_[a-z0-9_-]+)(?=\s|$)/i)?.[1]
}

/**
 * Parses a possible report-back instruction. Commands quoted by a human also match this syntax;
 * the result is never proof of the current prompt's origin without a matching addressed inbox request.
 */
export function parseDelegatedLaunchPrompt(prompt: string): ParsedDelegatedLaunchPrompt | null {
  const text = (prompt || '').trim()
  if (!text) return null

  const lines = text.replace(/```[\s\S]*?(?:```|$)/g, '').split(/\r?\n/)
  for (const line of lines) {
    if (/^\s*>/.test(line) || line.includes('`')) continue
    if (/orchestration\s+send\b/i.test(line)) {
      const hasReportType = /--type(?:=|\s+)["']?(?:status|worker_done|answer|merge_ready)\b/i.test(line)
      const toMatch = line.match(
        /--to(?:=|\s+)["']?((?:chat:)?orca_session_id:[a-f0-9-]{8,}|bot:[^\s"'`]+|structworker_[a-f0-9-]{8,}|dispatch:[a-z0-9_-]+|run:run_[a-z0-9_-]+)["']?/i
      )
      if (hasReportType && toMatch) {
        return { targetHandle: toMatch[1].trim() }
      }
    }
    if (/orchestration\s+reply\b/i.test(line)) {
      const idMatch = line.match(/--id(?:=|\s+)["']?(msg_[a-z0-9_]+)["']?/i)
      if (idMatch) {
        return { replyMessageId: idMatch[1].trim() }
      }
    }
  }

  if (/任务式指挥单/.test(text)) {
    const senderMatch = text.match(
      /发起方[^\r\n]*?((?:chat:)?orca_session_id:[a-f0-9-]{8,}|bot:[^\s"'`）)]+|structworker_[a-f0-9-]{8,})/i
    )
    if (senderMatch) {
      return { targetHandle: senderMatch[1].trim() }
    }
  }

  return null
}

function normalizeWhitespace(text: string): string {
  return (text || '').replace(/\s+/g, ' ').trim()
}

/** Compare only known host envelope framing; appended human instructions are not part of a mail body. */
function matchesInboxBody(parsed: ParsedInterAgentPrompt, message: RawInboxMessage): boolean {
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
  const body = normalizeWhitespace(message.body || '')
  const observed = normalizeWhitespace(tail)
  if (!body || !observed) return false
  if (body === observed) return true
  // A visibly shortened worktree prompt may supply only the beginning of the body.
  // Never treat arbitrary extra text after a real historical message as its original delivery.
  if (/(?:\.\.\.|…)$/.test(observed)) {
    const prefix = observed.replace(/(?:\.\.\.|…)$/, '').trim()
    return prefix.length >= 32 && body.startsWith(prefix)
  }
  return false
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

function isChildActive(child: RawPsChild): boolean {
  const st = (child.state || '').toLowerCase()
  const mem = (child.membership || '').toLowerCase()
  if (mem === 'completed' || mem === 'exited' || mem === 'stopped') return false
  return (
    st === 'working' ||
    st === 'running' ||
    st === 'queued' ||
    st === 'starting' ||
    st === 'blocked' ||
    st === 'waiting' ||
    st === 'pending' ||
    st === 'active'
  )
}

const DELEGATION_REQUEST_TYPES = new Set(['question', 'handoff', 'directive', 'dispatch'])
const AGENT_REPLY_TYPES = new Set(['status', 'worker_done', 'answer', 'merge_ready'])
const UNREAD_DELEGATION_WINDOW_MS = 2 * 60 * 1000

function isDynamicOrchestrationHandle(handle: string): boolean {
  const lower = handle.trim().toLowerCase()
  return lower.startsWith('structworker_') || lower.startsWith('dispatch:') || lower.startsWith('run:')
}

function normalizeDispatchHandle(id: string | null | undefined): string {
  const clean = (id || '').trim().toLowerCase()
  if (!clean) return ''
  return clean.startsWith('dispatch:') ? clean : `dispatch:${clean}`
}

function extractIncarnationSessionId(incarnation: string | null | undefined): string {
  const m = (incarnation || '').trim().match(/^structured:([a-f0-9-]+)$/i)
  return m ? m[1].toLowerCase() : ''
}

/**
 * Enriches live sessions with `activeChildCount`, `hasLiveParent`, `isSupervisedWorker`, `isAgentLaunchedDelegation`,
 * `botName`, `activityTitle`, prompt mail envelope metadata, and inter-agent delegation timestamps from
 * `worktree ps` + `orchestration inbox` + `orchestration worker-list` + `orchestration run-list`:
 * - Normalizes all session IDs (`bareSessionId`) and structured pane keys (`structured-agent-session-<uuid>:<convId>`)
 * - Resolves `orca_session_id:`, `chat:orca_session_id:`, `bot:`, `run:<run_id>`, `structworker_<uuid>`, AND `dispatch:<id>` handles
 * - Preserves coordinator -> subordinate direction so coordinators answering/steering workers never invert hierarchy
 * - Propagates active child/delegated-peer counts across arbitrary multi-hop chains (`Bot -> Sub-Coord -> Worker`)
 * - Detects `agent launch` delegated sessions with explicit report-back instructions before completion
 */
export function applyWorktreeHierarchy(
  sessions: LiveSession[],
  worktrees: readonly RawPsWorktree[],
  inboxMessages: readonly RawInboxMessage[] = [],
  nowMs = Date.now(),
  workers: readonly RawWorkerRow[] = [],
  runs: readonly RawRunRow[] = [],
  launchDelegationsBySessionId: ReadonlyMap<string, ParsedDelegatedLaunchPrompt> = new Map(),
  dispatchTurns: ReadonlyMap<string, boolean> = new Map()
): LiveSession[] {
  const psByPane = new Map<string, RawPsAgent>()
  const psBySessionId = new Map<string, RawPsAgent>()
  const botByPane = new Map<string, string>()
  const botBySessionId = new Map<string, string>()

  for (const w of worktrees) {
    const worktreeBot = (w.bot || '').trim() || (w.repo === 'Bots' ? (w.displayName || '').trim() : '')
    for (const a of w.agents ?? []) {
      if (a.paneKey) {
        psByPane.set(a.paneKey, a)
        if (worktreeBot) botByPane.set(a.paneKey, worktreeBot)
      }
      const aid = bareSessionId(a.orcaSessionId)
      if (aid) {
        psBySessionId.set(aid, a)
        if (worktreeBot) botBySessionId.set(aid, worktreeBot)
      }
    }
  }

  const livePaneKeys = new Set<string>()
  const sessionById = new Map<string, LiveSession>()
  const sessionByPane = new Map<string, LiveSession>()
  const sessionsByBotName = new Map<string, LiveSession[]>()
  const resolvedBotById = new Map<string, string>()

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    const botName =
      (paneKey ? botByPane.get(paneKey) : undefined) ??
      botBySessionId.get(sid) ??
      (s.repo === 'Bots' ? s.workspace : undefined)
    if (paneKey) {
      livePaneKeys.add(paneKey)
      sessionByPane.set(paneKey, s)
    }
    sessionById.set(sid, s)
    if (botName) {
      resolvedBotById.set(sid, botName)
      const key = botName.toLowerCase()
      const list = sessionsByBotName.get(key) ?? []
      list.push(s)
      sessionsByBotName.set(key, list)
    }
  }

  const sessionFromPaneKey = (paneKey: string | null | undefined): LiveSession | undefined => {
    if (!paneKey) return undefined
    const exact = sessionByPane.get(paneKey)
    if (exact) return exact
    const extractedId = extractSessionIdFromPaneKey(paneKey)
    return extractedId ? sessionById.get(extractedId) : undefined
  }

  // Pick a Bot's Home Chat when a handle only specifies `bot:<name>` without an explicit chat/session id.
  const resolveBotHome = (botName: string): LiveSession | undefined => {
    const list = sessionsByBotName.get(botName.trim().toLowerCase())
    if (!list || list.length === 0) return undefined
    if (list.length === 1) return list[0]
    return (
      list.find((s) => s.title.trim().toLowerCase() === botName.trim().toLowerCase()) ??
      list.find((s) => /主聊天|Home Chat/i.test(s.title)) ??
      list[0]
    )
  }

  // Parse prompt envelopes for every live session up front (used in handle inference and parent graph).
  const parsedPromptById = new Map<string, ParsedInterAgentPrompt | null>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim()
    parsedPromptById.set(sid, prompt ? parseInterAgentPrompt(prompt) : null)
  }

  const msgById = new Map<string, RawInboxMessage>()
  for (const m of inboxMessages) {
    if (m.id) msgById.set(m.id, m)
  }

  const resolveBaseHandle = (handle: string | null | undefined): LiveSession | undefined => {
    if (!handle) return undefined
    const clean = handle.trim()
    const sidMatch = clean.match(/^(?:chat:)?orca_session_id:([a-f0-9-]+)$/i)
    if (sidMatch) return sessionById.get(sidMatch[1].toLowerCase())
    const botMatch = clean.match(/^bot:(.+)$/i)
    if (botMatch) return resolveBotHome(botMatch[1])
    return undefined
  }

  // Unified dynamic handle map for `structworker_<uuid>`, `dispatch:<id>`, and `run:<run_id>`.
  const handleToSession = new Map<string, LiveSession>()
  const supervisedWorkerIds = new Set<string>()
  const workerRunIdsBySession = new Map<string, Set<string>>()
  const workerTasksBySession = new Map<string, Set<string>>()

  const registerHandle = (handle: string | null | undefined, target: LiveSession | undefined): boolean => {
    if (!handle || !target) return false
    const key = handle.trim().toLowerCase()
    if (!key || !isDynamicOrchestrationHandle(key)) return false
    if (handleToSession.has(key)) return false
    handleToSession.set(key, target)
    return true
  }

  const registerWorkerSession = (w: RawWorkerRow, target: LiveSession): boolean => {
    let added = false
    const sid = bareSessionId(target.id)
    supervisedWorkerIds.add(sid)
    if (w.taskId) {
      const tasks = workerTasksBySession.get(sid) ?? new Set<string>()
      tasks.add(w.taskId.trim())
      workerTasksBySession.set(sid, tasks)
    }
    if (w.runId) {
      const runKey = w.runId.trim().toLowerCase()
      if (runKey) {
        let set = workerRunIdsBySession.get(sid)
        if (!set) {
          set = new Set<string>()
          workerRunIdsBySession.set(sid, set)
        }
        set.add(runKey)
      }
    }
    const termHandles = [w.agentTerminalHandle, w.resource?.terminalHandle, w.terminal]
    for (const th of termHandles) {
      if (registerHandle(th, target)) added = true
    }
    const dispatchIds = [
      w.dispatchId,
      w.resource?.originDispatchId,
      w.resource?.ownerDispatchId,
      ...(w.resource?.priorOwnerDispatchIds ?? [])
    ]
    for (const did of dispatchIds) {
      const dh = normalizeDispatchHandle(did)
      if (dh && registerHandle(dh, target)) added = true
    }
    return added
  }

  const resolveHandle = (handle: string | null | undefined): LiveSession | undefined => {
    const base = resolveBaseHandle(handle)
    if (base) return base
    if (!handle) return undefined
    return handleToSession.get(handle.trim().toLowerCase())
  }

  // Pass 1: Bind `structworker_*` and `dispatch:*` directly from `worker-list --full` (`endpointIncarnation`).
  for (const w of workers) {
    const incSid = extractIncarnationSessionId(w.resource?.endpointIncarnation)
    const target = incSid ? sessionById.get(incSid) : undefined
    if (target) registerWorkerSession(w, target)
  }

  // Pass 2: Bind `structworker_*`, `dispatch:*`, and `run:*` from `inbox` `sender_pane_key` (handles rotated conv suffixes).
  for (const m of inboxMessages) {
    const sender = sessionFromPaneKey(m.sender_pane_key)
    if (sender && m.from_handle) {
      registerHandle(m.from_handle, sender)
    }
  }

  // Resolve only structured runtime records. Prompt text is never a source of run ownership.
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false

    // 3a. Re-bind workers whose `structworker_*` handle was resolved via `sender_pane_key` or `thread_id`.
    for (const w of workers) {
      const known =
        resolveHandle(w.agentTerminalHandle) ??
        resolveHandle(w.resource?.terminalHandle) ??
        resolveHandle(w.terminal) ??
        resolveHandle(normalizeDispatchHandle(w.dispatchId))
      if (known && registerWorkerSession(w, known)) changed = true
    }

    // 3b. Map `run:<id>` -> coordinator session from `run-list --full` (`coordinator_handle`).
    for (const r of runs) {
      const runId = (r.id || '').trim().toLowerCase()
      if (!runId || !r.coordinator_handle) continue
      const coord = resolveHandle(r.coordinator_handle)
      const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
      if (coord && registerHandle(runHandle, coord)) changed = true
    }

    // 3c. Propagate dynamic handles through `thread_id` replies in both directions.
    for (const m of inboxMessages) {
      if (!m.thread_id) continue
      const orig = msgById.get(m.thread_id)
      if (!orig) continue
      const responder = resolveHandle(m.from_handle) ?? sessionFromPaneKey(m.sender_pane_key)
      if (responder && orig.to_handle && registerHandle(orig.to_handle, responder)) {
        changed = true
      }
      const origTarget = resolveHandle(orig.to_handle)
      if (origTarget && m.from_handle && registerHandle(m.from_handle, origTarget)) {
        changed = true
      }
    }

    if (!changed) break
  }

  const labelForSession = (target: LiveSession | undefined): string | undefined => {
    if (!target) return undefined
    return resolvedBotById.get(bareSessionId(target.id)) || target.title || target.workspace || undefined
  }

  // Build parentPaneKey ancestry helper so coordinator <-> subordinate direction is always respected.
  const isParentPaneDescendant = (childId: string, ancestorId: string): boolean => {
    const child = sessionById.get(childId)
    const anc = sessionById.get(ancestorId)
    if (!child || !anc) return false
    const ancPane = anc.paneKey || psBySessionId.get(ancestorId)?.paneKey || ''
    const visited = new Set<string>()
    let cur: string | null = (child.paneKey ? psByPane.get(child.paneKey) : psBySessionId.get(childId))?.parentPaneKey || null
    while (cur && !visited.has(cur)) {
      if ((ancPane && cur === ancPane) || extractSessionIdFromPaneKey(cur) === ancestorId) return true
      visited.add(cur)
      const nextPs = psByPane.get(cur) ?? (extractSessionIdFromPaneKey(cur) ? psBySessionId.get(extractSessionIdFromPaneKey(cur)) : undefined)
      cur = nextPs?.parentPaneKey || null
    }
    return false
  }

  // Link supervised workers to their live Run coordinator (authoritative even when `parentPaneKey` is null).
  const runWorkersByCoord = new Map<string, Set<string>>()
  const liveRunParentBySession = new Map<string, LiveSession>()
  for (const [workerSid, runIds] of workerRunIdsBySession.entries()) {
    for (const runId of runIds) {
      const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
      const coord = resolveHandle(runHandle)
      if (!coord) continue
      const coordId = bareSessionId(coord.id)
      if (coordId === workerSid) continue
      let set = runWorkersByCoord.get(coordId)
      if (!set) {
        set = new Set<string>()
        runWorkersByCoord.set(coordId, set)
      }
      set.add(workerSid)
      if (!liveRunParentBySession.has(workerSid)) {
        liveRunParentBySession.set(workerSid, coord)
      }
    }
  }

  // Compute direct in-session running children per session id.
  const directChildrenById = new Map<string, number>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const count = (ps?.children ?? []).filter(isChildActive).length
    if (count > 0) directChildrenById.set(sid, count)
  }

  // Process inbox messages chronologically (oldest -> newest) so delegation direction is established before replies/asks.
  const sortedInbox = [...inboxMessages].sort((a, b) => parseIsoMs(a.created_at) - parseIsoMs(b.created_at))
  const delegatedTargetsByCoord = new Map<string, Set<string>>()
  const lastOutReplyById = new Map<string, { ts: number; to: LiveSession }>()
  const lastInDelegById = new Map<string, { ts: number; from: LiveSession }>()
  const repliedThreadIds = new Set<string>()
  for (const m of sortedInbox) {
    if (m.thread_id && AGENT_REPLY_TYPES.has((m.type || '').toLowerCase())) {
      repliedThreadIds.add(m.thread_id)
    }
  }

  const isKnownSubordinate = (workerId: string, coordId: string): boolean => {
    if (isParentPaneDescendant(workerId, coordId)) return true
    if (runWorkersByCoord.get(coordId)?.has(workerId)) return true
    if (delegatedTargetsByCoord.get(coordId)?.has(workerId)) return true
    // Non-Bot asking a Bot is normally subordinate -> Bot unless the Bot explicitly delegated the reverse way.
    if (resolvedBotById.has(coordId) && !resolvedBotById.has(workerId)) return true
    return false
  }

  const unreadDelegationsBySender = new Map<string, number>()

  for (const m of sortedInbox) {
    const msgType = (m.type || '').toLowerCase()
    const ts = parseIsoMs(m.created_at)
    if (ts <= 0) continue
    const fromSess = resolveHandle(m.from_handle) ?? sessionFromPaneKey(m.sender_pane_key)
    const toSess = resolveHandle(m.to_handle)
    if (!fromSess || !toSess || bareSessionId(fromSess.id) === bareSessionId(toSess.id)) continue

    const fid = bareSessionId(fromSess.id)
    const tid = bareSessionId(toSess.id)

    if (DELEGATION_REQUEST_TYPES.has(msgType)) {
      // Subordinate asking its coordinator/Bot for clarification must NOT invert hierarchy!
      if (msgType === 'question' && isKnownSubordinate(fid, tid)) {
        continue
      }
      let set = delegatedTargetsByCoord.get(fid)
      if (!set) {
        set = new Set<string>()
        delegatedTargetsByCoord.set(fid, set)
      }
      set.add(tid)
      const prev = lastInDelegById.get(tid)
      if (!prev || ts >= prev.ts) {
        lastInDelegById.set(tid, { ts, from: fromSess })
      }
      // Unread recent delegation (target has not even woken up yet) counts as pending active child on sender.
      const isUnread = m.read === 0 || m.read === false
      const isReplied = Boolean(m.id && repliedThreadIds.has(m.id))
      if (isUnread && !isReplied && nowMs - ts <= UNREAD_DELEGATION_WINDOW_MS) {
        unreadDelegationsBySender.set(fid, (unreadDelegationsBySender.get(fid) ?? 0) + 1)
      }
    } else if (AGENT_REPLY_TYPES.has(msgType)) {
      if (msgType === 'worker_done') {
        // `worker_done` is ALWAYS child -> coordinator (even when addressed to a sub-coordinator's `dispatch:` handle).
        let set = delegatedTargetsByCoord.get(tid)
        if (!set) {
          set = new Set<string>()
          delegatedTargetsByCoord.set(tid, set)
        }
        set.add(fid)
        const prev = lastOutReplyById.get(fid)
        if (!prev || ts >= prev.ts) {
          lastOutReplyById.set(fid, { ts, to: toSess })
        }
        continue
      }
      // Coordinator answering or steering its own subordinate is NOT an upward status report!
      if (isKnownSubordinate(tid, fid)) {
        continue
      }
      const toIsDispatch = (m.to_handle || '').trim().toLowerCase().startsWith('dispatch:')
      if (toIsDispatch && (msgType === 'answer' || (supervisedWorkerIds.has(tid) && !supervisedWorkerIds.has(fid)))) {
        continue
      }
      const prev = lastOutReplyById.get(fid)
      if (!prev || ts >= prev.ts) {
        lastOutReplyById.set(fid, { ts, to: toSess })
      }
    }
  }

  const resolvePromptSender = (parsed: ParsedInterAgentPrompt | null): LiveSession | undefined => {
    if (!parsed) return undefined
    if (parsed.fromSessionId) {
      const byId = sessionById.get(parsed.fromSessionId)
      if (byId) return byId
    }
    if (parsed.fromBotName) {
      const byBot = resolveBotHome(parsed.fromBotName)
      if (byBot) return byBot
    }
    if (parsed.fromStructWorkerHandle) {
      const bySw = resolveHandle(parsed.fromStructWorkerHandle)
      if (bySw) return bySw
    }
    if (parsed.fromDispatchHandle) {
      const byDisp = resolveHandle(parsed.fromDispatchHandle)
      if (byDisp) return byDisp
    }
    if (parsed.fromRunId) {
      const byRun = resolveHandle(`run:${parsed.fromRunId}`)
      if (byRun) return byRun
    }
    return undefined
  }

  // A mail-looking prompt is untrusted content until an actual inbox record corroborates
  // its recipient, sender, type and body/message ID. Quoted examples must not invent parents.
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const parsed = parsedPromptById.get(sid)
    if (!parsed) continue
    const sender = resolvePromptSender(parsed)
    const matched = inboxMessages.some((m) => {
      if ((m.type || '').toLowerCase() !== parsed.mailType) return false
      if (bareSessionId(resolveHandle(m.to_handle)?.id) !== sid) return false
      const from = resolveHandle(m.from_handle) ?? sessionFromPaneKey(m.sender_pane_key)
      if (!sender || !from || bareSessionId(sender.id) !== bareSessionId(from.id)) return false
      if (parsed.replyMessageId && m.id !== parsed.replyMessageId) return false
      return matchesInboxBody(parsed, m)
    })
    if (!matched) parsedPromptById.set(sid, null)
  }

  // Resolve explicit agent-launched delegation targets (both from `worktree ps` prompt prefix and full transcript probe).
  const launchTargetById = new Map<string, LiveSession>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    if (resolvedBotById.has(sid)) continue
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim()
    if (parseInterAgentPrompt(prompt) && !parsedPromptById.get(sid)) continue
    const detected = launchDelegationsBySessionId.get(sid) ?? (prompt ? parseDelegatedLaunchPrompt(prompt) : null)
    if (!detected) continue
    let target: LiveSession | undefined
    if (detected.targetHandle) {
      target = resolveHandle(detected.targetHandle)
    } else if (detected.replyMessageId) {
      const orig = msgById.get(detected.replyMessageId)
      if (orig) {
        target = resolveHandle(orig.from_handle) ?? sessionFromPaneKey(orig.sender_pane_key)
      }
    }
    if (target && bareSessionId(target.id) !== sid) {
      const targetId = bareSessionId(target.id)
      const inbox = detected.replyMessageId ? msgById.get(detected.replyMessageId) : undefined
      const matchingInbox = inboxMessages.some((m) =>
        DELEGATION_REQUEST_TYPES.has((m.type || '').toLowerCase()) &&
        bareSessionId(resolveHandle(m.to_handle)?.id) === sid &&
        bareSessionId((resolveHandle(m.from_handle) ?? sessionFromPaneKey(m.sender_pane_key))?.id) === targetId &&
        ((inbox && m.id === inbox.id && Boolean(parsedPromptById.get(sid))) ||
          Boolean(m.body && normalizeWhitespace(prompt) === normalizeWhitespace(m.body)))
      )
      // Parent/worker metadata proves session topology, not who authored this new prompt.
      // A copied report command in an existing child must still become a human review turn.
      if (matchingInbox) {
        launchTargetById.set(sid, target)
      }
    }
  }

  // Build unified directed child -> parent edges for multi-hop active child propagation (`Bot -> Coord A -> Coord B -> Worker`).
  const parentIdsByChild = new Map<string, Set<string>>()
  const addParentEdge = (childId: string, parentId: string): void => {
    if (!childId || !parentId || childId === parentId) return
    let set = parentIdsByChild.get(childId)
    if (!set) {
      set = new Set<string>()
      parentIdsByChild.set(childId, set)
    }
    set.add(parentId)
  }

  // Add authoritative `worker-list` + `run-list` child -> coordinator edges.
  for (const [coordId, workerSet] of runWorkersByCoord.entries()) {
    for (const workerSid of workerSet) {
      addParentEdge(workerSid, coordId)
    }
  }

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const parentPane = ps?.parentPaneKey || null
    if (parentPane) {
      const parentSess = sessionFromPaneKey(parentPane)
      if (parentSess) addParentEdge(sid, bareSessionId(parentSess.id))
    }

    const parsed = parsedPromptById.get(sid)
    const stateStartedAt =
      typeof ps?.stateStartedAt === 'number' && Number.isFinite(ps.stateStartedAt)
        ? ps.stateStartedAt
        : s.stateStartedAt

    if (parsed && DELEGATION_REQUEST_TYPES.has(parsed.mailType)) {
      const requester = resolvePromptSender(parsed)
      if (requester) {
        const rid = bareSessionId(requester.id)
        // Only link if requester is NOT actually our subordinate asking a question.
        if (!(parsed.mailType === 'question' && isKnownSubordinate(rid, sid))) {
          addParentEdge(sid, rid)
        }
      }
    } else if (!resolvedBotById.has(sid)) {
      // Mid-chain coordinator receiving a downstream `worker_done`/status callback (or supervised worker)
      // while still operating under an unreplied upstream delegation.
      const inDeleg = lastInDelegById.get(sid)
      const outReply = lastOutReplyById.get(sid)
      const hasUnrepliedUpstream = Boolean(inDeleg && (!outReply || inDeleg.ts > outReply.ts))
      if (
        hasUnrepliedUpstream &&
        inDeleg &&
        (Boolean(parsed) || supervisedWorkerIds.has(sid) || !stateStartedAt || stateStartedAt <= inDeleg.ts + 15_000)
      ) {
        addParentEdge(sid, bareSessionId(inDeleg.from.id))
      }
    }

    // Link an active `agent launch` delegated task back to its launcher unless the launcher has moved on to a newer human turn.
    const launchTarget = launchTargetById.get(sid)
    if (launchTarget) {
      const targetId = bareSessionId(launchTarget.id)
      const targetPs = (launchTarget.paneKey ? psByPane.get(launchTarget.paneKey) : undefined) ?? psBySessionId.get(targetId)
      const targetStartedAt =
        typeof targetPs?.stateStartedAt === 'number' && Number.isFinite(targetPs.stateStartedAt)
          ? targetPs.stateStartedAt
          : launchTarget.stateStartedAt
      const targetParsed = parsedPromptById.get(targetId)
      const targetMovedOnToNewHumanTurn = Boolean(
        !targetParsed && targetStartedAt && stateStartedAt && targetStartedAt > stateStartedAt + 10_000
      )
      if (!targetMovedOnToNewHumanTurn) {
        addParentEdge(sid, targetId)
      }
    }
  }

  // Propagate every active child/worker upward across arbitrary hops (counting distinct active descendants per ancestor).
  const activeDescendantsById = new Map<string, Set<string>>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ownDirect = directChildrenById.get(sid) ?? 0
    const isActiveSource =
      s.rawState === 'working' || s.rawState === 'blocked' || s.rawState === 'waiting' || ownDirect > 0
    if (!isActiveSource) continue

    const visited = new Set<string>([sid])
    const queue: string[] = [...(parentIdsByChild.get(sid) ?? [])]
    while (queue.length > 0) {
      const ancId = queue.shift()!
      if (visited.has(ancId)) continue
      visited.add(ancId)
      let desc = activeDescendantsById.get(ancId)
      if (!desc) {
        desc = new Set<string>()
        activeDescendantsById.set(ancId, desc)
      }
      desc.add(sid)
      for (const nextParent of parentIdsByChild.get(ancId) ?? []) {
        if (!visited.has(nextParent)) queue.push(nextParent)
      }
    }
  }

  return sessions.map((s) => {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    const directChildren = directChildrenById.get(sid) ?? 0
    const delegatedDescendants = activeDescendantsById.get(sid)?.size ?? 0
    const unreadPending = unreadDelegationsBySender.get(sid) ?? 0
    const parentPane = ps?.parentPaneKey || null
    const parentSess = parentPane ? sessionFromPaneKey(parentPane) : undefined
    const runParentSess = liveRunParentBySession.get(sid)
    const hasLiveParent = Boolean(
      (parentPane && (livePaneKeys.has(parentPane) || psByPane.has(parentPane) || parentSess)) || runParentSess
    )
    const isSupervisedWorker = supervisedWorkerIds.has(sid)
    const botName = resolvedBotById.get(sid)
    const activityTitle = (ps?.activity?.title || '').trim() || undefined
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim() || undefined
    const stateStartedAt =
      typeof ps?.stateStartedAt === 'number' && Number.isFinite(ps.stateStartedAt)
        ? ps.stateStartedAt
        : s.stateStartedAt
    const parsed = parsedPromptById.get(sid) ?? null

    const outReply = lastOutReplyById.get(sid)
    const inDeleg = lastInDelegById.get(sid)
    const launchTarget = launchTargetById.get(sid)

    const promptRequester = parsed && DELEGATION_REQUEST_TYPES.has(parsed.mailType) ? resolvePromptSender(parsed) : undefined
    const validPromptRequester =
      promptRequester && !(parsed?.mailType === 'question' && isKnownSubordinate(bareSessionId(promptRequester.id), sid))
        ? promptRequester
        : undefined
    const delegatedReviewerName =
      labelForSession(validPromptRequester) ??
      labelForSession(launchTarget) ??
      (hasLiveParent ? labelForSession(parentSess ?? runParentSess) : undefined) ??
      (!botName && (parsed || isSupervisedWorker || Boolean(outReply)) && (inDeleg || outReply)
        ? labelForSession(inDeleg?.from ?? outReply?.to)
        : undefined)

    const outReplyToIsBot = outReply ? resolvedBotById.has(bareSessionId(outReply.to.id)) : false
    const taskId = workerPromptTaskId(prompt || '')
    const workerRequestVerified = inboxMessages.some((message) =>
      DELEGATION_REQUEST_TYPES.has((message.type || '').toLowerCase()) &&
      bareSessionId(resolveHandle(message.to_handle)?.id) === sid &&
      Boolean(resolveHandle(message.from_handle) ?? sessionFromPaneKey(message.sender_pane_key)) &&
      Boolean(message.body && normalizeWhitespace(message.body) === normalizeWhitespace(prompt || ''))
    )
    // Task identity cannot distinguish the original launch from a human quoting that launch later.
    const workerPreamble = dispatchTurns.get(sid) === true ||
      Boolean(taskId && workerTasksBySession.get(sid)?.has(taskId) && workerRequestVerified)
    const delegationEvidence = hasLiveParent ? 'parent' as const : isSupervisedWorker ? 'worker' as const :
      (parsed || inDeleg || outReply || launchTarget) ? 'inbox' as const : undefined
    const promptDelegationVerified = Boolean(parsed || workerPreamble || launchTarget)

    return {
      ...s,
      paneKey,
      activeChildCount: directChildren + delegatedDescendants + unreadPending,
      hasLiveParent,
      delegationEvidence,
      promptDelegationVerified,
      dispatchTurnVerified: dispatchTurns.get(sid),
      promptMailType: undefined,
      promptMailFromSessionId: undefined,
      promptMailFromRunId: undefined,
      isDispatchedWorkerPrompt: undefined,
      isAgentLaunchedDelegation: undefined,
      isSupervisedWorker: undefined,
      lastOutgoingAgentReplyAt: undefined,
      lastOutgoingAgentReplyToIsBot: undefined,
      lastIncomingDelegationAt: undefined,
      delegatedReviewerName: undefined,
      delegatedLaunchTargetSessionId: undefined,
      ...(isSupervisedWorker ? { isSupervisedWorker: true } : {}),
      ...(launchTarget
        ? { isAgentLaunchedDelegation: true, delegatedLaunchTargetSessionId: launchTarget.id }
        : {}),
      ...(botName ? { botName } : {}),
      ...(activityTitle ? { activityTitle } : {}),
      ...(prompt ? { prompt } : {}),
      ...(stateStartedAt ? { stateStartedAt } : {}),
      ...(parsed?.mailType ? { promptMailType: parsed.mailType } : {}),
      ...(parsed?.fromSessionId ? { promptMailFromSessionId: parsed.fromSessionId } : {}),
      ...(parsed?.fromRunId ? { promptMailFromRunId: parsed.fromRunId } : {}),
      ...(workerPreamble ? { isDispatchedWorkerPrompt: true } : {}),
      ...(outReply ? { lastOutgoingAgentReplyAt: outReply.ts, lastOutgoingAgentReplyToIsBot: outReplyToIsBot } : {}),
      ...(inDeleg ? { lastIncomingDelegationAt: inDeleg.ts } : {}),
      ...(delegatedReviewerName ? { delegatedReviewerName } : {})
    }
  })
}

const LAUNCH_PROBE_RECENT_WINDOW_MS = 15 * 60 * 1000
const MAX_LAUNCH_PROBES_PER_POLL = 4
// The worker reports completion before its assistant turn finishes rendering.
const DISPATCH_COMPLETION_GRACE_MS = 30_000

export function createOrcaCliAdapter(run: OrcaJsonRunner = runOrcaJson): OrcaCliAdapter {
  let warnings: string[] = []
  let lastSessions: LiveSession[] = []
  let catalogComplete = false
  const launchPromptCache = new Map<string, { promptKey: string; parsed: ParsedDelegatedLaunchPrompt | null }>()
  const dispatchPromptCache = new Map<string, { turn: string; verified: boolean }>()

  const warn = (message: string): void => {
    if (!warnings.includes(message)) warnings.push(message)
  }
  const hasItems = (value: unknown): boolean => Boolean(value &&
    (Array.isArray(value) ? value.length : typeof value === 'object' ? Object.keys(value).length : true))
  const checkPartialHosts = (result: Record<string, unknown>, label: string): void => {
    if (hasItems(result.partialHostErrors) || hasItems(result.hostErrors)) warn(`${label}：部分主机数据不可用，归属判断可能不完整`)
  }

  async function readPaged(command: string[], key: string, label: string): Promise<unknown[]> {
    const rows: unknown[] = []
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (let pageNumber = 0; pageNumber < 20; pageNumber += 1) {
      const response = await run([...command, '--limit', '100', '--full', '--json', ...(cursor ? ['--cursor', cursor] : [])])
      if (!response.ok) {
        warn(`${label}读取失败：${response.error || '未知错误'}；已保留可用会话，未确认的归属不会自动隐藏`)
        break
      }
      const result = (response.result || {}) as Record<string, unknown>
      if (!Array.isArray(result[key])) {
        warn(`${label}返回格式不完整，无法确认全部编排关系`)
        break
      }
      rows.push(...result[key] as unknown[])
      checkPartialHosts(result, label)
      const page = (result.page || {}) as { nextCursor?: string | null; hasMore?: boolean }
      const next = page.nextCursor || (typeof result.nextCursor === 'string' ? result.nextCursor : undefined)
      if (!next) {
        if (page.hasMore || result.hasMore || result.truncated) warn(`${label}列表已截断，无法确认全部编排关系`)
        const hasPageBoundary = Object.prototype.hasOwnProperty.call(page, 'hasMore') ||
          Object.prototype.hasOwnProperty.call(page, 'nextCursor') || Object.prototype.hasOwnProperty.call(result, 'nextCursor')
        if (!hasPageBoundary && (result[key] as unknown[]).length >= 100) {
          warn(`${label}已达到 100 条读取上限，宿主未返回分页边界；编排关系可能不完整`)
        }
        return rows
      }
      if (seenCursors.has(next)) {
        warn(`${label}分页游标重复，已停止读取；编排关系可能不完整`)
        return rows
      }
      seenCursors.add(next)
      cursor = next
    }
    if (cursor) warn(`${label}分页未全部读完，编排关系可能不完整`)
    return rows
  }

  async function focusThroughJumpPalette(session: LiveSession): Promise<boolean> {
    const title = session.title.trim()
    if (!catalogComplete || !title || !session.repo ||
        lastSessions.some((row) => row.id !== session.id && row.kind === 'chat' &&
          (row.title === title || row.title.startsWith(`${title} `)))) return false

    const common = ['--app', ORCA_BUNDLE_ID, '--session', `review-board-${session.id}`, '--no-screenshot', '--json']
    const before = await run(['computer', 'get-app-state', ...common, '--max-elements', '180'], 3500)
    const { tree, windowId } = computerSnapshot(before.result)
    const button = tree.match(JUMP_BUTTON)
    if (!before.ok || !button || !windowId || JUMP_INPUT.test(tree)) return false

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
      if (!index) return false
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
      if (matches.length !== 1) return false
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
          const current = await run(['computer', 'get-app-state', ...window, `--query=${title}`], 2500)
          if (!current.ok) break
          after = computerSnapshot(current.result).tree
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

  async function probeLaunchDelegation(
    sessionId: string,
    psPrompt: string
  ): Promise<{ ok: boolean; parsed: ParsedDelegatedLaunchPrompt | null }> {
    const res = await run(
      ['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', '100'],
      5000,
      tmpdir()
    )
    if (!res.ok) return { ok: false, parsed: null }
    const entries = ((res.result as { entries?: { kind?: string; role?: string; text?: string }[] } | null)?.entries ?? [])
    const targetPrefix = normalizeWhitespace(psPrompt).slice(0, 40)
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]
      if (entry.kind !== 'message' || entry.role !== 'user' || !entry.text?.trim()) continue
      if (targetPrefix && !normalizeWhitespace(entry.text).startsWith(targetPrefix)) {
        continue
      }
      return { ok: true, parsed: parseDelegatedLaunchPrompt(entry.text) }
    }
    return { ok: true, parsed: null }
  }

  async function verifyDispatchPrompt(
    session: LiveSession,
    worker: { taskId: string; dispatchId: string },
    tasks: Promise<unknown>
  ): Promise<boolean | undefined> {
    const [context, history, runTasks] = await Promise.all([
      run(['orchestration', 'worker-show', '--dispatch', worker.dispatchId, '--full', '--json'], 5000),
      run(['agent', 'read', '--id', formatSessionRef(session.id), '--limit', '100', '--json'], 5000),
      tasks
    ])
    if (!context.ok || !history.ok || !Array.isArray(runTasks)) return undefined
    const dispatch = (context.result as {
      dispatch?: { id?: string; taskId?: string; assigneePaneKey?: string; dispatchedAt?: string; completedAt?: string }
    } | undefined)?.dispatch
    const transcript = history.result as { orcaSessionId?: string; entries?: TranscriptEntry[] } | undefined
    const sid = bareSessionId(session.id)
    const task = runTasks.find((row) => row?.id === worker.taskId)
    if (!dispatch || dispatch.id !== worker.dispatchId || dispatch.taskId !== worker.taskId ||
        extractSessionIdFromPaneKey(dispatch.assigneePaneKey) !== sid ||
        bareSessionId(transcript?.orcaSessionId) !== sid || typeof task?.spec !== 'string') return undefined

    // SQLite's bare datetime is UTC. A historical brief cannot claim a newer turn.
    const dispatchedAt = Date.parse((dispatch.dispatchedAt || '').replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2Z'))
    const completedAt = parseIsoMs(dispatch.completedAt)
    if (!Number.isFinite(dispatchedAt) || session.updatedAt < dispatchedAt) return undefined
    if (completedAt && session.updatedAt > completedAt + DISPATCH_COMPLETION_GRACE_MS) return false

    const matchesBrief = (entry: TranscriptEntry): boolean => {
      const text = entry.text?.trim() || ''
      const marker = text.indexOf('\n=== TASK ===\n')
      if (marker < 0 || !text.startsWith('You are working inside Orca, a multi-agent IDE.')) return false
      const header = text.slice(0, marker).split(/\r?\n/)
      return header.includes(`Your task ID is: ${worker.taskId}`) &&
        header.includes(`Your Orca session ID is: ${formatSessionRef(session.id)}`) &&
        header.some((line) => line.split(/\s+/).includes(worker.dispatchId)) &&
        text.slice(marker + '\n=== TASK ===\n'.length).trim() === task.spec.trim()
    }
    const userEntries = transcript?.entries?.filter((entry) => entry.kind === 'message' && entry.role === 'user') ?? []
    const latest = userEntries.at(-1)
    return latest && matchesBrief(latest) && userEntries.filter(matchesBrief).length === 1
  }

  return {
    getWarnings(): string[] { return [...warnings] },
    hasCompleteSessionList(): boolean { return catalogComplete },

    async getSessionLocation(sessionId: string): Promise<SessionLocation> {
      const res = await run(['agent', 'show', '--id', formatSessionRef(sessionId), '--json'], 3000)
      const result = res.result
      if (!res.ok || !result || typeof result !== 'object') return 'unknown'
      if (!('orcaSessionId' in result) || typeof result.orcaSessionId !== 'string' ||
          bareSessionId(result.orcaSessionId) !== bareSessionId(sessionId) ||
          !('places' in result) || !Array.isArray(result.places)) return 'unknown'

      // The host still knows the session, but its exact ID no longer has an attached place.
      if (result.places.length === 0) return 'closed'
      const hasPane = result.places.some((place: unknown) =>
        place && typeof place === 'object' && 'paneKey' in place &&
        typeof place.paneKey === 'string' && place.paneKey.length > 0
      )
      return hasPane ? 'located' : 'unknown'
    },

    async focusChatSession(session: LiveSession, workspace: ChatWorkspaceNavigation): Promise<{ ok: boolean; error?: string }> {
      // The native palette requests the exact tab directly. Workspace activation
      // only acknowledges the request, so read back the visible workspace.
      const selected = await focusThroughJumpPalette(session)
      if (!selected && !await workspace.isFocused()) await workspace.open()
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (await workspace.isFocused()) {
          if (selected) return { ok: true }
          return { ok: false, error: `已切到工作区「${session.workspace}」，请手动打开「${session.title}」` }
        }
        if (attempt < 2) await sleep(120)
      }
      return { ok: false, error: `未能切换到工作区「${session.workspace}」，请在 Orca 中手动打开目标对话` }
    },

    async listSessions(): Promise<LiveSession[]> {
      warnings = []
      const [listRes, psRes, inboxResInitial, workers, runs] = await Promise.all([
        run(['agent', 'list', '--json']),
        run(['worktree', 'ps', '--limit', '10000', '--json']),
        run(['orchestration', 'inbox', '--limit', '1000', '--full', '--json']),
        readPaged(['orchestration', 'worker-list'], 'workers', '编排工作者'),
        readPaged(['orchestration', 'run-list'], 'runs', '编排任务')
      ])
      if (!listRes.ok) {
        catalogComplete = false
        throw new Error(listRes.error || '读取对话列表失败')
      }
      if (!psRes.ok) throw new Error(psRes.error || '读取后台子任务状态失败')

      const listResult = (listRes.result || {}) as Record<string, unknown>
      const psResult = (psRes.result || {}) as Record<string, unknown>
      if (!Array.isArray(listResult.agents) || !Array.isArray(psResult.worktrees)) {
        throw new Error('Orca 会话或工作区返回格式不完整，已保留上次状态')
      }
      if (listResult.truncated) warn('会话列表已截断：部分工作区未被读取，看板数量与归属可能不完整')
      if (psResult.truncated) warn('工作区状态列表已截断：子任务关系可能不完整')
      checkPartialHosts(listResult, '会话列表')
      checkPartialHosts(psResult, '工作区状态')
      // Inbox has no pagination API. A full page is only a bounded history window, never proof of completeness.
      let inboxLimit = 1000
      let inboxRes = inboxResInitial
      if (!inboxRes.ok && !(inboxRes.error || '').includes('Unknown command')) {
        inboxLimit = 100
        inboxRes = await run(['orchestration', 'inbox', '--limit', String(inboxLimit), '--full', '--json'])
        warn('编排消息读取已降级为最近 100 条，归属判断可能不完整')
      }
      if (!inboxRes.ok) warn(`编排消息读取失败：${inboxRes.error || '未知错误'}；无法确认的会话将保留待审查`)
      const inboxResult = (inboxRes.result || {}) as Record<string, unknown>
      if (inboxRes.ok && !Array.isArray(inboxResult.messages)) warn('编排消息返回格式不完整，归属判断可能不完整')
      if (inboxRes.ok && (inboxResult.truncated || (Array.isArray(inboxResult.messages) && inboxResult.messages.length >= inboxLimit))) {
        warn(`编排消息已达到 ${inboxLimit} 条读取上限；宿主不提供分页，较旧关系可能缺失`)
      }
      checkPartialHosts(inboxResult, '编排消息')

      const rows = ((listRes.result as { agents?: RawAgentRow[] } | null)?.agents ?? []) as RawAgentRow[]
      const sessions: LiveSession[] = []
      const liveIds = new Set<string>()
      for (const row of rows) {
        if (!row.orcaSessionId) continue
        const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0
        liveIds.add(bareSessionId(row.orcaSessionId))
        sessions.push({
          id: row.orcaSessionId,
          kind: row.kind === 'terminal' ? 'terminal' : 'chat',
          agent: row.agent || 'agent',
          rawState: normalizeState(row.state),
          worktreeId: row.worktreeId || '',
          workspace: row.workspace || '未分组工作区',
          repo: row.repo || '',
          paneKey: row.paneKey || '',
          title: (row.title || '').trim() || row.workspace || '未命名对话',
          lastAssistantMessage: (row.lastAssistantMessage || '').trim(),
          updatedAt,
          activeChildCount: 0,
          hasLiveParent: false
        })
      }

      lastSessions = sessions
      catalogComplete = !listResult.truncated && !hasItems(listResult.partialHostErrors) && !hasItems(listResult.hostErrors)

      // Prune stale cache entries for closed sessions.
      for (const cachedId of launchPromptCache.keys()) {
        if (!liveIds.has(cachedId)) launchPromptCache.delete(cachedId)
      }
      for (const cachedId of dispatchPromptCache.keys()) {
        if (!liveIds.has(cachedId)) dispatchPromptCache.delete(cachedId)
      }

      const worktrees = ((psRes.result as { worktrees?: RawPsWorktree[] } | null)?.worktrees ?? []) as RawPsWorktree[]
      const inboxMessages = (inboxRes.ok && Array.isArray(inboxResult.messages) ? inboxResult.messages : []) as RawInboxMessage[]

      // First pass enrichment to identify which active/recent non-Bot chats need a one-time full launch prompt probe.
      const nowMs = Date.now()
      const initialEnriched = applyWorktreeHierarchy(sessions, worktrees, inboxMessages, nowMs, workers as RawWorkerRow[], runs as RawRunRow[])
      const dispatchTurns = new Map<string, boolean>()
      const dispatchProbes: Promise<void>[] = []
      const tasksByRun = new Map<string, Promise<unknown>>()
      const readRunTasks = (runId: string): Promise<unknown> => {
        const existing = tasksByRun.get(runId)
        if (existing) return existing
        const tasks = run(['orchestration', 'task-list', '--run', runId, '--full', '--json'], 5000)
          .then((response) => response.ok ? (response.result as { tasks?: unknown } | undefined)?.tasks : undefined)
        tasksByRun.set(runId, tasks)
        return tasks
      }
      for (const s of initialEnriched) {
        const taskId = workerPromptTaskId(s.prompt || '')
        if (s.kind !== 'chat' || !taskId || !s.isSupervisedWorker || s.promptDelegationVerified) continue
        const sid = bareSessionId(s.id)
        const worker = (workers as RawWorkerRow[]).find((row) =>
          row.taskId === taskId && extractIncarnationSessionId(row.resource?.endpointIncarnation) === sid
        )
        if (!worker?.dispatchId || !worker.runId) continue
        const turn = JSON.stringify([worker.dispatchId, s.paneKey, s.updatedAt, s.stateStartedAt, s.prompt])
        const cached = dispatchPromptCache.get(sid)
        if (cached?.turn === turn) {
          dispatchTurns.set(sid, cached.verified)
        } else {
          dispatchProbes.push(verifyDispatchPrompt(s, { taskId, dispatchId: worker.dispatchId }, readRunTasks(worker.runId)).then((verified) => {
            if (verified === undefined) return
            dispatchPromptCache.set(sid, { turn, verified })
            dispatchTurns.set(sid, verified)
          }))
        }
      }
      const launchDelegations = new Map<string, ParsedDelegatedLaunchPrompt>()
      const probeQueue: { sid: string; sessionId: string; prompt: string; promptKey: string }[] = []

      for (const s of initialEnriched) {
        const sid = bareSessionId(s.id)
        if (s.kind !== 'chat' || s.botName || s.promptMailType || s.isDispatchedWorkerPrompt || s.isSupervisedWorker) {
          continue
        }
        const prompt = (s.prompt || '').trim()
        if (!prompt || s.isAgentLaunchedDelegation) continue
        const promptKey = normalizeWhitespace(prompt)
        const cached = launchPromptCache.get(sid)
        if (cached && cached.promptKey === promptKey) {
          if (cached.parsed) launchDelegations.set(sid, cached.parsed)
          continue
        }
        const isActiveOrRecent =
          s.rawState === 'working' || (s.updatedAt > 0 && nowMs - s.updatedAt <= LAUNCH_PROBE_RECENT_WINDOW_MS)
        if (isActiveOrRecent && probeQueue.length < MAX_LAUNCH_PROBES_PER_POLL) {
          probeQueue.push({ sid, sessionId: s.id, prompt, promptKey })
        }
      }

      if (probeQueue.length > 0) {
        const probed = await Promise.all(
          probeQueue.map(async (item) => ({
            ...item,
            outcome: await probeLaunchDelegation(item.sessionId, item.prompt)
          }))
        )
        for (const res of probed) {
          if (res.outcome.ok) {
            launchPromptCache.set(res.sid, { promptKey: res.promptKey, parsed: res.outcome.parsed })
          }
          if (res.outcome.parsed) launchDelegations.set(res.sid, res.outcome.parsed)
        }
      }

      await Promise.all(dispatchProbes)
      if (launchDelegations.size === 0 && dispatchTurns.size === 0) {
        return initialEnriched
      }
      return applyWorktreeHierarchy(sessions, worktrees, inboxMessages, nowMs,
        workers as RawWorkerRow[], runs as RawRunRow[], launchDelegations, dispatchTurns)
    },

    async focusBotChat(botName: string, sessionId: string): Promise<{ ok: boolean; error?: string }> {
      const bot = botName.trim()
      const bareId = sessionId.replace(/^chat:/, '').replace(/^orca_session_id:/, '').trim()
      if (!bot || !bareId) return { ok: false, error: '缺少 bot 名称或会话编号' }
      const res = await run(
        ['bot', 'chats', 'open', `--chat=${bareId}`, `--bot=${bot}`, '--focus', '--json'],
        10000,
        tmpdir()
      )
      if (!res.ok) {
        return { ok: false, error: res.error || '打开 bot 对话失败' }
      }
      const focused = (res.result as { focused?: boolean } | null)?.focused
      if (focused !== true) {
        return { ok: false, error: 'bot 对话已打开但未获得焦点' }
      }
      return { ok: true }
    },

    async focusSession(session: LiveSession): Promise<{ ok: boolean; message?: string }> {
      if (session.kind !== 'terminal') return { ok: false, message: '该会话不是终端' }
      const selector = /^(?:folder:|id:|identity:)/.test(session.worktreeId) ? session.worktreeId : `id:${session.worktreeId}`
      const list = await run(['terminal', 'list', '--worktree', selector, '--json'])
      const terminals = (list.result as { terminals?: RawTerminalRow[] } | undefined)?.terminals
      const terminal = list.ok && Array.isArray(terminals) ? terminals.find((row) =>
        row.connected === true && row.ptyId && row.worktreeId === session.worktreeId &&
        row.tabId && row.leafId && `${row.tabId}:${row.leafId}` === session.paneKey
      ) : undefined
      if (!terminal?.handle) return { ok: false, message: '找不到仍连接的终端标签，请在原工作区确认' }
      const focused = await run(['terminal', 'switch', '--terminal', terminal.handle, '--json'])
      const receipt = (focused.result as { focus?: { handle?: string; tabId?: string; navigated?: boolean } } | undefined)?.focus
      return focused.ok && receipt?.navigated === true && receipt.handle === terminal.handle && receipt.tabId === terminal.tabId
        ? { ok: true }
        : { ok: false, message: focused.error || 'Orca 未确认已切换到原终端标签，请在原工作区手动打开' }
    },

    async sendReply(session: LiveSession, text: string): Promise<{ ok: boolean; message?: string }> {
      const body = text.trim()
      if (!body) return { ok: false, message: '请输入回复内容' }
      if (session.kind !== 'chat') {
        return { ok: false, message: '终端类智能体请点击「去查看」后在终端中回复' }
      }
      const res = await run(
        ['agent', 'send', '--json', '--id', formatSessionRef(session.id), `--text=${body}`],
        20000
      )
      if (!res.ok) {
        return { ok: false, message: res.error || '发送回复失败' }
      }
      return { ok: true, message: '已发送回复，状态已切回进行中' }
    },

    async readLatestReply(sessionId: string): Promise<{ ok: boolean; text: string; error?: string }> {
      const res = await run(['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', '100'])
      if (!res.ok) {
        return { ok: false, text: '', error: res.error || '读取对话记录失败' }
      }
      const entries = ((res.result as { entries?: { kind?: string; role?: string; text?: string }[] } | null)?.entries ?? [])
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]
        if (entry.kind === 'message' && entry.role === 'assistant' && entry.text?.trim()) {
          const full = entry.text.trim()
          // Stay safely below Orca's 16 KiB per-text render cap (UTF-8 Chinese chars are 3 bytes).
          const maxChars = 4000
          if (full.length > maxChars) {
            return {
              ok: true,
              text: `${full.slice(0, maxChars).trimEnd()}\n\n...（完整回复较长，请点击「去查看」回到原对话阅读全文）`
            }
          }
          return { ok: true, text: full }
        }
      }
      return { ok: true, text: '暂未读到助手正文回复。' }
    }
  }
}
