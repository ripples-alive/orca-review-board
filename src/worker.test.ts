import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BoardSnapshot, LiveSession } from './protocol'
import { hashText } from './state'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { OrcaCliAdapter } from './orcaCli'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
})

function makeMockCli(sessionsRef: { list: LiveSession[] }): OrcaCliAdapter & {
  sentReplies: { id: string; text: string }[]
  focused: string[]
  focusedBots: { botName: string; sessionId: string }[]
  focusedTabs: string[]
} {
  const sentReplies: { id: string; text: string }[] = []
  const focused: string[] = []
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedTabs: string[] = []
  return {
    sentReplies,
    focused,
    focusedBots,
    focusedTabs,
    async scan() {
      return { sessions: [...sessionsRef.list], edges: [], coverage: new Map(),
        released: new Map(), activeWorktreeId: null, warnings: [], canCheckClosure: () => false }
    },
    async getSessionLocation() { return 'located' },
    async readBotTabStates() { return new Map() },
    async selectBotSideChat() { return 'unknown' },
    async closeSessionTab() { return 'unknown' },
    async focusSession(s) {
      focused.push(s.id)
      return { ok: true }
    },
    async focusBotChat(session) {
      focusedBots.push({ botName: session.botName || '', sessionId: session.id })
      return { ok: true }
    },
    async selectNativeChat(session) {
      focusedTabs.push(session.title)
      return true
    },
    async sendReply(s, text) {
      sentReplies.push({ id: s.id, text })
      return { ok: true, message: '已发送回复' }
    },
    async readLatestReply(session) {
      return { ok: true, text: session.lastAssistantMessage }
    }
  }
}

