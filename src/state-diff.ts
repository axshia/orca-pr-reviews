import { isInboxCandidatePr } from './panel-helpers'
import type {
  AiJobState,
  AiPrAnalysisResult,
  NotificationItem,
  PrSummaryCard,
  PrUnreadSummary
} from './types'

const MAX_AUTO_AI_FAILURES_PER_SIGNATURE = 2
const MAX_TRACKED_CLOSED_PRS = 80

export type SeenPrTracking = {
  headRefOid: string
  commentCount: number
  totalThreadCount: number
  seenActivityTokenIds?: string[]
  reviewerStates: Record<string, string>
  wasReviewRequestedToMe: boolean
  autoAssignedAttempted: boolean
  lastAiSignature: string | null
  failedAiAttempts?: Record<string, number>
  lastSeenAt?: number
}

export type PersistedTrackerState = {
  initialized: boolean
  seenByPr: Record<string, SeenPrTracking>
}

export type DiffEvaluationOutput = {
  nextTracker: PersistedTrackerState
  newNotifications: NotificationItem[]
  prsToAutoAssign: PrSummaryCard[]
  prsNeedingAiCheck: PrSummaryCard[]
}

export function buildAiSignature(
  pr: Pick<
    PrSummaryCard,
    'headRefOid' | 'commentCount' | 'totalThreadCount' | 'latestActivityTokens'
  >
): string {
  const tokenTail = (pr.latestActivityTokens ?? [])
    .slice(-5)
    .map((t) => t.id)
    .join(',')
  return `${pr.headRefOid}:${pr.commentCount}:${pr.totalThreadCount}:${tokenTail}`
}

