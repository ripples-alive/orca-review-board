import { assert, test } from 'orca/testing'
import { createOrcaCliAdapter, findChatElementsInTree, formatSessionRef, verifyDispatchInput, type OrcaJsonRunner } from './orcaCli'
import { buildGraph } from './graph'
import type { LiveSession } from './protocol'
import { buildCards, emptyStore, reconcileSessions } from './state'

const root = '10000000-0000-4000-8000-000000000001'
const child = '10000000-0000-4000-8000-000000000002'
const other = '10000000-0000-4000-8000-000000000003'
const now = Date.UTC(2026, 0, 5, 10)
const task = 'task_child'
const dispatch = 'ctx_child'
const runId = 'run_all'
const handle = 'structworker_child'
const childPane = `structured-agent-session-${child}:conversation`

function found(result: unknown) { return { ok: true, result } }
function argsKey(args: string[]): string { return args.slice(0, 2).join(' ') }

function agent(id = child, overrides: Record<string, unknown> = {}) {
  return {
    orcaSessionId: id, hostId: 'local', kind: 'chat', worktreeId: 'wt-1', workspace: 'Dev',
    repo: 'project', title: id, state: 'working', paneKey: id === child ? childPane : `pane-${id}`,
    updatedAt: now + 1000, ...overrides
  }
}

function target(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: formatSessionRef(child), kind: 'chat', title: 'Review task', agent: 'codex', rawState: 'working',
    worktreeId: 'wt-1', workspace: 'Dev', repo: 'project', paneKey: childPane,
    updatedAt: now, lastAssistantMessage: '', ...overrides
  }
}

function fallback(args: string[], agents = [agent()]) {
  switch (argsKey(args)) {
    case 'agent list': return found({ agents })
    case 'worktree ps': return found({ worktrees: [] })
    case 'orchestration worker-list': return found({ workers: [], page: { nextCursor: null } })
    case 'orchestration run-list': return found({ runs: [], nextCursor: null })
    case 'orchestration inbox': return found({ messages: [] })
    default: throw new Error(`Unexpected command ${argsKey(args)}`)
  }
}

function brief(spec: string, coordinator = root) {
  return [
    'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.',
    ...(coordinator ? [`Your coordinator's Orca session ID is: ${formatSessionRef(coordinator)}`] : []),
    `Your task ID is: ${task}`,
    `Your Orca session ID is: ${formatSessionRef(child)}`,
    `orca orchestration send --dispatch-id ${dispatch} --outcome succeeded`,
    '=== TASK ===',
    spec
  ].join('\n')
}

test('full Chinese dispatch input accepts CRLF and optional coordinator lines, and rejects appended or quoted input', () => {
  const spec = '实现根任务、阻塞子任务与回执。\n'.repeat(200)
  assert.equal(verifyDispatchInput(brief(spec).replace(/\n/g, '\r\n'), spec, child, dispatch, task)?.coordinator, formatSessionRef(root))
  assert.equal(verifyDispatchInput(brief(spec, ''), spec, child, dispatch, task)?.coordinator, '')
  assert.equal(verifyDispatchInput(brief(spec).slice(0, 200), spec, child, dispatch, task), null)
  assert.equal(verifyDispatchInput(brief(spec) + '\n现在请另行做一件事', spec, child, dispatch, task), null)
  assert.equal(verifyDispatchInput('引用如下\n' + brief(spec), spec, child, dispatch, task), null)
})

test('verified dispatch creator beats a different parent pane and remains attached after the prompt changes', async () => {
  const spec = '实现并验收当前任务。'.repeat(400)
  let prompt = brief(spec)
  const incarnation = `structured:${child}`
  const resource = { ownerDispatchId: dispatch, endpointIncarnation: incarnation, terminalHandle: handle }
  const calls: string[][] = []
  const adapter = createOrcaCliAdapter(async (args) => {
    calls.push(args)
    switch (argsKey(args)) {
      case 'worktree ps': return found({ worktrees: [{ worktreeId: 'wt-1', isActive: true,
        agents: [{ orcaSessionId: child, paneKey: childPane, parentPaneKey: `pane-${other}`, prompt: (prompt.startsWith('You are working inside Orca') ?
          `You are working inside Orca, a multi-agent IDE. Your task ID is: ${task} === TASK === ${spec}` : prompt).slice(0, 200) }] }] })
      case 'orchestration worker-list': return found({ page: { nextCursor: null }, workers: [{
        dispatchId: dispatch, taskId: task, runId, agentTerminalHandle: handle, resource
      }] })
      case 'orchestration run-list': return found({ runs: [{ id: runId, coordinator_handle: formatSessionRef(other) }], nextCursor: null })
      case 'orchestration worker-show': return found({
        terminalResource: resource, dispatch: { id: dispatch, taskId: task, runId, processIncarnation: incarnation,
          assigneeHandle: handle, assigneePaneKey: childPane, dispatchedAt: '2026-01-05 10:00:00' }
      })
      case 'orchestration task-list': return found({ tasks: [{ id: task, spec }] })
      case 'agent read': return found({ orcaSessionId: child, entries: [{ kind: 'message', role: 'user', text: prompt }] })
      default: return fallback(args, [agent(root), agent(child), agent(other)])
    }
  })
  const first = await adapter.scan()
  const graph = buildGraph(first.sessions, first.edges)
  assert.equal(graph.edges.get(formatSessionRef(child))?.parent, formatSessionRef(root))
  assert.equal(graph.edges.get(formatSessionRef(child))?.evidence, 'assigned-delegator')
  assert.equal(first.sessions.find((item) => item.id === formatSessionRef(child))?.verifiedDelegatedInput, true)
  const before = calls.filter((args) => args[1] === 'worker-show').length
  await adapter.scan()
  assert.equal(calls.filter((args) => args[1] === 'worker-show').length, before)
  prompt = '请继续处理这次委派中的后续问题'
  const later = await adapter.scan()
  assert.equal(buildGraph(later.sessions, later.edges, [...graph.edges.values()]).edges.get(formatSessionRef(child))?.parent,
    formatSessionRef(root))
})

