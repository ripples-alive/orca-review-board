// Orca right-sidebar Review Board panel (Chinese, high information scent).
// Primary view shows ONLY「待我审查」and「进行中」.
// 「已完成」is hidden by default and only shown when enabled in plugin settings.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  update,
  type PanelContext
} from 'orca'
import type { BoardSnapshot, ChildTaskItem, ReviewCard, WorkspaceScopeSetting } from './protocol'

const ALL_WORKSPACES = '__all__'
const FOCUSED_WORKSPACE = '__focused__'

const board = atom<BoardSnapshot | null>(null)
const loading = atom<boolean>(true)
const workspaceFilter = atom<string>('workspaceFilter', ALL_WORKSPACES, { persist: 'plugin' })
const lastSettingsScope = atom<WorkspaceScopeSetting | null>('lastSettingsScope', null, { persist: 'plugin' })
const notice = atom<{ tone: 'success' | 'warning' | 'danger' | 'neutral'; text: string } | null>(null)
const replyingId = atom<string | null>(null)
const replyDraft = atom<string>('')
const busyIds = atom<Record<string, boolean>>({})
const expandedId = atom<string | null>('expandedReply', null, { persist: 'workspace' })
const expandedChildren = atom<Record<string, boolean>>('expandedChildren', {}, { persist: 'workspace' })
const showingWarnings = atom(false)
const sendingReplyId = atom<string | null>(null)
const pendingOpen = atom<{ id: string; requestId: string; baseRevision: number; workspaceKey?: string } | null>(null)
let openSeq = 0
let noticeTimer: ReturnType<typeof setTimeout> | undefined
const expandedUpdatedAt = atom<number>('expandedReplyAt', 0, { persist: 'workspace' })
const expandedText = atom<string>('')
const loadingDetail = atom<boolean>(false)

let detailSeq = 0

function setBusy(id: string, flag: boolean): void {
  update(busyIds, (prev) => {
    const next = { ...prev }
    if (flag) next[id] = true
    else delete next[id]
    return next
  })
}

function agentLabel(agent: string): string {
  const map: Record<string, string> = {
    antigravity: 'Antigravity',
    codex: 'Codex',
    claude: 'Claude',
    opencode: 'OpenCode',
    cursor: 'Cursor'
  }
  return map[agent.toLowerCase()] || agent
}

function syncScopeSetting(snap: BoardSnapshot): void {
  const nextScope = snap.settings.workspaceScope
  const prevScope = read(lastSettingsScope)
  if (prevScope === nextScope) return
  set(lastSettingsScope, nextScope)
  const current = read(workspaceFilter)
  if (current === ALL_WORKSPACES || current === FOCUSED_WORKSPACE) {
    set(workspaceFilter, nextScope === 'focused' ? FOCUSED_WORKSPACE : ALL_WORKSPACES)
  }
}

function findChild(children: readonly ChildTaskItem[], id: string | null): ChildTaskItem | undefined {
  if (!id) return
  const pending = [...children]
  while (pending.length) {
    const child = pending.pop()
    if (child?.id === id) return child
    if (child) pending.push(...child.children)
  }
}

function clearNotice(): void {
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = undefined
  set(notice, null)
}

