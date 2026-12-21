export type ReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null

export type CiRollupState = 'SUCCESS' | 'FAILURE' | 'ERROR' | 'PENDING' | 'EXPECTED' | null

export type AiOverallVerdictKind =
  | 'approvable'
  | 'needs_changes'
  | 'not_approvable'
  | 'critical_defect'

export type AiCommentValidityKind =
  | 'valid_must_fix'
  | 'valid_discussion'
  | 'optional_nit'
  | 'invalid_or_misunderstanding'

export type AiJobStage =
  | 'queued'
  | 'fetching_notion'
  | 'gemini_planning'
  | 'analyst_investigating'
  | 'gemini_judging'
  | 'completed'
  | 'failed'

export type NotificationKind =
  | 'approved'
  | 'changes_requested'
  | 'commented'
  | 'review_requested'
  | 'auto_assigned'
  | 'ai_verdict'

export type NotificationItem = {
  id: string
  prKey: string
  repo: string
  prNumber: number
  prTitle: string
  kind: NotificationKind
  actor: string
  summary: string
  createdAt: number
  read: boolean
}

export type ReviewerStatusEntry = {
  login: string
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'
  submittedAt: string | null
  isTeam?: boolean
}

export type PrUnreadSummary = {
  unreadCount: number
  hasNewApproval: boolean
  hasNewChangesRequested: boolean
  hasNewComment: boolean
  hasNewReviewRequest: boolean
  hasAiAlert: boolean
}

export type PrSummaryCard = {
  key: string
  graphqlId: string
  repo: string
  number: number
  title: string
  url: string
  state: string
  isDraft: boolean
  createdAt: string
  updatedAt: string
  headRefName: string
  baseRefName: string
  headRefOid: string
  additions: number
  deletions: number
  changedFiles: number
  mergeable: string | null
  reviewDecision: ReviewDecision
  ciState: CiRollupState
  authorLogin: string
  assignees: string[]
  requestedReviewers: string[]
  reviewerStatuses: ReviewerStatusEntry[]
  commentCount: number
  totalThreadCount: number
  unresolvedThreadCount: number
  // 最新コメント・スレッド返信の検知用（自分が投稿したコメントを除外するため author も保持）
  latestActivityTokens?: { id: string; authorLogin: string }[]
  notionUrls: string[]
  roles: {
    isAuthor: boolean
    isAssigned: boolean
    isReviewRequested: boolean
    isReviewedByMe: boolean
  }
  unread: PrUnreadSummary
  aiStatus: 'idle' | 'queued' | 'running' | 'completed' | 'failed'
  aiVerdict: AiOverallVerdictKind | null
  aiVerdictHeadline: string | null
  aiAnalyzedHeadOid: string | null
}

export type PrIssueComment = {
  id: string
  databaseId: number | null
  authorLogin: string
  body: string
  createdAt: string
  url: string
}

export type PrReviewRecord = {
  id: string
  databaseId: number | null
  authorLogin: string
  state: string
  body: string
  submittedAt: string | null
  url: string
}

export type PrThreadComment = {
  id: string
  databaseId: number | null
  authorLogin: string
  body: string
  path: string
  line: number | null
  originalLine: number | null
  diffHunk: string
  createdAt: string
  url: string
  replyToDatabaseId: number | null
}

export type PrReviewThread = {
  id: string
  isResolved: boolean
  isOutdated: boolean
  path: string
  line: number | null
  originalLine: number | null
  comments: PrThreadComment[]
}

export type PrChangedFile = {
  filename: string
  previousFilename?: string
  status: string
  additions: number
  deletions: number
  changes: number
  // 巨大 PR で IPC 上限 1 MiB を超えないよう、上限超過分は patchDeferred: true にしてオンデマンド取得する
  patchChunks: string[]
  patchDeferred?: boolean
  patchMissingReason?: 'binary_or_large' | 'empty'
}

export type PrDetailData = {
  summary: PrSummaryCard
  body: string
  reviews: PrReviewRecord[]
  issueComments: PrIssueComment[]
  reviewThreads: PrReviewThread[]
  files: PrChangedFile[]
  fetchedAt: number
}

export type NotionTicketSummary = {
  url: string
  title: string
  summary: string
  acceptanceCriteria: string[]
  constraints: string[]
  status: 'fetched' | 'error'
  error?: string
  fetchedAt: number
}

export type AiDriverInvestigationPlan = {
  focusAreas: string[]
  ticketCheckpoints: string[]
  commentTargets: { commentId: string; questionToVerify: string }[]
}

export type AiFileExplanation = {
  path: string
  changeSummary: string
  technicalDetail: string
  riskLevel: 'low' | 'medium' | 'high'
}

export type AiFinding = {
  severity: 'critical' | 'warning' | 'info'
  file: string | null
  title: string
  detail: string
}

export type AiCommentEvaluation = {
  commentId: string
  threadId: string | null
  authorLogin: string
  path: string | null
  line: number | null
  commentExcerpt: string
  validity: AiCommentValidityKind
  rationale: string
  suggestedAction: string
  draftReply: string
}

export type AiPrAnalysisResult = {
  prKey: string
  analyzedHeadOid: string
  analyzedCommentIds: string[]
  analyzedAt: number
  driverEngine: 'agy'
  analystEngine: 'claude' | 'codex'
  notionTickets: NotionTicketSummary[]
  driverPlan: AiDriverInvestigationPlan
  summary: {
    overview: string
    intentAndBackground: string
    walkthrough: string[]
    fileExplanations: AiFileExplanation[]
  }
  overallVerdict: {
    verdict: AiOverallVerdictKind
    headline: string
    rationale: string
    ticketAlignment: string
    findings: AiFinding[]
    suggestedReviewEvent: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'
    suggestedReviewBody: string
  }
  commentEvaluations: AiCommentEvaluation[]
}

export type AiJobState = {
  jobId: string
  prKey: string
  stage: AiJobStage
  stageLabel: string
  startedAt: number
  updatedAt: number
  error?: string
}

export type RepoReviewerPreset = {
  id: string
  // "owner/repo" または全リポジトリ共通プリセット "*"
  repo: string
  label: string
  reviewers: string[]
}

export type WorktreeBranchCandidate = {
  workspaceId: string
  name: string
  path: string
  branch: string
  repo: string | null
}

export type PluginSettingsValues = {
  repositories: string
  autoDiscoverOrcaProjects: boolean
  pollIntervalSeconds: number
  autoAssignSelf: boolean
  desktopNotifications: boolean
  autoAiCheck: boolean
  analystCli: 'claude' | 'codex'
  notionToolPrefix: string
  aiTimeoutSeconds: number
}

export type DashboardSnapshot = {
  viewerLogin: string | null
  monitoredRepos: string[]
  prs: PrSummaryCard[]
  presets: RepoReviewerPreset[]
  notifications: NotificationItem[]
  unreadTotal: number
  activeJobs: AiJobState[]
  worktrees: WorktreeBranchCandidate[]
  focusedWorkspaceId: string | null
  lastSyncedAt: number | null
  isSyncing: boolean
  syncError: string | null
  settings: PluginSettingsValues
}