test('worker and run cursors use their official shapes and a repeated cursor flags partial coverage', async () => {
  const calls: string[][] = []
  const adapter = createOrcaCliAdapter(async (args) => {
    calls.push(args)
    if (args[1] === 'worker-list') return found({ workers: [], page: { nextCursor: 'repeated-worker' } })
    if (args[1] === 'run-list') return found({ runs: [], nextCursor: args.includes('--cursor') ? null : 'second-run' })
    return fallback(args)
  })
  const scan = await adapter.scan()
  assert.equal(calls.filter((args) => args[1] === 'worker-list').length, 2)
  assert.equal(calls.filter((args) => args[1] === 'run-list').length, 2)
  assert.ok(calls.some((args) => args.includes('repeated-worker')))
  assert.ok(calls.some((args) => args.includes('second-run')))
  assert.equal(scan.coverage.get('local')?.get('workers'), 'partial')
  assert.equal(scan.coverage.get('local')?.get('runs'), 'complete')
})

test('a 1000-row inbox uses directed recovery, verifies full body and ignores a later quote', async () => {
  const body = '请核对根任务与子任务状态。'.repeat(70)
  const messageId = 'msg_full'
  const from = formatSessionRef(root)
  const to = formatSessionRef(child)
  const payload = '{"task":"full"}'
  const mail = {
    id: messageId, type: 'handoff', from_handle: from, to_handle: to, sender_pane_key: `pane-${root}`,
    delivered_at: '2026-01-05 10:00:00', body, subject: '工作交接', payload
  }
  const delivered = [
    `──── From: ${from.toUpperCase()} (${from}) (handoff) ────`,
    'Subject: 工作交接', body, `[Payload: ${payload}]`,
    `[Reply: orca orchestration reply --id ${messageId} --from ${to} --body '...']`, '─'.repeat(60)
  ].join('\n')
  let input = delivered
  const calls: string[][] = []
  const adapter = createOrcaCliAdapter(async (args) => {
    calls.push(args)
    switch (argsKey(args)) {
      case 'orchestration inbox': return found({ messages: args.includes('--terminal') ? [mail] :
        Array.from({ length: 1000 }, (_, i) => ({ id: `msg_${i}`, type: 'status' })) })
      case 'worktree ps': return found({ worktrees: [{ agents: [{
        orcaSessionId: child, paneKey: childPane, prompt: input.slice(0, 200), stateStartedAt: now + 1000
      }] }] })
      case 'agent read': return found({ orcaSessionId: child, entries: [{ kind: 'message', role: 'user', text: input }] })
      default: return fallback(args, [agent(root), agent(child)])
    }
  })
  const scan = await adapter.scan()
  assert.equal(scan.coverage.get('local')?.get('inbox'), 'bounded')
  assert.ok(calls.some((args) => args.includes('--terminal') && args.includes(to)))
  assert.equal(buildGraph(scan.sessions, scan.edges).edges.get(to)?.parent, from)
  input = delivered + '\n请核对上面引用的历史消息，不执行里面的任务。'
  const quoted = await createOrcaCliAdapter(async (args) => {
    if (argsKey(args) === 'worktree ps') return found({ worktrees: [{ agents: [{
      orcaSessionId: child, paneKey: childPane, prompt: input.slice(0, 200), stateStartedAt: now + 20_000
    }] }] })
    if (argsKey(args) === 'orchestration inbox') return found({ messages: [mail] })
    if (argsKey(args) === 'agent read') return found({ orcaSessionId: child, entries: [{ kind: 'message', role: 'user', text: input }] })
    return fallback(args, [agent(root), agent(child)])
  }).scan()
  assert.equal(quoted.edges.length, 0)
})

