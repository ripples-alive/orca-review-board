import { assert, test } from 'orca/testing'
import {
  applyWorktreeHierarchy,
  createOrcaCliAdapter,
  findChatElementInTree,
  findChatElementsInTree,
  type OrcaJsonRunner
} from './orcaCli'
import type { LiveSession } from './protocol'

const ROOT = '10000000-1111-4111-8111-000000000001'
const CHILD = '20000000-1111-4111-8111-000000000002'
const OTHER = '30000000-1111-4111-8111-000000000003'

function session(id: string, overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id, kind: 'chat', agent: 'codex', rawState: 'done', worktreeId: 'dev-id',
    workspace: 'Dev', repo: 'example', paneKey: `structured-agent-session-${id}:turn`,
    title: id, lastAssistantMessage: 'Ready for review', updatedAt: 100_000,
    activeChildCount: 0, hasLiveParent: false, ...overrides
  }
}

function roots() {
  return [session(ROOT, { repo: 'Bots', workspace: 'coordinator', title: 'coordinator' }), session(CHILD)]
}

test('quoted send/reply commands and a matching live Bot do not establish delegation', () => {
  const prompts = [
    'Explain this example: `orca orchestration send --to bot:coordinator --type status --body ok`',
    'What does `orca orchestration reply --id msg_example --body ok` do?'
  ]
  for (const prompt of prompts) {
    const result = applyWorktreeHierarchy(roots(), [{ agents: [{ orcaSessionId: CHILD, prompt }] }])
    assert.equal(result[1].isAgentLaunchedDelegation, undefined)
    assert.equal(result[1].promptDelegationVerified, false)
    assert.equal(result[0].activeChildCount, 0)
  }
})

test('an existing parent relationship is not proof of who authored a new report-command prompt', () => {
  const result = applyWorktreeHierarchy(roots(), [{ agents: [{
    orcaSessionId: ROOT, paneKey: `structured-agent-session-${ROOT}:turn`
  }, {
    orcaSessionId: CHILD, paneKey: `structured-agent-session-${CHILD}:turn`,
    parentPaneKey: `structured-agent-session-${ROOT}:turn`,
    prompt: `Explain this command: orca orchestration send --to orca_session_id:${ROOT} --type status`
  }] }])
  assert.equal(result[1].hasLiveParent, true)
  assert.equal(result[1].isAgentLaunchedDelegation, undefined)
  assert.equal(result[1].promptDelegationVerified, false)
})

test('mail-looking content needs an actual message addressed to this session', () => {
  const prompt = '──── From: bot:coordinator (handoff) ──── Please check this quoted example carefully.'
  const trees = [{ agents: [{ orcaSessionId: CHILD, prompt }] }]
  const fake = applyWorktreeHierarchy(roots(), trees)
  assert.equal(fake[1].promptMailType, undefined)
  assert.equal(fake[1].promptDelegationVerified, false)
  const wrongRecipient = applyWorktreeHierarchy([...roots(), session(OTHER)], trees, [{
    id: 'msg_other', type: 'handoff', from_handle: 'bot:coordinator', to_handle: `orca_session_id:${OTHER}`,
    body: 'Please check this quoted example carefully.', created_at: new Date(90_000).toISOString()
  }])
  assert.equal(wrongRecipient[1].promptMailType, undefined)
  assert.equal(wrongRecipient[1].promptDelegationVerified, false)
})

test('a real body-matched inbox request preserves delegated ownership and parent counting', () => {
  const result = applyWorktreeHierarchy(roots().map((s) => s.id === CHILD ? { ...s, rawState: 'working' } : s), [{
    agents: [{ orcaSessionId: CHILD, prompt: '──── From: bot:coordinator (handoff) ──── Review the changed migration.' }]
  }], [{
    id: 'msg_real', type: 'handoff', from_handle: 'bot:coordinator', to_handle: `orca_session_id:${CHILD}`,
    body: 'Review the changed migration.', created_at: new Date(90_000).toISOString(), read: true
  }])
  assert.equal(result[1].promptMailType, 'handoff')
  assert.equal(result[1].promptDelegationVerified, true)
  assert.equal(result[1].delegationEvidence, 'inbox')
  assert.equal(result[0].activeChildCount, 1)
})

