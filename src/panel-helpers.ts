import type {
  AiCommentValidityKind,
  AiOverallVerdictKind,
  CiRollupState,
  PrSummaryCard,
  RepoReviewerPreset,
  ReviewDecision,
  ReviewerStatusEntry
} from './types'

export type ToneKind = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export function verdictBadgeInfo(verdict: AiOverallVerdictKind | string): {
  label: string
  tone: ToneKind
} {
  switch (verdict) {
    case 'approvable':
      return { label: 'AI: 承認可能', tone: 'success' }
    case 'needs_changes':
      return { label: 'AI: 修正すべき', tone: 'warning' }
    case 'not_approvable':
      return { label: 'AI: 承認不可', tone: 'danger' }
    case 'critical_defect':
      return { label: 'AI: 致命的な欠陥あり', tone: 'danger' }
    default:
      return { label: 'AI: 要確認', tone: 'warning' }
  }
}

export function commentValidityBadgeInfo(validity: AiCommentValidityKind | string): {
  label: string
  tone: ToneKind
} {
  switch (validity) {
    case 'valid_must_fix':
      return { label: '妥当・修正推奨', tone: 'danger' }
    case 'valid_discussion':
      return { label: '一理あり・議論推奨', tone: 'warning' }
    case 'optional_nit':
      return { label: '軽微・任意対応', tone: 'accent' }
    case 'invalid_or_misunderstanding':
      return { label: '誤解・対応不要の可能性', tone: 'neutral' }
    default:
      return { label: '確認推奨', tone: 'warning' }
  }
}

export function reviewDecisionBadgeInfo(decision: ReviewDecision): {
  label: string
  tone: ToneKind
} | null {
  switch (decision) {
    case 'APPROVED':
      return { label: 'Approved', tone: 'success' }
    case 'CHANGES_REQUESTED':
      return { label: 'Changes Requested', tone: 'danger' }
    case 'REVIEW_REQUIRED':
      return { label: 'レビュー待ち', tone: 'warning' }
    default:
      return null
  }
}

export function ciBadgeInfo(ci: CiRollupState): { label: string; tone: ToneKind } | null {
  switch (ci) {
    case 'SUCCESS':
      return { label: 'CI 成功', tone: 'success' }
    case 'FAILURE':
    case 'ERROR':
      return { label: 'CI 失敗', tone: 'danger' }
    case 'PENDING':
    case 'EXPECTED':
      return { label: 'CI 実行中', tone: 'warning' }
    default:
      return null
  }
}

export function reviewerStatusPresentation(entry: ReviewerStatusEntry): {
  symbol: string
  statusText: string
  tone: ToneKind
} {
  switch (entry.state) {
    case 'APPROVED':
      return { symbol: '✓', statusText: 'Approved', tone: 'success' }
    case 'CHANGES_REQUESTED':
      return { symbol: '!', statusText: 'Changes Requested', tone: 'danger' }
    case 'COMMENTED':
      return { symbol: '#', statusText: 'Commented', tone: 'accent' }
    case 'DISMISSED':
      return { symbol: '−', statusText: 'Dismissed', tone: 'neutral' }
    default:
      return { symbol: '•', statusText: 'レビュー待ち', tone: 'warning' }
  }
}

export function matchingPresetsForRepo(
  presets: RepoReviewerPreset[],
  repo: string
): RepoReviewerPreset[] {
  const lower = repo.toLowerCase()
  return presets.filter((p) => p.repo.toLowerCase() === lower || p.repo === '*')
}

export type InboxFilterOptions = {
  query: string
  includeApprovedByMe: boolean
  includeDrafts: boolean
}

export function isInboxCandidatePr(pr: PrSummaryCard): boolean {
  return (
    !pr.roles.isAuthor &&
    (pr.roles.isReviewRequested || pr.roles.isAssigned || pr.roles.isReviewedByMe)
  )
}

/**
 * レビュー依頼一覧のフィルタリング。
 * デフォルトでは「下書き (Draft)」および「自分が既に承認済み (myReviewState === 'APPROVED')」の PR を除外する。
 */