test('worker transitions working -> review, supports complete/reopen/reply, and opens folder workspace natively', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-frontend',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p1',
        title: '首页导航改版',
        lastAssistantMessage: '',
        updatedAt: 1000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-frontend', branch: '', displayName: '前端改版', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'wt-frontend', kind: 'folder', name: '前端改版', project: 'web-client', path: '/tmp/web-client', branch: null, hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.working, 1)
  assert.equal(snap1.counts.review, 0)

  // Agent finishes reply -> automatically moves into persistent review.
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '首屏改版已就绪，请看。', updatedAt: 2000 }
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.review, 1)
  assert.equal(snap2.cards[0].bucket, 'review')

  // Opening workspace + focusing exact native chat tab does NOT clear review state.
  const openRes = await worker.request('card.open', { id: 's1', requestId: 'open-1' })
  assert.equal(openRes.kind, 'focused')
  assert.equal(openRes.focus.activeCardId, 's1')
  assert.equal(worker.host.callsOf('workspace.open').length, 1)
  assert.deepEqual(cli.focusedTabs, ['首页导航改版'])

  const snapAfterOpen = await worker.request('board.get', {})
  assert.equal(snapAfterOpen.cards[0].bucket, 'review')

  // Quick reply moves it back to working.
  const replyRes = await worker.request('card.reply', { id: 's1', text: '把按钮文案再缩短一点' })
  assert.equal(replyRes.ok, true)
  assert.equal(cli.sentReplies.length, 1)
  assert.equal(replyRes.snapshot?.counts.working, 1)

  // Next reply moves back to review, then explicit complete moves to done.
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '按钮文案已缩短。', updatedAt: 4000 }
  ]
  await worker.request('board.get', { refresh: true })
  const doneRes = await worker.request('card.complete', { id: 's1' })
  assert.equal(doneRes.ok, true)
  assert.equal(doneRes.snapshot?.counts.review, 0)
  assert.equal(doneRes.snapshot?.counts.done, 1)

  // Reopen brings it back to review.
  const reopenRes = await worker.request('card.reopen', { id: 's1' })
  assert.equal(reopenRes.ok, true)
  assert.equal(reopenRes.snapshot?.counts.review, 1)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('transient listSessions failure on first run does not bootstrap empty store and flood historical chats later', async () => {
  let shouldFail = true
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'old-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-old',
        title: '历史旧对话',
        lastAssistantMessage: '很久以前的回复',
        updatedAt: 100
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async scan() {
      if (shouldFail) throw new Error('Orca busy')
      return baseCli.scan()
    }
  })

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const failedSnap = await worker.request('board.get', { refresh: true })
  assert.ok(failedSnap.error?.includes('Orca busy'))

  // Next poll recovers -> first real snapshot still seeds historical done sessions into Done!
  shouldFail = false
  const recoveredSnap = await worker.request('board.get', { refresh: true })
  assert.equal(recoveredSnap.error, null)
  assert.equal(recoveredSnap.counts.review, 0)
  assert.equal(recoveredSnap.counts.done, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.open routes bot sessions directly through native focusBotChat without fallback banner', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-101',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'folder:bot-home',
        workspace: '总控助手',
        repo: 'Bots',
        paneKey: 'p-bot',
        title: '总控助手',
        botName: '总控助手',
        botHome: true,
        activityTitle: '日常统筹主聊天',
        lastAssistantMessage: '我是常驻侧栏的总控入口。',
        updatedAt: 5000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  await worker.request('board.get', { refresh: true })
  const res = await worker.request('card.open', { id: 'bot-101', requestId: 'open-bot' })

  assert.equal(res.ok, true)
  assert.equal(res.message, undefined)
  assert.deepEqual(cli.focusedBots, [{ botName: '总控助手', sessionId: 'bot-101' }])
  assert.deepEqual(cli.focusedTabs, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

function running(id: string, worktreeId: string, overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id, title: id, agent: 'codex', kind: 'chat', paneKey: id, worktreeId,
    workspace: worktreeId, repo: 'repo', lastAssistantMessage: '', rawState: 'working',
    updatedAt: Date.now(), availability: 'open', ...overrides
  }
}

function worktreeContext(workspaceId: string) {
  return { workspaceId, displayName: workspaceId, branch: '', terminals: [] }
}

function deferred<T>() {
  let resolve = (_value: T): void => {}
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

test('a warm board returns within 50 ms while a two-second manual refresh is scanning', async () => {
  const source = { list: [running('cached', 'alpha')] }
  const cli = makeMockCli(source)
  const scan = cli.scan
  const started = deferred<void>()
  let scans = 0
  cli.scan = async () => {
    if (++scans === 2) {
      started.resolve()
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    return scan()
  }
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ results: { 'workspace.readContext': worktreeContext('alpha') } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const initial = await worker.request('board.get', { refresh: true })
    source.list = [running('updated', 'alpha')]
    const refreshing = worker.request('board.get', { refresh: true })
    await started.promise
    const focusReads = host.callsOf('workspace.readContext').length
    const start = performance.now()
    const cached = await worker.request('board.get', { refresh: false })
    const elapsed = performance.now() - start
    assert.ok(elapsed < 50, `Cached board took ${elapsed.toFixed(1)} ms`)
    assert.equal(cached.revision, initial.revision)
    assert.equal(cached.cards[0].id, 'cached')
    assert.equal(host.callsOf('workspace.readContext').length, focusReads)
    assert.ok((await refreshing).cards.some((card: BoardSnapshot['cards'][number]) => card.id === 'updated'))
    assert.equal(scans, 2)
  } finally {
    await worker.deactivate()
  }
})

test('a cold board restores persisted cards while its first catalog scan is still blocked', async () => {
  const source = { list: [running('persisted', 'alpha')] }
  const cli = makeMockCli(source)
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost()
  const previous = await mountWorker(workerModule, { host })
  await previous.request('board.get', { refresh: true })
  await previous.deactivate()

  const started = deferred<void>()
  const release = deferred<void>()
  const scan = cli.scan
  source.list = [running('fresh', 'alpha')]
  cli.scan = async () => {
    started.resolve()
    await release.promise
    return scan()
  }
  const worker = await mountWorker(workerModule, { host })
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const initial = await Promise.race([
      worker.request('board.get', { refresh: false }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Cold board waited for the catalog')), 500)
      })
    ])
    await started.promise
    assert.equal(initial.refreshedAt, 0)
    assert.equal(initial.cards[0].id, 'persisted')
    assert.equal(initial.cards[0].unavailable, true)
    assert.equal(worker.posts.length, 0)
    const refreshing = worker.request('board.get', { refresh: true })
    release.resolve()
    const fresh = await refreshing
    assert.ok(fresh.cards.some((card: BoardSnapshot['cards'][number]) => card.id === 'fresh'))
    assert.ok(worker.posts.some(({ event }) => event === 'board.changed'))
  } finally {
    clearTimeout(timeout)
    release.resolve()
    await worker.deactivate()
  }
})