export function evaluatePrStateTransitions(params: {
  previous: PersistedTrackerState
  prs: PrSummaryCard[]
  viewerLogin: string
  autoAssignSelf: boolean
  autoAiCheck: boolean
  allowAutoActions?: boolean
  existingAnalyses: Record<string, AiPrAnalysisResult>
  now?: number
}): DiffEvaluationOutput {
  const now = params.now ?? Date.now()
  const allowAuto = params.allowAutoActions ?? true
  const isBaseline = !params.previous.initialized
  const nextSeen: Record<string, SeenPrTracking> = {}
  const newNotifications: NotificationItem[] = []
  const prsToAutoAssign: PrSummaryCard[] = []
  const prsNeedingAiCheck: PrSummaryCard[] = []

  const viewerLower = params.viewerLogin.toLowerCase()
  const activeKeys = new Set<string>()

  for (const pr of params.prs) {
    activeKeys.add(pr.key)
    const prev = params.previous.seenByPr[pr.key]
    const reviewerStates: Record<string, string> = {}
    for (const rs of pr.reviewerStatuses) {
      reviewerStates[rs.login.toLowerCase()] = rs.state
    }

    const autoAssignedAttempted = prev?.autoAssignedAttempted ?? false
    const isSelfAssigned =
      Boolean(viewerLower) && pr.assignees.some((a) => a.toLowerCase() === viewerLower)

    if (
      allowAuto &&
      params.autoAssignSelf &&
      viewerLower &&
      pr.roles.isAuthor &&
      !isSelfAssigned &&
      !autoAssignedAttempted
    ) {
      prsToAutoAssign.push(pr)
    }

    const currentAiSig = buildAiSignature(pr)
    const existingAnalysis = params.existingAnalyses[pr.key]
    const alreadyAnalyzedCurrentHead = existingAnalysis?.analyzedHeadOid === pr.headRefOid

    const currentTokens = pr.latestActivityTokens ?? []
    const prevTokenSet = new Set(prev?.seenActivityTokenIds ?? [])
    const newExternalTokens = currentTokens.filter(
      (t) =>
        !prevTokenSet.has(t.id) && (!viewerLower || t.authorLogin.toLowerCase() !== viewerLower)
    )

    let hasNewExternalComment = false

    if (!isBaseline) {
      if (!prev) {
        if (pr.roles.isReviewRequested && !pr.roles.isAuthor && !pr.isDraft) {
          newNotifications.push({
            id: `notif:${pr.key}:review_req:${now}`,
            prKey: pr.key,
            repo: pr.repo,
            prNumber: pr.number,
            prTitle: pr.title,
            kind: 'review_requested',
            actor: pr.authorLogin,
            summary: `@${pr.authorLogin} からレビュー依頼が届いた`,
            createdAt: now,
            read: false
          })
        }
      } else {
        for (const rs of pr.reviewerStatuses) {
          const actorLower = rs.login.toLowerCase()
          if (actorLower === viewerLower) continue
          const prevState = prev.reviewerStates[actorLower]
          if (rs.state === 'APPROVED' && prevState !== 'APPROVED') {
            newNotifications.push({
              id: `notif:${pr.key}:approved:${actorLower}:${now}`,
              prKey: pr.key,
              repo: pr.repo,
              prNumber: pr.number,
              prTitle: pr.title,
              kind: 'approved',
              actor: rs.login,
              summary: `@${rs.login} が PR を承認 (Approved)`,
              createdAt: now,
              read: false
            })
          } else if (rs.state === 'CHANGES_REQUESTED' && prevState !== 'CHANGES_REQUESTED') {
            newNotifications.push({
              id: `notif:${pr.key}:changes:${actorLower}:${now}`,
              prKey: pr.key,
              repo: pr.repo,
              prNumber: pr.number,
              prTitle: pr.title,
              kind: 'changes_requested',
              actor: rs.login,
              summary: `@${rs.login} が変更を要求 (Changes Requested)`,
              createdAt: now,
              read: false
            })
          }
        }

        const prevComments = prev.commentCount + prev.totalThreadCount
        const currComments = pr.commentCount + pr.totalThreadCount
        const countDelta = currComments - prevComments

        if (currentTokens.length > 0) {
          if (newExternalTokens.length > 0) {
            hasNewExternalComment = true
            const lastActor =
              newExternalTokens[newExternalTokens.length - 1].authorLogin || 'reviewer'
            newNotifications.push({
              id: `notif:${pr.key}:comment:${newExternalTokens[0].id}:${now}`,
              prKey: pr.key,
              repo: pr.repo,
              prNumber: pr.number,
              prTitle: pr.title,
              kind: 'commented',
              actor: lastActor,
              summary: `@${lastActor} らから新しいコメントが ${newExternalTokens.length} 件追加された`,
              createdAt: now,
              read: false
            })
          }
        } else if (countDelta > 0) {
          hasNewExternalComment = true
          newNotifications.push({
            id: `notif:${pr.key}:comment:${currComments}:${now}`,
            prKey: pr.key,
            repo: pr.repo,
            prNumber: pr.number,
            prTitle: pr.title,
            kind: 'commented',
            actor: 'reviewer',
            summary: `新しいコメントが ${countDelta} 件追加された`,
            createdAt: now,
            read: false
          })
        }

        if (
          !prev.wasReviewRequestedToMe &&
          pr.roles.isReviewRequested &&
          !pr.roles.isAuthor &&
          !pr.isDraft
        ) {
          newNotifications.push({
            id: `notif:${pr.key}:rereq:${now}`,
            prKey: pr.key,
            repo: pr.repo,
            prNumber: pr.number,
            prTitle: pr.title,
            kind: 'review_requested',
            actor: pr.authorLogin,
            summary: `@${pr.authorLogin} から再レビューが依頼された`,
            createdAt: now,
            read: false
          })
        }
      }
    }

    const isRelevantRole =
      pr.roles.isAuthor ||
      ((pr.roles.isReviewRequested || pr.roles.isAssigned) && pr.myReviewState !== 'APPROVED')
    const failedCount = prev?.failedAiAttempts?.[currentAiSig] ?? 0

    if (
      !isBaseline &&
      allowAuto &&
      params.autoAiCheck &&
      !pr.isDraft &&
      isRelevantRole &&
      failedCount < MAX_AUTO_AI_FAILURES_PER_SIGNATURE
    ) {
      const signatureChanged = prev?.lastAiSignature !== currentAiSig
      const needsInitialOrNewHead =
        !alreadyAnalyzedCurrentHead && (!prev || prev.headRefOid !== pr.headRefOid)
      const hasNewCommentOnMyPr = pr.roles.isAuthor && hasNewExternalComment && signatureChanged

      if (needsInitialOrNewHead || hasNewCommentOnMyPr) {
        prsNeedingAiCheck.push(pr)
      }
    }

    const mergedTokenIds = Array.from(
      new Set([...(prev?.seenActivityTokenIds ?? []), ...currentTokens.map((t) => t.id)])
    ).slice(-80)

    nextSeen[pr.key] = {
      headRefOid: pr.headRefOid,
      commentCount: pr.commentCount,
      totalThreadCount: pr.totalThreadCount,
      seenActivityTokenIds: mergedTokenIds,
      reviewerStates,
      wasReviewRequestedToMe: pr.roles.isReviewRequested,
      autoAssignedAttempted,
      lastAiSignature: prev?.lastAiSignature ?? (alreadyAnalyzedCurrentHead ? currentAiSig : null),
      ...(prev?.failedAiAttempts ? { failedAiAttempts: prev.failedAiAttempts } : {}),
      lastSeenAt: now
    }
  }

  const closedEntries = Object.entries(params.previous.seenByPr)
    .filter(([key]) => !activeKeys.has(key))
    .sort((a, b) => (b[1].lastSeenAt ?? 0) - (a[1].lastSeenAt ?? 0))
    .slice(0, MAX_TRACKED_CLOSED_PRS)

  for (const [key, val] of closedEntries) {
    nextSeen[key] = val
  }

  return {
    nextTracker: {
      initialized: true,
      seenByPr: nextSeen
    },
    newNotifications,
    prsToAutoAssign,
    prsNeedingAiCheck
  }
}

