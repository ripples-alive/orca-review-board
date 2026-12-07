import { Buffer } from 'node:buffer'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ParentEdge, ReviewGraph } from './graph'
import type { LiveSession } from './protocol'
import { splitJson, utf8Bytes, VALUE_BUDGET } from './payload'
import { completedTurn, normalizeStore, type PersistedReviewStore, type StoredSessionRecord } from './state'

const STORE_KEY = 'review-store-v1'
const PAGE_PREFIX = STORE_KEY + '-page-'
const MAX_OFFLINE_DONE = 100
const MAX_OFFLINE_AGE = 7 * 24 * 60 * 60 * 1000
const COMPRESSION_THRESHOLD = 128 * 1024

function sessionIdentity(session: LiveSession): LiveSession {
  const { id, kind, agent, rawState, updatedAt, worktreeId, workspace, repo, paneKey, title,
    hostId, nativeSessionId, scope, places, dispatchId, delegated, verifiedIndependentInput,
    inputRevision, queued, activeChildCount, botName, botHome } = session
  return {
    id, kind, agent, rawState, updatedAt, worktreeId, workspace, repo, paneKey, title: title.slice(0, 160),
    hostId, nativeSessionId, scope, places, dispatchId, delegated, verifiedIndependentInput, inputRevision,
    queued: queued || undefined, activeChildCount: activeChildCount || undefined, botName, botHome,
    lastAssistantMessage: ''
  }
}

function edgeIdentity({ child, parent, scope, evidence, sourceId }: ParentEdge): ParentEdge {
  return { child, parent, scope, evidence, sourceId }
}

function compactRecord(record: StoredSessionRecord): StoredSessionRecord {
  const { id, bucket, archivedBy, edge, session } = record
  const base = { id, bucket, archivedBy, ...completedTurn(record),
    session: session && sessionIdentity(session), edge: edge && edgeIdentity(edge) }
  if (bucket === 'done') return { ...base, reviewSinceAt: null }
  const { reviewSinceAt, pendingReplyAt, pendingBaseUpdatedAt, pendingBaseReplyHash,
    pendingBlockingFingerprint, waitingForChildren, waitingChildrenBaseUpdatedAt, waitingChildrenBaseReplyHash,
    childrenClearedAt, manualReopenAt, needsSummary } = record
  return { ...base, reviewSinceAt, pendingReplyAt, pendingBaseUpdatedAt, pendingBaseReplyHash,
    pendingBlockingFingerprint, waitingForChildren, waitingChildrenBaseUpdatedAt, waitingChildrenBaseReplyHash,
    childrenClearedAt, manualReopenAt, needsSummary }
}

function compactStore(
  store: PersistedReviewStore, sessions: readonly LiveSession[], graph: ReviewGraph, now: number
): PersistedReviewStore {
  const records = Object.fromEntries(Object.entries(store.records).map(([id, row]) => [id, compactRecord(row)]))
  const completedHistory = { ...store.completedHistory }
  const compacted = { ...store, records, completedHistory }

  const protectedIds = new Set(sessions.map(({ id }) => id))
  const neighbors = new Map<string, string[]>()
  function connect(from: string, to: string) {
    const adjacent = neighbors.get(from) ?? []
    adjacent.push(to)
    neighbors.set(from, adjacent)
  }
  for (const record of Object.values(store.records)) {
    if (record.bucket !== 'done') protectedIds.add(record.id)
    if (record.edge) {
      connect(record.edge.child, record.edge.parent)
      connect(record.edge.parent, record.edge.child)
    }
  }
  for (const { child, parent } of graph.edges.values()) {
    connect(child, parent)
    connect(parent, child)
  }
  // Set iteration also visits entries appended while walking a connected component.
  for (const id of protectedIds) for (const adjacent of neighbors.get(id) ?? []) protectedIds.add(adjacent)

  const oldestFirst = Object.entries(records)
    .filter(([id, row]) => row.bucket === 'done' && !protectedIds.has(id))
    .sort(([a, x], [b, y]) => x.lastSeenAt - y.lastSeenAt || a.localeCompare(b))
  function evict([id, row]: [string, StoredSessionRecord]) {
    const turn = completedTurn(row)
    Object.defineProperty(completedHistory, id, {
      value: { ...turn, completedTurnAt: turn.completedTurnAt ?? turn.lastUpdatedAt,
        completedReplyHash: turn.completedReplyHash ?? turn.lastReplyHash },
      configurable: true, enumerable: true, writable: true
    })
    delete records[id]
  }
  const excess = oldestFirst.length - MAX_OFFLINE_DONE
  let removed = 0
  for (const entry of oldestFirst) {
    if (removed >= excess && now - entry[1].lastSeenAt <= MAX_OFFLINE_AGE) break
    evict(entry)
    removed += 1
  }
  const remaining = oldestFirst.slice(removed)
  for (let start = 0; start < remaining.length && utf8Bytes(JSON.stringify(compacted)) >= VALUE_BUDGET; start += 16) {
    remaining.slice(start, start + 16).forEach(evict)
  }
  return compacted
}