test('workspace changes transfer a singleton highlight and turn it off in a crowded worktree', async () => {
  const sessions = [running('one', 'alpha'), running('two', 'beta'), running('three', 'beta'), running('four', 'gamma')]
  const host = mockHost({ results: { 'workspace.readContext': worktreeContext('alpha') } })
  workerModule.__setCliAdapterForTests(makeMockCli({ list: sessions }))
  const worker = await mountWorker(workerModule, { host })
  try {
    const first = await worker.request('board.get', { refresh: true })
    assert.equal(first.focus?.activeCardId, 'one')
    host.respond('workspace.readContext', worktreeContext('beta'))
    await worker.emit('workspace.changed', { context: worktreeContext('beta') })
    const crowded = await worker.request('board.get', {})
    assert.equal(crowded.focus?.focusedWorktreeId, 'beta')
    assert.equal(crowded.focus?.activeCardId, null)
    assert.ok((crowded.focus?.focusRevision || 0) > (first.focus?.focusRevision || 0))
    host.respond('workspace.readContext', worktreeContext('gamma'))
    await worker.emit('workspace.changed', { context: worktreeContext('gamma') })
    assert.equal((await worker.request('board.get', {})).focus?.activeCardId, 'four')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('a workspace.open acknowledgement alone cannot confirm a chat or authorize a local tab click', async () => {
  const cli = makeMockCli({ list: [running('chat', 'dev')] })
  const host = mockHost({ results: {
    'workspace.readContext': worktreeContext('other'),
    'workspace.list': { truncated: false, workspaces: [
      { id: 'folder:dev', kind: 'folder', path: '/project', name: 'dev', branch: null, hostId: 'local' }
    ] },
    'workspace.open': { opened: true }
  } })
  workerModule.__setCliAdapterForTests({
    ...cli,
    async selectNativeChat(_session, _current, workspaceConfirmed) {
      assert.equal(workspaceConfirmed, false)
      return false
    }
  })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('board.get', { refresh: true })
    const result = await worker.request('card.open', { id: 'chat', requestId: 'chat-open' })
    assert.equal(result.kind, 'unverified')
    assert.equal(result.focus.activeCardId, null)
    assert.deepEqual(cli.focusedTabs, [])
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'folder:dev' }])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('Orca 1.4.293 can acknowledge a Git workspace without switching it, so exact native navigation opens root and child chats', async () => {
  const legacyId = 'repo-id::/worktrees/dev'
  const nativeId = 'identity:wt2:local:instance-id'
  const initial = { ...worktreeContext('folder:bot-id'), branch: '', displayName: 'Coordinator' }
  const destination = { ...worktreeContext(nativeId), branch: 'feature/dev', displayName: 'Dev' }
  const host = mockHost({ results: {
    'workspace.readContext': initial,
    'workspace.list': { truncated: false, workspaces: [
      { id: nativeId, kind: 'worktree', name: 'Dev', project: 'repo', projectId: 'repo-id',
        path: '/worktrees/dev', branch: 'feature/dev', hostId: 'local' },
      { id: 'folder:bot-id', kind: 'folder', name: 'Coordinator', project: null, projectId: null,
        path: '/bots/coordinator', branch: null, hostId: null }
    ] },
    'workspace.open': { opened: true }
  } })
  const coordinator = running('bot', 'folder:bot-id', { botName: 'Coordinator' })
  const rootChat = running('git-root', legacyId, { workspace: 'Dev' })
  const childChat = running('git-child', legacyId, { workspace: 'Dev', scope: 'child-generation' })
  const cli = makeMockCli({ list: [coordinator, rootChat, childChat] })
  workerModule.__setCliAdapterForTests({
    ...cli,
    async scan() {
      const catalog = await cli.scan()
      return { ...catalog, edges: [{ child: childChat.id, parent: coordinator.id,
        scope: 'child-generation', evidence: 'parent-pane', sourceId: coordinator.paneKey }] }
    },
    async selectNativeChat(session, current, workspaceConfirmed) {
      assert.equal(workspaceConfirmed, false)
      assert.ok(current())
      cli.focusedTabs.push(session.id)
      host.respond('workspace.readContext', destination)
      return true
    }
  })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('board.get', { refresh: true })
    for (const [id, activeCardId] of [[rootChat.id, rootChat.id], [childChat.id, coordinator.id]]) {
      const opened = await worker.request('card.open', { id, requestId: id })
      assert.equal(opened.kind, 'focused')
      assert.equal(opened.focus.source, 'navigation')
      assert.equal(opened.focus.focusedWorktreeId, nativeId)
      assert.equal(opened.focus.focusedSessionId, id)
      assert.equal(opened.focus.activeCardId, activeCardId)
      host.respond('workspace.readContext', initial)
      await worker.emit('workspace.changed', { context: initial })
    }
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: nativeId }, { workspaceId: nativeId }])
    assert.deepEqual(cli.focusedTabs, [rootChat.id, childChat.id])
    assert.deepEqual(cli.focusedBots, [])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('a late terminal response cannot overwrite a newer navigation or block reply processing', async () => {
  let resolveOld: (() => void) | undefined
  let entered: (() => void) | undefined
  const oldEntered = new Promise<void>((resolve) => { entered = resolve })
  const hold = new Promise<void>((resolve) => { resolveOld = resolve })
  const cli = makeMockCli({ list: [
    running('terminal', 'dev', { kind: 'terminal' }),
    running('bot', 'dev', { botName: 'assistant', botHome: true })
  ] })
  workerModule.__setCliAdapterForTests({
    ...cli,
    async focusSession() {
      entered?.()
      await hold
      return { ok: true }
    }
  })
  const host = mockHost({ results: { 'workspace.readContext': worktreeContext('dev') } })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('board.get', { refresh: true })
    const old = worker.request('card.open', { id: 'terminal', requestId: 'open-first' })
    await oldEntered
    const next = worker.request('card.open', { id: 'bot', requestId: 'open-next' })
    const reply = await worker.request('card.reply', { id: 'bot', text: '请继续' })
    assert.equal(reply.ok, true)
    resolveOld?.()
    assert.equal((await old).kind, 'superseded')
    const latest = await next
    assert.equal(latest.kind, 'focused')
    assert.equal(latest.focus.focusedSessionId, 'bot')
    assert.deepEqual(worker.refusals, [])
  } finally {
    resolveOld?.()
    await worker.deactivate()
  }
})