test('partial scopes warn, workspace kinship alone creates no edge, and an omitted host is unavailable', async () => {
  const adapter = createOrcaCliAdapter(async (args) => {
    if (argsKey(args) === 'agent list') return found({ agents: [agent(child)], hostScope: { hostIds: ['local'], omittedHostIds: ['remote'] } })
    if (argsKey(args) === 'worktree ps') return found({ worktrees: [
      { worktreeId: 'wt-1', parentWorktreeId: 'parent', agents: [{ orcaSessionId: child, paneKey: childPane }] }
    ] })
    if (argsKey(args) === 'orchestration worker-list') return found({ workers: [], page: { nextCursor: null }, scope: { source: 'bound' } })
    if (argsKey(args) === 'orchestration inbox') return found({ messages: {} })
    return fallback(args)
  })
  const scan = await adapter.scan()
  assert.equal(scan.coverage.get('remote')?.get('agents'), 'unavailable')
  assert.equal(scan.coverage.get('local')?.get('workers'), 'bounded')
  assert.equal(scan.coverage.get('local')?.get('inbox'), 'unavailable')
  assert.equal(scan.edges.length, 0)
  assert.ok(scan.warnings.length >= 3)
})

test('agent show only verifies an exact ID and location, and a sleeping session cannot be closed', async () => {
  let value: unknown = { orcaSessionId: other, places: [] }
  const adapter = createOrcaCliAdapter(async () => found(value))
  assert.equal(await adapter.getSessionLocation(target()), 'unknown')
  value = { orcaSessionId: child, places: [], sleeping: true }
  assert.equal(await adapter.getSessionLocation(target()), 'unknown')
  value = { orcaSessionId: child, places: [] }
  assert.equal(await adapter.getSessionLocation(target({ rawState: 'done' })), 'closed')
  for (const session of [target(), target({ botHome: true, rawState: 'done' }),
    target({ botName: 'assistant', botHome: false, rawState: 'done' })]) {
    assert.equal(await adapter.getSessionLocation(session), 'unknown')
  }
  value = { orcaSessionId: child, places: [{ paneKey: childPane, worktreeId: 'wt-1' }] }
  assert.equal(await adapter.getSessionLocation(target()), 'located')
})

test('native chat clicks only a unique exact label inside a pinned window', async () => {
  const title = 'Review task'
  const calls: string[][] = []
  let duplicates = false
  const adapter = createOrcaCliAdapter(async (args) => {
    calls.push(args)
    if (args[0] === 'computer') return found({
      snapshot: { treeText: `15 sortable ${title} 关闭选项卡 ${title}`, window: { id: 4 } },
      ...(args[1] === 'click' ? { action: { verification: { state: 'verified' } } } : {})
    })
    return fallback(args, [agent(child, { title }), ...(duplicates ? [agent(other, { title })] : [])])
  })
  await adapter.scan()
  assert.equal(await adapter.selectNativeChat(target(), () => true, true), true)
  const click = calls.find((args) => args[1] === 'click')
  assert.ok(click?.includes('--window-id') && click.includes('4') && click.includes('15'))
  assert.deepEqual(findChatElementsInTree('12 sortable Review t… Close tab Review t…', title), [])
  assert.deepEqual(findChatElementsInTree('12 sortable Review task Close tab Review task', title, [title, 'Review task Close tab Review task']), [])
  duplicates = true
  await adapter.scan()
  const before = calls.length
  assert.equal(await adapter.selectNativeChat(target(), () => true, true), false)
  assert.equal(calls.length, before)
})

test('Bot must return focused and terminal must confirm a connected exact split leaf', async () => {
  let focused = false
  let navigated = false
  let activeLeafId = 'other'
  let connected = true
  const adapter = createOrcaCliAdapter(async (args) => {
    if (args[0] === 'bot') {
      assert.ok(args.includes(`--chat=${child}`))
      return found({ focused })
    }
    if (args[1] === 'list') return found({ terminals: [
      { handle: 'term_good', tabId: 'tab', leafId: 'leaf', ptyId: 'pty', worktreeId: 'wt-1', connected },
      { handle: 'term_other', tabId: 'tab', leafId: 'other', ptyId: 'pty-2', worktreeId: 'wt-1', connected: true }
    ] })
    assert.ok(args.includes('term_good'))
    return found({ focus: { handle: 'term_good', tabId: 'tab', navigated, activeLeafId } })
  })
  const bot = target({ botName: 'coordinator', botHome: true })
  assert.equal((await adapter.focusBotChat(bot, () => true)).ok, false)
  focused = true
  assert.equal((await adapter.focusBotChat(bot, () => true)).ok, true)
  const terminal = target({ kind: 'terminal', paneKey: 'tab:leaf' })
  assert.equal((await adapter.focusSession(terminal, () => true)).ok, false)
  navigated = true
  assert.equal((await adapter.focusSession(terminal, () => true)).ok, false)
  activeLeafId = 'leaf'
  assert.equal((await adapter.focusSession(terminal, () => true)).ok, true)
  connected = false
  assert.equal((await adapter.focusSession(terminal, () => true)).ok, false)
})

test('quick replies are passed as one literal CLI argument', async () => {
  const calls: string[][] = []
  const runner: OrcaJsonRunner = async (args) => { calls.push(args); return found({}) }
  const body = '请解释 $(example) 和 `quoted`\n--focus'
  assert.equal((await createOrcaCliAdapter(runner).sendReply(target(), body)).ok, true)
  assert.deepEqual(calls[0], [
    'agent', 'send', '--json', '--id', formatSessionRef(child), `--text=${body}`, '--environment', 'local'
  ])
})

