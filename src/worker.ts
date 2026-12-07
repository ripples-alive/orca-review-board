// Background worker for local.review-board:
// - Persists review states in orca.storage (`storage:own`)
// - Reconciles live Orca sessions on agent/workspace events and light background polling
// - Updates the Orca status bar badge and optionally sends desktop notifications
// - Answers panel RPC requests for complete, reopen, open workspace, reply detail, and quick reply
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  ActionResult,
  BoardSettingsView,
  BoardSnapshot,
  ChildTaskItem,
  LiveSession,
  FocusState,
  OpenCardResult,
  WorkspaceScopeSetting
} from './protocol'
import { bareSessionId, canCheckLocationClosure, createOrcaCliAdapter, type OrcaCliAdapter, type SessionCatalog } from './orcaCli'
import { buildGraph, canArchiveClosedTab, isActive, isArchived, isBlocked, workspaceKey } from './graph'
import { splitJson, utf8Bytes, VALUE_BUDGET } from './payload'
import { loadReviewStore, saveReviewStore } from './storage'
import {
  archiveRetainedCard,
  buildCards,
  buildChildCard,
  hashText,
  isWorkspaceHidden,
  markCardDone,
  markCardWorking,
  parseHiddenWorkspaces,
  reconcileSessions,
  reopenCardToReview,
  restoreGraph,
  type PersistedReviewStore
} from './state'

const CLOSE_TAB_SETTING = 'closeTabOnComplete'
const POLL_INTERVAL_MS = 15_000
const DEBOUNCE_MS = 400
const ACCESS_REFRESH_INTERVAL_MS = 2000

let injectedAdapter: OrcaCliAdapter | null = null
let activeStop: (() => void) | null = null

/** Test/check hook: inject a mock Orca CLI adapter so tests and `plugin check` never spawn real CLI processes. */
export function __setCliAdapterForTests(adapter: OrcaCliAdapter | null): void {
  injectedAdapter = adapter
}