test('a missing settled root waits for exact closure and archives without a new review', async () => {
  const source = { list: [running('root', 'dev', { rawState: 'done', lastAssistantMessage: 'ready' })] }
  const base = makeMockCli(source)
  let complete = false
  let checked = 0
  workerModule.__setCliAdapterForTests({
    ...base,
    async scan() {
      return { ...await base.scan(), canCheckClosure: () => complete }
    },
    async getSessionLocation() {
      checked += 1
      return 'closed'
    }
  })
  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('board.get', { refresh: true })
    source.list = []
    const absent = await worker.request('board.get', { refresh: true })
    assert.equal(absent.cards[0].unavailable, true)
    assert.equal(absent.cards[0].bucket, 'review')
    assert.equal(checked, 0)
    complete = true
    const closed = await worker.request('board.get', { refresh: true })
    assert.equal(checked, 1)
    assert.deepEqual(closed.counts, { review: 0, working: 0, done: 1 })
    assert.deepEqual(host.callsOf('notifications.show'), [])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('missing Bot home, Bot side outside its workspace, and running sessions skip generic close detection', async () => {
  const source = { list: [
    running('bot-home', 'bot-wt', { botName: 'assistant', botHome: true }),
    running('bot-side', 'bot-wt', { botName: 'assistant', botHome: false, rawState: 'done', lastAssistantMessage: 'ready' }),
    running('running', 'dev')
  ] }
  const base = makeMockCli(source)
  const checks: string[] = []
  workerModule.__setCliAdapterForTests({
    ...base,
    async scan() { return { ...await base.scan(), activeWorktreeId: 'dev', canCheckClosure: () => true } },
    async getSessionLocation(session) { checks.push(session.id); return 'closed' }
  })
  const worker = await mountWorker(workerModule, { host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } }) })
  try {
    await worker.request('board.get', { refresh: true })
    source.list = []
    const missing = await worker.request('board.get', { refresh: true })
    assert.deepEqual(missing.counts, { review: 1, working: 2, done: 0 })
    assert.deepEqual(checks, [])
  } finally {
    await worker.deactivate()
  }
})

test('a matching release archives a missing working child and moves its parent to review', async () => {
  const parent = running('parent', 'dev', { rawState: 'done', lastAssistantMessage: 'Waiting for child' })
  const child = running('child', 'dev', { scope: 'child-generation', delegated: true })
  const source = { list: [parent, child] }
  const base = makeMockCli(source)
  const released = new Map<string, string>()
  workerModule.__setCliAdapterForTests({
    ...base,
    async scan() {
      return { ...await base.scan(), released, edges: [{
        child: child.id, parent: parent.id, scope: 'child-generation', evidence: 'parent-pane', sourceId: parent.paneKey
      }] }
    }
  })
  const worker = await mountWorker(workerModule, { host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } }) })
  try {
    const before = await worker.request('board.get', { refresh: true })
    assert.equal(before.cards.find(({ id }) => id === parent.id)?.bucket, 'working')
    source.list = [parent]
    released.set(child.id, 'earlier-generation')
    const stale = await worker.request('board.get', { refresh: true })
    assert.equal(stale.cards.find(({ id }) => id === parent.id)?.activeChildCount, 1)
    source.list = [{ ...parent, lastAssistantMessage: 'Child work reviewed', updatedAt: parent.updatedAt + 10_000 }]
    released.set(child.id, 'child-generation')
    const after = await worker.request('board.get', { refresh: true })
    const card = after.cards.find(({ id }) => id === parent.id)
    assert.equal(card?.activeChildCount, 0)
    assert.deepEqual(card?.children, [])
    assert.equal(card?.bucket, 'review')
  } finally {
    await worker.deactivate()
  }
})

