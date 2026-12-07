// Pure state machine for the three-state review board:
// working (进行中, including coordinators still waiting on live child workers/subagents)
// -> review (待我审查, persistent intermediate state only after ALL background work finishes)
// -> done (已完成, explicit manual sign-off).
import type { BlockedChild, ChildTaskItem, LiveSession, RawAgentState, ReviewBucket, ReviewCard, WorkspaceOption } from './protocol'
import { buildGraph, isActive, isArchived, isBlocked, workspaceKey, type ParentEdge, type ReviewGraph } from './graph'

export interface StoredSessionRecord {
  id: string
  bucket: ReviewBucket
  lastRawState: RawAgentState
  lastUpdatedAt: number
  lastReplyHash: string
  reviewSinceAt: number | null
  completedAt: number | null
  completedTurnAt: number | null
  completedReplyHash: string | null
  pendingReplyAt?: number | null
  pendingBaseUpdatedAt?: number | null
  pendingBaseReplyHash?: string | null
  pendingBlockingFingerprint?: string | null
  /** Tracks a coordinator that emitted an interim progress update while child workers were still running. */
  waitingForChildren?: boolean
  waitingChildrenBaseUpdatedAt?: number | null
  waitingChildrenBaseReplyHash?: string | null
  childrenClearedAt?: number | null
  /** Tracks latest observed prompt hash, direct human turn start time, and whether an unanswered human turn is open. */
  lastPromptHash?: string | null
  lastHumanPromptAt?: number | null
  pendingHumanTurn?: boolean
  /** Prompt hash recognized as an agent-launched delegation (survives restarts/transcript scrolling until prompt changes). */
  agentDelegatedPromptHash?: string | null
  manualReopenAt?: number | null
  lastSeenAt: number
  snapshot?: Pick<LiveSession, 'kind' | 'agent' | 'worktreeId' | 'workspace' | 'repo' | 'paneKey' | 'title'>
  needsSummary?: boolean
  session?: LiveSession
  edge?: ParentEdge
  archivedBy?: 'closed' | 'released'
  completedInputRevision?: string
  inputRevision?: string
}

export interface PersistedReviewStore {
  version: 1
  bootstrapped: boolean
  /** One-time migration flag to clear legacy pre-v2 misclassified `pendingHumanTurn` on active delegated handoffs. */
  delegationMigrationV3?: boolean
  records: Record<string, StoredSessionRecord>
  completedHistory?: Record<string, CompletedTurn>
}

type CompletedTurn = Pick<StoredSessionRecord, 'lastRawState' | 'lastUpdatedAt' | 'lastReplyHash' |
  'completedAt' | 'completedTurnAt' | 'completedReplyHash' | 'lastSeenAt' | 'lastPromptHash' |
  'inputRevision' | 'completedInputRevision'>

export function completedTurn(record: StoredSessionRecord): CompletedTurn {
  const { lastRawState, lastUpdatedAt, lastReplyHash, completedAt, completedTurnAt, completedReplyHash,
    lastSeenAt, lastPromptHash, inputRevision, completedInputRevision } = record
  return { lastRawState, lastUpdatedAt, lastReplyHash, completedAt, completedTurnAt, completedReplyHash,
    lastSeenAt, lastPromptHash, inputRevision, completedInputRevision }
}

const COMPLETED_CARD_LIMIT = 30
const QUICK_REPLY_GRACE_MS = 20_000
const CHILD_HANDOFF_GRACE_MS = 45_000
const STALE_DISCOVERY_MS = 10 * 60 * 1000
const TIMESTAMP_JITTER_MS = 5_000

export function emptyStore(): PersistedReviewStore {
  return { version: 1, bootstrapped: false, delegationMigrationV3: true, records: {} }
}

