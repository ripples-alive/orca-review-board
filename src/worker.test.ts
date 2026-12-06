import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import type { FocusNativeChatOptions, OrcaCliAdapter } from './orcaCli'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
})

function makeMockCli(sessionsRef: { list: LiveSession[] }): OrcaCliAdapter & {
  sentReplies: { id: string; text: string }[]
  focused: string[]
  focusedBots: { botName: string; sessionId: string }[]
  focusedTabs: string[]
  focusedTabOptions: (FocusNativeChatOptions | undefined)[]
} {
  const sentReplies: { id: string; text: string }[] = []
  const focused: string[] = []
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedTabs: string[] = []
  const focusedTabOptions: (FocusNativeChatOptions | undefined)[] = []
  return {
    sentReplies,
    focused,
    focusedBots,
    focusedTabs,
    focusedTabOptions,
    hasCompleteSessionList: () => true,
    async getSessionLocation(id) {
      return sessionsRef.list.some((s) => s.id === id) ? 'located' : 'unknown'
    },
    async listSessions() {
      return [...sessionsRef.list]
    },
    async focusSession(s) {
      focused.push(s.id)
      return { ok: true, message: `已打开 ${s.workspace}` }
    },
    async focusBotChat(botName, sessionId) {
      focusedBots.push({ botName, sessionId })
      return { ok: true }
    },
    async focusNativeChatTab(title, options) {
      focusedTabs.push(title)
      focusedTabOptions.push(options)
      return { ok: true, via: 'tab' }
    },
    async sendReply(s, text) {
      sentReplies.push({ id: s.id, text })
      return { ok: true, message: '已发送回复' }
    },
    async readLatestReply(id) {
      const hit = sessionsRef.list.find((s) => s.id === id)
      return { ok: true, text: hit?.lastAssistantMessage || '' }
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
  const openRes = await worker.request('card.open', { id: 's1' })
  assert.equal(openRes.ok, true)
  assert.equal(openRes.message, undefined)
  assert.equal(worker.host.callsOf('workspace.open').length, 1)
  assert.deepEqual(cli.focusedTabs, ['首页导航改版'])
  assert.deepEqual(cli.focusedTabOptions, [{ initialDelayMs: 180, session: sessionsRef.list[0] }])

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
    async listSessions() {
      if (shouldFail) throw new Error('Orca busy')
      return baseCli.listSessions()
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
        rawState: 'done',
        worktreeId: 'folder:bot-home',
        workspace: '总控助手',
        repo: 'Bots',
        paneKey: 'p-bot',
        title: '总控助手',
        botName: '总控助手',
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
  const res = await worker.request('card.open', { id: 'bot-101' })

  assert.equal(res.ok, true)
  assert.equal(res.message, undefined)
  assert.deepEqual(cli.focusedBots, [{ botName: '总控助手', sessionId: 'bot-101' }])
  assert.deepEqual(cli.focusedTabs, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

function sessionForRegression(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: 'retained-1', kind: 'chat', agent: 'codex', rawState: 'working',
    worktreeId: 'wt-retained', workspace: '待验收项目', repo: 'review-project',
    paneKey: 'pane-retained', title: '需要人工验收的工作',
    lastAssistantMessage: '', updatedAt: 1000,
    ...overrides
  }
}

test('missing unresolved conversations remain visible and can be explicitly archived without calling the CLI', async () => {
  const sessionsRef = { list: [sessionForRegression()] }
  const cli = makeMockCli(sessionsRef)
  let detailReads = 0
  cli.readLatestReply = async () => { detailReads += 1; return { ok: true, text: 'should not read' } }
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, { host: mockHost() })
  try {
    await worker.request('board.get', { refresh: true })
    sessionsRef.list = [sessionForRegression({ rawState: 'done', lastAssistantMessage: '等待验收', updatedAt: 2000 })]
    await worker.request('board.get', { refresh: true })
    sessionsRef.list = []
    const missing = await worker.request('board.get', { refresh: true })
    assert.equal(missing.counts.review, 1)
    assert.equal(missing.cards[0].unavailable, true)
    assert.equal(missing.cards[0].title, '需要人工验收的工作')

    const detail = await worker.request('card.detail', { id: 'retained-1' })
    const reply = await worker.request('card.reply', { id: 'retained-1', text: '继续' })
    const open = await worker.request('card.open', { id: 'retained-1' })
    assert.equal(detail.ok, false)
    assert.equal(reply.ok, false)
    assert.equal(open.ok, false)
    assert.equal(detailReads, 0)
    assert.equal(cli.sentReplies.length, 0)
    assert.equal(cli.focused.length, 0)

    const archived = await worker.request('card.complete', { id: 'retained-1' })
    assert.equal(archived.ok, true)
    assert.equal(archived.snapshot?.counts.review, 0)
    const refreshed = await worker.request('board.get', { refresh: true })
    assert.equal(refreshed.counts.review, 0)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('closed working and review cards disappear without reopening their workspace', async () => {
  const working = sessionForRegression({ id: 'closed-chat', prompt: '请处理这个任务' })
  const review = sessionForRegression({ id: 'closed-terminal', kind: 'terminal', rawState: 'blocked' })
  const other = sessionForRegression({ id: 'background', worktreeId: 'other-wt' })
  const sessionsRef = { list: [working, review, other] }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, { host: mockHost() })
  try {
    const started = await worker.request('board.get', { refresh: true })
    assert.equal(started.counts.working, 2)
    assert.equal(started.counts.review, 1)
    sessionsRef.list = [other]
    cli.getSessionLocation = async (id) => id === other.id ? 'located' : 'closed'

    // This click happens before the next background refresh.
    const opened = await worker.request('card.open', { id: working.id })
    assert.equal(opened.ok, false)
    assert.deepEqual(opened.snapshot?.cards.map(({ id, bucket }) => [id, bucket]), [[other.id, 'working']])
    assert.equal(worker.host.callsOf('workspace.open').length, 0)
    assert.equal(cli.focused.length + cli.focusedTabs.length + cli.focusedBots.length, 0)
  } finally {
    await worker.deactivate()
  }
})

test('a truncated catalog cannot archive a missing working session', async () => {
  const waiting = sessionForRegression({ id: 'background', prompt: '请处理这个任务' })
  const sessionsRef = { list: [waiting] }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, { host: mockHost() })
  try {
    await worker.request('board.get', { refresh: true })
    sessionsRef.list = []
    cli.hasCompleteSessionList = () => false
    cli.getSessionLocation = async () => { throw new Error('should not claim closure from partial inventory') }
    const partial = await worker.request('board.get', { refresh: true })
    assert.equal(partial.cards[0]?.unavailable, true)

    cli.hasCompleteSessionList = () => true
    sessionsRef.list = [waiting]
    const recovered = await worker.request('board.get', { refresh: true })
    assert.deepEqual(recovered.cards.map(({ id, bucket }) => [id, bucket]), [[waiting.id, 'working']])
  } finally {
    await worker.deactivate()
  }
})

test('unsafe chat focus does not fall through to another title or unscoped UI click', async () => {
  const sessionsRef = { list: [sessionForRegression()] }
  const cli = makeMockCli(sessionsRef)
  let focusAttempts = 0
  workerModule.__setCliAdapterForTests({
    ...cli,
    async focusChatSession() {
      focusAttempts += 1
      return { ok: false, error: '存在同名对话，请手动选择' }
    }
  })
  const worker = await mountWorker(workerModule, { host: mockHost() })
  try {
    await worker.request('board.get', { refresh: true })
    const opened = await worker.request('card.open', { id: 'retained-1' })
    assert.equal(opened.ok, false)
    assert.equal(opened.message, '存在同名对话，请手动选择')
    assert.equal(focusAttempts, 1)
    assert.deepEqual(cli.focusedTabs, [])
    assert.deepEqual(cli.focused, [])
    assert.equal(worker.host.callsOf('workspace.open').length, 0)
  } finally {
    await worker.deactivate()
  }
})

test('partial orchestration warnings remain visible without discarding a successful session list', async () => {
  const sessionsRef = { list: [sessionForRegression()] }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({ ...cli, getWarnings: () => ['编排列表已截断，归属不确定的会话保留待审'] })
  const worker = await mountWorker(workerModule, { host: mockHost() })
  try {
    const snapshot = await worker.request('board.get', { refresh: true })
    assert.equal(snapshot.cards.length, 1)
    assert.equal(snapshot.error, null)
    assert.deepEqual(snapshot.warnings, ['编排列表已截断，归属不确定的会话保留待审'])
  } finally {
    await worker.deactivate()
  }
})

test('unknown detail ids never reach the CLI and live blocked cards cannot be dismissed as complete', async () => {
  const sessionsRef = { list: [sessionForRegression({ rawState: 'blocked' })] }
  const cli = makeMockCli(sessionsRef)
  let detailReads = 0
  cli.readLatestReply = async () => { detailReads += 1; return { ok: true, text: '' } }
  workerModule.__setCliAdapterForTests(cli)
  const worker = await mountWorker(workerModule, { host: mockHost() })
  try {
    await worker.request('board.get', { refresh: true })
    const detail = await worker.request('card.detail', { id: 'not-on-board' })
    assert.equal(detail.ok, false)
    assert.equal(detailReads, 0)
    const complete = await worker.request('card.complete', { id: 'retained-1' })
    assert.equal(complete.ok, false)
    assert.equal((await worker.request('board.get', {})).counts.review, 1)
  } finally {
    await worker.deactivate()
  }
})
