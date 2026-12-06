import { assert, test } from 'orca/testing'
import { buildGraph, sessionKey, type ParentEdge } from './graph'
import type { LiveSession } from './protocol'
import { buildCards, emptyStore, hashText, markCardDone, normalizeStore, reconcileSessions, restoreGraph } from './state'

const now = Date.UTC(2026, 0, 5)
const options = { now, seedExistingDoneOnFirstRun: false }

function node(id: string, overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id, kind: 'chat', rawState: 'done', agent: 'codex', worktreeId: 'worktree', scope: 'instance',
    workspace: 'Project', repo: 'example', paneKey: id, title: id,
    lastAssistantMessage: 'Initial reply', updatedAt: now, availability: 'open', ...overrides
  }
}

function edge(child: string, parent: string, evidence: ParentEdge['evidence'] = 'parent-pane', scope = 'instance'): ParentEdge {
  return { child, parent, scope, evidence, sourceId: parent }
}

test('a long chain in multiple worktrees reaches one root in either input order', () => {
  const root = node('bot', { botName: 'coordinator' })
  const chain = Array.from({ length: 300 }, (_, i) => node(`worker-${i}`, { worktreeId: `wt-${i % 6}` }))
  const edges = chain.map((child, i) => edge(child.id, i === 0 ? root.id : chain[i - 1].id))
  const nodes = [root, ...chain]
  for (const graph of [buildGraph(nodes, edges), buildGraph([...nodes].reverse(), [...edges].reverse())]) {
    assert.deepEqual(graph.roots, [root.id])
    assert.deepEqual(graph.membership.get('worker-299'), { kind: 'child', parent: 'worker-298', root: 'bot' })
    assert.deepEqual(graph.issues, [])
  }
})

test('a current direct assignment beats pane and run evidence and a replaced dispatch drops the old edge', () => {
  const nodes = [node('A'), node('B'), node('C'), node('child', { delegated: true, scope: 'new-dispatch' })]
  const previous = [edge('child', 'A', 'assigned-delegator', 'old-dispatch')]
  const current = [
    edge('child', 'C', 'run-coordinator', 'new-dispatch'),
    edge('child', 'B', 'parent-pane', 'new-dispatch'),
    edge('child', 'A', 'assigned-delegator', 'new-dispatch')
  ]
  assert.equal(buildGraph(nodes, current, previous).edges.get('child')?.parent, 'A')
  assert.equal(buildGraph(nodes, current.slice(0, 2), previous).edges.get('child')?.parent, 'B')
  assert.equal(buildGraph(nodes, [], previous).membership.get('child')?.kind, 'unresolved')
})

test('cycles, ambiguous parents, and a missing known parent are excluded from roots', () => {
  const ids = ['root', 'a', 'b', 'c', 'under-cycle', 'conflict', 'missing', 'self', 'unresolved']
  const nodes = ids.map((id) => node(id, { delegated: id === 'unresolved' }))
  const graph = buildGraph(nodes, [
    edge('a', 'b'), edge('b', 'c'), edge('c', 'a'), edge('under-cycle', 'a'), edge('self', 'self'),
    edge('conflict', 'root'), edge('conflict', 'missing'), edge('missing', 'offline')
  ])
  assert.deepEqual(graph.roots, ['root'])
  for (const id of ['a', 'b', 'c', 'under-cycle', 'self']) assert.deepEqual(graph.membership.get(id), { kind: 'unresolved', reason: 'cycle' })
  assert.deepEqual(graph.membership.get('conflict'), { kind: 'unresolved', reason: 'conflict' })
  assert.deepEqual(graph.membership.get('missing'), { kind: 'unresolved', reason: 'missing-parent' })
})

test('identical session IDs or workspace labels on distinct hosts do not share a card or filter key', () => {
  const local = node(sessionKey('local', 'same'), { hostId: 'local', rawState: 'working' })
  const remote = node(sessionKey('remote', 'same'), { hostId: 'remote', rawState: 'working' })
  const sessions = [local, remote]
  const graph = buildGraph(sessions)
  const { workspaces, cards } = buildCards(emptyStore(), sessions, [], graph)
  assert.equal(cards.length, 2)
  assert.equal(workspaces.length, 2)
  assert.equal(new Set(cards.map((card) => card.workspaceKey)).size, 2)
})

test('blocked descendants count once, even behind a hidden coordinator, and notifications are root-only', () => {
  const root = node('root')
  const parent = node('parent', { workspace: 'Hidden' })
  const blocked = node('blocked', { rawState: 'blocked' })
  const waiting = node('waiting', { rawState: 'waiting', workspace: 'Hidden' })
  const sessions = [root, parent, blocked, waiting]
  const edges = [edge('parent', 'root'), edge('blocked', 'parent'), edge('blocked', 'parent'), edge('waiting', 'blocked')]
  const graph = buildGraph(sessions, edges)
  const { store, newlyInReview } = reconcileSessions(emptyStore(), sessions, options, graph)
  const view = buildCards(store, sessions, ['Hidden'], graph)
  assert.deepEqual(view.counts, { review: 0, working: 1, done: 0 })
  assert.deepEqual(newlyInReview, [])
  assert.equal(view.cards[0].activeChildCount, 2)
  assert.equal(view.cards[0].blockedChildCount, 2)
  assert.deepEqual(view.cards[0].blockedChildren?.map((item) => item.id), ['blocked'])
  assert.deepEqual(view.cards[0].children?.map((item) => item.id), ['blocked'])
})