export function normalizeStore(raw: unknown): PersistedReviewStore {
  if (!raw || typeof raw !== 'object') return emptyStore()
  const v = raw as Partial<PersistedReviewStore>
  if (v.version !== 1 || !v.records || typeof v.records !== 'object') return emptyStore()
  return {
    version: 1,
    bootstrapped: Boolean(v.bootstrapped),
    ...(v.delegationMigrationV3 ? { delegationMigrationV3: true } : {}),
    ...(v.completedHistory && typeof v.completedHistory === 'object' ? { completedHistory: v.completedHistory } : {}),
    records: Object.fromEntries(Object.entries(v.records).flatMap(([id, record]) => {
      if (!record || typeof record !== 'object' || !['review', 'working', 'done'].includes(record.bucket)) return []
      if (record.session || !record.snapshot) return [[id, record]]
      const { snapshot, ...rest } = record
      const session: LiveSession = {
        ...snapshot, id, rawState: record.lastRawState, updatedAt: record.lastUpdatedAt,
        lastAssistantMessage: '', availability: 'unknown'
      }
      return [[id, { ...rest, session }]]
    }))
  }
}

/** Deterministic lightweight hash to detect a new assistant reply even if timestamps match or are absent. */
export function hashText(text: string): string {
  const input = (text || '').trim()
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${input.length}:${(h >>> 0).toString(36)}`
}

export function compactReply(text: string, maxLen = 140): string {
  const cleaned = (text || '')
    .replace(/```[\s\S]*?```/g, ' [代码段] ')
    .replace(/```[\s\S]*$/g, ' [代码段] ')
    // Linear-time markdown link stripping (angle-bracket paths, nested parens, and truncated unclosed links).
    .replace(/\[([^\]]+)\]\(<[^>\n]+>\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]*$/g, '$1')
    // Strip any stray raw file:// URIs or angle-bracket file paths.
    .replace(/file:\/\/\/\S+/gi, '')
    .replace(/<[^>]*\/[^>]*>/g, '')
    .replace(/[#>*_`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}...` : cleaned
}

export function parseHiddenWorkspaces(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  return raw
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function isWorkspaceHidden(workspaceName: string, hiddenWorkspaces: readonly string[]): boolean {
  const target = workspaceName.trim().toLowerCase()
  if (!target) return false
  return hiddenWorkspaces.some((w) => w.trim().toLowerCase() === target)
}

function hasReplyTextChanged(
  session: LiveSession,
  replyHash: string,
  baseReplyHash: string | null | undefined
): boolean {
  return (
    baseReplyHash !== null &&
    baseReplyHash !== undefined &&
    replyHash !== baseReplyHash &&
    session.lastAssistantMessage.trim() !== ''
  )
}

function hasNewerReply(
  session: LiveSession,
  replyHash: string,
  baseUpdatedAt: number | null | undefined,
  baseReplyHash: string | null | undefined,
  promptChanged = false
): boolean {
  if (session.lastAssistantMessage.trim() === '') return false
  if (hasReplyTextChanged(session, replyHash, baseReplyHash)) return true
  // Guard against 1-ms timestamp jitter when Orca reopens a sleeping historical session with identical reply text:
  // only resurrect on timestamp alone if time advanced meaningfully (>5s) AND the prompt changed (or no base hash exists).
  const timeAdvancedSignificantly =
    baseUpdatedAt !== null &&
    baseUpdatedAt !== undefined &&
    baseUpdatedAt > 0 &&
    session.updatedAt > 0 &&
    session.updatedAt - baseUpdatedAt > TIMESTAMP_JITTER_MS
  if (!timeAdvancedSignificantly) return false
  return promptChanged || !baseReplyHash
}

export interface ReconcileOptions {
  now: number
  seedExistingDoneOnFirstRun: boolean
}

export interface ReconcileResult {
  store: PersistedReviewStore
  newlyInReview: LiveSession[]
}

function clearPendingFields(): Pick<
  StoredSessionRecord,
  | 'pendingReplyAt'
  | 'pendingBaseUpdatedAt'
  | 'pendingBaseReplyHash'
  | 'pendingBlockingFingerprint'
  | 'waitingForChildren'
  | 'waitingChildrenBaseUpdatedAt'
  | 'waitingChildrenBaseReplyHash'
  | 'childrenClearedAt'
> {
  return {
    pendingReplyAt: null,
    pendingBaseUpdatedAt: null,
    pendingBaseReplyHash: null,
    pendingBlockingFingerprint: null,
    waitingForChildren: false,
    waitingChildrenBaseUpdatedAt: null,
    waitingChildrenBaseReplyHash: null,
    childrenClearedAt: null
  }
}

export function restoreGraph(
  store: PersistedReviewStore,
  sessions: readonly LiveSession[],
  edges: readonly ParentEdge[],
  now: number,
  complete: boolean,
  archived: ReadonlyMap<string, 'closed' | 'released'> = new Map()
): ReviewGraph {
  const nodes = new Map(sessions.map((session) => [session.id, session]))
  const previousEdges: ParentEdge[] = []
  const observed = new Set(edges.filter((e) => e.evidence !== 'addressed-mail').map((e) => e.child))
  for (const record of Object.values(store.records)) {
    if (record.edge) previousEdges.push(record.edge)
    const previous = record.session
    if (!previous) continue
    const live = nodes.get(previous.id)
    if (live) {
      if (previous.verifiedIndependentInput && previous.dispatchId === live.dispatchId && previous.worktreeId === live.worktreeId &&
          !live.verifiedDelegatedInput && (live.dispatchId || !observed.has(live.id))) {
        nodes.set(live.id, { ...live, delegated: false, scope: previous.scope,
          verifiedIndependentInput: true, inputRevision: live.inputRevision ?? previous.inputRevision })
        continue
      }
      const sameInstance = !live.dispatchId && !live.verifiedIndependentInput &&
        live.hostId === previous.hostId && live.worktreeId === previous.worktreeId &&
        (live.paneKey === previous.paneKey || !live.paneKey || previous.places?.includes(live.paneKey))
      if (sameInstance && !live.verifiedDelegatedInput && (previous.delegated || record.edge) &&
          live.scope !== previous.scope && !observed.has(live.id)) {
        nodes.set(live.id, { ...live, delegated: true, scope: previous.scope, dispatchId: previous.dispatchId })
      }
      continue
    }
    const reason = archived.get(previous.id) ?? record.archivedBy
    const stale = complete && (previous.hostId === 'local' || !previous.hostId) && now - record.lastSeenAt > STALE_DISCOVERY_MS
    nodes.set(previous.id, {
      ...previous,
      availability: reason ?? 'unknown',
      rawState: reason ? 'done' : stale ? 'unknown' : record.lastRawState,
      activeChildCount: reason || stale ? 0 : previous.activeChildCount,
      queued: reason || stale ? false : previous.queued
    })
  }
  return buildGraph([...nodes.values()], edges, previousEdges)
}

function descendantActivity(graph: ReviewGraph): Map<string, number> {
  const counts = new Map<string, number>()
  for (const session of graph.nodes.values()) {
    const member = graph.membership.get(session.id)
    if (member?.kind === 'child' && isActive(session)) {
      counts.set(member.root, (counts.get(member.root) ?? 0) + 1)
    }
  }
  return counts
}

function blockingFingerprint(session: LiveSession): string {
  return hashText(JSON.stringify([session.rawState, session.stateStartedAt, session.inputRevision,
    session.prompt?.trim(), hashText(session.lastAssistantMessage)]))
}

function isStaleBlock(session: LiveSession, record: StoredSessionRecord | undefined, now: number): boolean {
  return isBlocked(session) && record?.pendingReplyAt != null && now - record.pendingReplyAt < QUICK_REPLY_GRACE_MS &&
    record.pendingBlockingFingerprint === blockingFingerprint(session)
}

export function reconcileSessions(
  prevInput: PersistedReviewStore,
  sessions: readonly LiveSession[],
  options: ReconcileOptions,
  graph: ReviewGraph = buildGraph(sessions)
): ReconcileResult {
  const prev = normalizeStore(prevInput)
  const nextRecords: Record<string, StoredSessionRecord> = {}
  const completedHistory = { ...prev.completedHistory }
  const newlyInReview: LiveSession[] = []
  const isFirstRun = !prev.bootstrapped
  const activity = descendantActivity(graph)

  const currentIds = new Set(sessions.map((session) => session.id))
  for (const s of graph.nodes.values()) {
    const archivedTurn = Object.hasOwn(completedHistory, s.id) ? completedHistory[s.id] : undefined
    const old: StoredSessionRecord | undefined = prev.records[s.id] ?? (archivedTurn && {
      ...archivedTurn, id: s.id, bucket: 'done', reviewSinceAt: null
    })
    const isRoot = graph.membership.get(s.id)?.kind === 'root'
    const activeChildren = Math.max(s.activeChildCount ?? 0, activity.get(s.id) ?? 0)
    const missing = !currentIds.has(s.id)
    const replyHash = missing ? old?.lastReplyHash ?? hashText('') : hashText(s.lastAssistantMessage)
    const promptHash = s.prompt?.trim() ? hashText(s.prompt) : old?.lastPromptHash ?? null
    const promptChanged = Boolean(s.verifiedIndependentInput && s.inputRevision && s.inputRevision !== old?.completedInputRevision)
    const sameLegacyTurn = s.verifiedDelegatedInput && old?.lastPromptHash === promptHash &&
      !old.manualReopenAt && old.pendingReplyAt == null
    const promptMeta = {
      lastPromptHash: promptHash,
      inputRevision: s.inputRevision ?? old?.inputRevision,
      lastHumanPromptAt: sameLegacyTurn ? null : old?.lastHumanPromptAt,
      pendingHumanTurn: sameLegacyTurn ? false : old?.pendingHumanTurn,
      manualReopenAt: old?.manualReopenAt
    }
    const metadata = {
      // The store only needs identity, lifecycle and hashes. Fetch reply text on demand.
      session: { ...s, prompt: undefined, lastAssistantMessage: '', places: s.places?.slice() },
      edge: graph.edges.get(s.id)
    }
    let record: StoredSessionRecord

    if (isArchived(s) && activeChildren === 0) {
      if (!old) continue
      nextRecords[s.id] = {
        ...old, ...metadata, ...promptMeta, ...clearPendingFields(),
        archivedBy: s.availability === 'released' ? 'released' : 'closed',
        bucket: 'done', reviewSinceAt: null, pendingHumanTurn: false,
        lastUpdatedAt: missing ? old.lastUpdatedAt : s.updatedAt, lastReplyHash: replyHash,
        completedAt: old.completedAt ?? options.now, completedTurnAt: missing ? old.lastUpdatedAt : s.updatedAt,
        completedReplyHash: replyHash, completedInputRevision: promptMeta.inputRevision
      }
      continue
    }
    if (!isRoot || s.rawState === 'unknown' || missing) {
      if (old) {
        const bucket = isRoot ? activeChildren > 0 && !isBlocked(s) ? 'working' : old.bucket :
          isActive(s) ? 'working' : 'done'
        nextRecords[s.id] = {
          ...old, ...metadata, ...promptMeta, bucket, lastRawState: missing ? old.lastRawState : s.rawState,
          lastSeenAt: missing ? old.lastSeenAt : options.now,
          ...(missing ? {} : { lastUpdatedAt: s.updatedAt, lastReplyHash: replyHash, archivedBy: undefined })
        }
      } else {
        nextRecords[s.id] = {
          id: s.id, ...metadata, ...promptMeta, bucket: isActive(s) ? 'working' : 'done',
          lastRawState: s.rawState, lastUpdatedAt: s.updatedAt, lastReplyHash: replyHash,
          reviewSinceAt: null, completedAt: null, completedTurnAt: null, completedReplyHash: null,
          lastSeenAt: options.now
        }
      }
      continue
    }

    // An accepted quick reply may precede the host's next status snapshot.
    if (old && isStaleBlock(s, old, options.now)) {
      nextRecords[s.id] = { ...old, ...metadata, ...promptMeta, lastSeenAt: options.now }
      continue
    }
    // Rule A: A fresh blocked or waiting state needs human attention.
    if (s.rawState === 'blocked' || s.rawState === 'waiting') {
      const enteredReview = !old || old.bucket !== 'review'
      record = {
        id: s.id,
        bucket: 'review',
        lastRawState: s.rawState,
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: replyHash,
        reviewSinceAt: old?.bucket === 'review' ? (old.reviewSinceAt ?? options.now) : options.now,
        completedAt: null,
        completedTurnAt: null,
        completedReplyHash: null,
        ...clearPendingFields(),
        ...promptMeta,
        lastSeenAt: options.now
      }
      if (enteredReview && !isFirstRun) newlyInReview.push(s)
      nextRecords[s.id] = { ...record, ...metadata, archivedBy: undefined }
      continue
    }

    // Rule B: Actively running OR still waiting on live child workers/subagents/delegated peers -> ALWAYS `working`!
    if (s.rawState === 'working' || s.queued || activeChildren > 0) {
      if (old?.bucket === 'done' && old.lastRawState === 'working' && old.completedTurnAt === s.updatedAt &&
          old.completedReplyHash === replyHash && !promptChanged && !s.queued && activeChildren === 0) {
        nextRecords[s.id] = { ...old, ...metadata, ...promptMeta, lastSeenAt: options.now }
        continue
      }
      const waitingOnly = s.rawState !== 'working' && activeChildren > 0
      record = {
        id: s.id,
        bucket: 'working',
        lastRawState: s.rawState,
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: replyHash,
        reviewSinceAt: null,
        completedAt: null,
        completedTurnAt: null,
        completedReplyHash: null,
        pendingReplyAt: null,
        pendingBaseUpdatedAt: null,
        pendingBaseReplyHash: null,
        waitingForChildren: waitingOnly,
        waitingChildrenBaseUpdatedAt: waitingOnly ? s.updatedAt : null,
        waitingChildrenBaseReplyHash: waitingOnly ? replyHash : null,
        childrenClearedAt: null,
        ...promptMeta,
        lastSeenAt: options.now
      }
      nextRecords[s.id] = { ...record, ...metadata, archivedBy: undefined }
      continue
    }

    // From here on: s.rawState === 'done' AND activeChildren === 0.

    if (!old) {
      // Seed quietly into `done` when:
      // - Initial bootstrap on first run (`isFirstRun && seedExistingDoneOnFirstRun`)
      // - Brand-new empty chat/terminal with no assistant reply yet
      // - A sleeping historical chat (>10 min old) that just reappeared in Orca's list when user opened an old workspace
      const isStaleHistoricalRediscovery =
        options.seedExistingDoneOnFirstRun && s.updatedAt > 0 && options.now - s.updatedAt > STALE_DISCOVERY_MS
      if ((isFirstRun && options.seedExistingDoneOnFirstRun) || s.lastAssistantMessage.trim() === '' || isStaleHistoricalRediscovery) {
        record = {
          id: s.id,
          bucket: 'done',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: null,
          completedAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          completedTurnAt: s.updatedAt,
          completedReplyHash: replyHash,
          ...clearPendingFields(),
          ...promptMeta,
          pendingHumanTurn: false,
          lastSeenAt: options.now
        }
      } else {
        record = {
          id: s.id,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          completedAt: null,
          completedTurnAt: null,
          completedReplyHash: null,
          ...clearPendingFields(),
          ...promptMeta,
          lastSeenAt: options.now
        }
        if (!isFirstRun) newlyInReview.push(s)
      }
    } else if (old.bucket === 'done') {
      if (hasNewerReply(s, replyHash, old.completedTurnAt, old.completedReplyHash, promptChanged)) {
        record = {
          ...old,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          completedAt: null,
          completedTurnAt: null,
          completedReplyHash: null,
          ...clearPendingFields(),
          ...promptMeta,
          lastSeenAt: options.now
        }
        newlyInReview.push(s)
      } else {
        record = {
          ...old,
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          ...promptMeta,
          lastSeenAt: options.now
        }
      }
    } else if (old.bucket === 'working') {
      if (old.waitingForChildren) {
        // Coordinator's children just finished: wait briefly for Orca to wake coordinator for final synthesis.
        // Require actual assistant reply text change so metadata/mail-delivery `updatedAt` bumps cannot bust the grace window!
        const gotFinalReply = hasReplyTextChanged(s, replyHash, old.waitingChildrenBaseReplyHash)
        const clearedAt = old.childrenClearedAt ?? options.now
        if (gotFinalReply) {
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: replyHash,
            reviewSinceAt: options.now,
            completedAt: null,
            completedTurnAt: null,
            completedReplyHash: null,
            ...clearPendingFields(),
            ...promptMeta,
            lastSeenAt: options.now
          }
          newlyInReview.push(s)
        } else if (options.now - clearedAt < CHILD_HANDOFF_GRACE_MS) {
          record = {
            ...old,
            bucket: 'working',
            lastRawState: 'done',
            childrenClearedAt: clearedAt,
            ...promptMeta,
            lastSeenAt: options.now
          }
        } else {
          // Coordinator never woke after children exited: surface cleanly into review so nothing is lost.
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: replyHash,
            reviewSinceAt: options.now,
            completedAt: null,
            completedTurnAt: null,
            completedReplyHash: null,
            ...clearPendingFields(),
            ...promptMeta,
            lastSeenAt: options.now
          }
          newlyInReview.push(s)
        }
      } else if (old.pendingReplyAt != null) {
        // Quick-reply grace window: require actual new assistant reply text (not mere user-message `updatedAt` bump).
        const gotNewReply = hasReplyTextChanged(s, replyHash, old.pendingBaseReplyHash)
        if (gotNewReply) {
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: replyHash,
            reviewSinceAt: options.now,
            completedAt: null,
            completedTurnAt: null,
            completedReplyHash: null,
            ...clearPendingFields(),
            ...promptMeta,
            lastSeenAt: options.now
          }
          newlyInReview.push(s)
        } else if (options.now - old.pendingReplyAt < QUICK_REPLY_GRACE_MS) {
          record = {
            ...old,
            bucket: 'working',
            lastRawState: 'working',
            ...promptMeta,
            lastSeenAt: options.now
          }
        } else {
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: replyHash,
            reviewSinceAt: old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
            ...clearPendingFields(),
            ...promptMeta,
            lastSeenAt: options.now
          }
        }
      } else {
        // Real transition from working -> done (with zero active children): enter persistent review state!
        record = {
          ...old,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: options.now,
          completedAt: null,
          completedTurnAt: null,
          completedReplyHash: null,
          ...clearPendingFields(),
          ...promptMeta,
          lastSeenAt: options.now
        }
        newlyInReview.push(s)
      }
    } else {
      // Already in `review`: remain in `review` until explicit manual completion or user reply.
      const replyChanged = replyHash !== old.lastReplyHash && s.lastAssistantMessage.trim() !== ''
      record = {
        ...old,
        bucket: 'review',
        lastRawState: 'done',
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: replyHash,
        reviewSinceAt: replyChanged ? options.now : (old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now)),
        ...clearPendingFields(),
        ...promptMeta,
        lastSeenAt: options.now
      }
    }

    nextRecords[s.id] = { ...record, ...metadata, archivedBy: undefined }
  }

  for (const [id, rec] of Object.entries(prev.records)) {
    if (!graph.nodes.has(id)) nextRecords[id] = rec
  }
  for (const id of Object.keys(nextRecords)) delete completedHistory[id]

  return {
    store: {
      version: 1,
      bootstrapped: prev.bootstrapped || sessions.length > 0,
      delegationMigrationV3: Boolean(prev.delegationMigrationV3 || sessions.length > 0),
      records: nextRecords,
      completedHistory
    },
    newlyInReview
  }
}