function reconcileTransientUi(snap: BoardSnapshot): void {
  const pending = read(pendingOpen)
  if (pending) {
    const card = snap.cards.find((item) => item.id === pending.id && item.bucket !== 'done') ??
      findChild([...snap.cards.filter((item) => item.bucket !== 'done').flatMap((item) => item.children ?? []), ...(snap.unresolvedBlocked ?? [])], pending.id)
    const focus = snap.focus
    const switchedAway = focus && focus.focusRevision > pending.baseRevision &&
      (focus.focusedSessionId === pending.id || focus.workspaceKey !== pending.workspaceKey)
    if (!card || card.unavailable || switchedAway) set(pendingOpen, null)
  }
  const eligible = new Set<string>()
  const nodes: (ReviewCard | ChildTaskItem)[] = snap.cards.filter((card) => card.bucket !== 'done')
  while (nodes.length) {
    const node = nodes.pop()
    if (!node) break
    eligible.add(node.id)
    nodes.push(...(node.children ?? []))
  }
  const expanded = read(expandedChildren)
  const focused = snap.focus?.focusedSessionId
  const priorFocus = read(board)?.focus?.focusedSessionId
  const next = Object.fromEntries(Object.entries(expanded).filter(([id, open]) =>
    eligible.has(id) && (open || !focused || focused === priorFocus || id === focused)))
  if (Object.keys(next).length !== Object.keys(expanded).length) set(expandedChildren, next)
  const repId = read(replyingId)
  if (repId) {
    const card = snap.cards.find((c) => c.id === repId)
    // Only discard an unsent reply draft if the card is gone or explicitly completed (preserve draft during transient flickers).
    if (!card || card.bucket === 'done') {
      set(replyingId, null)
      set(replyDraft, '')
    }
  }
  const expId = read(expandedId)
  if (expId) {
    const card = snap.cards.find((c) => c.id === expId)
    if (!card || card.unavailable || card.bucket !== 'review' || (card.updatedAt > 0 && card.updatedAt !== read(expandedUpdatedAt))) {
      set(expandedId, null)
      set(expandedUpdatedAt, 0)
      set(expandedText, '')
      set(loadingDetail, false)
    }
  }
}

function applySnapshot(snap: BoardSnapshot): void {
  if ((snap.revision ?? 0) < (read(board)?.revision ?? 0)) return
  reconcileTransientUi(snap)
  set(board, snap)
  syncScopeSetting(snap)
  set(loading, false)
}

async function fetchBoard(refresh: boolean): Promise<void> {
  if (!read(board)) set(loading, true)
  try {
    const snap = await plugin.request('board.get', { refresh })
    applySnapshot(snap)
    if (refresh) clearNotice()
  } catch (err) {
    set(notice, { tone: 'danger', text: `刷新失败：${(err as Error).message}` })
    set(loading, false)
  }
}