test('restoreGraph retains a verified chain and blocked state when its intermediate pane and child are temporarily missing', () => {
  const root = node('root')
  const parent = node('parent', { delegated: true })
  const child = node('child', { delegated: true, rawState: 'waiting', scope: 'lease', dispatchId: 'd1' })
  const graph = buildGraph([root, parent, child], [edge('parent', 'root'), edge('child', 'parent', 'assigned-delegator', 'lease')])
  const { store } = reconcileSessions(emptyStore(), [root, parent, child], options, graph)
  const restored = restoreGraph(normalizeStore(JSON.parse(JSON.stringify(store))), [root], [], now + 60_000, false)
  const view = buildCards(store, [root], [], restored)
  assert.deepEqual(view.cards.map((card) => card.id), ['root'])
  assert.equal(view.cards[0].blockedChildCount, 1)
  assert.equal(view.cards[0].blockedChildren?.[0].navigable, false)
  assert.equal(view.cards[0].children?.[0].children[0].id, 'child')
})

test('legacy manual completion survives and only a verified identical delegated turn heals a legacy human marker', () => {
  const root = node('root')
  const child = node('child', { prompt: '核验后的超长派单'.repeat(100), verifiedDelegatedInput: true, delegated: true })
  const base = markCardDone(emptyStore(), root, now + 10_000)
  const original = reconcileSessions(base, [{ ...child, verifiedDelegatedInput: undefined, delegated: false }], options).store.records.child
  for (const version of ['0.1.0', '0.1.1', '0.1.2']) {
    const legacy = {
      ...base,
      records: { ...base.records, child: {
        ...original, session: undefined, bucket: 'review', version, pendingHumanTurn: true,
        lastHumanPromptAt: now, lastPromptHash: hashText(child.prompt || '')
      } }
    }
    const graph = buildGraph([root, child], [edge('child', 'root')])
    const migrated = reconcileSessions(normalizeStore(legacy), [root, child], options, graph).store
    assert.equal(migrated.records.root.completedAt, now + 10_000)
    assert.equal(migrated.records.child.pendingHumanTurn, false)
    assert.equal(migrated.records.child.lastHumanPromptAt, null)
    assert.equal(migrated.records.child.bucket, 'done')
    const newTurn = { ...child, prompt: '真正的用户追问' }
    const unmatched = reconcileSessions(normalizeStore(legacy), [root, newTurn], options,
      buildGraph([root, newTurn], [edge('child', 'root')])).store
    assert.equal(unmatched.records.child.pendingHumanTurn, true)
  }
})

test('a closed root anchors active children until current-generation release settles the last one', () => {
  const root = node('root')
  const child = node('child', { rawState: 'blocked', delegated: true, scope: 'lease' })
  const nodes = [root, child]
  const graph = buildGraph(nodes, [edge('child', 'root', 'assigned-delegator', 'lease')])
  const { store } = reconcileSessions(emptyStore(), nodes, options, graph)
  const close = new Map<string, 'closed' | 'released'>([['root', 'closed']])
  const stillWorking = restoreGraph(store, [], [], now + 100, true, close)
  assert.equal(buildCards(store, [], [], stillWorking).cards[0].blockedChildCount, 1)
  close.set('child', 'released')
  const settled = restoreGraph(store, [], [], now + 100, true, close)
  const result = reconcileSessions(store, [], { ...options, now: now + 100 }, settled)
  assert.equal(result.store.records.root.archivedBy, 'closed')
  assert.equal(result.store.records.child.archivedBy, 'released')
  assert.deepEqual(result.newlyInReview, [])
  assert.deepEqual(buildCards(result.store, [], [], settled).counts, { review: 0, working: 0, done: 1 })
})

test('a legacy retained snapshot remains renderable after a restart and leaves its manual intent intact', () => {
  const prior = node('legacy')
  const record = reconcileSessions(emptyStore(), [prior], options).store.records.legacy
  const legacy = normalizeStore({
    version: 1, bootstrapped: true, records: { legacy: {
      ...record, session: undefined, manualReopenAt: now,
      snapshot: { kind: prior.kind, agent: prior.agent, worktreeId: prior.worktreeId, workspace: prior.workspace,
        repo: prior.repo, paneKey: prior.paneKey, title: prior.title }
    } }
  })
  const graph = restoreGraph(legacy, [], [], now + 1000, false)
  const result = reconcileSessions(legacy, [], { ...options, now: now + 1000 }, graph)
  const show = buildCards(result.store, [], [], graph)
  assert.equal(show.cards[0].title, prior.title)
  assert.equal(show.cards[0].unavailable, true)
  assert.equal(show.cards[0].bucket, 'review')
  assert.equal(result.store.records.legacy.manualReopenAt, now)
})

test('a proven independent turn survives a stale pane edge from its completed dispatch', () => {
  const parent = node('old-parent')
  const independent = node('reentered', {
    rawState: 'working', dispatchId: 'ended', scope: 'human:new', verifiedIndependentInput: true, inputRevision: 'new'
  })
  const { store } = reconcileSessions(emptyStore(), [parent, independent], options)
  const stale = { ...independent, scope: 'lease-ended', verifiedIndependentInput: undefined, delegated: true }
  const observed = edge(stale.id, parent.id, 'parent-pane', stale.scope)
  const restored = restoreGraph(normalizeStore(JSON.parse(JSON.stringify(store))), [parent, stale], [observed], now, false)
  assert.equal(restored.membership.get(stale.id)?.kind, 'root')
  const reassigned = { ...stale, dispatchId: 'new-dispatch', scope: 'lease-new' }
  const replacement = edge(stale.id, parent.id, 'assigned-delegator', reassigned.scope)
  assert.equal(restoreGraph(store, [parent, reassigned], [replacement], now, false).membership.get(stale.id)?.kind, 'child')
})
