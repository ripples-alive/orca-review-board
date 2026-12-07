import { defineCheck } from 'orca/testing'
import type { BoardSnapshot, ChildTaskItem, ReviewCard } from './protocol'

const now = Date.UTC(2026, 11, 5, 1, 10)

function card(id: string, title: string, overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id, title, kind: 'chat', agent: 'codex', rawState: 'done', bucket: 'review',
    needsDecision: false, activeChildCount: 0, waitingForChildren: false,
    workspaceKey: 'backend', worktreeId: 'backend', workspace: '后端接口服务', repo: 'platform',
    paneKey: id, replyPreview: '集成测试已通过，可以开始审查。', updatedAt: now - 60_000,
    reviewSinceAt: now - 60_000, completedAt: null, ...overrides
  }
}

function childRows(prefix: string, count: number): ChildTaskItem[] {
  const titles = ['压测脚本权限确认', '网关慢查询采集', '基准数据准备', '复查缓存策略', '核对仪表盘', '整理回放报告']
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`, title: titles[i], rawState: i === 0 ? 'blocked' : i === 2 ? 'done' : 'working',
    needsDecision: i === 0, agent: i === 0 ? 'claude' : 'codex', updatedAt: now - (i + 2) * 60_000,
    workspace: i === 1 ? '前端改版' : '后端接口服务', workspaceKey: i === 1 ? 'frontend' : 'backend', children: []
  }))
}

const plain = card('review', '登录鉴权中间件重构')
const active = card('active', '首页导航与交互方案确认', { workspaceKey: 'frontend', worktreeId: 'frontend', workspace: '前端改版' })
const decision = card('decision', '核对上线窗口与权限', { rawState: 'waiting', needsDecision: true })
const working = card('working', '自动化部署流水线重构', { bucket: 'working', rawState: 'working' })

function withChildren(root: ReviewCard, count: number): ReviewCard {
  const children = childRows(root.id, count)
  return {
    ...root, children, blockedChildCount: 1, activeChildCount: count - 1,
    blockedChildren: [{ id: children[0].id, title: children[0].title, state: 'blocked', navigable: true }]
  }
}

function snapshot(cards: ReviewCard[], root?: ReviewCard, focusedId = root?.id, showCompleted = false): BoardSnapshot {
  return {
    revision: 1,
    cards,
    workspaces: [...new Map(cards.map((item) => [item.workspace, {
      key: item.workspaceKey, name: item.workspace, repo: item.repo,
      reviewCount: cards.filter((candidate) => candidate.workspace === item.workspace && candidate.bucket === 'review').length,
      workingCount: cards.filter((candidate) => candidate.workspace === item.workspace && candidate.bucket === 'working').length
    }])).values()],
    focusedWorkspace: root?.workspace ?? null,
    focus: {
      focusRevision: 1, focusedSessionId: focusedId ?? null, activeCardId: root?.id ?? null,
      workspaceKey: root?.workspaceKey ?? null, focusedWorktreeId: root?.worktreeId ?? null, focusedWorkspace: root?.workspace ?? null
    },
    settings: { workspaceScope: 'all', showCompleted, closeTabOnComplete: true, showLastReply: true,
      notifyOnReviewReady: false, hiddenWorkspaces: [] },
    counts: {
      review: cards.filter((item) => item.bucket === 'review').length,
      working: cards.filter((item) => item.bucket === 'working').length,
      done: cards.filter((item) => item.bucket === 'done').length
    },
    refreshedAt: now,
    error: null
  }
}

export default defineCheck({
  review_active_highlight: {
    requests: { 'board.get': () => snapshot([plain, active, decision, working], active) }
  },
  blocked_child_collapsed: {
    requests: { 'board.get': () => ({
      ...snapshot([withChildren(plain, 3), withChildren(working, 3)]),
      warnings: ['编排消息覆盖不全']
    }) }
  },
  children_expanded_narrow: {
    persisted: { workspace: { expandedChildren: { [working.id]: true } } },
    requests: { 'board.get': () => snapshot([withChildren(plain, 6), withChildren(working, 3)], plain, plain.id + '-1') }
  },
  reply_and_detail_open: {
    persisted: { workspace: { expandedReply: active.id, expandedReplyAt: active.updatedAt } },
    requests: {
      'board.get': () => snapshot([active], active),
      'card.detail': () => ({ ok: true, text: '### 验收结果\n已完成导航与权限校验。\n\n- 集成测试通过\n- 等待确认首页文案' })
    }
  },
  empty: { requests: { 'board.get': () => snapshot([]) } },
  with_completed_enabled: {
    requests: { 'board.get': () => snapshot([card('closed', '容器镜像构建提速', { bucket: 'done', completedAt: now })],
      undefined, undefined, true) }
  }
})