export default function activate(orca: OrcaWorkerApi): void {
  // Defensive cleanup in case Orca re-activates without calling deactivate().
  activeStop?.()
  activeStop = null

  const cli = injectedAdapter ?? createOrcaCliAdapter()
  const isTestAdapter = injectedAdapter !== null

  let liveSessions: LiveSession[] = []
  let catalog: SessionCatalog | undefined
  let graph = buildGraph([])
  let revision = 0
  const boardParts = new Map<number, string[]>()
  let focusRevision = 0
  let openSequence = 0
  let navigation: Promise<unknown> = Promise.resolve()
  let focusEvent = 0
  let closureOffset = 0
  let activityRevision = 0
  const observedActivity = new Map<string, number>()
  const hostWorkspaceIds = new Map<string, string>()
  let workspaceHint: string | null = null
  let workspaceName: string | null = null
  let focusedId: string | null = null
  let exactFocusKnown = false
  let navigationFocus = false
  let currentFocus: FocusState = {
    focusRevision, workspaceKey: null, focusedWorktreeId: null,
    focusedWorkspace: null, focusedSessionId: null, activeCardId: null
  }
  let lastError: string | null = null
  let refreshedAt = 0
  let lastSnapshot: BoardSnapshot | null = null
  let lastPanelSnapshot: BoardSnapshot | null = null
  let initialSnapshot: Promise<BoardSnapshot> | undefined
  let nextAccessRefreshAt = 0
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let refreshInFlight: Promise<BoardSnapshot> | undefined
  let refreshPending = false
  let disposed = false

  // Serialize all read-modify-write mutations to storage.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  async function readSettings(): Promise<BoardSettingsView & { seedExistingDoneOnFirstRun: boolean }> {
    try {
      const [all, closeTabOnComplete] = await Promise.all([
        orca.settings.get(), orca.storage.get(CLOSE_TAB_SETTING)
      ])
      const scope: WorkspaceScopeSetting = all.workspaceScope === 'focused' ? 'focused' : 'all'
      return {
        workspaceScope: scope,
        showCompleted: all.showCompleted === true,
        showLastReply: all.showLastReply !== false,
        notifyOnReviewReady: all.notifyOnReviewReady === true,
        seedExistingDoneOnFirstRun: all.seedExistingDoneOnFirstRun !== false,
        closeTabOnComplete: closeTabOnComplete !== false,
        hiddenWorkspaces: parseHiddenWorkspaces(all.hiddenWorkspaces)
      }
    } catch {
      return {
        workspaceScope: 'all',
        showCompleted: false,
        showLastReply: true,
        notifyOnReviewReady: false,
        seedExistingDoneOnFirstRun: true,
        closeTabOnComplete: false,
        hiddenWorkspaces: []
      }
    }
  }

  function saveStore(store: PersistedReviewStore): Promise<PersistedReviewStore> {
    return saveReviewStore(orca.storage, store, liveSessions, graph)
  }

  async function loadStore(): Promise<PersistedReviewStore> {
    return loadReviewStore(orca.storage)
  }

  type WorkspaceContext = Awaited<ReturnType<typeof getWorkspaceContext>>
  function getWorkspaceContext() {
    return orca.host.call('workspace.readContext')
  }

  function applyHostContext(context: WorkspaceContext, fallback = false): void {
    const nextId = context?.workspaceId || (fallback ? catalog?.activeWorktreeId : null) || null
    const nextName = context?.displayName || liveSessions.find((s) => s.worktreeId === nextId)?.workspace || null
    if (nextId !== workspaceHint || (!nextId && nextName !== workspaceName)) {
      focusedId = null
      exactFocusKnown = false
      navigationFocus = false
    }
    workspaceHint = nextId
    workspaceName = nextName
    // Orca 1.4.293 still has no activeSurface. Only use this when the host supplies
    // a discriminated selection with stable identity.
    const surface = context && 'activeSurface' in context ? context.activeSurface : undefined
    if (!surface || typeof surface !== 'object' || !('kind' in surface)) return
    if (surface.kind === 'editor' || surface.kind === 'browser' || surface.kind === 'none') {
      exactFocusKnown = true
      navigationFocus = false
      focusedId = null
      return
    }
    const key = surface.kind === 'chat' && 'sessionId' in surface ? surface.sessionId : undefined
    const pane = surface.kind === 'terminal' && 'paneKey' in surface ? surface.paneKey : undefined
    if (typeof key !== 'string' && typeof pane !== 'string') return
    exactFocusKnown = true
    navigationFocus = false
    const matches = liveSessions.filter((session) => workspaceMatches(session, nextId) &&
      (typeof key === 'string' ? bareSessionId(session.nativeSessionId ?? session.id) === bareSessionId(key)
        : session.paneKey === pane || session.places?.includes(String(pane))))
    focusedId = matches.length === 1 ? matches[0].id : null
  }

  async function readHostFocus(fallback = false): Promise<WorkspaceContext | undefined> {
    const event = focusEvent
    try {
      const context = await getWorkspaceContext()
      if (event === focusEvent && !disposed) applyHostContext(context, fallback)
      return event === focusEvent ? context : undefined
    } catch {
      if (!workspaceHint && fallback && event === focusEvent) applyHostContext(null, true)
      return undefined
    }
  }

  function workspaceMatches(session: Pick<LiveSession, 'worktreeId'>, id: string | null | undefined): boolean {
    return Boolean(id && (session.worktreeId === id || `folder:${session.worktreeId}` === id ||
      hostWorkspaceIds.get(session.worktreeId) === id))
  }

  function focusFor(cards: BoardSnapshot['cards'], unresolvedBlocked: ChildTaskItem[]): FocusState {
    const visible = cards.filter((card) => card.bucket !== 'done')
    const focused = focusedId ? graph.nodes.get(focusedId) : undefined
    const member = focusedId ? graph.membership.get(focusedId) : undefined
    const rootId = member?.kind === 'child' ? member.root : focusedId
    const parent = visible.find((card) => card.id === rootId && (!card.unavailable || card.id !== focusedId))
    const knownWorkspace = focused && workspaceMatches(focused, workspaceHint) ? workspaceKey(focused) : null
    const matching = visible.filter((card) => !card.unavailable && (workspaceHint
      ? workspaceMatches(card, workspaceHint) && (knownWorkspace == null || card.workspaceKey === knownWorkspace)
      : workspaceName != null && card.workspace === workspaceName))
    const matchingKeys = new Set(matching.map((card) => card.workspaceKey))
    const workspace = knownWorkspace ?? (matchingKeys.size === 1 ? matching[0]?.workspaceKey ?? null : null)
    const includesChild = (root: BoardSnapshot['cards'][number]): boolean => {
      const pending = [...(root.children ?? [])]
      while (pending.length) {
        const child = pending.pop()
        if (child?.id === focusedId && !child.unavailable) return true
        if (child) pending.push(...child.children)
      }
      return false
    }
    const verified = Boolean(focused && !isArchived(focused) &&
      ((parent && (parent.id === focusedId || includesChild(parent))) ||
        unresolvedBlocked.some((card) => card.id === focusedId && !card.unavailable)))
    const workspaceCard = !exactFocusKnown && matchingKeys.size === 1 && matching.length === 1 ? matching[0].id : null
    const source: FocusState['source'] = verified ? navigationFocus ? 'navigation' : 'surface' : workspaceCard ? 'workspace' : null
    const next = {
      source,
      workspaceKey: workspace,
      focusedWorktreeId: workspaceHint,
      focusedWorkspace: workspaceName,
      focusedSessionId: verified ? focusedId : null,
      activeCardId: verified ? parent?.id ?? null : workspaceCard
    }
    if (Object.entries(next).some(([key, value]) => currentFocus[key as keyof typeof next] !== value)) {
      currentFocus = { ...next, focusRevision: ++focusRevision }
    }
    return currentFocus
  }

  async function updateStatusBar(counts: { review: number; working: number }): Promise<void> {
    try {
      if (counts.review > 0) {
        const suffix = counts.working > 0 ? ` / 进行中 ${counts.working}` : ''
        await orca.host.call('statusBar.update', {
          id: 'review-badge',
          text: `待审查 ${counts.review}${suffix}`,
          icon: 'bell',
          tone: 'warning',
          tooltip: `有 ${counts.review} 条对话等待你审查，点击打开审查看板`,
          visible: true
        })
      } else if (counts.working > 0) {
        await orca.host.call('statusBar.update', {
          id: 'review-badge',
          text: `进行中 ${counts.working}`,
          icon: 'activity',
          tone: 'accent',
          tooltip: `有 ${counts.working} 条对话正在运行，点击打开审查看板`,
          visible: true
        })
      } else {
        await orca.host.call('statusBar.update', {
          id: 'review-badge',
          text: '审查看板',
          icon: 'check',
          tone: 'success',
          tooltip: '当前没有待审查对话，点击打开审查看板',
          visible: true
        })
      }
    } catch {
      // Ignore status bar update errors in headless or test environments.
    }
  }

  async function buildSnapshot(store: PersistedReviewStore): Promise<BoardSnapshot> {
    const fullSettings = await readSettings()
    const { cards, workspaces, counts } = buildCards(store, liveSessions, fullSettings.hiddenWorkspaces, graph)
    const unresolvedBlocked = graph.issues.flatMap(({ session }) => {
      const node = graph.nodes.get(session)
      return node && isBlocked(node) && !isWorkspaceHidden(node.workspace, fullSettings.hiddenWorkspaces)
        ? [buildChildCard(node)] : []
    })
    return {
      cards,
      workspaces,
      revision: ++revision,
      unresolvedBlocked,
      focus: focusFor(cards, unresolvedBlocked),
      focusedWorkspace: workspaceName,
      warnings: [...(catalog?.warnings ?? []), ...(graph.issues.length ?
        [`有 ${graph.issues.length} 个委派会话尚无法确认归属，其中 ${graph.issues.filter(({ session }) => {
          const state = graph.nodes.get(session)?.rawState
          return state === 'blocked' || state === 'waiting'
        }).length} 个等待处理`] : [])],
      settings: {
        workspaceScope: fullSettings.workspaceScope,
        showCompleted: fullSettings.showCompleted,
        closeTabOnComplete: fullSettings.closeTabOnComplete,
        showLastReply: fullSettings.showLastReply,
        notifyOnReviewReady: fullSettings.notifyOnReviewReady,
        hiddenWorkspaces: fullSettings.hiddenWorkspaces
      },
      counts,
      refreshedAt,
      error: lastError
    }
  }

  function readSnapshot(): Promise<BoardSnapshot> {
    return serial(async () => buildSnapshot(await loadStore()))
  }

  function snapshotForPanel(snapshot: BoardSnapshot): BoardSnapshot {
    const json = JSON.stringify(snapshot)
    const id = snapshot.revision
    if (utf8Bytes(json) < VALUE_BUDGET || id === undefined) return snapshot
    let parts = boardParts.get(id)
    if (!parts) {
      parts = splitJson(json)
      boardParts.set(id, parts)
      if (boardParts.size > 4) {
        const oldest = boardParts.keys().next().value
        if (oldest !== undefined) boardParts.delete(oldest)
      }
    }
    return {
      revision: id, parts: parts.length, cards: [], workspaces: [], focusedWorkspace: null,
      settings: { ...snapshot.settings, hiddenWorkspaces: [] }, counts: snapshot.counts,
      refreshedAt: snapshot.refreshedAt, error: null
    }
  }

  function cacheSnapshot(snapshot: BoardSnapshot, broadcast = true): BoardSnapshot {
    if (lastPanelSnapshot && (snapshot.revision ?? 0) <= (lastPanelSnapshot.revision ?? 0)) {
      return lastPanelSnapshot
    }
    const previous = lastSnapshot
    lastSnapshot = snapshot
    lastPanelSnapshot = snapshotForPanel(snapshot)
    const content = ({ revision, refreshedAt, ...view }: BoardSnapshot) => JSON.stringify(view)
    if (broadcast && !disposed && (!previous ||
      (previous.refreshedAt === 0 && snapshot.refreshedAt > 0) || content(snapshot) !== content(previous))) {
      orca.panels.post('board.changed', lastPanelSnapshot)
    }
    return lastPanelSnapshot
  }

  async function publish(store: PersistedReviewStore): Promise<BoardSnapshot> {
    const snapshot = await buildSnapshot(store)
    const payload = cacheSnapshot(snapshot)
    await updateStatusBar(snapshot.counts)
    return payload
  }

  async function collectCatalog(): Promise<{
    scan: SessionCatalog
    archived: Map<string, 'closed' | 'released'>
    activityAtStart: number
    focusAtStart: number
    tabs: ReadonlyMap<string, 'open' | 'closed'>
  } | null> {
    const activityAtStart = activityRevision
    const focusAtStart = focusEvent
    try {
      const prior = await serial(loadStore)
      const scan = await cli.scan(Object.values(prior.records).flatMap((record) =>
        record.session ? [{ session: record.session, edge: record.edge, humanReplyAt: record.pendingReplyAt }] : []))
      const listed = new Set(scan.sessions.map((session) => session.id))
      const currentBot = [...scan.sessions, ...Object.values(prior.records).flatMap((record) =>
        record.session && !listed.has(record.id) && !record.archivedBy ? [record.session] : [])
      ].filter((session) => session.botName && session.botHome === false &&
        session.worktreeId === scan.activeWorktreeId && (session.hostId || 'local') === 'local')
      const tabs = currentBot.length
        ? await cli.readBotTabStates(currentBot).catch(() => new Map<string, 'open' | 'closed'>())
        : new Map<string, 'open' | 'closed'>()
      const archived = new Map<string, 'closed' | 'released'>()
      const missing = Object.values(prior.records).flatMap((record) => {
        const session = record.session
        if (!session || listed.has(session.id) || record.archivedBy) return []
        if (scan.released.get(session.id) && scan.released.get(session.id) === session.scope) {
          archived.set(session.id, 'released')
          return []
        }
        return canCheckLocationClosure(session) && scan.canCheckClosure(session) ? [session] : []
      })
      const count = Math.min(8, missing.length)
      const batch = Array.from({ length: count }, (_, i) => missing[(closureOffset + i) % missing.length])
      closureOffset = missing.length ? (closureOffset + count) % missing.length : 0
      for (let i = 0; i < batch.length; i += 4) {
        await Promise.all(batch.slice(i, i + 4).map(async (session) => {
          if (await cli.getSessionLocation(session) === 'closed') archived.set(session.id, 'closed')
        }))
      }
      return { scan, archived, activityAtStart, focusAtStart, tabs }
    } catch (err) {
      lastError = err instanceof Error ? err.message : '读取 Orca 会话列表失败'
      return null
    }
  }

  async function commitRefresh(result: Awaited<ReturnType<typeof collectCatalog>>): Promise<BoardSnapshot> {
    const fullSettings = await readSettings()
    const prevStore = await loadStore()
    if (!result) {
      if (refreshedAt === 0) graph = restoreGraph(prevStore, [], [], Date.now(), false)
      return cacheSnapshot(await buildSnapshot(prevStore))
    }
    catalog = result.scan
    lastError = null
    liveSessions = catalog.sessions.map((session) => {
      if (!session.botName || session.botHome !== false || !canArchiveClosedTab(session)) return session
      const lastActivity = Math.max(observedActivity.get(session.paneKey) ?? 0,
        observedActivity.get(bareSessionId(session.nativeSessionId ?? session.id)) ?? 0)
      if (lastActivity > result.activityAtStart) return session
      const presence = focusEvent === result.focusAtStart ? result.tabs.get(session.id) : undefined
      const previous = prevStore.records[session.id]
      const sameClosedTurn = previous?.archivedBy === 'closed' && previous.session?.scope === session.scope &&
        previous.session?.updatedAt === session.updatedAt && previous.inputRevision === session.inputRevision &&
        previous.lastReplyHash === hashText(session.lastAssistantMessage)
      return presence === 'closed' || (presence !== 'open' && sameClosedTurn)
        ? { ...session, availability: 'closed' } : session
    })
    if (!workspaceHint && catalog.activeWorktreeId) applyHostContext(null, true)
    const now = Date.now()
    const local = catalog.coverage.get('local')
    if (focusEvent === result.focusAtStart) {
      const liveIds = new Set(liveSessions.map((session) => session.id))
      for (const [id, presence] of result.tabs) {
        const session = prevStore.records[id]?.session
        if (session && presence === 'closed' && !liveIds.has(id) && canArchiveClosedTab(session)) {
          result.archived.set(id, 'closed')
        }
      }
    }
    const settledClosures = new Map([...result.archived].filter(([id]) => {
      const session = prevStore.records[id]?.session
      if (!session) return false
      // A status event after the scan started can be a fast reopen of this same session.
      return Math.max(observedActivity.get(session.paneKey) ?? 0,
        observedActivity.get(bareSessionId(session.nativeSessionId ?? id)) ?? 0) <= result.activityAtStart
    }))
    graph = restoreGraph(prevStore, liveSessions, catalog.edges, now,
      local?.get('agents') === 'complete' && local?.get('worktrees') === 'complete', settledClosures)
    for (const [key, seen] of observedActivity) if (seen <= result.activityAtStart) observedActivity.delete(key)
    const { store: nextStore, newlyInReview } = reconcileSessions(prevStore, liveSessions, {
      now,
      seedExistingDoneOnFirstRun: fullSettings.seedExistingDoneOnFirstRun
    }, graph)
    const saved = await saveStore(nextStore)
    refreshedAt = now

    if (fullSettings.notifyOnReviewReady && newlyInReview.length > 0) {
      const visibleNew = newlyInReview.filter((s) => !isWorkspaceHidden(s.workspace, fullSettings.hiddenWorkspaces))
      if (visibleNew.length === 1) {
        const one = visibleNew[0]
        void orca.host
          .call('notifications.show', {
            title: `待你审查：${one.title}`,
            body: `工作区「${one.workspace}」已回复，等待你确认。`
          })
          .catch(() => undefined)
      } else if (visibleNew.length > 1) {
        void orca.host
          .call('notifications.show', {
            title: `有 ${visibleNew.length} 条新回复待你审查`,
            body: visibleNew
              .slice(0, 3)
              .map((s) => s.title)
              .join('、')
          })
          .catch(() => undefined)
      }
    }

    return publish(saved)
  }

  function refresh(): Promise<BoardSnapshot> {
    if (refreshInFlight) return refreshInFlight
    refreshInFlight = Promise.all([collectCatalog(), readHostFocus(true)])
      .then(([result]) => serial(() => commitRefresh(result)))
      .finally(() => {
        nextAccessRefreshAt = performance.now() + ACCESS_REFRESH_INTERVAL_MS
        refreshInFlight = undefined
        if (refreshPending && !disposed) {
          refreshPending = false
          void refresh().catch(reportBackgroundError)
        }
      })
    return refreshInFlight
  }

  function reportBackgroundError(error: unknown): void {
    orca.log(`审查看板同步失败：${String(error)}`)
  }

  function enqueueCoalescedRefresh(): void {
    if (disposed) return
    if (refreshInFlight) refreshPending = true
    else void refresh().catch(reportBackgroundError)
  }

  function scheduleRefresh(): void {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      enqueueCoalescedRefresh()
    }, DEBOUNCE_MS)
  }

  function refreshOnAccess(): void {
    if (!refreshInFlight && performance.now() >= nextAccessRefreshAt) enqueueCoalescedRefresh()
  }

  function getCachedBoard(): BoardSnapshot | Promise<BoardSnapshot> {
    if (lastPanelSnapshot) {
      refreshOnAccess()
      return lastPanelSnapshot
    }
    initialSnapshot ??= serial(async () => {
      if (lastPanelSnapshot) return lastPanelSnapshot
      const store = await loadStore()
      graph = restoreGraph(store, [], [], Date.now(), false)
      return cacheSnapshot(await buildSnapshot(store), false)
    }).then((snapshot) => {
      refreshOnAccess()
      return snapshot
    }).finally(() => { initialSnapshot = undefined })
    return initialSnapshot
  }

  orca.panels.handle('board.get', (input) => {
    if (!input?.refresh) return getCachedBoard()
    if (navigationFocus) {
      navigationFocus = false
      focusedId = null
    }
    return refresh()
  })

  orca.panels.handle('board.readPart', ({ revision, index }) => boardParts.get(revision)?.[index] ?? null)

  orca.panels.handle('board.setCloseTabOnComplete', async ({ checked }) => serial(async () => {
    if (typeof checked !== 'boolean') throw new Error('无法读取关闭标签设置')
    await orca.storage.set(CLOSE_TAB_SETTING, checked)
    return publish(await loadStore())
  }))

  const closedNotice = '该对话标签已关闭，已自动确认完成'

  function recordClosedTab(store: PersistedReviewStore, session: LiveSession): PersistedReviewStore {
    const closed: LiveSession = { ...session, availability: 'closed' }
    liveSessions = liveSessions.map((item) => item.id === session.id ? closed : item)
    graph = buildGraph([...graph.nodes.values()].map((item) => item.id === session.id ? closed : item),
      [...graph.edges.values()], catalog?.edges ?? [])
    const next = markCardDone(store, closed, Date.now())
    const record = next.records[session.id]
    record.archivedBy = 'closed'
    record.session = { ...closed, prompt: undefined, lastAssistantMessage: '' }
    return next
  }

  orca.panels.handle('card.complete', async ({ id }): Promise<ActionResult> => {
    if (refreshedAt === 0 && !lastError) await refresh()
    return serial(async () => {
      const store = await loadStore()
      const card = (await buildSnapshot(store)).cards.find((item) => item.id === id)
      if (!card || card.bucket === 'done') return { ok: false, message: '没有可归档的待审记录' }
      const session = liveSessions.find((s) => s.id === id)
      if (card.needsDecision || card.activeChildCount > 0 ||
          (card.bucket === 'working' && !card.unavailable && session?.rawState !== 'working')) {
        return { ok: false, message: '任务仍在进行或等待处理' }
      }
      const record = store.records[id]
      if (!session && !record) return { ok: false, message: '找不到该对话' }
      const next = session && !card.unavailable ? markCardDone(store, session, Date.now()) :
        record ? archiveRetainedCard(store, record, Date.now()) : null
      if (!next) return { ok: false, message: '找不到可归档的对话记录' }
      const saved = await saveStore(next)
      if (!session || card.unavailable || !(await readSettings()).closeTabOnComplete) {
        return { ok: true, snapshot: await publish(saved) }
      }
      if (session.botHome === true || isActive(session)) {
        return { ok: true, message: session.botHome === true ? '已确认完成。保留 Bot 主聊天' : '已确认完成。保留正在运行的标签',
          snapshot: await publish(saved) }
      }
      const activity = activityRevision
      const focus = focusEvent
      const open = openSequence
      const stillCurrent = () => !disposed && focusEvent === focus && activityRevision === activity && openSequence === open
      const status = await cli.closeSessionTab(session, stillCurrent).catch(() => 'unknown')
      if (status === 'closed') {
        const archived = recordClosedTab(next, session)
        return { ok: true, message: '已确认完成并关闭标签', snapshot: await publish(await saveStore(archived)) }
      }
      return { ok: true, snapshot: await publish(saved), message: status === 'other-workspace'
        ? '已确认完成。该标签位于其他工作区，未自动关闭' : '已确认完成。未能核实并关闭标签' }
    })
  })

  orca.panels.handle('card.reopen', async ({ id }): Promise<ActionResult> => {
    if (refreshedAt === 0) await refresh()
    return serial(async () => {
      const session = liveSessions.find((s) => s.id === id && !isArchived(s))
      const store = await loadStore()
      const card = (await buildSnapshot(store)).cards.find((item) => item.id === id)
      if (!session || !card || card.bucket !== 'done' || card.unavailable) {
        return { ok: false, message: '该对话已关闭、正在进行或不属于根任务' }
      }
      const next = reopenCardToReview(store, session, Date.now())
      return { ok: true, snapshot: await publish(await saveStore(next)) }
    })
  })

  async function findHostWorkspace(session: LiveSession) {
    const { workspaces, truncated } = await orca.host.call('workspace.list')
    if (truncated) return undefined
    const matches = workspaces.filter((workspace) => (workspace.hostId || 'local') === (session.hostId || 'local') &&
      (workspaceMatches(session, workspace.id) || (workspace.kind === 'worktree' && workspace.projectId &&
        `${workspace.projectId}::${workspace.path}` === session.worktreeId)))
    return matches.length === 1 ? matches[0] : undefined
  }

  orca.panels.handle('card.open', ({ id, requestId }): Promise<OpenCardResult> => {
    const sequence = ++openSequence
    const initialEvent = focusEvent
    const initialWorkspace = workspaceHint
    const current = () => sequence === openSequence && !disposed
    const result = (kind: Exclude<OpenCardResult['kind'], 'focused'>, message: string, snapshot?: BoardSnapshot): OpenCardResult =>
      ({ kind, requestId, ok: false, focus: snapshot?.focus ?? currentFocus, message,
        ...(snapshot ? { snapshot: snapshot.parts ? snapshot : snapshotForPanel(snapshot) } : {}) })
    const superseded = () => result('superseded', '已选择另一条对话')
    const open = async (): Promise<OpenCardResult> => {
      if (!current()) return superseded()
      if (refreshedAt === 0) await refresh()
      const session = graph.nodes.get(id)
      const start = await readSnapshot()
      const pending = start.cards.filter((card) => card.bucket !== 'done' && card.id !== id).flatMap((card) => card.children ?? [])
      let visible = start.cards.some((card) => card.id === id && card.bucket !== 'done' && !card.unavailable) ||
        Boolean(start.unresolvedBlocked?.some((card) => card.id === id && !card.unavailable))
      while (!visible && pending.length) {
        const child = pending.pop()
        if (!child) break
        visible = child.id === id && !child.unavailable
        pending.push(...child.children)
      }
      if (!current()) return superseded()
      if (!session) return result('unverified', '暂时无法定位该对话', start)
      if (isArchived(session)) return result('closed', '该对话标签已关闭', start)
      if (!visible) return result('unverified', '暂时无法定位该对话', start)
      const archiveIfClosed = async (stillCurrent: () => boolean) => serial(async () => {
        const stored = await loadStore()
        const latest = graph.nodes.get(id)
        if (!stillCurrent() || latest !== session || isActive(latest)) return undefined
        const next = recordClosedTab(stored, latest)
        return publish(await saveStore(next))
      })
      if (session.botName && session.botHome !== true) {
        let context = await readHostFocus()
        if (!current()) return superseded()
        if (!workspaceMatches(session, context?.workspaceId)) {
          const target = await findHostWorkspace(session)
          if (!current()) return superseded()
          if (!target || (focusEvent !== initialEvent && workspaceHint !== initialWorkspace)) {
            return result('unverified', '无法唯一定位 Bot 工作区内的支线标签')
          }
          hostWorkspaceIds.set(session.worktreeId, target.id)
          await orca.host.call('workspace.open', { workspaceId: target.id })
          context = await readHostFocus()
        }
        if (!current()) return superseded()
        if (!workspaceMatches(session, context?.workspaceId)) return result('unverified', 'Orca 尚未确认目标 Bot 工作区')
        const event = focusEvent
        const activity = activityRevision
        const stillCurrent = () => current() && focusEvent === event && activityRevision === activity
        const status = await cli.selectBotSideChat(session, stillCurrent)
        if (!stillCurrent()) return superseded()
        if (status === 'closed') {
          const snap = await archiveIfClosed(stillCurrent)
          return snap ? result('closed', closedNotice, snap) : result('unverified', '暂时无法确认标签是否关闭')
        }
        if (status !== 'focused') return result('unverified', '暂时无法核实 Bot 支线标签')
        await readHostFocus()
        if (!stillCurrent() || !workspaceMatches(session, workspaceHint)) return superseded()
        if (exactFocusKnown && focusedId !== id) return result('unverified', 'Orca 未确认 Bot 支线标签获得焦点')
        focusedId = id
        navigationFocus = !exactFocusKnown
        const snap = await readSnapshot()
        if (!stillCurrent()) return superseded()
        if (snap.focus?.focusedSessionId !== id) return result('unverified', 'Orca 未确认 Bot 支线标签获得焦点', snap)
        return { kind: 'focused', ok: true, requestId, focus: snap.focus, snapshot: cacheSnapshot(snap) }
      }
      const activity = activityRevision
      const location = await cli.getSessionLocation(session)
      if (!current()) return superseded()
      if (location === 'closed') {
        if (!canCheckLocationClosure(session) || !catalog?.canCheckClosure(session)) {
          return result('unverified', '暂时无法确认标签是否关闭')
        }
        const snap = await archiveIfClosed(() => current() && activityRevision === activity)
        return current() ? snap ? result('closed', closedNotice, snap) :
          result('unverified', '暂时无法确认标签是否关闭') : superseded()
      }
      if (location !== 'located') return result('unverified', '暂时无法确认对话位置')

      if (focusEvent !== initialEvent && workspaceHint !== initialWorkspace) return superseded()
      const priorFocus = focusEvent
      const native = session.kind === 'terminal' ? await cli.focusSession(session, current) :
        session.botName ? await cli.focusBotChat(session, current) : null
      if (!current()) return superseded()

      let confirmed = false
      let workspaceOnly = false
      let message = native?.message || 'Orca 未确认目标对话，请在原工作区查看'
      let target: Awaited<ReturnType<typeof findHostWorkspace>>
      if (native) {
        const context = await readHostFocus()
        if (!current()) return superseded()
        workspaceOnly = workspaceMatches(session, context?.workspaceId)
        if (!workspaceOnly && context?.workspaceId && context.workspaceId !== initialWorkspace) {
          target = await findHostWorkspace(session)
          if (!current()) return superseded()
          workspaceOnly = context.workspaceId === target?.id
          if (workspaceOnly && target) hostWorkspaceIds.set(session.worktreeId, target.id)
        }
        if ((focusEvent !== priorFocus || (context?.workspaceId && context.workspaceId !== initialWorkspace)) &&
            (!workspaceOnly || workspaceHint !== context?.workspaceId)) return superseded()
        confirmed = native.ok && (!exactFocusKnown || focusedId === id)
        if (confirmed) {
          workspaceHint = workspaceOnly ? context?.workspaceId ?? session.worktreeId : session.worktreeId
          workspaceName = session.workspace
          focusedId = id
          navigationFocus = !exactFocusKnown
        }
      }

      if (!confirmed) {
        target ??= await findHostWorkspace(session)
        if (!current()) return superseded()
        if (!target) return result(workspaceOnly ? 'workspace-only' : 'unverified',
          workspaceOnly ? message : '无法唯一定位目标工作区', await readSnapshot())
        const targetId = target.id
        if (focusEvent !== initialEvent && workspaceHint !== targetId && workspaceHint !== initialWorkspace) return superseded()
        hostWorkspaceIds.set(session.worktreeId, targetId)
        if (navigationFocus) {
          focusedId = null
          navigationFocus = false
        }
        await orca.host.call('workspace.open', { workspaceId: targetId })
        workspaceOnly = false
        for (let i = 0; i < 3 && current(); i += 1) {
          if (workspaceMatches(session, (await readHostFocus())?.workspaceId)) {
            workspaceOnly = true
            break
          }
          if (i < 2) await new Promise((resolve) => setTimeout(resolve, 120))
        }
        if (current() && !session.botName && session.kind === 'chat') {
          // 1.4.293 can acknowledge workspace.open without changing the visible workspace.
          // A scoped Jump result can select the existing chat from either workspace.
          const canSelect = () => current() &&
            (workspaceMatches(session, workspaceHint) || (!workspaceOnly && workspaceHint === initialWorkspace))
          let selected = false
          if (canSelect() && await cli.getSessionLocation(session) === 'located' && canSelect()) {
            selected = await cli.selectNativeChat(session, canSelect, workspaceOnly)
            await readHostFocus()
          }
          workspaceOnly = workspaceMatches(session, workspaceHint)
          confirmed = workspaceOnly && (exactFocusKnown ? focusedId === id : selected)
          if (confirmed && !exactFocusKnown) {
            focusedId = id
            navigationFocus = true
          }
        }
        if (workspaceOnly) message = `已切到工作区「${session.workspace}」，Orca 尚未确认目标标签获得焦点`
      }
      if (!current()) return superseded()
      const snap = await readSnapshot()
      if (!current()) return superseded()
      if (!confirmed || snap.focus?.focusedSessionId !== id) {
        return result(workspaceOnly ? 'workspace-only' : 'unverified', message, snap)
      }
      return { kind: 'focused', ok: true, requestId, focus: snap.focus, snapshot: cacheSnapshot(snap) }
    }
    const queued = navigation.then(open).catch((error) => {
      orca.log(`打开原生会话失败：${String(error)}`)
      return current() ? result('unverified', 'Orca 未能打开目标对话') : superseded()
    })
    navigation = queued
    return queued
  })

  orca.panels.handle('card.reply', async ({ id, text }): Promise<ActionResult> => {
    if (refreshedAt === 0) await refresh()
    return serial(async () => {
      const original = liveSessions.find((s) => s.id === id && !isArchived(s))
      const member = graph.membership.get(id)
      if (!member || member.kind === 'unresolved') return { ok: false, message: '该对话暂未确认归属' }
      if (!original) return { ok: false, message: '该对话已关闭或不存在' }
      const sent = await cli.sendReply(original, text)
      if (!sent.ok) return sent
      const now = Date.now()
      // Pass ORIGINAL session to markCardWorking so pre-reply updatedAt and replyHash are preserved.
      const nextStore = markCardWorking(await loadStore(), original, now)
      const working: LiveSession = { ...original, rawState: 'working', updatedAt: now, stateStartedAt: now }
      liveSessions = liveSessions.map((session) => session.id === id ? working : session)
      graph = buildGraph([...graph.nodes.values()].map((session) => session.id === id ? working : session),
        [...graph.edges.values()], catalog?.edges ?? [])
      const snapshot = await publish(await saveStore(nextStore))
      return { ok: true, ...(sent.message ? { message: sent.message } : {}), snapshot }
    })
  })

  orca.panels.handle('card.detail', async ({ id }) => {
    const session = liveSessions.find((s) => s.id === id && !isArchived(s))
    return session ? cli.readLatestReply(session) : { ok: false, text: '', error: '该对话暂不可用' }
  })

  orca.commands.register('refresh', async () => {
    const snap = await refresh()
    return `待审查 ${snap.counts.review}，进行中 ${snap.counts.working}`
  })

  const subAgent = orca.events.on('agent.status.changed', (event) => {
    activityRevision += 1
    if (event.sessionId) observedActivity.set(bareSessionId(event.sessionId), activityRevision)
    if (event.paneKey) observedActivity.set(event.paneKey, activityRevision)
    scheduleRefresh()
  })

  const subWs = orca.events.on('workspace.changed', (event) => {
    focusEvent += 1
    applyHostContext(event.context)
    if (lastSnapshot) {
      const focus = focusFor(lastSnapshot.cards, lastSnapshot.unresolvedBlocked ?? [])
      if (focus !== lastSnapshot.focus) {
        cacheSnapshot({ ...lastSnapshot, revision: ++revision, focus, focusedWorkspace: workspaceName })
      }
    }
  })

  const subSettings = orca.settings.onDidChange(() => {
    void serial(async () => publish(await loadStore()))
  })

  if (!isTestAdapter) {
    void Promise.resolve(getCachedBoard()).catch(reportBackgroundError)
    pollTimer = setInterval(() => {
      enqueueCoalescedRefresh()
    }, POLL_INTERVAL_MS)
  }

  activeStop = () => {
    disposed = true
    if (debounceTimer) clearTimeout(debounceTimer)
    if (pollTimer) clearInterval(pollTimer)
    subAgent.dispose()
    subWs.dispose()
    subSettings.dispose()
  }
}

export function deactivate(): void {
  activeStop?.()
  activeStop = null
}