test('the Jump palette selects the exact title, project and worktree in its original window', async () => {
  const title = 'Review task'
  const input = '8 combo box (expanded, settable) Jump to...'
  let pickerOpen = false
  let selected = false
  const snapshot = (treeText: string) => found({ snapshot: { treeText, window: { id: 5 } } })
  const adapter = createOrcaCliAdapter(async (args) => {
    if (args[0] !== 'computer') return fallback(args, [agent(child, { title })])
    if (args[1] === 'get-app-state') {
      if (args.includes(`--query=${title}`)) return snapshot(pickerOpen ? [
        `${input}, Value: ${title}`,
        `11 text ${title} Active just now Host: Mac project Dev`,
        `12 text ${title} Active just now Host: Mac project Staging`
      ].join('\n') : 'Nothing selected')
      return snapshot(pickerOpen ? input : '2 button Search worktrees and browser tabs')
    }
    assert.ok(args.includes('--window-id') && args.includes('5'))
    const index = args[args.indexOf('--element-index') + 1]
    if (index === '2') pickerOpen = true
    if (args[1] === 'set-value') assert.ok(args.includes(`--value=${title}`))
    if (index === '11') {
      selected = true
      return snapshot(`21 sortable ${title} Close tab ${title}`)
    }
    return snapshot(input)
  })
  await adapter.scan()
  assert.equal(await adapter.selectNativeChat(target(), () => true, false), true)
  assert.equal(selected, true)
})

test('release needs the exact current owner, captured archive and a complete worker inventory', async () => {
  const resource = {
    ownerDispatchId: dispatch, endpointIncarnation: `structured:${child}`,
    releaseState: 'released', releaseCompletedAt: '2026-01-05 10:01:00',
    archive: { status: 'captured' }, terminalHandle: handle
  }
  let workerScope = 'all'
  let rowDispatch = 'previous-dispatch'
  const adapter = createOrcaCliAdapter(async (args) => argsKey(args) === 'orchestration worker-list'
    ? found({ workers: [{
      dispatchId: rowDispatch, taskId: task, runId, terminalState: 'released', agentTerminalHandle: handle, resource
    }], page: { nextCursor: null }, scope: { source: workerScope } })
    : fallback(args, []))
  const id = formatSessionRef(child)
  assert.equal((await adapter.scan()).released.has(id), false)
  rowDispatch = dispatch
  workerScope = 'bound'
  assert.equal((await adapter.scan()).released.has(id), false)
  workerScope = 'all'
  assert.equal((await adapter.scan()).released.get(id), JSON.stringify([resource.endpointIncarnation, dispatch]))
})

test('a located released Chat verifies a 145-character native brief and a later timestamp-free human turn', async () => {
  const spec = '核验评审看板当前的子任务关联。'.repeat(40)
  const input = brief(spec)
  const preview = `You are working inside Orca, a multi-agent IDE. Your task ID is: ${task} === TASK === ${spec}`.slice(0, 145)
  const human = '现在开始一个独立的新问题。'
  const incarnation = `structured:${child}`
  const resource = { ownerDispatchId: dispatch, endpointIncarnation: incarnation, terminalHandle: handle,
    releaseState: 'released', releaseCompletedAt: now + 900, archive: { status: 'captured' } }
  let newInput = false
  let queried = 0
  const run: OrcaJsonRunner = async (args) => {
    switch (argsKey(args)) {
      case 'worktree ps': return found({ worktrees: [{ worktreeId: 'wt-1', agents: [{
        orcaSessionId: child, paneKey: childPane, prompt: newInput ? human : preview, stateStartedAt: now + 1000
      }] }] })
      case 'orchestration worker-list': return found({ page: { nextCursor: null }, workers: [{
        dispatchId: dispatch, taskId: task, runId, dispatchStatus: 'completed', agentTerminalHandle: handle,
        terminalState: 'released', resource
      }] })
      case 'orchestration worker-show':
        queried++
        return found({ terminalResource: resource, dispatch: {
          id: dispatch, taskId: task, runId, assigneePaneKey: childPane, assigneeHandle: handle,
          processIncarnation: incarnation, dispatchedAt: now, completedAt: now + 500
        } })
      case 'agent show': return found({ orcaSessionId: child, places: [{ paneKey: childPane, worktreeId: 'wt-1' }] })
      case 'orchestration task-list': return found({ tasks: [{ id: task, spec }] })
      case 'agent read': return found({ orcaSessionId: child, entries: [
        { kind: 'message', role: 'user', text: input },
        { kind: 'message', role: 'assistant', text: '已完成委派。' },
        ...(newInput ? [{ kind: 'message', role: 'user', text: human }] : [])
      ] })
      default: return fallback(args, [agent(root), agent(child, { state: newInput ? 'working' : 'done' })])
    }
  }
  const scan = await createOrcaCliAdapter(run).scan()
  assert.equal(queried, 1)
  assert.equal(buildGraph(scan.sessions, scan.edges).edges.get(formatSessionRef(child))?.parent, formatSessionRef(root))
  newInput = true
  const later = await createOrcaCliAdapter(run).scan()
  assert.equal(buildGraph(later.sessions, later.edges, scan.edges).membership.get(formatSessionRef(child))?.kind, 'root')
})