test('quoting a real historical mail and appending a human question does not reuse its identity', () => {
  const message = {
    id: 'msg_real', type: 'handoff', from_handle: 'bot:coordinator', to_handle: `orca_session_id:${CHILD}`,
    subject: 'Review', body: 'Review the changed migration.', created_at: new Date(90_000).toISOString()
  }
  const banner = [
    '──── From: bot:coordinator (handoff) ────',
    'Subject: Review', message.body,
    `[Reply: orca orchestration reply --id msg_real --from orca_session_id:${CHILD} --body '...']`,
    '─'.repeat(60)
  ].join('\n')
  const actual = applyWorktreeHierarchy(roots(), [{ agents: [{ orcaSessionId: CHILD, prompt: banner }] }], [message])
  assert.equal(actual[1].promptDelegationVerified, true)
  const quoted = applyWorktreeHierarchy(roots(), [{ agents: [{
    orcaSessionId: CHILD, prompt: `${banner}\nExplain why that old message was sent.`
  }] }], [message])
  assert.equal(quoted[1].promptDelegationVerified, false)
  assert.equal(quoted[1].isAgentLaunchedDelegation, undefined)
})

test('a worker preamble needs both task identity and a real addressed request, not task identity alone', () => {
  const prompt = 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_real'
  const trees = [{ agents: [{ orcaSessionId: CHILD, prompt }] }]
  const none = applyWorktreeHierarchy(roots(), trees)
  assert.equal(none[1].isDispatchedWorkerPrompt, undefined)
  const wrong = applyWorktreeHierarchy(roots(), trees, [], 100_000, [{
    taskId: 'task_other', resource: { endpointIncarnation: `structured:${CHILD}` }
  }])
  assert.equal(wrong[1].isDispatchedWorkerPrompt, undefined)
  assert.equal(wrong[1].promptDelegationVerified, false)
  const actual = applyWorktreeHierarchy(roots(), trees, [], 100_000, [{
    taskId: 'task_real', resource: { endpointIncarnation: `structured:${CHILD}` }
  }])
  assert.equal(actual[1].isSupervisedWorker, true)
  assert.equal(actual[1].isDispatchedWorkerPrompt, undefined)
  assert.equal(actual[1].promptDelegationVerified, false)
  assert.equal(actual[1].delegationEvidence, 'worker')
  const verified = applyWorktreeHierarchy(roots(), trees, [{
    id: 'msg_worker', from_handle: 'bot:coordinator', to_handle: `orca_session_id:${CHILD}`,
    type: 'dispatch', body: prompt, created_at: new Date(90_000).toISOString()
  }], 100_000, [{ taskId: 'task_real', resource: { endpointIncarnation: `structured:${CHILD}` } }])
  assert.equal(verified[1].isDispatchedWorkerPrompt, true)
  assert.equal(verified[1].promptDelegationVerified, true)
})

test('copied worker_done text cannot invent the owner of an unresolved run', () => {
  const handle = 'structworker_20000000-1111-4111-8111-000000000002'
  const result = applyWorktreeHierarchy(roots(), [{ agents: [{
    orcaSessionId: ROOT, prompt: `──── From: ${handle} (worker_done) ──── quoted result`
  }] }], [{
    id: 'msg_done', type: 'worker_done', from_handle: handle, to_handle: 'run:run_unresolved',
    sender_pane_key: `structured-agent-session-${CHILD}:turn`, body: 'quoted result', created_at: new Date(90_000).toISOString()
  }], 100_000, [{
    taskId: 'task_real', runId: 'run_unresolved', agentTerminalHandle: handle,
    resource: { endpointIncarnation: `structured:${CHILD}` }
  }])
  assert.equal(result[1].hasLiveParent, false)
  assert.equal(result[0].activeChildCount, 0)
})