test('a status event from a quickly reopened pane invalidates an in-flight close observation', async () => {
  const source = { list: [running('reopen-race', 'dev', { rawState: 'done', lastAssistantMessage: 'ready' })] }
  const base = makeMockCli(source)
  let entered: (() => void) | undefined
  let delivered: (() => void) | undefined
  const waiting = new Promise<void>((resolve) => { entered = resolve })
  const release = new Promise<void>((resolve) => { delivered = resolve })
  workerModule.__setCliAdapterForTests({
    ...base,
    async scan() { return { ...await base.scan(), canCheckClosure: () => true } },
    async getSessionLocation() {
      entered?.()
      await release
      return 'closed'
    }
  })
  const worker = await mountWorker(workerModule, { host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } }) })
  try {
    await worker.request('board.get', { refresh: true })
    source.list = []
    const pending = worker.request('board.get', { refresh: true })
    await waiting
    await worker.emit('agent.status.changed', {
      workspaceId: 'dev', paneKey: 'reopen-race', sessionId: 'reopen-race', state: 'working', receivedAt: Date.now()
    })
    source.list = [running('reopen-race', 'dev')]
    delivered?.()
    const result = await pending
    assert.equal(result.counts.done, 0)
    assert.equal(result.counts.review, 1)
    assert.equal((await worker.request('board.get', { refresh: true })).cards[0].unavailable, false)
    assert.deepEqual(worker.refusals, [])
  } finally {
    delivered?.()
    await worker.deactivate()
  }
})

test('failed Bot and terminal focus share exact workspace fallback and never report session focus', async () => {
  const source = { list: [running('bot-fallback', 'dev', { botName: 'assistant', botHome: true }),
    running('terminal-fallback', 'dev', { kind: 'terminal' })] }
  const cli = makeMockCli(source)
  workerModule.__setCliAdapterForTests({
    ...cli,
    async focusBotChat() { return { ok: false } },
    async focusSession() { return { ok: false } }
  })
  const host = mockHost({ results: {
    'workspace.readContext': worktreeContext('dev'),
    'workspace.list': { truncated: false, workspaces: [
      { id: 'dev', kind: 'folder', path: '/project', name: 'dev', branch: null, hostId: 'local' }
    ] },
    'workspace.open': { opened: true }
  } })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('board.get', { refresh: true })
    for (const session of source.list) {
      const result = await worker.request('card.open', { id: session.id, requestId: session.id })
      assert.equal(result.kind, 'workspace-only')
      assert.equal(result.focus.focusedSessionId, null)
    }
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'dev' }, { workspaceId: 'dev' }])
    assert.deepEqual(cli.focusedTabs, [])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('navigation focus is a receipt and cannot return after leaving for another worktree', async () => {
  const host = mockHost({ results: { 'workspace.readContext': worktreeContext('dev') } })
  workerModule.__setCliAdapterForTests(makeMockCli({ list: [
    running('bot-receipt', 'dev', { botName: 'assistant', botHome: true }), running('chat', 'dev'), running('solo', 'other')
  ] }))
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('board.get', { refresh: true })
    const result = await worker.request('card.open', { id: 'bot-receipt', requestId: 'receipt' })
    assert.equal(result.kind, 'focused')
    assert.equal(result.focus.source, 'navigation')
    assert.equal(result.focus.focusedSessionId, 'bot-receipt')
    host.respond('workspace.readContext', worktreeContext('other'))
    await worker.emit('workspace.changed', { context: worktreeContext('other') })
    const switched = await worker.request('board.get', {})
    assert.equal(switched.focus?.source, 'workspace')
    assert.equal(switched.focus?.activeCardId, 'solo')
    assert.equal(switched.focus?.focusedSessionId, null)
    host.respond('workspace.readContext', worktreeContext('dev'))
    await worker.emit('workspace.changed', { context: worktreeContext('dev') })
    const returned = await worker.request('board.get', {})
    assert.equal(returned.focus?.focusedSessionId, null)
    assert.equal(returned.focus?.activeCardId, null)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('confirmed absent Bot tabs stay archived outside their workspace and new activity resurfaces', async () => {
  const session = running('side', 'bot-wt', { botName: 'assistant', botHome: false, rawState: 'done', lastAssistantMessage: 'ready' })
  const source = { list: [session] }
  const cli = makeMockCli(source)
  let activeWorktreeId = 'bot-wt'
  let presence: 'open' | 'closed' = 'open'
  let probes = 0
  workerModule.__setCliAdapterForTests({
    ...cli,
    async scan() { return { ...await cli.scan(), activeWorktreeId } },
    async readBotTabStates() { probes += 1; return new Map([[session.id, presence]]) }
  })
  const worker = await mountWorker(workerModule, { host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } }) })
  try {
    assert.equal((await worker.request('board.get', { refresh: true })).counts.review, 1)
    presence = 'closed'
    activeWorktreeId = 'elsewhere'
    assert.equal((await worker.request('board.get', { refresh: true })).counts.review, 1)
    assert.equal(probes, 1)
    activeWorktreeId = 'bot-wt'
    assert.equal((await worker.request('board.get', { refresh: true })).cards[0].unavailable, true)
    activeWorktreeId = 'elsewhere'
    assert.equal((await worker.request('board.get', { refresh: true })).counts.done, 1)
    source.list = [{ ...session, rawState: 'working', updatedAt: session.updatedAt + 1000 }]
    assert.equal((await worker.request('board.get', { refresh: true })).counts.working, 1)
  } finally {
    await worker.deactivate()
  }
})