test('a native mail envelope missing from both inbox windows stays unresolved and a direct Bot input stays root', async () => {
  const id = formatSessionRef(child)
  const envelope = `──── From: ${formatSessionRef(root)} (handoff) ────\n${'委派说明'.repeat(300)}\n[Reply: orca orchestration reply --id msg_evicted --from ${id} --body '...']\n${'─'.repeat(60)}`
  let input = envelope
  const calls: string[][] = []
  const run: OrcaJsonRunner = async (args) => {
    calls.push(args)
    switch (argsKey(args)) {
      case 'worktree ps': return found({ worktrees: [{ bot: 'assistant', agents: [{
        orcaSessionId: child, paneKey: childPane, prompt: input.slice(0, 145)
      }] }] })
      case 'bot chats': return found({ chats: [{ id: child, closed: false, home: true }] })
      case 'agent read': return found({ orcaSessionId: child, entries: [{ kind: 'message', role: 'user', text: input }] })
      case 'orchestration inbox': return found({ messages: args.includes('--terminal') ? [] :
        Array.from({ length: 1000 }, () => ({ type: 'status' })) })
      default: return fallback(args, [agent(child, { repo: 'Bots', workspace: 'assistant', state: 'waiting' })])
    }
  }
  const scan = await createOrcaCliAdapter(run).scan()
  assert.equal(buildGraph(scan.sessions, scan.edges).membership.get(id)?.kind, 'unresolved')
  assert.ok(calls.some((args) => args.includes('--terminal') && args.includes(id)))
  input = '这里是我直接发起的新问题。'
  const direct = await createOrcaCliAdapter(run).scan()
  assert.equal(buildGraph(direct.sessions, direct.edges).membership.get(id)?.kind, 'root')
})

test('Bot workspace identity blocks Git routing and only the exact open directory entry supplies the home flag and title', async () => {
  const untitled = 'untitled-chat'
  const blank = 'blank-chat'
  const home = 'home-chat'
  const namedHome = 'custom-home-chat'
  const agents = [agent(child, { title: 'Git task' }), ...[other, untitled, blank, home, namedHome].map((id) =>
    agent(id, { title: 'assistant' }))]
  const adapter = createOrcaCliAdapter(async (args) => {
    if (argsKey(args) === 'worktree ps') return found({ worktrees: [{
      worktreeId: 'wt-1', bot: 'assistant', agents
    }] })
    if (argsKey(args) === 'bot chats') return found({ chats: [
      { id: child, closed: true, title: 'Closed chat' },
      { id: other, home: false, closed: false, title: '  用 wg-quick 改造 WireGuard macOS 客户端  ' },
      { id: untitled, home: false, closed: false, title: ' (untitled) ' },
      { id: blank, home: false, closed: false, title: null },
      { id: home, home: true, closed: false, title: 'Home' },
      { id: namedHome, home: true, closed: false, title: '发布统筹' }
    ] })
    return fallback(args, agents)
  })
  const scan = await adapter.scan()
  assert.deepEqual(scan.sessions.map(({ botName, botHome, title }) => [botName, botHome, title]), [
    ['assistant', undefined, 'Git task'], ['assistant', false, '用 wg-quick 改造 WireGuard macOS 客户端'],
    ['assistant', false, 'assistant'], ['assistant', false, 'assistant'],
    ['assistant', true, 'assistant'], ['assistant', true, '发布统筹']
  ])
})

test('the Orca 1.4.293 terminal receipt verifies the exact split by handle, tab and worktree', async () => {
  let worktreeId = 'wt-1'
  const adapter = createOrcaCliAdapter(async (args) => args[1] === 'list'
    ? found({ terminals: [
      { connected: true, handle: 'chosen', ptyId: 'pty1', tabId: 'tab', leafId: 'first', worktreeId: 'wt-1' },
      { connected: true, handle: 'different', ptyId: 'pty2', tabId: 'tab', leafId: 'second', worktreeId: 'wt-1' }
    ] })
    : found({ focus: { navigated: true, handle: 'chosen', tabId: 'tab', worktreeId } }))
  const terminal = target({ kind: 'terminal', paneKey: 'tab:first' })
  assert.equal((await adapter.focusSession(terminal, () => true)).ok, true)
  worktreeId = 'different-worktree'
  assert.equal((await adapter.focusSession(terminal, () => true)).ok, false)
})

test('a finished verified mail turn yields to a later independent timestamp-free input', async () => {
  const id = formatSessionRef(child)
  const oldMessage = 'msg_previous'
  const previousInput = `──── From: ${formatSessionRef(root)} (handoff) ────\n已结束的交接\n[Reply: orca orchestration reply --id ${oldMessage} --from ${id} --body '...']\n${'─'.repeat(60)}`
  const human = '上一项已经完成，请另起一个问题。'
  const adapter = createOrcaCliAdapter(async (args) => {
    if (argsKey(args) === 'worktree ps') return found({ worktrees: [{ worktreeId: 'wt-1', agents: [{
      orcaSessionId: child, paneKey: childPane, prompt: human, stateStartedAt: now + 1000
    }] }] })
    if (argsKey(args) === 'agent read') return found({ orcaSessionId: child, entries: [
      { kind: 'message', role: 'user', text: previousInput },
      { kind: 'message', role: 'assistant', text: '已完成。' },
      { kind: 'message', role: 'user', text: human }
    ] })
    return fallback(args, [agent(root), agent(child)])
  })
  const old = target({ rawState: 'done', scope: 'mail', delegated: true })
  const edge = { child: id, parent: formatSessionRef(root), scope: 'mail', evidence: 'addressed-mail' as const, sourceId: oldMessage }
  const scan = await adapter.scan([{ session: old, edge }])
  assert.equal(scan.sessions.find((item) => item.id === id)?.verifiedIndependentInput, true)
  assert.equal(buildGraph(scan.sessions, scan.edges, [edge]).membership.get(id)?.kind, 'root')
})