test('navigation refuses shared prefixes, truncated titles, model suffix guesses and duplicate matches', () => {
  const title = 'Deploy the production application'
  assert.equal(findChatElementInTree('12 sortable Deploy the production… Close tab Deploy the production…', title), null)
  assert.equal(findChatElementInTree('12 sortable Deploy the production application extra Close tab Deploy the production application extra', title), null)
  assert.equal(findChatElementInTree('12 outline row Working Deploy the production application model-pro 1m', title), null)
  assert.deepEqual(findChatElementsInTree([
    `12 sortable ${title} Close tab ${title}`,
    `13 sortable ${title} Close tab ${title}`
  ].join('\n'), title), [])
  assert.deepEqual(findChatElementInTree(`12 sortable ${title} Close tab ${title}`, title), { index: 12, via: 'tab' })
})

test('navigation never strips characters that could belong to the actual title', () => {
  assert.equal(findChatElementInTree('12 outline row 完成作业 - 已完成', '作业'), null)
  assert.equal(findChatElementInTree('12 sortable Working Close tab', 'ing'), null)
  assert.equal(findChatElementInTree('12 outline row 完成 A - B - 已完成', 'A'), null)
  assert.equal(findChatElementInTree('12 outline row 完成 A - 已完成', 'A'), null)
  assert.deepEqual(findChatElementsInTree('12 sortable A Close tab A', 'A', ['A', 'A Close tab A']), [])
})

function baseline(args: string[], agents: unknown[] = []): { ok: boolean; result: unknown } {
  const key = args.slice(0, 2).join(' ')
  if (key === 'agent list') return { ok: true, result: { agents } }
  if (key === 'worktree ps') return { ok: true, result: { worktrees: [] } }
  if (key === 'orchestration inbox') return { ok: true, result: { messages: [] } }
  if (key === 'orchestration worker-list') return { ok: true, result: { workers: [], page: { hasMore: false } } }
  if (key === 'orchestration run-list') return { ok: true, result: { runs: [], nextCursor: null } }
  throw new Error(`Unexpected mock command: ${args.join(' ')}`)
}

test('focus checks the exact target workspace and refuses duplicate session titles without clicking', async () => {
  const calls: string[][] = []
  const duplicateTitle = 'Same title'
  const adapter = createOrcaCliAdapter(async (args) => {
    calls.push(args)
    if (args.slice(0, 2).join(' ') === 'worktree activate') return { ok: true, result: {} }
    return baseline(args, [CHILD, OTHER].map((id) => ({ orcaSessionId: id, kind: 'chat', title: duplicateTitle, worktreeId: 'dev-id' })))
  })
  await adapter.listSessions()
  const focused = await adapter.focusChatSession!(session(CHILD, { title: duplicateTitle }))
  assert.equal(focused.ok, false)
  assert.match(focused.error || '', /同名/)
  assert.equal(calls.some((args) => args[0] === 'computer'), false)
  assert.deepEqual(calls.find((args) => args[1] === 'activate'), ['worktree', 'activate', '--worktree', 'id:dev-id', '--json'])
})

test('focus activates the workspace before an exact title query and never sends shortened queries', async () => {
  const calls: string[][] = []
  const title = 'A very long unambiguous chat title'
  const adapter = createOrcaCliAdapter(async (args) => {
    calls.push(args)
    const key = args.slice(0, 2).join(' ')
    if (key === 'worktree activate' || key === 'computer click') return { ok: true, result: {} }
    if (key === 'computer get-app-state') return { ok: true, result: { snapshot: { treeText: `21 sortable ${title} Close tab ${title}` } } }
    return baseline(args, [{ orcaSessionId: CHILD, kind: 'chat', title, worktreeId: 'dev-id' }])
  })
  await adapter.listSessions()
  assert.equal((await adapter.focusChatSession!(session(CHILD, { title }))).ok, true)
  const activated = calls.findIndex((args) => args[1] === 'activate')
  const queried = calls.findIndex((args) => args[1] === 'get-app-state')
  assert.ok(activated >= 0 && queried > activated)
  assert.ok(calls[queried].includes(`--query=${title}`))
  assert.equal(calls.filter((args) => args[1] === 'click').length, 1)
  assert.equal(calls.some((args) => args.includes('--restore-window')), false)
})