test('open archives a closed Bot side, Git chat and terminal without asking Orca to open any of them', async () => {
  const source = { list: [
    running('side', 'dev', { botName: 'assistant', botHome: false }),
    running('git', 'dev'),
    running('terminal', 'dev', { kind: 'terminal' })
  ].map((session) => ({ ...session, rawState: 'done' as const, lastAssistantMessage: 'ready' })) }
  const cli = makeMockCli(source)
  workerModule.__setCliAdapterForTests({
    ...cli,
    async scan() { return { ...await cli.scan(), canCheckClosure: () => true } },
    async selectBotSideChat() { return 'closed' },
    async getSessionLocation() { return 'closed' }
  })
  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false },
    results: { 'workspace.readContext': worktreeContext('dev') } })
  const worker = await mountWorker(workerModule, { host })
  try {
    assert.equal((await worker.request('board.get', { refresh: true })).counts.review, 3)
    for (const session of source.list) {
      const result = await worker.request('card.open', { id: session.id, requestId: session.id })
      assert.equal(result.kind, 'closed')
      assert.match(result.message ?? '', /已自动确认完成/)
      assert.equal(result.snapshot?.cards.find((card) => card.id === session.id)?.unavailable, true)
    }
    assert.equal((await worker.request('board.get', {})).counts.review, 0)
    assert.deepEqual([...cli.focused, ...cli.focusedTabs, ...cli.focusedBots], [])
    assert.deepEqual(host.callsOf('workspace.open'), [])
  } finally {
    await worker.deactivate()
  }
})

test('complete protects the Bot home and working tab and archives when closing fails or is disabled', async () => {
  for (const enabled of [true, false]) {
    const sessions = [
      running('home', 'dev', { botName: 'assistant', botHome: true, rawState: 'done', lastAssistantMessage: 'ready' }),
      running('running', 'dev'),
      running('other', 'elsewhere', { rawState: 'done', lastAssistantMessage: 'ready' }),
      running('failure', 'dev', { rawState: 'done', lastAssistantMessage: 'ready' })
    ]
    const cli = makeMockCli({ list: sessions })
    const closed: string[] = []
    workerModule.__setCliAdapterForTests({
      ...cli,
      async closeSessionTab(session) {
        closed.push(session.id)
        if (session.id === 'failure') throw new Error('desktop unavailable')
        return 'other-workspace'
      }
    })
    const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false },
      results: { 'workspace.readContext': worktreeContext('dev') } })
    const worker = await mountWorker(workerModule, { host })
    try {
      const start = await worker.request('board.get', { refresh: true })
      assert.equal(start.settings.closeTabOnComplete, true)
      if (!enabled) {
        const saved = await worker.request('board.setCloseTabOnComplete', { checked: false })
        assert.equal(saved.settings.closeTabOnComplete, false)
      }
      for (const session of sessions) {
        const response = await worker.request('card.complete', { id: session.id })
        assert.equal(response.ok, true)
        assert.equal(response.snapshot?.cards.find((card) => card.id === session.id)?.bucket, 'done')
        if (enabled && session.id === 'other') assert.match(response.message ?? '', /其他工作区/)
        if (enabled && session.id === 'failure') assert.match(response.message ?? '', /未能核实/)
      }
      const refreshed = await worker.request('board.get', { refresh: true })
      assert.equal(refreshed.counts.done, 4)
      assert.equal(refreshed.settings.closeTabOnComplete, enabled)
      assert.deepEqual(closed, enabled ? ['other', 'failure'] : [])
      assert.deepEqual(host.callsOf('workspace.open'), [])
    } finally {
      await worker.deactivate()
    }
  }
})

