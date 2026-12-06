import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import type { BoardSnapshot } from './protocol'
import * as panelModule from './panel'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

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

  // Press 确认完成 -> disappears from Review without leaving a stale banner.
  await panel.press({ role: 'button', text: /确认完成/ })
  assert.equal(completedCalled, 'c-review')
  assert.equal(panel.find({ text: /首页导航改版/ }), null)
  assert.equal(panel.find({ text: /已确认完成/ }), null)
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
})

test('unavailable review cards keep their identity and expose only explicit record archiving', async () => {
  const sample = sampleSnapshot()
  const snap: BoardSnapshot = {
    ...sample,
    cards: [{ ...sample.cards[0], unavailable: true }],
    counts: { review: 1, working: 0, done: 0 }
  }
  let archived = ''
  panel = await mount(panelModule, { host: mockHost({ requests: {
    'board.get': () => snap,
    'card.complete': (input: unknown) => {
      archived = (input as { id: string }).id
      return { ok: true, snapshot: { ...snap, cards: [], counts: { review: 0, working: 0, done: 0 } } }
    }
  } }) })
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.ok(panel.find({ text: /会话暂不可用/ }))
  assert.equal(panel.find({ role: 'button', text: /^回复$/ }), null)
  assert.equal(panel.find({ role: 'button', text: /^看全文$/ }), null)
  assert.equal(panel.find({ role: 'button', text: /^去查看$/ }), null)
  await panel.press({ role: 'button', text: /^归档记录$/ })
  assert.equal(archived, 'c-review')
  assert.equal(panel.find({ text: /首页导航改版/ }), null)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('missing final synthesis and partial metadata are clearly distinguished from a completed reply', async () => {
  const sample = sampleSnapshot()
  const snap: BoardSnapshot = {
    ...sample,
    cards: [{ ...sample.cards[0], needsSummary: true }],
    warnings: ['编排历史读取不完整'],
    counts: { review: 1, working: 0, done: 0 }
  }
  panel = await mount(panelModule, { host: mockHost({ requests: { 'board.get': () => snap } }) })
  assert.ok(panel.find({ text: /^待确认收尾$/ }))
  assert.ok(panel.find({ text: /尚未检测到主控的新总结/ }))
  assert.equal(panel.find({ text: /编排历史读取不完整/ }), null)
  await panel.press({ role: 'button', label: '查看同步提示' })
  assert.ok(panel.find({ text: /编排历史读取不完整/ }))
  await panel.press({ role: 'button', label: '收起同步提示' })
  assert.equal(panel.find({ text: /编排历史读取不完整/ }), null)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('ambiguous conversation navigation explains the refusal in the panel', async () => {
  panel = await mount(panelModule, { host: mockHost({ requests: {
    'board.get': () => sampleSnapshot(),
    'card.open': () => ({ ok: false, message: '存在同名对话，请手动选择' })
  } }) })
  await panel.press({ role: 'button', text: /^去查看$/ })
  assert.ok(panel.find({ text: /存在同名对话，请手动选择/ }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})