export function markCardDone(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const replyHash = hashText(session.lastAssistantMessage)
  const existing = prev.records[session.id]
  const nextRecord: StoredSessionRecord = {
    id: session.id,
    bucket: 'done',
    lastRawState: session.rawState,
    lastUpdatedAt: session.updatedAt,
    lastReplyHash: replyHash,
    reviewSinceAt: null,
    completedAt: now,
    completedTurnAt: session.updatedAt,
    completedReplyHash: replyHash,
    completedInputRevision: session.inputRevision ?? existing?.inputRevision,
    ...clearPendingFields(),
    lastPromptHash: session.prompt?.trim() ? hashText(session.prompt) : (existing?.lastPromptHash ?? null),
    pendingHumanTurn: false,
    manualReopenAt: null,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [session.id]: existing ? { ...existing, ...nextRecord } : nextRecord
    }
  }
}

export function reopenCardToReview(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const replyHash = hashText(session.lastAssistantMessage)
  const existing = prev.records[session.id]
  const nextRecord: StoredSessionRecord = {
    id: session.id,
    bucket: 'review',
    lastRawState: session.rawState,
    lastUpdatedAt: session.updatedAt,
    lastReplyHash: replyHash,
    reviewSinceAt: now,
    completedAt: null,
    completedTurnAt: null,
    completedReplyHash: null,
    ...clearPendingFields(),
    lastPromptHash: session.prompt?.trim() ? hashText(session.prompt) : (existing?.lastPromptHash ?? null),
    lastHumanPromptAt: now,
    pendingHumanTurn: true,
    manualReopenAt: now,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [session.id]: existing ? { ...existing, ...nextRecord } : nextRecord
    }
  }
}

