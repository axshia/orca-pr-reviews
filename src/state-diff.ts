import { isInboxCandidatePr } from './panel-helpers'
import type {
  AiJobState,
  AiPrAnalysisResult,
  FetchedCommentPreview,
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
  failedAiAttempts?: Record<string, number>
  lastSeenAt?: number
}

export type PersistedTrackerState = {
  initialized: boolean
  seenByPr: Record<string, SeenPrTracking>
  // 前回の同期で、一覧の取得を始める前の時刻（epoch ms）。この項目がなかった頃に保存した状態には入っていない。
  // 取得中に作成された PR は一覧に含まれないため、取得したあとの時刻だと、次の同期で「前回の同期より前からある PR」とみなしてしまう
  syncedAt?: number
}

export type DiffEvaluationOutput = {
  nextTracker: PersistedTrackerState
  newNotifications: NotificationItem[]
  prsToAutoAssign: PrSummaryCard[]
  prsNeedingAiCheck: PrSummaryCard[]
  // 自分の PR に新しく付いた、自分以外の人のコメントとレビューの ID
  newCommentsOnMyPrs: {
    prKey: string
    commentIds: string[]
    // 前回の同期の時刻（epoch ms）。前回の同期のあとに作成された PR では、PR の作成日時
    since: number
  }[]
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

/** 「@bob からコメントが 1 件追加された」の形の要約を返す。 */
function buildCommentedSummary(logins: string[], count: number): string {
  const names = [...new Set(logins.map((login) => login || 'reviewer'))]
  const from =
    names.length <= 2
      ? `${names.map((name) => `@${name}`).join('、')} から`
      : `@${names[0]} ほか ${names.length - 1} 人から`
  return `${from}コメントが ${count} 件追加された`
}

/**
 * 新着コメントの通知に、コメントの冒頭と実際の件数を設定する。
 *
 * 一覧で取得できる新着は、レビュー単位の ID になっている。
 * コードへのコメントを 5 件まとめて送信したレビューも 1 件に数えるため、件数は GitHub から取得した値で書き直す。
 * 取得できなかった通知は変更しない。
 */
export function attachCommentPreviews(
  notifications: NotificationItem[],
  fetchedById: ReadonlyMap<string, FetchedCommentPreview>
): NotificationItem[] {
  return notifications.map((notif) => {
    const fetched = (notif.targetIds ?? []).flatMap((id) => fetchedById.get(id) ?? [])
    if (fetched.length === 0) return notif
    const oldestFirst = [...fetched].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const missingCount = (notif.targetIds ?? []).length - fetched.length
    const first = oldestFirst.find((c) => c.text)
    return {
      ...notif,
      summary: buildCommentedSummary(
        oldestFirst.map((c) => c.authorLogin),
        fetched.reduce((sum, c) => sum + c.commentCount, missingCount)
      ),
      ...(first ? { preview: { text: first.text, location: first.location } } : {})
    }
  })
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
  // 一覧の取得を始める前の時刻（epoch ms）。省略すると now と同じ
  fetchStartedAt?: number
}): DiffEvaluationOutput {
  const now = params.now ?? Date.now()
  const allowAuto = params.allowAutoActions ?? true
  const isBaseline = !params.previous.initialized
  const nextSeen: Record<string, SeenPrTracking> = {}
  const newNotifications: NotificationItem[] = []
  const prsToAutoAssign: PrSummaryCard[] = []
  const prsNeedingAiCheck: PrSummaryCard[] = []
  const newCommentsOnMyPrs: DiffEvaluationOutput['newCommentsOnMyPrs'] = []

  const viewerLower = params.viewerLogin.toLowerCase()
  const activeKeys = new Set<string>()
  const previousSyncAt = params.previous.syncedAt ?? now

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
    // トークンは、種別の接頭辞（`ic:` など）と GitHub 上の ID をつないだ文字列
    const newExternalIds = newExternalTokens.map((t) => t.id.replace(/^[a-z]+:/, ''))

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
            const authorLogins = newExternalTokens.map((t) => t.authorLogin)
            newNotifications.push({
              id: `notif:${pr.key}:comment:${newExternalTokens[0].id}:${now}`,
              prKey: pr.key,
              repo: pr.repo,
              prNumber: pr.number,
              prTitle: pr.title,
              kind: 'commented',
              actor: authorLogins[authorLogins.length - 1] || 'reviewer',
              summary: buildCommentedSummary(authorLogins, newExternalTokens.length),
              createdAt: now,
              read: false,
              targetIds: newExternalIds
            })
          }
        } else if (countDelta > 0) {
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
      if (!alreadyAnalyzedCurrentHead && (!prev || prev.headRefOid !== pr.headRefOid)) {
        prsNeedingAiCheck.push(pr)
      }
    }

    // 初回の同期と、監視を始めたばかりの PR では、以前からのコメントもすべて新着に見えるので、対象から外す。
    // 前回の同期のあとに作成された PR も初めて見つかるが、コメントはすべて新着なので、対象に含める
    const createdAt = Date.parse(pr.createdAt)
    if (
      (prev || createdAt > previousSyncAt) &&
      allowAuto &&
      params.autoAiCheck &&
      pr.roles.isAuthor &&
      newExternalIds.length > 0
    ) {
      newCommentsOnMyPrs.push({
        prKey: pr.key,
        commentIds: newExternalIds,
        since: prev ? (prev.lastSeenAt ?? now) : createdAt
      })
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
      seenByPr: nextSeen,
      syncedAt: params.fetchStartedAt ?? now
    },
    newNotifications,
    prsToAutoAssign,
    prsNeedingAiCheck,
    newCommentsOnMyPrs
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
  icon: 'bell' | 'bot' | 'warning' | 'check'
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
      icon: 'bell',
      tone: 'warning',
      tooltip: `未承認のレビュー対象 PR: ${reviewWaiting} 件 / 自分の Open PR: ${myPrs} 件`
    }
  }

  return {
    text: myPrs > 0 ? `自PR ${myPrs}` : 'PR 0',
    icon: 'check',
    tone: 'neutral',
    tooltip: `未承認のレビュー依頼なし / 自分の Open PR: ${myPrs} 件`
  }
}