type PageIndex = { slot: 'a' | 'b'; parts: number }

function pageIndex(raw: unknown): PageIndex | undefined {
  if (!raw || typeof raw !== 'object' || !('slot' in raw) || !('parts' in raw)) return undefined
  const { slot, parts } = raw
  if ((slot === 'a' || slot === 'b') && typeof parts === 'number' && Number.isInteger(parts) &&
      parts > 0 && parts < 1024) return { slot, parts }
}

function pageKey(slot: PageIndex['slot'], index: number): string {
  return PAGE_PREFIX + slot + '-' + index
}

function decodeStore(encoded: string): PersistedReviewStore {
  return normalizeStore(JSON.parse(gunzipSync(Buffer.from(encoded, 'base64')).toString('utf8')))
}

export async function loadReviewStore(storage: OrcaWorkerApi['storage']): Promise<PersistedReviewStore> {
  const root = await storage.get(STORE_KEY)
  if (root && typeof root === 'object' && 'gzip' in root && typeof root.gzip === 'string') {
    return decodeStore(root.gzip)
  }
  const index = pageIndex(root)
  if (!index) return normalizeStore(root)
  const parts = await Promise.all(Array.from({ length: index.parts }, (_, i) => storage.get(pageKey(index.slot, i))))
  if (parts.some((part) => typeof part !== 'string')) throw new Error('审查看板存储分片缺失')
  return decodeStore(parts.join(''))
}

export async function saveReviewStore(
  storage: OrcaWorkerApi['storage'], store: PersistedReviewStore, sessions: readonly LiveSession[], graph: ReviewGraph
): Promise<PersistedReviewStore> {
  const compacted = compactStore(store, sessions, graph, Date.now())
  const json = JSON.stringify(compacted)
  const previous = pageIndex(await storage.get(STORE_KEY))
  const keep = new Set<string>()
  const inline = utf8Bytes(JSON.stringify(compacted, null, 2)) < COMPRESSION_THRESHOLD
  const gzip = inline ? undefined : gzipSync(json).toString('base64')
  if (gzip === undefined || utf8Bytes(JSON.stringify({ gzip })) < VALUE_BUDGET) {
    await storage.set(STORE_KEY, gzip === undefined ? JSON.parse(json) : { gzip })
  } else {
    const parts = splitJson(gzip)
    const slot = previous?.slot === 'a' ? 'b' : 'a'
    // Publish the index only after every new page is durable. A retry can reuse the inactive slot.
    for (const [i, part] of parts.entries()) {
      const key = pageKey(slot, i)
      await storage.set(key, part)
      keep.add(key)
    }
    await storage.set(STORE_KEY, { slot, parts: parts.length })
  }
  if (previous || keep.size) {
    for (const key of await storage.keys()) {
      if (key.startsWith(PAGE_PREFIX) && !keep.has(key)) await storage.delete(key)
    }
  }
  return compacted
}
