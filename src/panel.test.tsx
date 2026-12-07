import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import type { BoardSnapshot } from './protocol'
import * as panelModule from './panel'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

function deferred<T>() {
  let resolve = (_value: T): void => {}
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

test('setup renders the cached board while the background refresh is pending', async () => {
  const cached = { ...sampleSnapshot(), revision: 1, refreshedAt: 0 }
  cached.cards[0].unavailable = true
  const fresh = { ...sampleSnapshot(), revision: 2 }
  fresh.cards[0].title = '后台同步后的会话'
  const refresh = deferred<BoardSnapshot>()
  let detailReads = 0
  panel = await mount(panelModule, {
    persisted: { workspace: { expandedReply: cached.cards[0].id, expandedReplyAt: cached.cards[0].updatedAt } },
    host: mockHost({ requests: {
      'board.get': (input) => {
        assert.deepEqual(input, { refresh: false })
        return cached
      },
      'card.detail': () => {
        detailReads += 1
        return { ok: true, text: '最新完整回复' }
      }
    } })
  })
  const push = refresh.promise.then((snapshot) => panel?.post('board.changed', snapshot))
  assert.ok(panel.find({ text: cached.cards[0].title }))
  assert.equal(panel.find({ type: 'Spinner' }), null)
  assert.equal(detailReads, 0)
  refresh.resolve(fresh)
  await push
  assert.ok(panel.find({ text: fresh.cards[0].title }))
  assert.ok(panel.find({ text: '最新完整回复' }))
  assert.equal(detailReads, 1)
})

test('manual refresh retains the cards and disables the button until the new board arrives', async () => {
  const cached = { ...sampleSnapshot(), revision: 1 }
  const fresh = { ...sampleSnapshot(), revision: 2 }
  fresh.cards[0].title = '手动刷新后的会话'
  const requested = deferred<void>()
  let requests = 0
  const refresh = deferred<BoardSnapshot>()
  panel = await mount(panelModule, { host: mockHost({ requests: {
    'board.get': (input) => {
      if (++requests === 1) return cached
      assert.deepEqual(input, { refresh: true })
      requested.resolve()
      return refresh.promise
    }
  } }) })
  const press = panel.press({ label: '刷新看板' })
  try {
    await requested.promise
    for (let i = 0; i < 20 && !panel.find({ label: '刷新看板' })?.props.disabled; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.ok(panel.find({ text: cached.cards[0].title }))
    assert.equal(panel.find({ type: 'Spinner' }), null)
    assert.equal(panel.find({ label: '刷新看板' })?.props.disabled, true)
  } finally {
    refresh.resolve(fresh)
    await press
  }
  assert.ok(panel.find({ text: fresh.cards[0].title }))
  assert.equal(panel.find({ label: '刷新看板' })?.props.disabled, false)
})

test('a bounded board push retrieves the whole snapshot before updating cards', async () => {
  const initial = { ...sampleSnapshot(), revision: 1 }
  const next = { ...sampleSnapshot(), revision: 2 }
  next.cards[0].title = '分片中的待审会话'
  const serialized = JSON.stringify(next)
  const segments = [serialized.slice(0, 700), serialized.slice(700)]
  panel = await mount(panelModule, { host: mockHost({ requests: {
    'board.get': initial,
    'board.readPart': ({ revision, index }) => revision === 2 ? segments[index] ?? null : null
  } }) })
  assert.ok(panel.find({ text: initial.cards[0].title }))
  await panel.post('board.changed', { ...next, cards: [], workspaces: [], parts: 2 })
  assert.ok(panel.find({ text: '分片中的待审会话' }))
  assert.ok(panel.find({ text: next.cards[1].title }))
  assert.equal(panel.errors.length, 0)
})

function sampleSnapshot(showCompleted = false): BoardSnapshot {
  return {
    cards: [
      {
        id: 'c-review',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        bucket: 'review',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-1',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p-1',
        title: '首页导航改版',
        replyPreview: '首屏方案已经改好，等你确认。',
        updatedAt: 1796400000000,
        reviewSinceAt: 1796400000000,
        completedAt: null
      },
      {
        id: 'c-working',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        bucket: 'working',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-2',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-2',
        title: '自动化部署流水线重构',
        replyPreview: '',
        updatedAt: 1796400100000,
        reviewSinceAt: null,
        completedAt: null
      },
      {
        id: 'c-done',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        bucket: 'done',
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-3',
        workspace: '运维脚本',
        repo: 'infra-ops',
        paneKey: 'p-3',
        title: '日志采集与告警复测',
        replyPreview: '已完成。',
        updatedAt: 1796390000000,
        reviewSinceAt: null,
        completedAt: 1796395000000
      }
    ],
    workspaces: [
      { name: '前端改版', repo: 'web-client', reviewCount: 1, workingCount: 0 },
      { name: '后端接口服务', repo: 'acme-platform', reviewCount: 0, workingCount: 1 }
    ],
    focusedWorkspace: '前端改版',
    settings: {
      workspaceScope: 'all',
      showCompleted,
      closeTabOnComplete: true,
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: { review: 1, working: 1, done: 1 },
    refreshedAt: 1796400100000,
    error: null
  }
}

test('hides Completed module by default and completes a review card on button press', async () => {
  let completedCalled: string | null = null
  const snap = sampleSnapshot(false)
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.complete': (input: unknown) => {
        const { id } = input as { id: string }
        completedCalled = id
        const next: BoardSnapshot = {
          ...snap,
          cards: snap.cards.map((c) => (c.id === id ? { ...c, bucket: 'done', completedAt: 1796400200000 } : c)),
          counts: { review: 0, working: 1, done: 2 }
        }
        return { ok: true, message: '已确认完成', snapshot: next }
      }
    }
  })

  panel = await mount(panelModule, { host })

  // Shows Review and Working, hides Completed completely.
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.ok(panel.find({ text: /自动化部署流水线重构/ }))
  assert.equal(panel.find({ text: /日志采集与告警复测/ }), null)
  assert.equal(panel.find({ text: /已完成（/ }), null)

  // Completion removes the card and displays the action receipt.
  await panel.press({ role: 'button', text: /确认完成/ })
  assert.equal(completedCalled, 'c-review')
  assert.equal(panel.find({ text: /首页导航改版/ }), null)
  assert.ok(panel.find({ text: /已确认完成/ }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('filters cards by workspace selection and shows Completed only when enabled', async () => {
  const snap = sampleSnapshot(true)
  const host = mockHost({
    requests: {
      'board.get': () => snap
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /已完成（1）/ }))

  await panel.select({ label: '筛选工作区' }, '前端改版')
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.equal(panel.find({ text: /自动化部署流水线重构/ }), null)

  // Selecting a workspace with 0 review cards shows quick jump back to all workspaces.
  await panel.select({ label: '筛选工作区' }, '后端接口服务')
  assert.ok(panel.find({ role: 'button', text: /查看全部工作区（1）/ }))
  await panel.press({ role: 'button', text: /查看全部工作区（1）/ })
  assert.ok(panel.find({ text: /首页导航改版/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('the board settings switch writes the preference and reflects the worker snapshot', async () => {
  const snap = sampleSnapshot()
  let saved: boolean | undefined
  let attempts = 0
  const host = mockHost({ requests: {
    'board.get': () => snap,
    'board.setCloseTabOnComplete': ({ checked }) => {
      attempts += 1
      if (attempts === 1) throw new Error('storage temporarily unavailable')
      saved = checked
      return { ...snap, settings: { ...snap.settings, closeTabOnComplete: checked } }
    }
  } })
  panel = await mount(panelModule, { host })
  const toggle = { label: '确认完成时关闭标签' }
  assert.equal(panel.find(toggle), null)
  await panel.press({ label: '看板设置' })
  assert.equal(panel.find(toggle)?.props.checked, true)
  await panel.toggle(toggle)
  assert.ok(panel.find({ text: '关闭标签设置保存失败' }))
  assert.equal(panel.find(toggle)?.props.checked, true)
  await panel.toggle(toggle)
  assert.equal(saved, false)
  assert.equal(panel.find(toggle)?.props.checked, false)
  assert.equal(panel.find({ text: '关闭标签设置保存失败' }), null)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('one optimistic card highlights before the RPC resolves, then failure returns the last confirmed focus', async () => {
  const base = sampleSnapshot()
  let finish: ((result: import('./protocol').OpenCardResult) => void) | undefined
  let received: ((id: string) => void) | undefined
  const sent = new Promise<string>((resolve) => { received = resolve })
  const focus = {
    focusRevision: 1, workspaceKey: 'wt-2', focusedWorktreeId: 'wt-2',
    focusedWorkspace: '后端接口服务', focusedSessionId: 'c-working', activeCardId: 'c-working'
  }
  const snap = { ...base, revision: 1, focus }
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.open': ({ requestId }) => {
        received?.(requestId)
        return new Promise((resolve) => { finish = resolve })
      }
    }
  })
  panel = await mount(panelModule, { host })
  const view = panel
  const active = () => view.findAll({ type: 'Badge', text: '正在查看' })
  assert.equal(active().length, 1)
  assert.ok(view.find({ type: 'Box', text: /自动化部署流水线重构 正在查看/ }))
  const reviewOpen = view.findAll({ type: 'Button', text: '去查看' })[0]
  const click = view.press(reviewOpen)
  const request = await sent
  try {
    const optimistic = () => view.find({ type: 'Box', text: /首页导航改版 正在查看/ })
    for (let i = 0; i < 20 && !optimistic(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(active().length, 1)
    assert.ok(optimistic())
  } finally {
    finish?.({ kind: 'unverified', ok: false, requestId: request, focus, message: '目标标签存在同名对话' })
    await click
  }
  assert.equal(active().length, 1)
  assert.ok(view.find({ type: 'Box', text: /自动化部署流水线重构 正在查看/ }))
  assert.ok(view.find({ type: 'Callout', text: /目标标签存在同名对话/ }))
  await view.post('board.changed', { ...snap, revision: 2, focus: { ...focus, focusRevision: 2,
    activeCardId: null, focusedSessionId: null, workspaceKey: 'different' } })
  assert.equal(active().length, 0)
  await view.post('board.changed', snap)
  assert.equal(active().length, 0)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('blocked children are folded by default, expand in priority order and navigate as children', async () => {
  const snap = sampleSnapshot()
  const root = snap.cards[0]
  const common = { workspace: root.workspace, agent: 'codex', updatedAt: 1796400000000, children: [] }
  root.children = [
    { ...common, id: 'normal', title: '采集工作数据', rawState: 'working', needsDecision: false },
    { ...common, id: 'blocked', title: '确认脚本权限', rawState: 'blocked', needsDecision: true }
  ]
  root.blockedChildCount = 1
  const host = mockHost({
    requests: {
      'board.get': () => ({ ...snap, warnings: ['部分主机未同步'] }),
      'card.open': ({ id, requestId }) => {
        assert.equal(id, 'blocked')
        return { kind: 'focused', ok: true, requestId, focus: {
          focusRevision: 1, workspaceKey: root.worktreeId, focusedWorktreeId: root.worktreeId,
          focusedWorkspace: root.workspace, focusedSessionId: id, activeCardId: root.id
        } }
      }
    }
  })
  panel = await mount(panelModule, { host })
  assert.equal(panel.find({ text: '确认脚本权限' }), null)
  assert.equal(panel.find({ type: 'Callout', text: '部分主机未同步' }), null)
  await panel.press({ label: '同步提示' })
  assert.ok(panel.find({ type: 'Callout', text: '部分主机未同步' }))
  await panel.press({ role: 'button', text: '查看阻塞（1/2）' })
  const title = panel.find({ type: 'Text', text: '确认脚本权限' })
  const next = panel.find({ type: 'Text', text: '采集工作数据' })
  assert.ok(title && next && title.path < next.path)
  await panel.press({ role: 'button', text: '去处理' })
  assert.equal(panel.findAll({ type: 'Badge', text: '正在查看' }).length, 1)
  assert.ok(panel.find({ type: 'Box', text: /确认脚本权限 正在查看/ }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('a rejected reply keeps its draft and a successful retry moves the card to working', async () => {
  const snap = sampleSnapshot()
  let attempt = 0
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.reply': ({ id, text }) => {
        assert.equal(text, '请补充结果')
        if (++attempt === 1) return { ok: false, message: '发送失败，请重试' }
        return { ok: true, snapshot: {
          ...snap, counts: { review: 0, working: 2, done: 1 },
          cards: snap.cards.map((card) => card.id === id ? { ...card, bucket: 'working', rawState: 'working' } : card)
        } }
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.press({ role: 'button', text: '回复' })
  await panel.type({ label: '快捷回复' }, '请补充结果', { submit: true })
  assert.equal(panel.valueOf({ label: '快捷回复' }), '请补充结果')
  assert.ok(panel.find({ type: 'Callout', text: /发送失败/ }))
  await panel.press({ role: 'button', text: '发送' })
  assert.equal(panel.find({ label: '快捷回复' }), null)
  assert.ok(panel.find({ type: 'Callout', text: /已发送回复/ }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('an active cross-worktree child keeps its root in the following-workspace view', async () => {
  const snap = sampleSnapshot()
  snap.settings.workspaceScope = 'focused'
  const root = snap.cards[0]
  root.workspaceKey = 'wt-1'
  root.children = [{ id: 'cross', title: '跨工作区子任务', workspace: snap.cards[1].workspace, workspaceKey: 'wt-2',
    rawState: 'working', agent: 'codex', needsDecision: false, updatedAt: root.updatedAt, children: [] }]
  snap.focus = { focusRevision: 1, workspaceKey: 'wt-2', focusedWorktreeId: 'wt-2',
    focusedWorkspace: snap.cards[1].workspace, focusedSessionId: 'cross', activeCardId: root.id }
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })
  assert.ok(panel.find({ type: 'Text', text: root.title }))
  assert.ok(panel.find({ type: 'Text', text: '跨工作区子任务' }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('working blockers share one row with view and active root children use a card surface', async () => {
  const snap = sampleSnapshot()
  const [review, working] = snap.cards
  const nested = (id: string, blocked: boolean) => ({
    id, title: id, workspace: review.workspace, agent: 'codex',
    rawState: blocked ? 'blocked' as const : 'working' as const, needsDecision: blocked, updatedAt: review.updatedAt, children: []
  })
  review.children = [nested('普通子任务', false)]
  working.children = [nested('阻塞子任务', true)]
  working.blockedChildCount = 1
  snap.focus = { focusRevision: 1, workspaceKey: 'wt-1', focusedWorktreeId: 'wt-1',
    focusedWorkspace: review.workspace, focusedSessionId: review.id, activeCardId: review.id }
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })
  assert.equal(panel.findAll({ type: 'Badge', text: '1 个子任务阻塞' }).length, 1)
  assert.ok(panel.find({ type: 'Row', text: '查看阻塞（1/1） 去查看' }))
  await panel.press({ role: 'button', text: '子任务（1）' })
  assert.ok(panel.findAll({ type: 'Box', text: /普通子任务 运行中/ }).some((box) => box.props.background === 'card'))
  const wrap = panel.find({ type: 'Row', text: '确认完成 去查看 回复 看全文' })
  assert.equal(wrap?.props.wrap, true)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('a reopen error outlives the earlier reply success timer', async () => {
  const snap = sampleSnapshot(true)
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((task: () => void, ms?: number) => realSetTimeout(task, ms === 3000 ? 150 : ms)) as typeof setTimeout
  try {
    panel = await mount(panelModule, { host: mockHost({ requests: {
      'board.get': () => snap,
      'card.reply': () => ({ ok: true }),
      'card.reopen': () => ({ ok: false, message: '这条归档会话已关闭，无法移回待审。' })
    } }) })
    await panel.press({ role: 'button', text: '回复' })
    await panel.type({ label: '快捷回复' }, '请继续', { submit: true })
    assert.ok(panel.find({ type: 'Callout', text: /已发送回复/ }))
    await panel.toggle({ type: 'Collapsible', label: '已完成（1）' })
    await panel.press({ role: 'button', text: '移回待审' })
    await new Promise((resolve) => realSetTimeout(resolve, 200))
    await panel.rerender()
    assert.ok(panel.find({ type: 'Callout', text: /无法移回待审/ }))
    const shrink = panel.findAll({ type: 'Box' }).filter((box) => box.props.shrink === false)
    assert.ok(shrink.some((box) => box.text === '移回待审'))
    assert.ok(panel.findAll({ type: 'Box' }).some((box) => box.props.minWidth === 0 && /无法移回待审/.test(box.text)))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
})

test('a reply that arrives after unmount schedules no notice timer', async () => {
  const snap = sampleSnapshot()
  let finish: ((result: { ok: boolean }) => void) | undefined
  let markEntered: (() => void) | undefined
  const entered = new Promise<void>((resolve) => { markEntered = resolve })
  let timers = 0
  let unmounted = false
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((task: () => void, ms?: number) => {
    if (ms === 3000 && unmounted) timers++
    return realSetTimeout(task, ms)
  }) as typeof setTimeout
  try {
    panel = await mount(panelModule, { host: mockHost({ requests: {
      'board.get': () => snap,
      'card.reply': () => {
        markEntered?.()
        return new Promise((resolve) => { finish = resolve })
      }
    } }) })
    const view = panel
    await view.press({ role: 'button', text: '回复' })
    const reply = view.type({ label: '快捷回复' }, '请继续', { submit: true }).catch(() => undefined)
    await entered
    await view.unmount()
    unmounted = true
    panel = undefined
    finish?.({ ok: true })
    await reply
    assert.equal(timers, 0)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    finish?.({ ok: true })
    globalThis.setTimeout = realSetTimeout
  }
})