export function filterInboxPrs(prs: PrSummaryCard[], options: InboxFilterOptions): PrSummaryCard[] {
  const q = options.query.trim().toLowerCase()
  return prs.filter((pr) => {
    if (!isInboxCandidatePr(pr)) return false
    if (!options.includeDrafts && pr.isDraft) return false
    if (!options.includeApprovedByMe && pr.myReviewState === 'APPROVED') return false
    return matchesSearchQuery(pr, q)
  })
}

export function countHiddenInboxPrs(prs: PrSummaryCard[]): {
  approvedByMeCount: number
  draftCount: number
} {
  let approvedByMeCount = 0
  let draftCount = 0
  for (const pr of prs) {
    if (!isInboxCandidatePr(pr)) continue
    if (pr.isDraft) {
      draftCount++
    } else if (pr.myReviewState === 'APPROVED') {
      approvedByMeCount++
    }
  }
  return { approvedByMeCount, draftCount }
}

export function filterMyPrs(prs: PrSummaryCard[], query: string): PrSummaryCard[] {
  const q = query.trim().toLowerCase()
  return prs.filter((pr) => pr.roles.isAuthor && matchesSearchQuery(pr, q))
}

export type TabBadgeStats = {
  // レビュー依頼タブ: 下書きを除いた「自分が未承認のレビュー対象 PR 数」と、その中に未読があるか
  inboxUnapprovedCount: number
  inboxHasUnread: boolean
  // 自分の PR タブ: 新着通知または未閲覧がある PR の未読・新着合計数、および自分の Open PR 総数
  myUnreadOrNewCount: number
  myTotalCount: number
}

/**
 * タブ見出しの丸バッジ用の数値と赤バッジ判定を算出する。
 */
export function computeTabBadgeStats(prs: PrSummaryCard[]): TabBadgeStats {
  let inboxUnapprovedCount = 0
  let inboxHasUnread = false
  let myUnreadOrNewCount = 0
  let myTotalCount = 0

  for (const pr of prs) {
    if (isInboxCandidatePr(pr) && !pr.isDraft && pr.myReviewState !== 'APPROVED') {
      inboxUnapprovedCount++
      if (pr.unread.isUnread) {
        inboxHasUnread = true
      }
    }

    if (pr.roles.isAuthor) {
      myTotalCount++
      if (pr.unread.unreadEventCount > 0) {
        myUnreadOrNewCount += pr.unread.unreadEventCount
      } else if (pr.unread.neverViewed) {
        myUnreadOrNewCount += 1
      }
    }
  }

  return {
    inboxUnapprovedCount,
    inboxHasUnread,
    myUnreadOrNewCount,
    myTotalCount
  }
}

function matchesSearchQuery(pr: PrSummaryCard, q: string): boolean {
  if (!q) return true
  return (
    pr.title.toLowerCase().includes(q) ||
    pr.repo.toLowerCase().includes(q) ||
    String(pr.number).includes(q) ||
    pr.authorLogin.toLowerCase().includes(q) ||
    pr.headRefName.toLowerCase().includes(q)
  )
}

const AVATAR_PALETTE = [
  '#3b82f6',
  '#8b5cf6',
  '#ec4899',
  '#10b981',
  '#f59e0b',
  '#06b6d4',
  '#6366f1',
  '#14b8a6'
]

/**
 * GitHub アバター未取得時または Team レビュアー用の丸型イニシャル SVG data URI を生成する。
 */
