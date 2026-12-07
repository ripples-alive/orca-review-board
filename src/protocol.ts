// Panel <-> Worker typed RPC and push-event contract.
export type RawAgentState = 'working' | 'blocked' | 'waiting' | 'done' | 'unknown'
export type ReviewBucket = 'review' | 'working' | 'done'
export type WorkspaceScopeSetting = 'all' | 'focused'

export interface LiveSession {
  id: string
  kind: 'chat' | 'terminal'
  agent: string
  rawState: RawAgentState
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  lastAssistantMessage: string
  updatedAt: number
  activeChildCount?: number
  botName?: string
  botHome?: boolean
  activityTitle?: string
  prompt?: string
  stateStartedAt?: number
  hostId?: string
  nativeSessionId?: string
  scope?: string
  dispatchId?: string
  delegated?: boolean
  verifiedDelegatedInput?: boolean
  verifiedIndependentInput?: boolean
  inputRevision?: string
  queued?: boolean
  availability?: import('./graph').Availability
  places?: string[]
}

export interface ReviewCard {
  id: string
  kind: 'chat' | 'terminal'
  agent: string
  rawState: RawAgentState
  bucket: ReviewBucket
  needsDecision: boolean
  activeChildCount: number
  waitingForChildren: boolean
  workspaceKey?: string
  sessionId?: string
  unavailable?: boolean
  children?: ChildTaskItem[]
  blockedChildCount?: number
  needsSummary?: boolean
  blockedChildren?: BlockedChild[]
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  replyPreview: string
  updatedAt: number
  reviewSinceAt: number | null
  completedAt: number | null
}

export interface ChildTaskItem {
  id: string
  title: string
  workspace: string
  workspaceKey?: string
  agent: string
  rawState: RawAgentState
  needsDecision: boolean
  updatedAt: number
  unavailable?: boolean
  children: ChildTaskItem[]
  blockedChildCount?: number
}

export interface BlockedChild {
  id: string
  title: string
  state: 'blocked' | 'waiting'
  navigable: boolean
}

export interface FocusState {
  source?: 'surface' | 'navigation' | 'workspace' | null
  focusRevision: number
  workspaceKey: string | null
  focusedWorktreeId: string | null
  focusedWorkspace: string | null
  focusedSessionId: string | null
  activeCardId: string | null
}

export type OpenCardResult = { requestId: string; focus: FocusState; snapshot?: BoardSnapshot } & (
  | { kind: 'focused'; ok: true; message?: undefined }
  | { kind: 'workspace-only' | 'closed' | 'unverified' | 'superseded'; ok: false; message: string }
)

export interface WorkspaceOption {
  key?: string
  name: string
  repo: string
  reviewCount: number
  workingCount: number
}

export interface BoardSettingsView {
  workspaceScope: WorkspaceScopeSetting
  showCompleted: boolean
  closeTabOnComplete: boolean
  showLastReply: boolean
  notifyOnReviewReady: boolean
  hiddenWorkspaces: string[]
}

export interface BoardSnapshot {
  revision?: number
  parts?: number
  focus?: FocusState
  warnings?: string[]
  unresolvedBlocked?: ChildTaskItem[]
  cards: ReviewCard[]
  workspaces: WorkspaceOption[]
  focusedWorkspace: string | null
  settings: BoardSettingsView
  counts: {
    review: number
    working: number
    done: number
  }
  refreshedAt: number
  error: string | null
}

export interface ActionResult {
  ok: boolean
  message?: string
  snapshot?: BoardSnapshot
}

export interface ReplyDetailResult {
  ok: boolean
  text: string
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'board.get': {
      input: { refresh?: boolean }
      output: BoardSnapshot
    }
    'board.readPart': {
      input: { revision: number; index: number }
      output: string | null
    }
    'board.setCloseTabOnComplete': {
      input: { checked: boolean }
      output: BoardSnapshot
    }
    'card.complete': {
      input: { id: string }
      output: ActionResult
    }
    'card.reopen': {
      input: { id: string }
      output: ActionResult
    }
    'card.open': {
      input: { id: string; requestId: string }
      output: OpenCardResult
    }
    'card.reply': {
      input: { id: string; text: string }
      output: ActionResult
    }
    'card.detail': {
      input: { id: string }
      output: ReplyDetailResult
    }
  }
  interface PluginPanelEvents {
    'board.changed': BoardSnapshot
  }
}
