import type { LiveSession } from './protocol'

export type Coverage = 'complete' | 'bounded' | 'partial' | 'unavailable'
export type Source = 'agents' | 'worktrees' | 'workers' | 'runs' | 'inbox'
export type Availability = 'open' | 'background' | 'unknown' | 'closed' | 'released'

const priority = {
  'assigned-delegator': 0,
  'parent-pane': 1,
  'run-coordinator': 2,
  'addressed-mail': 3,
  'verified-launch': 3,
  'workspace-launch': 4
}

export interface ParentEdge {
  child: string
  parent: string
  scope: string
  evidence: keyof typeof priority
  sourceId: string
}

export type Membership =
  | { kind: 'root' }
  | { kind: 'child'; parent: string; root: string }
  | { kind: 'unresolved'; reason: 'missing-parent' | 'conflict' | 'cycle' | 'coverage' }

export interface ReviewGraph {
  nodes: ReadonlyMap<string, LiveSession>
  membership: ReadonlyMap<string, Membership>
  children: ReadonlyMap<string, readonly string[]>
  edges: ReadonlyMap<string, ParentEdge>
  roots: readonly string[]
  issues: readonly { session: string; reason: string }[]
}

export function sessionKey(host: string, id: string): string {
  return host === 'local' ? id : JSON.stringify([host, id])
}

export function workspaceKey(session: Pick<LiveSession, 'hostId' | 'worktreeId'>): string {
  return sessionKey(session.hostId || 'local', session.worktreeId)
}

export function isArchived(session: LiveSession): boolean {
  return session.availability === 'closed' || session.availability === 'released'
}

export function isBlocked(session: LiveSession): boolean {
  return !isArchived(session) && (session.rawState === 'blocked' || session.rawState === 'waiting')
}

export function isActive(session: LiveSession): boolean {
  return !isArchived(session) &&
    (session.rawState === 'working' || isBlocked(session) || session.queued === true || (session.activeChildCount ?? 0) > 0)
}

export function canArchiveClosedTab(session: LiveSession): boolean {
  return session.botHome !== true && session.rawState !== 'working' && !session.queued && !session.activeChildCount
}

export function buildGraph(
  sessions: readonly LiveSession[],
  observations: readonly ParentEdge[] = [],
  previousVerifiedEdges: readonly ParentEdge[] = []
): ReviewGraph {
  const nodes = new Map(sessions.map((node) => [node.id, node]))
  const candidates = new Map<string, ParentEdge[]>()
  for (const edge of [...observations, ...previousVerifiedEdges]) {
    if (nodes.get(edge.child)?.scope !== edge.scope) continue
    const list = candidates.get(edge.child) ?? []
    list.push(edge)
    candidates.set(edge.child, list)
  }

  const membership = new Map<string, Membership>()
  const selected = new Map<string, ParentEdge>()
  const children = new Map<string, string[]>()
  const roots: string[] = []
  for (const id of [...nodes.keys()].sort()) {
    const node = nodes.get(id)
    const edges = candidates.get(id) ?? []
    edges.sort((a, b) => priority[a.evidence] - priority[b.evidence] ||
      a.parent.localeCompare(b.parent) || a.sourceId.localeCompare(b.sourceId))
    const best = edges[0]
    if (best && edges.some((edge) => priority[edge.evidence] === priority[best.evidence] && edge.parent !== best.parent)) {
      membership.set(id, { kind: 'unresolved', reason: 'conflict' })
    } else if (best) {
      selected.set(id, best)
    } else if (node?.delegated) {
      membership.set(id, { kind: 'unresolved', reason: 'coverage' })
    } else {
      roots.push(id)
      membership.set(id, { kind: 'root' })
    }
  }

  // Walk each chain once. A cycle or missing parent leaves the whole affected branch unresolved.
  for (const id of selected.keys()) {
    const path = new Set<string>()
    let current = id
    let end: Membership | undefined
    while (!(end = membership.get(current))) {
      if (path.has(current)) {
        end = { kind: 'unresolved', reason: 'cycle' }
        break
      }
      if (!nodes.has(current)) {
        end = { kind: 'unresolved', reason: 'missing-parent' }
        break
      }
      path.add(current)
      current = selected.get(current)?.parent ?? current
    }
    for (const descendant of path) {
      const edge = selected.get(descendant)
      if (!edge) continue
      if (end.kind === 'unresolved') {
        membership.set(descendant, end)
      } else {
        membership.set(descendant, { kind: 'child', parent: edge.parent, root: end.kind === 'root' ? current : end.root })
        const siblings = children.get(edge.parent) ?? []
        siblings.push(descendant)
        children.set(edge.parent, siblings)
      }
    }
  }

  const issues = [...membership].flatMap(([session, value]) =>
    value.kind === 'unresolved' ? [{ session, reason: value.reason }] : [])
  const edges = new Map([...selected].filter(([id]) => {
    const entry = membership.get(id)
    return entry?.kind === 'child' || (entry?.kind === 'unresolved' && entry.reason === 'missing-parent')
  }))
  return { nodes, membership, children, edges, roots, issues }
}
