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
  | 'driver_planning'
  | 'analyst_investigating'
  | 'driver_judging'
  | 'writing_japanese'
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
  // 新しく付いたコメントとレビューの GitHub 上の ID。通知を開いたときに、該当のコメントへ移動するために使う
  targetIds?: string[]
  // 新しく付いたコメントのうち、最初の 1 件の冒頭
  preview?: CommentPreview
}

export type CommentPreview = {
  text: string
  // コードへのコメントのときだけ、ファイル名と行番号（`order_summary.rb:L42`）が入る
  location: string | null
}

/** GitHub から取得した、新着コメント（レビューを含む）の冒頭と件数。 */
export type FetchedCommentPreview = CommentPreview & {
  authorLogin: string
  createdAt: string
  // レビューのときは、本文とコードへのコメントの合計
  commentCount: number
}

export type ReviewerStatusEntry = {
  login: string
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'
  submittedAt: string | null
  isTeam?: boolean
  isBot?: boolean
}

export type PrUnreadSummary = {
  // 1回も詳細画面を開いていない未閲覧 PR かどうか
  neverViewed: boolean
  // 未読通知件数（新着コメント・承認・変更要求・新規依頼など）
  unreadEventCount: number
  // 未閲覧または未読イベントがある場合に true
  isUnread: boolean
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
  // 自分自身の最新レビュー状態（APPROVED 済みフィルター判定に使用）
  myReviewState: ReviewerStatusEntry['state'] | null
  commentCount: number
  totalThreadCount: number
  // 他の人のコメントが 1 件以上ある未解決のスレッドの数。自分のコメントしかないスレッドは含まない
  unresolvedThreadCount: number
  latestActivityTokens?: { id: string; authorLogin: string }[]
  notionUrls: string[]
  // PR の作成者が全体コメントに書いたリリース申請（「リリース申請: <URL>」）。自分の PR でだけ検出する
  releaseRequest?: {
    url: string
    commentedAt: string
  } | null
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

// スタックド PR の親子関係を求めるための情報。PrSummaryCard と違い、自分が関係しない PR の分も取得する
export type PrBranchInfo = Pick<
  PrSummaryCard,
  'key' | 'repo' | 'number' | 'headRefName' | 'baseRefName'
>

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
  // このコメントを送信したレビューの ID。返信も 1 件ごとに別のレビューになる
  reviewId?: string | null
}

export type PrReviewThread = {
  id: string
  isResolved: boolean
  isOutdated: boolean
  path: string
  line: number | null
  originalLine: number | null
  diffSide?: 'LEFT' | 'RIGHT' | null
  startLine?: number | null
  viewerCanReply?: boolean
  viewerCanResolve?: boolean
  viewerCanUnresolve?: boolean
  comments: PrThreadComment[]
}

export type PrChangedFile = {
  filename: string
  previousFilename?: string
  status: string
  additions: number
  deletions: number
  changes: number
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
  docKind?: 'spec' | 'guideline' | 'other'
  status: 'fetched' | 'error'
  error?: string
  fetchedAt: number
}

export type AiDriverInvestigationPlan = {
  focusAreas: string[]
  ticketCheckpoints: string[]
  commentTargets: { commentId: string; questionToVerify: string }[]
}

export type AiPerspectiveKey =
  | 'placement'
  | 'security'
  | 'performance'
  | 'conventions'
  | 'spec'

export type AiPerspectiveStatus = 'pass' | 'warn' | 'fail' | 'unverified' | 'na'

export type AiPerspectiveBasis = 'diff' | 'diff_partial' | 'pr_body' | 'spec_doc' | 'none'

export type AiPerspectiveCheck = {
  status: AiPerspectiveStatus
  basis: AiPerspectiveBasis
  summary: string
  checked: string[]
  notChecked: string[]
  source: 'ai' | 'gate'
}

export type AiReviewPerspectives = Record<AiPerspectiveKey, AiPerspectiveCheck>

export type AiPlainSummary = {
  what: string
  why: string[]
  how: string[]
  impact: string[]
}

export type AiInlineNoteAnchor = {
  side: 'new' | 'old'
  line: number
  endLine: number
  status: 'exact' | 'ambiguous' | 'unresolved'
}

export type AiInlineNote = {
  id: string
  file: string
  codeQuote: string
  title: string
  explanation: string
  howIndex: number
  anchor: AiInlineNoteAnchor
}

export type AiFileExplanation = {
  path: string
  changeSummary: string
  technicalDetail: string
  riskLevel: 'low' | 'medium' | 'high'
  codeQuote?: string
}

export type AiFinding = {
  severity: 'critical' | 'warning' | 'info'
  file: string | null
  title: string
  detail: string
  problem?: string
  action?: string
  codeQuote?: string
  perspective?: AiPerspectiveKey | 'other'
  suggestedComment?: string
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
  formatVersion?: 2
  prKey: string
  analyzedHeadOid: string
  analyzedCommentIds: string[]
  analyzedAt: number
  // 'agy' は、Gemini がドライバーだった頃に保存した解析結果に残っている
  driverEngine: 'claude' | 'agy'
  analystEngine: 'claude' | 'codex'
  notionTickets: NotionTicketSummary[]
  driverPlan: AiDriverInvestigationPlan
  inlineNotes?: AiInlineNote[]
  summary: {
    plain?: AiPlainSummary
    overview: string
    intentAndBackground: string
    walkthrough: string[]
    fileExplanations: AiFileExplanation[]
  }
  overallVerdict: {
    verdict: AiOverallVerdictKind
    headline: string
    rationale: string
    keyPoints?: string[]
    reviewPerspectives?: AiReviewPerspectives
    ticketAlignment: string
    findings: AiFinding[]
    suggestedReviewEvent: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'
    suggestedReviewBody: string
  }
  commentEvaluations: AiCommentEvaluation[]
}

export type RepoCollaboratorEntry = {
  login: string
  name: string | null
  avatarUrl: string
}

export type PendingReviewCommentItem = {
  id: string
  prKey: string
  headOid?: string
  sourceKind: 'finding' | 'diff_line'
  findingKey?: string
  path: string | null
  line: number | null
  side: 'LEFT' | 'RIGHT'
  body: string
  codePreview?: string
  createdAt: number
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
  repo: string
  label: string
  reviewers: string[]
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
  uiFontScale?: 'standard' | 'large' | 'xlarge'
}

export type DashboardSnapshot = {
  viewerLogin: string | null
  monitoredRepos: string[]
  prs: PrSummaryCard[]
  // 自分が関係しない PR も含めた、スタックに含まれる Open PR。取得全体が失敗したときは、前回の同期で取得した内容が残る
  openPrBranches: PrBranchInfo[]
  presets: RepoReviewerPreset[]
  notifications: NotificationItem[]
  unreadTotal: number
  activeJobs: AiJobState[]
  rateLimitRemaining: number | null
  lastSyncedAt: number | null
  isSyncing: boolean
  syncError: string | null
  settings: PluginSettingsValues
}