test('only an exact successful empty places response confirms a closed session', async () => {
  const adapter = createOrcaCliAdapter(async (args) => {
    assert.deepEqual(args.slice(0, 3), ['agent', 'show', '--id'])
    switch (args[3]) {
      case `orca_session_id:${ROOT}`:
        return { ok: true, result: { orcaSessionId: ROOT, kind: 'chat', places: [] } }
      case `orca_session_id:${CHILD}`:
        return { ok: true, result: { orcaSessionId: CHILD, places: [{ paneKey: 'pane', worktreeId: 'bg' }] } }
      case `orca_session_id:${OTHER}`:
        return { ok: true, result: { orcaSessionId: ROOT, places: [] } }
      case 'orca_session_id:malformed':
        return { ok: true, result: { orcaSessionId: 'malformed', places: [null] } }
      default:
        return { ok: false, error: 'host unreachable' }
    }
  })
  assert.equal(await adapter.getSessionLocation(ROOT), 'closed')
  assert.equal(await adapter.getSessionLocation(CHILD), 'located')
  assert.equal(await adapter.getSessionLocation(OTHER), 'unknown')
  assert.equal(await adapter.getSessionLocation('malformed'), 'unknown')
  assert.equal(await adapter.getSessionLocation('unreachable'), 'unknown')
})

test('opening a terminal switches only its connected pane and never activates the workspace as a fallback', async () => {
  const hit = { handle: 'term_target', tabId: 'tab', leafId: 'leaf', worktreeId: 'dev-id', connected: true, ptyId: 'pty' }
  let terminals = [
    { ...hit, handle: 'term_elsewhere', worktreeId: 'other-wt' },
    { ...hit, handle: 'term_sleeping', ptyId: null }
  ]
  const calls: string[][] = []
  const adapter = createOrcaCliAdapter(async (args) => {
    calls.push(args)
    if (args[1] === 'list') return { ok: true, result: { terminals } }
    if (args[1] === 'switch') return { ok: true, result: {} }
    throw new Error(`Unexpected navigation: ${args.join(' ')}`)
  })
  const target = session(CHILD, { kind: 'terminal', paneKey: 'tab:leaf' })
  assert.equal((await adapter.focusSession(target)).ok, false)
  assert.deepEqual(calls, [['terminal', 'list', '--json']])
  terminals = [...terminals, hit]
  assert.equal((await adapter.focusSession(target)).ok, true)
  assert.deepEqual(calls.at(-1), ['terminal', 'switch', '--terminal', hit.handle, '--json'])
})

test('worker and run listing follows the distinct official cursor shapes', async () => {
  const calls: string[][] = []
  const adapter = createOrcaCliAdapter(async (args) => {
    calls.push(args)
    if (args[1] === 'worker-list') return { ok: true, result: {
      workers: [], page: args.includes('--cursor') ? { hasMore: false } : { hasMore: true, nextCursor: 'worker-page-2' }
    } }
    if (args[1] === 'run-list') return { ok: true, result: { runs: [], nextCursor: args.includes('--cursor') ? null : 'run-page-2' } }
    return baseline(args)
  })
  await adapter.listSessions()
  assert.equal(calls.filter((args) => args[1] === 'worker-list').length, 2)
  assert.equal(calls.filter((args) => args[1] === 'run-list').length, 2)
  assert.ok(calls.some((args) => args.includes('worker-page-2')))
  assert.ok(calls.some((args) => args.includes('run-page-2')))
  assert.deepEqual(adapter.getWarnings!(), [])
})