test('refresh repairs oversized legacy storage and preserves live cards, edges and completion across restarts', async () => {
  const now = Date.now()
  const storeKey = 'review-store-v1'
  const budget = 200 * 1024
  const storage = new Map<string, unknown>()
  const body = '历史回复（🧪）'.repeat(150)
  const session = (id: string, rawState: LiveSession['rawState'] = 'done'): LiveSession => ({
    id, kind: 'chat', agent: 'codex', rawState, worktreeId: 'ws', workspace: '工作区', repo: 'repo',
    paneKey: id, title: '会话 ' + id, updatedAt: now - 1000, lastAssistantMessage: body, prompt: body
  })
  const records: Record<string, unknown> = {}
  function seed(s: LiveSession, bucket: 'done' | 'review' | 'working', extra: Record<string, unknown> = {}) {
    records[s.id] = {
      id: s.id, bucket, lastRawState: s.rawState, lastUpdatedAt: s.updatedAt, lastReplyHash: hashText(body),
      reviewSinceAt: bucket === 'review' ? now - 500 : null,
      completedAt: bucket === 'done' ? now - 500 : null, completedTurnAt: s.updatedAt,
      completedReplyHash: bucket === 'done' ? hashText(body) : null, lastPromptHash: hashText(body),
      lastSeenAt: now - 500, session: { ...s, toolInput: body }, ...extra
    }
  }
  const history = Array.from({ length: 230 }, (_, i) => session('history-' + i))
  history.forEach((s, i) => seed(s, 'done', { lastSeenAt: now - 1000 * (i + 1) }))
  const review = session('review')
  const working = session('working', 'working')
  const archivedParent = session('parent')
  const child = { ...session('child', 'working'), scope: 'assignment', delegated: true }
  seed(review, 'review')
  seed(working, 'working')
  seed(archivedParent, 'done', { lastSeenAt: now - 8 * 24 * 60 * 60 * 1000 })
  seed(child, 'working', { edge: {
    child: child.id, parent: archivedParent.id, scope: child.scope, evidence: 'assigned-delegator', sourceId: 'dispatch'
  } })
  const legacy = { version: 1, bootstrapped: true, records }
  assert.ok(Buffer.byteLength(JSON.stringify(legacy), 'utf8') > 300_000)
  storage.set(storeKey, legacy)
  const host = mockHost({
    settings: { showCompleted: true, seedExistingDoneOnFirstRun: false },
    results: {
      'storage.get': ({ key }: { key: string }) => ({ value: storage.get(key) ?? null }),
      'storage.set': ({ key, value }: { key: string; value: unknown }) => {
        const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
        if (bytes > 262_144) throw new Error('value exceeds 262144 bytes')
        assert.ok(bytes < budget)
        storage.set(key, value)
        return { ok: true }
      }
    }
  })
  const sessionsRef = { list: [review, working, child, ...history.slice(0, 40)] }
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
  const worker = await mountWorker(workerModule, { host })
  try {
    const snap = await worker.request('board.get', { refresh: true })
    assert.equal(snap.error, null)
    assert.deepEqual(snap.cards.filter((card) => card.bucket === 'review').map((card) => card.id), ['review'])
    assert.deepEqual(snap.cards.filter((card) => card.bucket === 'working').map((card) => card.id).sort(), ['parent', 'working'])
    assert.deepEqual(snap.cards.find((card) => card.id === 'parent')?.children?.map((item) => item.id), ['child'])
    assert.ok(snap.cards.filter((card) => card.bucket === 'done').length <= 30)
    assert.ok(worker.posts.length > 0)
    for (const { payload } of worker.posts) assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') < budget)
    const repaired = storage.get(storeKey)
    assert.ok(repaired !== legacy)
    assert.ok(!JSON.stringify(repaired).includes('toolInput'))
    assert.ok(!JSON.stringify(repaired).includes(body))
    const detail = await worker.request('card.detail', { id: 'review' })
    assert.equal(detail.text, body)
  } finally {
    await worker.deactivate()
  }

  // These older records were outside the retention window. A repeated reply stays completed
  // even when the user disabled first-run history seeding. A genuinely new reply needs review.
  sessionsRef.list = [review, working, child, history[229], {
    ...history[228], lastAssistantMessage: '新回复', updatedAt: now + 2000
  }]
  const restarted = await mountWorker(workerModule, { host })
  try {
    const snap = await restarted.request('board.get', { refresh: true })
    assert.equal(snap.cards.find((card) => card.id === 'history-229')?.bucket, 'done')
    assert.equal(snap.cards.find((card) => card.id === 'history-228')?.bucket, 'review')
    assert.deepEqual(snap.cards.find((card) => card.id === 'parent')?.children?.map((item) => item.id), ['child'])
  } finally {
    await restarted.deactivate()
  }
})