/**
 * Optimistically moves a session to `working` after quick-reply while preserving
 * the pre-reply `session.updatedAt` and reply hash so a stale poll cannot bounce it back.
 */
export function markCardWorking(
  prevInput: PersistedReviewStore,
  originalSession: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const baseReplyHash = hashText(originalSession.lastAssistantMessage)
  const existing = prev.records[originalSession.id]
  const nextRecord: StoredSessionRecord = {
    id: originalSession.id,
    bucket: 'working',
    lastRawState: 'working',
    lastUpdatedAt: now,
    lastReplyHash: baseReplyHash,
    reviewSinceAt: existing?.reviewSinceAt ?? null,
    completedAt: null,
    completedTurnAt: null,
    completedReplyHash: null,
    pendingReplyAt: now,
    pendingBaseUpdatedAt: originalSession.updatedAt,
    pendingBaseReplyHash: baseReplyHash,
    pendingBlockingFingerprint: isBlocked(originalSession) ? blockingFingerprint(originalSession) : null,
    waitingForChildren: false,
    waitingChildrenBaseUpdatedAt: null,
    waitingChildrenBaseReplyHash: null,
    childrenClearedAt: null,
    lastPromptHash: originalSession.prompt?.trim() ? hashText(originalSession.prompt) : (existing?.lastPromptHash ?? null),
    lastHumanPromptAt: now,
    pendingHumanTurn: true,
    agentDelegatedPromptHash: null,
    manualReopenAt: null,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [originalSession.id]: existing ? { ...existing, ...nextRecord } : nextRecord
    }
  }
}

