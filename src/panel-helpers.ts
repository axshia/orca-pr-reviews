import type { Tone } from 'orca'
import type {
  AiCommentValidityKind,
  AiOverallVerdictKind,
  CiRollupState,
  PrSummaryCard,
  RepoReviewerPreset,
  ReviewDecision,
  ReviewerStatusEntry
} from './types'

export function verdictBadgeInfo(verdict: AiOverallVerdictKind | string): {
  label: string
  tone: Tone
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
  tone: Tone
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
  tone: Tone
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

export function ciBadgeInfo(ci: CiRollupState): { label: string; tone: Tone } | null {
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

export function reviewerStatusBadge(entry: ReviewerStatusEntry): { label: string; tone: Tone } {
  switch (entry.state) {
    case 'APPROVED':
      return { label: `✓ ${entry.login}`, tone: 'success' }
    case 'CHANGES_REQUESTED':
      return { label: `! ${entry.login}`, tone: 'danger' }
    case 'COMMENTED':
      return { label: `💬 ${entry.login}`, tone: 'accent' }
    case 'DISMISSED':
      return { label: `- ${entry.login}`, tone: 'neutral' }
    default:
      return { label: `⏳ ${entry.login}`, tone: 'warning' }
  }
}

export function matchingPresetsForRepo(
  presets: RepoReviewerPreset[],
  repo: string
): RepoReviewerPreset[] {
  const lower = repo.toLowerCase()
  return presets.filter((p) => p.repo.toLowerCase() === lower || p.repo === '*')
}

export function filterInboxPrs(prs: PrSummaryCard[], query: string): PrSummaryCard[] {
  const q = query.trim().toLowerCase()
  return prs.filter((pr) => {
    const inInbox =
      !pr.roles.isAuthor &&
      (pr.roles.isReviewRequested || pr.roles.isAssigned || pr.roles.isReviewedByMe)
    if (!inInbox) return false
    return matchesSearchQuery(pr, q)
  })
}

export function filterMyPrs(prs: PrSummaryCard[], query: string): PrSummaryCard[] {
  const q = query.trim().toLowerCase()
  return prs.filter((pr) => pr.roles.isAuthor && matchesSearchQuery(pr, q))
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

export function composePrBodyWithNotionUrl(notionUrl: string, body: string): string {
  const cleanUrl = notionUrl.trim()
  const cleanBody = body.trim()
  if (!cleanUrl) return cleanBody
  if (cleanBody.includes(cleanUrl)) return cleanBody
  return `## 関連 Notion チケット\n- ${cleanUrl}\n\n${cleanBody}`.trim()
}