test('an uphill question preserves the coordinator tree with or without its inbox row', async () => {
  const coordinator = formatSessionRef(root)
  const worker = formatSessionRef(child)
  const resource = { ownerDispatchId: dispatch, endpointIncarnation: `structured:${child}`, terminalHandle: handle }
  const cases = [
    { sender: worker, inbox: true, state: 'waiting' },
    { sender: `dispatch:${dispatch}`, inbox: false, state: 'working' },
    { sender: formatSessionRef(other), inbox: false, state: 'blocked' }
  ]
  for (const sample of cases) {
    const id = 'msg_question'
    const body = '请确认是否继续提交。'
    const input = [
      `──── From: ${sample.sender} (question) ────`, body,
      `[Reply: orca orchestration reply --id ${id} --from ${coordinator} --body '...']`, '─'.repeat(60)
    ].join('\n')
    const adapter = createOrcaCliAdapter(async (args) => {
      switch (argsKey(args)) {
        case 'worktree ps': return found({ worktrees: [
          { worktreeId: 'bot-wt', bot: 'assistant', agents: [
            { ...agent(root), prompt: input.slice(0, 200), stateStartedAt: now }
          ] },
          { worktreeId: 'wt-1', agents: [{ ...agent(child), parentPaneKey: `pane-${root}` }] }
        ] })
        case 'bot chats': return found({ chats: [{ home: true, closed: false, id: root }] })
        case 'orchestration worker-list': return found({ page: { nextCursor: null }, workers: [{
          dispatchId: dispatch, taskId: task, runId, dispatchStatus: 'dispatched',
          terminalState: 'active', agentTerminalHandle: handle, resource
        }] })
        case 'orchestration worker-show': return { ok: false }
        case 'orchestration task-list': return found({ tasks: [] })
        case 'orchestration run-list': return found({ runs: [{ id: runId, coordinator_handle: coordinator }], nextCursor: null })
        case 'orchestration inbox': return found({ messages: sample.inbox ? [{
          id, type: 'question', from_handle: sample.sender, to_handle: coordinator, sender_pane_key: childPane,
          delivered_at: '2026-01-05 10:00:00', run_id: runId, body
        }] : Array.from({ length: args.includes('--terminal') ? 100 : 1000 }, () => ({ type: 'status' })) })
        case 'agent read': return args.includes(coordinator) ?
          found({ orcaSessionId: root, entries: [
            { kind: 'message', role: 'user', text: '请推进任务。' },
            { kind: 'message', role: 'assistant', text: '已启动工作者。' },
            { kind: 'message', role: 'user', text: input }
          ] }) : found({ orcaSessionId: child, entries: [] })
        default: return fallback(args, [
          agent(root, { worktreeId: 'bot-wt', repo: 'Bots', workspace: 'assistant' }), agent(child, { state: sample.state })
        ])
      }
    })
    const scan = await adapter.scan()
    const graph = buildGraph(scan.sessions, scan.edges)
    assert.deepEqual(graph.membership.get(coordinator), { kind: 'root' }, sample.sender)
    assert.deepEqual(graph.membership.get(worker), { kind: 'child', parent: coordinator, root: coordinator })
    const { store } = reconcileSessions(emptyStore(), scan.sessions, { now, seedExistingDoneOnFirstRun: true }, graph)
    const view = buildCards(store, scan.sessions, [], graph)
    assert.deepEqual(view.counts, { review: 0, working: 1, done: 0 })
    assert.equal(view.cards[0].children?.[0].rawState, sample.state)
    assert.equal(view.cards[0].blockedChildCount, Number(sample.state !== 'working'))
  }
})

const windowId = 42
const homeTab = '    10 sortable 主聊天, 主聊天：bot 的主要对话。它的记忆、自动化以及他人的请求都会汇集到这里'
const sideTab = '      11 sortable Review task, 支线聊天：与此 bot 讨论另一个话题'
const gitTab = '      11 sortable Review task 关闭选项卡 Review task'
const newTab = '    12 pop up button 新标签页'