async function handleComplete(id: string): Promise<void> {
  clearNotice()
  setBusy(id, true)
  try {
    const res = await plugin.request('card.complete', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '确认完成失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `确认完成失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleReopen(id: string): Promise<void> {
  setBusy(id, true)
  try {
    const res = await plugin.request('card.reopen', { id })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(notice, null)
    } else {
      set(notice, { tone: 'danger', text: res.message || '移回待审失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `移回待审失败：${(err as Error).message}` })
  } finally {
    setBusy(id, false)
  }
}

async function handleOpen(card: ReviewCard | ChildTaskItem): Promise<void> {
  const { id } = card
  if (read(busyIds)[id] || card.unavailable) return
  clearNotice()
  const expanded = read(expandedChildren)
  const open = Object.fromEntries(Object.entries(expanded).filter(([, value]) => value))
  if (Object.keys(open).length !== Object.keys(expanded).length) set(expandedChildren, open)
  const requestId = String(++openSeq)
  set(pendingOpen, { id, requestId, workspaceKey: card.workspaceKey, baseRevision: read(board)?.focus?.focusRevision ?? 0 })
  setBusy(id, true)
  try {
    const res = await plugin.request('card.open', { id, requestId })
    if (res.requestId !== String(openSeq)) return
    if (res.snapshot) applySnapshot(res.snapshot)
    else {
      const snapshot = read(board)
      if (snapshot && res.focus.focusRevision >= (snapshot.focus?.focusRevision ?? 0)) {
        applySnapshot({ ...snapshot, focus: res.focus, focusedWorkspace: res.focus.focusedWorkspace })
      }
    }
    if (res.kind !== 'superseded' && res.message) {
      set(notice, { tone: res.kind === 'workspace-only' ? 'neutral' : 'warning', text: res.message })
    }
  } catch (err) {
    if (requestId === String(openSeq)) set(notice, { tone: 'warning', text: `打开对话失败：${String(err)}` })
  } finally {
    if (read(pendingOpen)?.requestId === requestId) set(pendingOpen, null)
    setBusy(id, false)
  }
}

async function handleToggleDetail(card: ReviewCard): Promise<void> {
  clearNotice()
  if (read(expandedId) === card.id) {
    detailSeq += 1
    set(expandedId, null)
    set(expandedUpdatedAt, 0)
    set(expandedText, '')
    set(loadingDetail, false)
    return
  }
  await showDetail(card)
}

async function showDetail(card: ReviewCard): Promise<void> {
  const reqId = ++detailSeq
  set(expandedId, card.id)
  set(expandedUpdatedAt, card.updatedAt)
  set(expandedText, card.replyPreview)
  set(loadingDetail, true)
  try {
    const res = await plugin.request('card.detail', { id: card.id })
    if (detailSeq === reqId && read(expandedId) === card.id) {
      set(expandedText, res.ok ? res.text : res.error || card.replyPreview || '读取失败')
    }
  } catch (err) {
    if (detailSeq === reqId && read(expandedId) === card.id) {
      set(expandedText, `读取失败：${(err as Error).message}`)
    }
  } finally {
    if (detailSeq === reqId) {
      set(loadingDetail, false)
    }
  }
}

async function handleSendReply(id: string): Promise<void> {
  const text = read(replyDraft).trim()
  if (!text || read(busyIds)[id]) return
  clearNotice()
  set(sendingReplyId, id)
  setBusy(id, true)
  try {
    const res = await plugin.request('card.reply', { id, text })
    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.ok) {
      set(replyingId, null)
      set(replyDraft, '')
      if (read(pendingOpen)?.id === id) set(pendingOpen, null)
      set(notice, { tone: 'success', text: '已发送回复，已移入「进行中」' })
      noticeTimer = setTimeout(clearNotice, 3000)
    } else {
      set(notice, { tone: 'danger', text: res.message || '发送回复失败' })
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: `发送回复失败：${(err as Error).message}` })
  } finally {
    set(sendingReplyId, null)
    setBusy(id, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('board.changed', (snap) => {
      applySnapshot(snap)
    })
  )
  void fetchBoard(true).then(() => {
    const card = read(board)?.cards.find((item) => item.id === read(expandedId))
    if (card && !ctx.signal.aborted) void showDetail(card)
  })
  ctx.signal.addEventListener('abort', () => {
    if (noticeTimer) clearTimeout(noticeTimer)
  }, { once: true })
}

function CardTitle({ title, status, tone, working = false }: {
  title: string; status: string; tone: 'warning' | 'danger' | 'accent' | 'neutral' | 'success'; working?: boolean
}) {
  return (
    <Row align="center" gap="xs">
      <Box grow minWidth={0}><Text weight={working ? 'medium' : 'semibold'} truncate>{title}</Text></Box>
      <Box shrink={false}><Badge tone={tone}>{status}</Badge></Box>
    </Row>
  )
}

function OpenButton({ card, active, working }: { card: ReviewCard | ChildTaskItem; active: boolean; working: boolean }) {
  if (card.unavailable) return null
  return (
    <Box shrink={false}>
      <Button size="xs" icon="open-external"
        tone={active ? 'accent' : card.needsDecision ? 'danger' : undefined}
        variant={active || (working && !card.needsDecision) ? 'ghost' : card.needsDecision ? 'solid' : 'outline'}
        tooltip={active ? '当前正在查看，点击可重新聚焦' : undefined}
        disabled={Boolean(read(busyIds)[card.id])}
        onPress={() => handleOpen(card)}>
        {!active && card.needsDecision ? '去处理' : '去查看'}
      </Button>
    </Box>
  )
}

function ChildDrawer({ id, children, blockedCount, activeId, parentWorkspace, working, showCount = true }: {
  id: string
  children: readonly ChildTaskItem[]
  blockedCount: number
  activeId: string | null
  parentWorkspace: string
  working: boolean
  showCount?: boolean
}) {
  if (!children.length && !blockedCount) return null
  const expanded = read(expandedChildren)[id] ?? Boolean(findChild(children, activeId))
  const sorted = [...children].sort((a, b) => Number(b.needsDecision) - Number(a.needsDecision) ||
    Number(b.id === activeId) - Number(a.id === activeId) ||
    Number(Boolean(b.blockedChildCount)) - Number(Boolean(a.blockedChildCount)) ||
    Number(a.rawState === 'done') - Number(b.rawState === 'done') || b.updatedAt - a.updatedAt)
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center" justify="between">
        {blockedCount > 0 && showCount ? <Box shrink={false}><Badge tone="danger">{blockedCount} 个子任务阻塞</Badge></Box> : null}
        {children.length > 0 ? (
          <Box shrink={false}>
            <Button icon={expanded ? 'collapse' : 'expand'} size="xs" variant={blockedCount ? 'outline' : 'ghost'}
              tone={blockedCount ? 'danger' : 'neutral'}
              disabled={Boolean(read(busyIds)[id])}
              onPress={() => {
                clearNotice()
                update(expandedChildren, (prev) => ({ ...prev, [id]: !expanded }))
              }}>
              {expanded ? `收起子任务（${children.length}）` : blockedCount ? '查看阻塞' : `子任务（${children.length}）`}
            </Button>
          </Box>
        ) : null}
      </Row>
      {expanded ? (
        <Box direction="row" gap="xs" align="stretch">
          <Box width={3} shrink={false} background={blockedCount ? 'danger' : 'neutral'} radius="full" />
          <Box direction="column" gap="xs" grow minWidth={0}
            maxHeight={children.length > 5 ? 220 : undefined} scroll={children.length > 5 ? 'y' : undefined}>
            {sorted.map((child) => {
              const active = child.id === activeId
              const status = active ? '正在查看' : child.needsDecision ? '阻塞' : child.unavailable ? '暂不可用' :
                child.rawState === 'done' ? '已回报' : child.rawState === 'unknown' ? '状态未知' : '运行中'
              const tone = active ? 'accent' : child.needsDecision ? 'danger' : child.rawState === 'done' ? 'success' : 'neutral'
              const workspace = child.workspaceKey || child.workspace
              return (
                <Box key={child.id} direction="column" gap="xs" padding="xs" radius="sm"
                  border={active ? 'accent' : child.needsDecision ? 'danger' : true}
                  background={active ? 'accent' : child.needsDecision ? 'danger' : working ? 'card' : 'muted'}>
                  <CardTitle title={child.title} status={status} tone={tone} working />
                  <Row align="center" gap="xs" justify="between">
                    <Box grow minWidth={0}>
                      <Text size="xs" muted truncate>
                        {workspace !== parentWorkspace ? `${child.workspace} · ` : ''}{agentLabel(child.agent)}
                      </Text>
                    </Box>
                    {workspace === parentWorkspace && child.updatedAt > 0 ? <RelativeTime at={child.updatedAt} muted format="short" /> : null}
                    {active && child.needsDecision ? <Badge tone="danger">阻塞</Badge> : null}
                    <OpenButton card={child} active={active} working />
                  </Row>
                  <ChildDrawer id={child.id} children={child.children}
                    blockedCount={child.blockedChildCount ?? child.children.filter((item) => item.needsDecision).length}
                    activeId={activeId} parentWorkspace={workspace} working={working} />
                </Box>
              )
            })}
          </Box>
        </Box>
      ) : null}
    </Stack>
  )
}

function RootCardView({ card, showLastReply, activeId }: {
  card: ReviewCard; showLastReply: boolean; activeId: string | null
}) {
  const busy = Boolean(read(busyIds)[card.id])
  const replying = read(replyingId) === card.id && !card.unavailable
  const expanded = read(expandedId) === card.id
  const working = card.bucket === 'working'
  const active = card.id === activeId
  const childActive = Boolean(findChild(card.children ?? [], activeId))
  const blockedCount = card.blockedChildCount ?? 0
  const displayTime = card.reviewSinceAt ?? card.updatedAt
  const status = active ? '正在查看' : card.unavailable ? '会话暂不可用' : card.needsDecision ? '需你拍板' :
    working ? blockedCount ? `${blockedCount} 个子任务阻塞` : card.activeChildCount ?
      `等 ${card.activeChildCount} 个子任务` : card.waitingForChildren ? '子任务收尾中' : '运行中' : card.needsSummary ? '待确认收尾' : '待审查'
  const tone = active ? 'accent' : card.unavailable ? 'warning' : card.needsDecision || (working && blockedCount) ?
    'danger' : working ? 'neutral' : 'warning'

  return (
    <Box direction="column" gap="xs" padding="sm" radius="md"
      border={active || childActive ? 'accent' : card.unavailable ? 'warning' : card.needsDecision || blockedCount ? 'danger' : working ? true : 'warning'}
      background={active ? 'accent' : working ? 'muted' : 'card'}>
      <CardTitle title={card.title} status={status} tone={tone} working={working} />
      <Row justify="between" align="center" gap="xs">
        {active && card.needsDecision ? <Box shrink={false}><Badge tone="danger">需你拍板</Badge></Box> : null}
        {active && card.needsSummary && !card.needsDecision ? <Box shrink={false}><Badge tone="warning">待确认收尾</Badge></Box> : null}
        <Box grow minWidth={0}><Text size="xs" muted truncate>{card.workspace} · {agentLabel(card.agent)}</Text></Box>
        {displayTime > 0 ? <Box shrink={false}><RelativeTime at={displayTime} format="short" muted /></Box> : null}
        {working && !card.unavailable && !card.children?.length ? <OpenButton card={card} active={active} working /> : null}
      </Row>

      {!working && !card.unavailable && showLastReply && (expanded || card.replyPreview) ? (
        expanded ? (
          <Box direction="column" gap="xs" padding="xs" background={active ? 'card' : 'muted'} border={active}
            radius="sm" maxHeight={260} scroll="y">
            {read(loadingDetail) ? <Spinner label="读取完整回复" /> : null}
            <Markdown content={read(expandedText) || card.replyPreview} />
          </Box>
        ) : <Text size="xs" muted>{card.replyPreview}</Text>
      ) : null}

      <ChildDrawer id={card.id} children={card.children ?? []} blockedCount={blockedCount}
        activeId={activeId} parentWorkspace={card.workspaceKey || card.workspace}
        working={working && !active} showCount={!working || active || card.unavailable} />

      {card.unavailable && !card.activeChildCount ? (
        <Button size="xs" variant="outline" disabled={busy} onPress={() => handleComplete(card.id)}>归档记录</Button>
      ) : !working ? (
        <Row gap="xs" align="center">
          {!card.needsDecision && !card.activeChildCount ? (
            <Button size="xs" tone="success" variant="solid" icon="check" disabled={busy}
              onPress={() => handleComplete(card.id)}>确认完成</Button>
          ) : null}
          <OpenButton card={card} active={active} working={false} />
          {!card.unavailable && card.kind === 'chat' ? (
            <Button size="xs" variant="ghost" icon="edit" disabled={busy || Boolean(read(sendingReplyId))} onPress={() => {
              clearNotice()
              set(replyingId, replying ? null : card.id)
              set(replyDraft, '')
            }}>{replying ? '收起' : '回复'}</Button>
          ) : null}
          {!card.unavailable && showLastReply ? (
            <Button size="xs" variant="ghost" disabled={busy} onPress={() => handleToggleDetail(card)}>
              {expanded ? '收起摘要' : '看全文'}
            </Button>
          ) : null}
        </Row>
      ) : card.children?.length && !card.unavailable ? (
        <Row justify="end"><OpenButton card={card} active={active} working /></Row>
      ) : null}

      {replying ? (
        <Box direction="row" gap="xs" align="center" background={active ? 'card' : undefined} radius="sm">
          <Box grow minWidth={0}>
            <Input label="快捷回复" labelHidden placeholder="输入回复，回车发送" value={read(replyDraft)}
              disabled={busy} onChange={(value) => set(replyDraft, value)} onSubmit={() => handleSendReply(card.id)} />
          </Box>
          <Box shrink={false}>
            <Button size="xs" tone="accent" variant="solid" disabled={busy || !read(replyDraft).trim()}
              onPress={() => handleSendReply(card.id)}>{read(sendingReplyId) === card.id ? '发送中…' : '发送'}</Button>
          </Box>
        </Box>
      ) : null}
    </Box>
  )
}

export default function Panel() {
  const snap = read(board)
  const isLoading = read(loading)
  const selectedWs = read(workspaceFilter)
  const msg = read(notice)

  if (isLoading && !snap) {
    return (
      <Stack gap="md">
        <Row gap="sm" align="center">
          <Spinner label="加载审查看板" />
          <Text muted>正在同步各工作区对话...</Text>
        </Row>
      </Stack>
    )
  }

  const data: BoardSnapshot = snap ?? {
    cards: [],
    workspaces: [],
    focusedWorkspace: null,
    settings: {
      workspaceScope: 'all',
      showCompleted: false,
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: { review: 0, working: 0, done: 0 },
    refreshedAt: 0,
    error: null
  }

  const wsOptions = [
    { value: ALL_WORKSPACES, label: `全部工作区（待审 ${data.counts.review} / 运行 ${data.counts.working}）` },
    {
      value: FOCUSED_WORKSPACE,
      label: data.focusedWorkspace ? `跟随当前工作区：${data.focusedWorkspace}` : '跟随当前工作区'
    },
    ...data.workspaces.map((w) => {
      const stats: string[] = []
      if (w.reviewCount > 0) stats.push(`待审 ${w.reviewCount}`)
      if (w.workingCount > 0) stats.push(`运行 ${w.workingCount}`)
      const suffix = stats.length > 0 ? `（${stats.join(' / ')}）` : ''
      return { value: w.key || w.name, label: `${w.name}${suffix}` }
    })
  ]

  const migratedFilter = data.workspaces.filter((workspace) => workspace.name === selectedWs)
  const migratedKey = migratedFilter.length === 1 ? migratedFilter[0].key : undefined
  const validFilter = wsOptions.some((o) => o.value === selectedWs) ? selectedWs : migratedKey || ALL_WORKSPACES
  const effectiveWorkspace = validFilter === FOCUSED_WORKSPACE
    ? data.focus?.workspaceKey || data.focusedWorkspace
    : validFilter === ALL_WORKSPACES ? null : validFilter
  const workspaceLabel = data.workspaces.find((item) => item.key === effectiveWorkspace)?.name || effectiveWorkspace

  const visibleCards = effectiveWorkspace
    ? data.cards.filter((c) => c.workspaceKey === effectiveWorkspace ||
      (validFilter === FOCUSED_WORKSPACE && !data.focus?.workspaceKey ? c.workspace === effectiveWorkspace :
        !c.workspaceKey && c.workspace === effectiveWorkspace))
    : data.cards
  const activeId = read(pendingOpen)?.id ?? (data.focus?.focusedSessionId || data.focus?.activeCardId || null)

  const reviewCards = visibleCards.filter((c) => c.bucket === 'review')
  const workingCards = visibleCards.filter((c) => c.bucket === 'working')
  const doneCards = visibleCards.filter((c) => c.bucket === 'done')

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <Heading level={2}>审查看板</Heading>
          <Badge tone={reviewCards.length > 0 ? 'warning' : 'success'}>待审 {reviewCards.length}</Badge>
          {workingCards.length > 0 ? <Badge tone="accent">进行中 {workingCards.length}</Badge> : null}
        </Row>
        <Row gap="xs" align="center">
        {data.warnings?.length ? <IconButton icon="warning" label="同步提示" size="xs" tone="warning"
          variant="ghost" onPress={() => update(showingWarnings, (show) => !show)} /> : null}
        <IconButton
          icon="refresh"
          label="刷新看板"
          tooltip="立即重新同步对话状态"
          size="xs"
          variant="ghost"
          onPress={() => fetchBoard(true)}
        />
        </Row>
      </Row>

      <Select
        label="筛选工作区"
        labelHidden
        value={validFilter}
        options={wsOptions}
        onChange={(val) => {
          set(workspaceFilter, val)
          set(pendingOpen, null)
          clearNotice()
        }}
      />

      {data.error ? (
        <Callout tone="danger" title="同步受阻" icon="error">
          <Text size="xs">{data.error}</Text>
        </Callout>
      ) : null}

      {read(showingWarnings) && data.warnings?.length ? (
        <Callout tone="warning" icon="warning">
          <Stack gap="xs">
            <Text size="xs">{data.warnings.join('\n')}</Text>
            {data.unresolvedBlocked?.map((child) => {
              const active = child.id === activeId
              return (
                <Box key={child.id} direction="column" gap="xs" padding="xs" radius="sm"
                  background={active ? 'accent' : 'card'} border={active ? 'accent' : 'danger'}>
                  <CardTitle title={child.title} status={active ? '正在查看' : '归属待确认'} tone={active ? 'accent' : 'danger'} />
                  <Row justify="between" align="center" gap="xs">
                    <Box grow minWidth={0}><Text size="xs" muted truncate>{child.workspace} · {agentLabel(child.agent)}</Text></Box>
                    <OpenButton card={child} active={active} working />
                  </Row>
                </Box>
              )
            })}
          </Stack>
        </Callout>
      ) : null}

      {msg ? (
        <Callout tone={msg.tone} icon={msg.tone === 'danger' ? 'error' : msg.tone === 'success' ? 'check' : 'info'}>
          <Row justify="between" align="center" gap="xs">
            <Text size="xs">{msg.text}</Text>
            <IconButton icon="close" label="关闭提示" size="xs" variant="ghost" onPress={clearNotice} />
          </Row>
        </Callout>
      ) : null}

      <Stack gap="sm">
        <Row justify="between" align="center">
          <Heading level={3}>待我审查</Heading>
          <Text size="xs" muted>
            {reviewCards.length} 条
          </Text>
        </Row>

        {reviewCards.length === 0 ? (
          <EmptyState
            icon="check"
            title={effectiveWorkspace ? `「${workspaceLabel}」暂无待审查` : '暂无待审查对话'}
            description={
              effectiveWorkspace && data.counts.review > 0
                ? `其他工作区还有 ${data.counts.review} 条待审查对话。`
                : '助手回复后会自动停在这里，直到你回复或手动点「确认完成」。'
            }
          >
            {effectiveWorkspace && data.counts.review > 0 ? (
              <Button size="xs" variant="outline" onPress={() => set(workspaceFilter, ALL_WORKSPACES)}>
                {`查看全部工作区（${data.counts.review}）`}
              </Button>
            ) : null}
          </EmptyState>
        ) : (
          <Stack gap="xs">
            {reviewCards.map((card) => (
              <RootCardView key={card.id} card={card} showLastReply={data.settings.showLastReply} activeId={activeId} />
            ))}
          </Stack>
        )}
      </Stack>

      <Separator />

      <Stack gap="sm">
        <Row justify="between" align="center">
          <Heading level={3}>进行中</Heading>
          <Text size="xs" muted>
            {workingCards.length} 条
          </Text>
        </Row>

        {workingCards.length === 0 ? (
          <Text size="xs" muted>
            当前没有正在运行的对话。
          </Text>
        ) : (
          <Stack gap="xs">
            {workingCards.map((card) => (
              <RootCardView key={card.id} card={card} showLastReply={false} activeId={activeId} />
            ))}
          </Stack>
        )}
      </Stack>

      {data.settings.showCompleted ? (
        <Stack gap="xs">
          <Separator />
          <Collapsible title={`已完成（${doneCards.length}）`} defaultOpen={false}>
            {doneCards.length === 0 ? (
              <Text size="xs" muted>
                暂无已确认完成的对话。
              </Text>
            ) : (
              <Stack gap="xs">
                {doneCards.map((card) => {
                  const isBusy = Boolean(read(busyIds)[card.id])
                  return (
                    <Row key={card.id} justify="between" align="center" gap="xs">
                      <Stack gap="none">
                        <Text size="xs" truncate>
                          {card.title}
                        </Text>
                        <Text size="xs" muted>
                          {card.workspace} / {agentLabel(card.agent)}
                        </Text>
                      </Stack>
                      <Button size="xs" variant="ghost" disabled={isBusy || card.unavailable} onPress={() => handleReopen(card.id)}>
                        移回待审
                      </Button>
                    </Row>
                  )
                })}
              </Stack>
            )}
          </Collapsible>
        </Stack>
      ) : null}
    </Stack>
  )
}
