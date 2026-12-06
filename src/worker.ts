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
  LiveSession,
  WorkspaceScopeSetting
} from './protocol'
import { createOrcaCliAdapter, type OrcaCliAdapter } from './orcaCli'
import {
  buildCards,
  isWorkspaceHidden,
  markCardDone,
  markCardWorking,
  markRetainedCardDone,
  normalizeStore,
  parseHiddenWorkspaces,
  reconcileSessions,
  reopenCardToReview,
  shouldRetainMissingReview,
  type PersistedReviewStore
} from './state'

const STORE_KEY = 'review-store-v1'
const DEFAULT_POLL_SECONDS = 30
const DEBOUNCE_MS = 400

/** Status events stay responsive; polling is only a fallback and backs off while idle. */
export function backgroundPollDelay(hasWorkingSessions: boolean, intervalSeconds: unknown): number {
  const seconds = typeof intervalSeconds === 'number' && Number.isFinite(intervalSeconds)
    ? Math.min(300, Math.max(15, intervalSeconds))
    : DEFAULT_POLL_SECONDS
  return Math.max(hasWorkingSessions ? 0 : 120_000, seconds * 1000)
}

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
  let focusedWorkspace: string | null = null
  let lastError: string | null = null
  let warnings: string[] = []
  let refreshedAt = 0
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let nextPollDelayMs = DEFAULT_POLL_SECONDS * 1000
  let refreshInFlight = false
  let refreshPending = false
  let disposed = false

  // Serialize all read-modify-write mutations to storage.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  async function readSettings(): Promise<BoardSettingsView & { seedExistingDoneOnFirstRun: boolean; pollIntervalSeconds: unknown }> {
    try {
      const all = await orca.settings.get()
      const scope: WorkspaceScopeSetting = all.workspaceScope === 'focused' ? 'focused' : 'all'
      return {
        workspaceScope: scope,
        showCompleted: all.showCompleted === true,
        showLastReply: all.showLastReply !== false,
        notifyOnReviewReady: all.notifyOnReviewReady === true,
        seedExistingDoneOnFirstRun: all.seedExistingDoneOnFirstRun !== false,
        pollIntervalSeconds: all.pollIntervalSeconds,
        hiddenWorkspaces: parseHiddenWorkspaces(all.hiddenWorkspaces)
      }
    } catch {
      return {
        workspaceScope: 'all',
        showCompleted: false,
        showLastReply: true,
        notifyOnReviewReady: false,
        seedExistingDoneOnFirstRun: true,
        pollIntervalSeconds: DEFAULT_POLL_SECONDS,
        hiddenWorkspaces: []
      }
    }
  }

  async function loadStore(): Promise<PersistedReviewStore> {
    return normalizeStore(await orca.storage.get(STORE_KEY))
  }

  async function readFocusedWorkspace(): Promise<string | null> {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      return ctx?.displayName || null
    } catch {
      return null
    }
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
    const { cards, workspaces, counts } = buildCards(store, liveSessions, fullSettings.hiddenWorkspaces)
    return {
      cards,
      workspaces,
      focusedWorkspace,
      settings: {
        workspaceScope: fullSettings.workspaceScope,
        showCompleted: fullSettings.showCompleted,
        showLastReply: fullSettings.showLastReply,
        notifyOnReviewReady: fullSettings.notifyOnReviewReady,
        hiddenWorkspaces: fullSettings.hiddenWorkspaces
      },
      counts,
      refreshedAt,
      error: lastError,
      warnings
    }
  }

  async function publish(store: PersistedReviewStore): Promise<BoardSnapshot> {
    const snapshot = await buildSnapshot(store)
    await updateStatusBar(snapshot.counts)
    orca.panels.post('board.changed', snapshot)
    return snapshot
  }

  async function refreshInternal(push = true): Promise<BoardSnapshot> {
    const fullSettings = await readSettings()
    focusedWorkspace = await readFocusedWorkspace()
    let fetchFailed = false
    try {
      liveSessions = await cli.listSessions()
      warnings = cli.getWarnings?.() ?? []
      lastError = null
    } catch (err) {
      fetchFailed = true
      lastError = (err as Error).message || '读取 Orca 会话列表失败'
      orca.log(`listSessions failed: ${lastError}`)
    }

    const prevStore = await loadStore()
    if (fetchFailed) {
      // Do not reconcile, mutate storage, or bump refreshedAt when CLI listing fails.
      const snapshot = await buildSnapshot(prevStore)
      nextPollDelayMs = backgroundPollDelay(true, fullSettings.pollIntervalSeconds)
      if (push) orca.panels.post('board.changed', snapshot)
      if (!refreshInFlight) scheduleNextPoll()
      return snapshot
    }

    const sessionListComplete = cli.hasCompleteSessionList()
    const closedSessionIds = new Set<string>()
    if (sessionListComplete) {
      const present = new Set(liveSessions.map((session) => session.id))
      const missing = Object.values(prevStore.records).filter((record) =>
        !present.has(record.id) && shouldRetainMissingReview(record)
      )
      for (let offset = 0; offset < missing.length; offset += 8) {
        await Promise.all(missing.slice(offset, offset + 8).map(async ({ id }) => {
          if (await cli.getSessionLocation(id) === 'closed') closedSessionIds.add(id)
        }))
      }
    }
    const now = Date.now()
    const { store: nextStore, newlyInReview } = reconcileSessions(prevStore, liveSessions, {
      now,
      seedExistingDoneOnFirstRun: fullSettings.seedExistingDoneOnFirstRun,
      sessionListComplete,
      closedSessionIds
    })
    await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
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

    const snapshot = await buildSnapshot(nextStore)
    const hasWorkingSessions = liveSessions.some((session) =>
      session.rawState === 'working' || nextStore.records[session.id]?.bucket === 'working'
    )
    nextPollDelayMs = backgroundPollDelay(hasWorkingSessions, fullSettings.pollIntervalSeconds)
    await updateStatusBar(snapshot.counts)
    if (push) orca.panels.post('board.changed', snapshot)
    if (!refreshInFlight) scheduleNextPoll()
    return snapshot
  }

  function reportBackgroundError(err: unknown): void {
    if (disposed) return
    lastError = err instanceof Error ? err.message : String(err)
    orca.log(`review board refresh failed: ${lastError}`)
  }

  function scheduleNextPoll(): void {
    if (disposed || isTestAdapter) return
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = setTimeout(() => {
      pollTimer = null
      enqueueCoalescedRefresh()
    }, nextPollDelayMs)
  }

  function enqueueCoalescedRefresh(): void {
    if (disposed) return
    if (refreshInFlight) {
      refreshPending = true
      return
    }
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = null
    refreshInFlight = true
    void serial(() => refreshInternal(true)).catch(reportBackgroundError).finally(() => {
      refreshInFlight = false
      if (refreshPending && !disposed) {
        refreshPending = false
        enqueueCoalescedRefresh()
      } else {
        scheduleNextPoll()
      }
    })
  }

  function scheduleRefresh(): void {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      enqueueCoalescedRefresh()
    }, DEBOUNCE_MS)
  }

  orca.panels.handle('board.get', (input) =>
    serial(async () => {
      if (input?.refresh || refreshedAt === 0) {
        return refreshInternal(false)
      }
      focusedWorkspace = await readFocusedWorkspace()
      const store = await loadStore()
      const snapshot = await buildSnapshot(store)
      await updateStatusBar(snapshot.counts)
      return snapshot
    })
  )

  orca.panels.handle('card.complete', ({ id }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const session = liveSessions.find((s) => s.id === id)
      const store = await loadStore()
      if (!session) {
        const record = store.records[id]
        if (!record || record.bucket === 'done') return { ok: false, message: '没有可归档的待审记录' }
        const nextStore = markRetainedCardDone(store, id, Date.now())
        await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
        const snapshot = await publish(nextStore)
        return { ok: true, message: '已归档保留的待审记录', snapshot }
      }
      if (session.rawState === 'blocked' || session.rawState === 'waiting') {
        return { ok: false, message: '该对话正在等你拍板处理，请先点「去查看」回复或放行' }
      }
      const nextStore = markCardDone(store, session, Date.now())
      await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
      const snapshot = await publish(nextStore)
      return { ok: true, message: '已确认完成', snapshot }
    })
  )

  orca.panels.handle('card.reopen', ({ id }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const session = liveSessions.find((s) => s.id === id)
      if (!session) return { ok: false, message: '该对话已关闭或不存在' }
      const nextStore = reopenCardToReview(await loadStore(), session, Date.now())
      await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
      const snapshot = await publish(nextStore)
      return { ok: true, message: '已移回待我审查', snapshot }
    })
  )

  // Keep `card.open` outside `serial()` so slow UI tab focus never blocks complete/reply/refresh actions.
  orca.panels.handle('card.open', async ({ id }): Promise<ActionResult> => {
    if (refreshedAt === 0) await serial(() => refreshInternal(false))
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: '该对话已关闭或不存在' }
    const location = await cli.getSessionLocation(id)
    if (location === 'closed') {
      const snapshot = await serial(() => refreshInternal(false))
      return { ok: false, message: '该对话标签已关闭', snapshot }
    }
    if (location !== 'located') return { ok: false, message: '暂时无法确认对话位置，请刷新后再试' }
    if (session.kind === 'terminal') return cli.focusSession(session)

    // Never auto-complete on open: card stays in Review until user replies or confirms done.
    if (session.botName) {
      const botFocused = await cli.focusBotChat(session.botName, session.id)
      if (botFocused.ok) {
        return { ok: true }
      }
      orca.log(`focusBotChat fallback (${session.botName}/${session.id}): ${botFocused.error || 'failed'}`)
    }
    if (cli.focusChatSession) {
      // The adapter owns the workspace-scoped safety checks; never retry an ambiguous title unscoped.
      const focused = await cli.focusChatSession(session)
      return focused.ok
        ? { ok: true }
        : { ok: false, message: focused.error || '无法确定目标对话，请在原工作区中手动选择' }
    }
    let openedWorkspace = false
    try {
      const listed = await orca.host.call('workspace.list')
      const exact = listed.workspaces.find((w) => w.id === session.worktreeId || w.id === `folder:${session.worktreeId}`)
      const candidates = listed.workspaces.filter(
        (w) => w.name === session.workspace && Boolean(session.repo) && w.project === session.repo
      )
      const target = exact ?? (candidates.length === 1 ? candidates[0] : undefined)
      if (target) {
        await orca.host.call('workspace.open', { workspaceId: target.id })
        openedWorkspace = true
      }
    } catch (err) {
      orca.log(`workspace.open failed: ${(err as Error).message}`)
    }

    // Only use the conservative exact-title fallback after confirming the workspace.
    if (openedWorkspace) {
      const tabFocus = await cli.focusNativeChatTab(session.title, { initialDelayMs: 180, session })
      if (tabFocus.ok) return { ok: true }
      orca.log(`focusNativeChatTab fallback (${session.title}): ${tabFocus.error || 'not found'}`)
    }

    if (openedWorkspace) {
      return {
        ok: true,
        message: `已切到工作区「${session.workspace}」，点击「${session.title}」即可继续`
      }
    }
    return cli.focusSession(session)
  })

  orca.panels.handle('card.reply', ({ id, text }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const original = liveSessions.find((s) => s.id === id)
      if (!original) return { ok: false, message: '该对话已关闭或不存在' }
      const sent = await cli.sendReply(original, text)
      if (!sent.ok) return sent
      const now = Date.now()
      // Pass ORIGINAL session to markCardWorking so pre-reply updatedAt and replyHash are preserved.
      const nextStore = markCardWorking(await loadStore(), original, now)
      liveSessions = liveSessions.map((s) =>
        s.id === id
          ? {
              ...s,
              rawState: 'working',
              updatedAt: now,
              stateStartedAt: now,
              prompt: text.trim(),
              promptMailType: undefined,
              isAgentLaunchedDelegation: undefined,
              delegatedLaunchTargetSessionId: undefined,
              delegatedReviewerName: undefined
            }
          : s
      )
      await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
      const snapshot = await publish(nextStore)
      nextPollDelayMs = backgroundPollDelay(true, (await readSettings()).pollIntervalSeconds)
      scheduleNextPoll()
      return { ok: true, message: sent.message, snapshot }
    })
  )

  orca.panels.handle('card.detail', async ({ id }) => {
    if (refreshedAt === 0) await serial(() => refreshInternal(false))
    if (!liveSessions.some((s) => s.id === id)) {
      return { ok: false, text: '', error: '会话暂不可用，待审记录已保留。恢复会话后可查看正文。' }
    }
    return cli.readLatestReply(id)
  })

  orca.commands.register('refresh', async () => {
    const snap = await serial(() => refreshInternal(true))
    return `待审查 ${snap.counts.review}，进行中 ${snap.counts.working}`
  })

  const subAgent = orca.events.on('agent.status.changed', () => {
    scheduleRefresh()
  })

  const subWs = orca.events.on('workspace.changed', (ev) => {
    focusedWorkspace = ev.context?.displayName || null
    // Publish immediately so "跟随当前工作区" updates without waiting for CLI refresh.
    if (refreshedAt > 0) {
      void serial(async () => publish(await loadStore())).catch(reportBackgroundError)
    }
    scheduleRefresh()
  })

  const subSettings = orca.settings.onDidChange(() => {
    void serial(async () => publish(await loadStore())).catch(reportBackgroundError)
    scheduleRefresh()
  })

  if (!isTestAdapter) {
    enqueueCoalescedRefresh()
  }

  activeStop = () => {
    disposed = true
    if (debounceTimer) clearTimeout(debounceTimer)
    if (pollTimer) clearTimeout(pollTimer)
    subAgent.dispose()
    subWs.dispose()
    subSettings.dispose()
  }
}

export function deactivate(): void {
  activeStop?.()
  activeStop = null
}