export function archiveRetainedCard(
  store: PersistedReviewStore,
  record: StoredSessionRecord,
  now: number
): PersistedReviewStore {
  return {
    ...store,
    records: { ...store.records, [record.id]: {
      ...record, ...clearPendingFields(), pendingHumanTurn: false, manualReopenAt: null,
      bucket: 'done', reviewSinceAt: null, completedAt: now,
      completedTurnAt: record.lastUpdatedAt, completedReplyHash: record.lastReplyHash,
      completedInputRevision: record.inputRevision
    } }
  }
}

export function buildChildCard(child: LiveSession): ChildTaskItem {
  return {
    id: child.id, title: child.title.slice(0, 160), agent: child.agent, workspace: child.workspace,
    workspaceKey: workspaceKey(child), rawState: child.queued ? 'working' : child.rawState,
    needsDecision: isBlocked(child), updatedAt: child.updatedAt,
    unavailable: child.availability !== 'open' && child.availability !== undefined, children: []
  }
}

export function buildCards(
  store: PersistedReviewStore,
  sessions: readonly LiveSession[],
  hiddenWorkspaces: readonly string[],
  graph: ReviewGraph = buildGraph(sessions),
  now = Date.now()
): { cards: ReviewCard[]; workspaces: WorkspaceOption[]; counts: { review: number; working: number; done: number } } {
  const cards: ReviewCard[] = []
  const wsMap = new Map<string, WorkspaceOption>()
  const liveIds = new Set(sessions.map((session) => session.id))
  const activity = descendantActivity(graph)
  const visible = (s: LiveSession) => !isWorkspaceHidden(s.workspace, hiddenWorkspaces)

  for (const id of graph.roots) {
    const s = graph.nodes.get(id)
    if (!s || !visible(s)) continue
    const rec = store.records[id]
    if (!rec && !liveIds.has(id)) continue
    const activeChildCount = Math.max(s.activeChildCount ?? 0, activity.get(id) ?? 0)
    const staleBlock = isStaleBlock(s, rec, now)
    const needsDecision = isBlocked(s) && !staleBlock && s.availability !== 'unknown'
    const unavailable = s.availability === 'unknown' || s.availability === 'background' || isArchived(s)
    const bucket: ReviewBucket = needsDecision ? 'review' :
      activeChildCount > 0 ? 'working' : rec?.bucket ?? (isActive(s) ? 'working' : 'review')
    const children: ChildTaskItem[] = []
    const blockedChildren: BlockedChild[] = []
    let blockedChildCount = 0
    const pending: { child: string; into: ChildTaskItem[]; parent?: ChildTaskItem }[] = (graph.children.get(id) ?? []).map((child) => ({ child, into: children }))
    const visibleParents = new Map<ChildTaskItem, ChildTaskItem | undefined>()
    const joined: ChildTaskItem[] = []
    while (pending.length) {
      const item = pending.pop()
      if (!item) break
      const child = graph.nodes.get(item.child)
      if (!child) continue
      let into = item.into
      let parent = item.parent
      const show = visible(child) && !isArchived(child)
      const displayedChild: LiveSession = isStaleBlock(child, store.records[child.id], now)
        ? { ...child, rawState: 'working' } : child
      const card = show ? buildChildCard(displayedChild) : undefined
      if (!isArchived(child) && (displayedChild.rawState === 'blocked' || displayedChild.rawState === 'waiting')) {
        blockedChildCount += 1
        if (card) blockedChildren.push({ id: child.id, title: card.title, state: displayedChild.rawState, navigable: !card.unavailable })
        else if (parent) parent.blockedChildCount = (parent.blockedChildCount ?? 0) + 1
      }
      if (card) {
        into.push(card)
        into = card.children
        visibleParents.set(card, parent)
        joined.push(card)
        parent = card
      }
      for (const descendant of graph.children.get(child.id) ?? []) pending.push({ child: descendant, into, parent })
    }
    for (const child of joined.reverse()) {
      const parent = visibleParents.get(child)
      if (parent) parent.blockedChildCount = (parent.blockedChildCount ?? 0) +
        (child.blockedChildCount ?? 0) + Number(child.needsDecision)
    }
    const key = workspaceKey(s)
    cards.push({
      id, sessionId: s.id, workspaceKey: key,
      kind: s.kind, agent: s.agent, rawState: staleBlock ? 'working' : s.rawState, bucket,
      needsDecision, activeChildCount, unavailable, children, blockedChildren, blockedChildCount,
      needsSummary: rec?.needsSummary === true,
      waitingForChildren: bucket === 'working' && (activeChildCount > 0 || Boolean(rec?.waitingForChildren)),
      worktreeId: s.worktreeId, workspace: s.workspace, repo: s.repo, paneKey: s.paneKey,
      title: (s.title || s.workspace || '未命名对话').slice(0, 160),
      replyPreview: bucket === 'done' ? '' : compactReply(s.lastAssistantMessage),
      updatedAt: s.updatedAt, reviewSinceAt: rec?.reviewSinceAt ?? null, completedAt: rec?.completedAt ?? null
    })

    const ws = wsMap.get(key) ?? { key, name: s.workspace, repo: s.repo, reviewCount: 0, workingCount: 0 }
    if (bucket === 'review') ws.reviewCount += 1
    if (bucket === 'working') ws.workingCount += 1
    wsMap.set(key, ws)
  }

  cards.sort((a, b) => {
    if (a.bucket === 'review' && b.bucket === 'review') {
      if (a.needsDecision !== b.needsDecision) {
        return a.needsDecision ? -1 : 1
      }
      return (b.reviewSinceAt ?? b.updatedAt) - (a.reviewSinceAt ?? a.updatedAt)
    }
    return b.updatedAt - a.updatedAt
  })

  const workspaces = [...wsMap.values()].sort((a, b) => {
    if (b.reviewCount !== a.reviewCount) return b.reviewCount - a.reviewCount
    if (b.workingCount !== a.workingCount) return b.workingCount - a.workingCount
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })

  const counts = { review: 0, working: 0, done: 0 }
  for (const c of cards) counts[c.bucket] += 1

  let completedCards = 0
  return { cards: cards.filter((card) => card.bucket !== 'done' || ++completedCards <= COMPLETED_CARD_LIMIT), workspaces, counts }
}