export function decoratePrCardsWithState(
  prs: PrSummaryCard[],
  notifications: NotificationItem[],
  analyses: Record<string, AiPrAnalysisResult>,
  activeJobs: Record<string, AiJobState>,
  viewedPrKeys: Record<string, number> = {}
): PrSummaryCard[] {
  return prs.map((pr) => {
    const unreadNotifs = notifications.filter((n) => n.prKey === pr.key && !n.read)
    const neverViewed = !Object.hasOwn(viewedPrKeys, pr.key)
    const unreadEventCount = unreadNotifs.length
    const unread: PrUnreadSummary = {
      neverViewed,
      unreadEventCount,
      isUnread: neverViewed || unreadEventCount > 0,
      hasNewApproval: unreadNotifs.some((n) => n.kind === 'approved'),
      hasNewChangesRequested: unreadNotifs.some((n) => n.kind === 'changes_requested'),
      hasNewComment: unreadNotifs.some((n) => n.kind === 'commented'),
      hasNewReviewRequest: unreadNotifs.some((n) => n.kind === 'review_requested'),
      hasAiAlert: unreadNotifs.some((n) => n.kind === 'ai_verdict')
    }

    const job = activeJobs[pr.key]
    const analysis = analyses[pr.key]

    let aiStatus: PrSummaryCard['aiStatus'] = 'idle'
    if (job) {
      if (job.stage === 'queued') aiStatus = 'queued'
      else if (job.stage === 'failed') aiStatus = 'failed'
      else if (job.stage === 'completed') aiStatus = 'completed'
      else aiStatus = 'running'
    } else if (analysis) {
      aiStatus = 'completed'
    }

    return {
      ...pr,
      unread,
      aiStatus,
      aiVerdict: analysis?.overallVerdict.verdict ?? null,
      aiVerdictHeadline: analysis?.overallVerdict.headline ?? null,
      aiAnalyzedHeadOid: analysis?.analyzedHeadOid ?? null
    }
  })
}

export type StatusBarState = {
  text: string
  icon: 'branch' | 'bell' | 'bot' | 'warning' | 'check'
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
}

export function computeStatusBarState(params: {
  prs: PrSummaryCard[]
  notifications: NotificationItem[]
  activeJobsCount: number
}): StatusBarState {
  const unread = params.notifications.filter((n) => !n.read)
  const reviewWaiting = params.prs.filter(
    (p) => isInboxCandidatePr(p) && !p.isDraft && p.myReviewState !== 'APPROVED'
  ).length
  const myPrs = params.prs.filter((p) => p.roles.isAuthor).length
  const hasCriticalAi = params.prs.some((p) => p.aiVerdict === 'critical_defect')

  if (params.activeJobsCount > 0) {
    return {
      text: `AI解析中(${params.activeJobsCount}) · レビュー ${reviewWaiting}`,
      icon: 'bot',
      tone: 'accent',
      tooltip: `AI 自動チェック実行中 ${params.activeJobsCount} 件 / 未承認レビュー依頼 ${reviewWaiting} 件 / 自分の PR ${myPrs} 件`
    }
  }

  if (hasCriticalAi) {
    return {
      text:
        unread.length > 0
          ? `要確認 ${unread.length} · レビュー ${reviewWaiting}`
          : `AI警告 · レビュー ${reviewWaiting}`,
      icon: 'warning',
      tone: 'danger',
      tooltip: `致命的な欠陥の可能性あり / 未読通知 ${unread.length} 件`
    }
  }

  if (unread.length > 0) {
    const hasChangesReq = unread.some((n) => n.kind === 'changes_requested')
    const onlyApprovals = unread.every((n) => n.kind === 'approved')
    return {
      text: `新着 ${unread.length} · レビュー ${reviewWaiting}`,
      icon: 'bell',
      tone: hasChangesReq ? 'warning' : onlyApprovals ? 'success' : 'accent',
      tooltip: `未読通知 ${unread.length} 件（未承認レビュー依頼 ${reviewWaiting} 件 / 自分の PR ${myPrs} 件）`
    }
  }

  if (reviewWaiting > 0) {
    return {
      text: `レビュー ${reviewWaiting} · 自PR ${myPrs}`,
      icon: 'branch',
      tone: 'warning',
      tooltip: `未承認のレビュー対象 PR: ${reviewWaiting} 件 / 自分の Open PR: ${myPrs} 件`
    }
  }

  return {
    text: myPrs > 0 ? `自PR ${myPrs}` : 'PR 0',
    icon: params.prs.length > 0 ? 'check' : 'branch',
    tone: 'neutral',
    tooltip: `未承認のレビュー依頼なし / 自分の Open PR: ${myPrs} 件`
  }
}