export function buildFallbackAvatarDataUri(login: string): string {
  const clean = (login || '?').replace(/^@/, '')
  const baseName = clean.includes('/') ? clean.split('/').pop() || clean : clean
  const rawChar = (baseName[0] || '?').toUpperCase()
  const initial = rawChar.replace(/[&<>"']/g, '?')
  let hash = 0
  for (let i = 0; i < clean.length; i++) {
    hash = (hash * 31 + clean.charCodeAt(i)) | 0
  }
  const bg = AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length]
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="${bg}"/><text x="16" y="21" text-anchor="middle" fill="#ffffff" font-family="-apple-system,BlinkMacSystemFont,sans-serif" font-size="15" font-weight="600">${initial}</text></svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

export type CardSelfReviewerDisplay = {
  login: string
  // 未レビュー（PENDING / DISMISSED / null）の場合は true -> 赤枠で強調
  isUnreviewedRedRing: boolean
  state: ReviewerStatusEntry['state'] | null
  tooltip: string
}

export type CardReviewerRowModel = {
  selfEntry: CardSelfReviewerDisplay | null
  visibleReviewers: ReviewerStatusEntry[]
  overflowCount: number
  overflowLogins: string[]
}

const KNOWN_BOT_LOGINS = new Set([
  'github-actions',
  'dependabot',
  'renovate',
  'copilot-pull-request-reviewer',
  'codecov',
  'sonarcloud'
])

function isAutomatedBotReviewer(entry: ReviewerStatusEntry): boolean {
  if (entry.isBot) return true
  const lower = entry.login.toLowerCase()
  return lower.endsWith('[bot]') || KNOWN_BOT_LOGINS.has(lower)
}

/**
 * PR 一覧カード 1 行用のレビュアー表示モデルを構築する。
 * - レビュー依頼（他者 PR）: 先頭に自分を固定配置（未レビュー時は赤枠）し、後ろには「承認した人」のみを並べ、超過分は +N 人にまとめる。
 * - 自分の PR: Bot を除き、変更要求・承認済み・待ちの順で 1 行上限数まで並べ、超過分は +N 人にまとめる。
 */
export function buildCardReviewerRowModel(params: {
  pr: PrSummaryCard
  viewerLogin: string | null
  maxVisibleOthers: number
}): CardReviewerRowModel {
  const { pr, viewerLogin } = params
  const cap = Math.max(1, params.maxVisibleOthers)
  const viewerLower = (viewerLogin || '').toLowerCase()

  if (!pr.roles.isAuthor) {
    const myEntry = viewerLower
      ? pr.reviewerStatuses.find((r) => r.login.toLowerCase() === viewerLower)
      : undefined
    const myState = myEntry?.state ?? pr.myReviewState ?? null
    const isUnreviewedRedRing =
      myState === null || myState === 'PENDING' || myState === 'DISMISSED'

    const selfTooltip =
      myState === 'APPROVED'
        ? `${viewerLogin}: 承認済み (Approved)`
        : myState === 'CHANGES_REQUESTED'
          ? `${viewerLogin}: 変更要求済み`
          : myState === 'COMMENTED'
            ? `${viewerLogin}: コメント済み（未承認）`
            : `${viewerLogin}: 未レビュー`

    const selfEntry: CardSelfReviewerDisplay | null = viewerLogin
      ? {
          login: viewerLogin,
          isUnreviewedRedRing,
          state: myState,
          tooltip: selfTooltip
        }
      : null

    const approvedOthers = pr.reviewerStatuses.filter(
      (r) =>
        r.state === 'APPROVED' &&
        !isAutomatedBotReviewer(r) &&
        (!viewerLower || r.login.toLowerCase() !== viewerLower)
    )

    const visibleReviewers = approvedOthers.slice(0, cap)
    const overflow = approvedOthers.slice(cap)

    return {
      selfEntry,
      visibleReviewers,
      overflowCount: overflow.length,
      overflowLogins: overflow.map((r) => r.login)
    }
  }

  // 自分の PR: Bot を除外し、重要な状態順に並べて 1 行に収める
  const priorityOrder: Record<ReviewerStatusEntry['state'], number> = {
    CHANGES_REQUESTED: 0,
    APPROVED: 1,
    COMMENTED: 2,
    PENDING: 3,
    DISMISSED: 4
  }

  const others = pr.reviewerStatuses
    .filter(
      (r) =>
        !isAutomatedBotReviewer(r) &&
        (!viewerLower || r.login.toLowerCase() !== viewerLower)
    )
    .slice()
    .sort((a, b) => priorityOrder[a.state] - priorityOrder[b.state])

  const visibleReviewers = others.slice(0, cap)
  const overflow = others.slice(cap)

  return {
    selfEntry: null,
    visibleReviewers,
    overflowCount: overflow.length,
    overflowLogins: overflow.map((r) => r.login)
  }
}