test('large active boards and a thousand history entries fit the per-value and per-message budgets', async () => {
  const now = Date.now()
  const storeKey = 'review-store-v1'
  const sessionsRef = { list: Array.from({ length: 550 }, (_, i): LiveSession => ({
    id: 'active-' + i, kind: 'chat', agent: 'codex', rawState: 'working',
    worktreeId: 'ws-' + i, workspace: '工作区' + i, paneKey: 'p-' + i, repo: 'repo',
    title: '进行中会话（🧪）'.repeat(35), updatedAt: now, lastAssistantMessage: '',
    places: Array.from({ length: 15 }, (_, j) => createHash('sha256').update(`${i}:${j}`).digest('hex'))
  })) }
  const oldTime = now - 8 * 24 * 60 * 60 * 1000
  const records = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => {
    const id = 'old-' + i
    return [id, {
      id, bucket: 'done', lastRawState: 'done', lastUpdatedAt: oldTime, lastSeenAt: oldTime,
      completedAt: oldTime, completedTurnAt: oldTime, reviewSinceAt: null,
      lastReplyHash: hashText('旧回复'), completedReplyHash: hashText('旧回复')
    }]
  }))
  const storage = new Map<string, unknown>([[storeKey, { version: 1, bootstrapped: true, records }]])
  let failNextPage = false
  const host = mockHost({ results: {
    'storage.get': ({ key }: { key: string }) => ({ value: storage.get(key) ?? null }),
    'storage.keys': () => ({ keys: [...storage.keys()] }),
    'storage.delete': ({ key }: { key: string }) => { storage.delete(key); return { ok: true } },
    'storage.set': ({ key, value }: { key: string; value: unknown }) => {
      assert.ok(Buffer.byteLength(JSON.stringify(value), 'utf8') < 200 * 1024)
      if (failNextPage && key !== storeKey) throw new Error('storage interrupted')
      storage.set(key, value)
      return { ok: true }
    }
  } })
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
  const savedIds = sessionsRef.list.map(({ id }) => id).sort()
  const worker = await mountWorker(workerModule, { host })
  async function expectAllCards(bridge: typeof worker) {
    const header = await bridge.request('board.get', { refresh: true })
    const { revision, parts } = header
    if (!parts || revision === undefined) throw new Error('expected a bounded snapshot with parts')
    const segments = await Promise.all(Array.from({ length: parts }, (_, index) =>
      bridge.request('board.readPart', { revision, index })))
    assert.ok(segments.every((segment) => segment !== null && Buffer.byteLength(JSON.stringify(segment), 'utf8') < 200 * 1024))
    const snapshot: BoardSnapshot = JSON.parse(segments.join(''))
    assert.deepEqual(snapshot.cards.filter((card) => card.bucket === 'working').map(({ id }) => id).sort(), savedIds)
    for (const { payload } of bridge.posts) assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') < 200 * 1024)
  }
  try {
    await expectAllCards(worker)
    assert.ok(storage.size > 1)
    const previous = storage.get(storeKey)
    sessionsRef.list = []
    failNextPage = true
    await assert.rejects(() => worker.request('board.get', { refresh: true }), /storage interrupted/)
    assert.equal(storage.get(storeKey), previous)
  } finally {
    await worker.deactivate()
  }
  failNextPage = false
  const restarted = await mountWorker(workerModule, { host })
  try {
    await expectAllCards(restarted)
  } finally {
    await restarted.deactivate()
  }
})