function tabFixture(bot = true, title = 'Review task') {
  const session = target({ title, rawState: 'done', ...(bot ? { botName: 'assistant', botHome: false, repo: 'Bots' } : {}) })
  const window = { id: windowId, isMinimized: false, isOffscreen: false }
  const fixture = {
    lines: bot ? [homeTab, sideTab.replace('Review task', title), newTab] : [gitTab, newTab],
    windows: [window],
    active: 'wt-1',
    truncated: false,
    after: [] as string[],
    directory: [{ id: child, home: false, closed: false, title: session.title }],
    place: agent(child, { state: 'done', title: session.title }),
    calls: [] as string[][],
    clickOk: true,
    confirmFocus: true,
    wakeOnTabRead: false
  }
  function snapshot(lines: string[], focusedElementId?: number) {
    return { window, treeText: ['  9 container', ...lines].join('\n'), focusedElementId,
      truncation: { truncated: fixture.truncated, maxDepthReached: false } }
  }
  const adapter = createOrcaCliAdapter(async (args) => {
    fixture.calls.push(args)
    switch (argsKey(args)) {
      case 'worktree ps':
        return found({ worktrees: [{ worktreeId: fixture.active, isActive: true,
          ...(bot ? { repo: 'Bots', bot: 'assistant' } : { repo: 'project' }) }] })
      case 'bot chats':
        assert.ok(!args.includes('open'))
        return found({ chats: fixture.directory })
      case 'computer list-windows': return found({ windows: fixture.windows })
      case 'computer get-app-state':
        if (fixture.wakeOnTabRead) fixture.place = { ...fixture.place, state: 'working' }
        return found({ snapshot: snapshot(fixture.lines) })
      case 'computer click':
        assert.ok(args.includes('11'))
        assert.ok(args.includes(String(windowId)))
        return fixture.clickOk ? found({ snapshot: snapshot(fixture.after.length ? fixture.after : fixture.lines,
          args.includes('Shift') && fixture.confirmFocus ? 11 : undefined),
          action: { delivery: 'background', path: 'synthetic', targetWindowId: windowId } }) : { ok: false }
      case 'agent show': return found({ orcaSessionId: child, places: [fixture.place] })
      default: return fallback(args, [agent(child, { state: 'done', title: session.title })])
    }
  })
  return { fixture, session, adapter }
}

test('Bot tab absence requires the active, anchored full strip and unambiguous directory identity', async () => {
  const { fixture, session, adapter } = tabFixture()
  assert.equal((await adapter.readBotTabStates([session])).get(session.id), 'open')
  fixture.lines = [homeTab, newTab]
  assert.equal((await adapter.readBotTabStates([session])).get(session.id), 'closed')
  fixture.active = 'elsewhere'
  assert.equal((await adapter.readBotTabStates([session])).size, 0)
  fixture.active = 'wt-1'
  fixture.lines = [newTab]
  assert.equal((await adapter.readBotTabStates([session])).size, 0)
  fixture.lines = [homeTab, newTab]
  fixture.truncated = true
  assert.equal((await adapter.readBotTabStates([session])).size, 0)
  fixture.truncated = false
  fixture.lines = [homeTab, sideTab.replace('Review task', 'Review t…'), newTab]
  assert.equal((await adapter.readBotTabStates([session])).size, 0)
  fixture.lines = [homeTab, newTab, '  13 dialog Confirmation']
  assert.equal((await adapter.readBotTabStates([session])).size, 0)
  fixture.lines = [homeTab, newTab]
  fixture.windows.push({ ...fixture.windows[0], id: 43 })
  assert.equal((await adapter.readBotTabStates([session])).size, 0)
  fixture.windows.pop()
  fixture.directory.push({ ...fixture.directory[0], id: other })
  assert.equal((await adapter.readBotTabStates([session])).size, 0)
  assert.equal(fixture.calls.filter((args) => argsKey(args) === 'computer click').length, 0)
})

test('Bot side open only activates the existing target, while closed and ambiguous tabs receive no input', async () => {
  const { fixture, session, adapter } = tabFixture()
  assert.equal(await adapter.selectBotSideChat(session, () => true), 'focused')
  assert.ok(fixture.calls.find((args) => argsKey(args) === 'computer click')?.includes('Shift'))
  fixture.confirmFocus = false
  assert.equal(await adapter.selectBotSideChat(session, () => true), 'unknown')
  fixture.calls.length = 0
  fixture.lines = [homeTab, newTab]
  assert.equal(await adapter.selectBotSideChat(session, () => true), 'closed')
  fixture.lines = [homeTab, sideTab, sideTab.replace('11', '14'), newTab]
  assert.equal(await adapter.selectBotSideChat(session, () => true), 'unknown')
  assert.equal((await adapter.focusBotChat(session, () => true)).ok, false)
  assert.equal(fixture.calls.filter((args) => args.includes('open') || argsKey(args) === 'computer click').length, 0)
})