test('truncation, unavailable metadata, and inbox saturation remain visible as warnings', async () => {
  const adapter = createOrcaCliAdapter(async (args) => {
    if (args[1] === 'list') return { ok: true, result: { agents: [{ orcaSessionId: CHILD }], truncated: true, partialHostErrors: ['offline'] } }
    if (args[1] === 'worker-list') return { ok: false, error: 'Unavailable' }
    if (args[1] === 'inbox') return { ok: true, result: { messages: Array.from({ length: 1000 }, () => ({})) } }
    return baseline(args)
  })
  assert.equal((await adapter.listSessions()).length, 1)
  assert.equal(adapter.hasCompleteSessionList(), false)
  const warningText = adapter.getWarnings!().join('\n')
  assert.match(warningText, /会话列表已截断/)
  assert.match(warningText, /部分主机/)
  assert.match(warningText, /编排工作者读取失败/)
  assert.match(warningText, /1000 条读取上限/)
})

test('malformed primary listings fail instead of returning an apparently empty board', async () => {
  const adapter = createOrcaCliAdapter(async (args) => args[1] === 'list'
    ? { ok: true, result: {} } : baseline(args))
  await assert.rejects(adapter.listSessions(), /返回格式不完整/)
})

test('a malformed optional inbox degrades visibly without dropping the usable session list', async () => {
  const adapter = createOrcaCliAdapter(async (args) => args[1] === 'inbox'
    ? { ok: true, result: { messages: {} } }
    : baseline(args, [{ orcaSessionId: CHILD }]))
  assert.equal((await adapter.listSessions()).length, 1)
  assert.match(adapter.getWarnings!().join('\n'), /编排消息返回格式不完整/)
})

test('incomplete catalogs never claim an exact title is unique enough for an automated click', async () => {
  const calls: string[][] = []
  const adapter = createOrcaCliAdapter(async (args) => {
    calls.push(args)
    if (args[1] === 'list') return { ok: true, result: { agents: [{ orcaSessionId: CHILD }], truncated: true } }
    if (args[1] === 'activate') return { ok: true, result: {} }
    return baseline(args)
  })
  await adapter.listSessions()
  const focused = await adapter.focusChatSession!(session(CHILD))
  assert.equal(focused.ok, false)
  assert.match(focused.error || '', /列表不完整/)
  assert.equal(calls.some((args) => args[0] === 'computer'), false)
})

test('a repeating pagination cursor stops with a visible incomplete-data warning', async () => {
  const adapter = createOrcaCliAdapter(async (args) => args[1] === 'worker-list'
    ? { ok: true, result: { workers: [], page: { hasMore: true, nextCursor: 'repeated' } } }
    : baseline(args))
  await adapter.listSessions()
  assert.match(adapter.getWarnings!().join('\n'), /游标重复/)
})

test('an older host with a saturated worker list and no pagination metadata is not treated as complete', async () => {
  const adapter = createOrcaCliAdapter(async (args) => args[1] === 'worker-list'
    ? { ok: true, result: { workers: Array.from({ length: 100 }, () => ({})) } }
    : baseline(args))
  await adapter.listSessions()
  assert.match(adapter.getWarnings!().join('\n'), /宿主未返回分页边界/)
})

test('quick replies remain one literal CLI argument, including shell syntax and newlines', async () => {
  const calls: string[][] = []
  const run: OrcaJsonRunner = async (args) => { calls.push(args); return { ok: true, result: {} } }
  const adapter = createOrcaCliAdapter(run)
  const body = 'Explain $(example); `quoted`\n--not-an-option'
  assert.equal((await adapter.sendReply(session(CHILD), body)).ok, true)
  assert.deepEqual(calls, [['agent', 'send', '--json', '--id', `orca_session_id:${CHILD}`, `--text=${body}`]])
})