test('literal ellipsis titles match the exact Bot ID for lookup, focus and close', async () => {
  const openTitle = 'WireGuard profile for DefGuard…'
  const absentTitle = 'Review generated workspaces…'
  const { fixture, session, adapter } = tabFixture(true, openTitle)
  const absent = target({ ...session, id: formatSessionRef(other), title: absentTitle })
  fixture.directory.push({ id: other, home: false, closed: false, title: absentTitle })
  assert.deepEqual([...await adapter.readBotTabStates([session, absent])], [[session.id, 'open'], [absent.id, 'closed']])
  assert.equal(await adapter.selectBotSideChat(absent, () => true), 'closed')
  assert.equal(await adapter.selectBotSideChat(session, () => true), 'focused')
  fixture.after = [homeTab, newTab]
  assert.equal(await adapter.closeSessionTab(session, () => true), 'closed')
  fixture.directory[1].title = openTitle.replace('…', ' migration')
  assert.equal((await adapter.readBotTabStates([session])).size, 0)
  fixture.lines = [homeTab, newTab]
  assert.equal((await adapter.readBotTabStates([session])).size, 0)
  fixture.directory[1].title = openTitle
  assert.equal((await adapter.readBotTabStates([session])).size, 0)
})

test('a real Bot role suffix controls the anchor even when the side title contains Home text', async () => {
  const title = `Project, ${homeTab.split(', ')[1]}`
  const { fixture, session, adapter } = tabFixture(true, title)
  assert.equal((await adapter.readBotTabStates([session])).get(session.id), 'open')
  fixture.lines.shift()
  assert.equal((await adapter.readBotTabStates([session])).size, 0)
})

test('Chat closure checks idle status after taking the tab snapshot', async () => {
  for (const bot of [true, false]) {
    const { fixture, session, adapter } = tabFixture(bot)
    await adapter.scan()
    fixture.after = bot ? [homeTab, newTab] : [newTab]
    fixture.wakeOnTabRead = true
    assert.equal(await adapter.closeSessionTab(session, () => true), 'unknown')
    assert.equal(fixture.calls.some((args) => argsKey(args) === 'computer click'), false)
  }
})

test('chat closure uses the exact sortable middle click and reads back the remaining tabs', async () => {
  for (const bot of [true, false]) {
    const { fixture, session, adapter } = tabFixture(bot)
    await adapter.scan()
    fixture.after = bot ? [homeTab, newTab] : ['      13 sortable Another tab 关闭选项卡 Another tab', newTab]
    if (!bot) fixture.lines.splice(-1, 0, fixture.after[0])
    assert.equal(await adapter.closeSessionTab(session, () => true), 'closed')
    const click = fixture.calls.find((args) => argsKey(args) === 'computer click')
    assert.ok(click?.includes('middle'))
    fixture.clickOk = false
    assert.equal(await adapter.closeSessionTab(session, () => true), 'unknown')
    fixture.clickOk = true
    fixture.after = []
    assert.equal(await adapter.closeSessionTab(session, () => true), 'unknown')
    const clickCount = fixture.calls.filter((args) => argsKey(args) === 'computer click').length
    fixture.lines.splice(-1, 0, (bot ? sideTab : gitTab).replace('11', '14'))
    assert.equal(await adapter.closeSessionTab(session, () => true), 'unknown')
    fixture.place = { ...fixture.place, state: 'working' }
    assert.equal(await adapter.closeSessionTab(session, () => true), 'unknown')
    fixture.active = 'elsewhere'
    assert.equal(await adapter.closeSessionTab(session, () => true), 'other-workspace')
    assert.equal(fixture.calls.filter((args) => argsKey(args) === 'computer click').length, clickCount)
  }
})

test('terminal closure must match the connected pane and verify the official close receipt', async () => {
  const session = target({ kind: 'terminal', rawState: 'done', paneKey: 'tab:leaf' })
  const place = agent(child, { state: 'done', paneKey: session.paneKey })
  let matches = true
  let rightReceipt = true
  let wakeOnList = false
  let idle = true
  const calls: string[][] = []
  const adapter = createOrcaCliAdapter(async (args) => {
    calls.push(args)
    switch (argsKey(args)) {
      case 'worktree ps': return found({ worktrees: [{ worktreeId: session.worktreeId, isActive: true }] })
      case 'agent show': return found({ orcaSessionId: child, places: [{ ...place, state: idle ? 'done' : 'working' }] })
      case 'terminal list':
        if (wakeOnList) idle = false
        return found({ truncated: false, terminals: [
        { handle: 'term_other', worktreeId: session.worktreeId, tabId: 'tab', leafId: 'other', ptyId: 'pty', connected: true },
        { handle: 'term_target', worktreeId: session.worktreeId, tabId: 'tab', leafId: 'leaf', ptyId: 'pty2', connected: matches }
      ] })
      case 'terminal close': return found({ close: { handle: rightReceipt ? 'term_target' : 'wrong', tabId: 'tab', ptyKilled: true } })
      default: throw new Error(args.join(' '))
    }
  })
  assert.equal(await adapter.closeSessionTab(session, () => true), 'closed')
  assert.deepEqual(calls.find((args) => argsKey(args) === 'terminal close')?.slice(0, 5),
    ['terminal', 'close', '--terminal', 'term_target', '--json'])
  rightReceipt = false
  assert.equal(await adapter.closeSessionTab(session, () => true), 'unknown')
  rightReceipt = true
  wakeOnList = true
  assert.equal(await adapter.closeSessionTab(session, () => true), 'unknown')
  wakeOnList = false
  idle = true
  matches = false
  assert.equal(await adapter.closeSessionTab(session, () => true), 'unknown')
  assert.equal(calls.filter((args) => argsKey(args) === 'terminal close').length, 2)
})
