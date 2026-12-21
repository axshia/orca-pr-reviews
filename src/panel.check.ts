import { defineCheck } from 'orca/testing'
import type { AiPrAnalysisResult, NotificationItem, PrSummaryCard, RepoReviewerPreset } from './types'

const samplePrs: PrSummaryCard[] = [
  {
    key: 'acme/web-app#142',
    graphqlId: 'PR_kwDO142',
    repo: 'acme/web-app',
    number: 142,
    title: 'feat(checkout): 決済リトライ時の冪等キー検証を追加',
    url: 'https://github.com/acme/web-app/pull/142',
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-12-20T10:00:00Z',
    updatedAt: '2026-12-21T08:30:00Z',
    headRefName: 'feat/idempotency-key',
    baseRefName: 'main',
    headRefOid: 'abc1234',
    additions: 128,
    deletions: 24,
    changedFiles: 4,
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    ciState: 'SUCCESS',
    authorLogin: 'teammate-ken',
    assignees: ['teammate-ken'],
    requestedReviewers: ['axshia'],
    reviewerStatuses: [{ login: 'axshia', state: 'PENDING', submittedAt: null }],
    commentCount: 2,
    totalThreadCount: 1,
    unresolvedThreadCount: 1,
    notionUrls: ['https://www.notion.so/acme/Checkout-Idempotency-9f8e7d6c'],
    roles: {
      isAuthor: false,
      isAssigned: false,
      isReviewRequested: true,
      isReviewedByMe: false
    },
    unread: {
      unreadCount: 1,
      hasNewApproval: false,
      hasNewChangesRequested: false,
      hasNewComment: false,
      hasNewReviewRequest: true,
      hasAiAlert: false
    },
    aiStatus: 'completed',
    aiVerdict: 'approvable',
    aiVerdictHeadline: 'Notion 仕様の冪等性要件を満たしており承認可能',
    aiAnalyzedHeadOid: 'abc1234'
  },
  {
    key: 'acme/web-app#139',
    graphqlId: 'PR_kwDO139',
    repo: 'acme/web-app',
    number: 139,
    title: 'refactor(auth): セッション更新トークンのローテーション処理を整理',
    url: 'https://github.com/acme/web-app/pull/139',
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-12-19T05:00:00Z',
    updatedAt: '2026-12-21T08:40:00Z',
    headRefName: 'refactor/token-rotation',
    baseRefName: 'main',
    headRefOid: 'def5678',
    additions: 95,
    deletions: 61,
    changedFiles: 3,
    mergeable: 'MERGEABLE',
    reviewDecision: 'CHANGES_REQUESTED',
    ciState: 'SUCCESS',
    authorLogin: 'axshia',
    assignees: ['axshia'],
    requestedReviewers: ['yuki-dev'],
    reviewerStatuses: [
      { login: 'sato-san', state: 'APPROVED', submittedAt: '2026-12-21T07:00:00Z' },
      { login: 'tanaka-lead', state: 'CHANGES_REQUESTED', submittedAt: '2026-12-21T08:40:00Z' },
      { login: 'yuki-dev', state: 'PENDING', submittedAt: null }
    ],
    commentCount: 3,
    totalThreadCount: 2,
    unresolvedThreadCount: 1,
    notionUrls: ['https://www.notion.so/acme/Auth-Token-Spec-1a2b3c4d'],
    roles: {
      isAuthor: true,
      isAssigned: true,
      isReviewRequested: false,
      isReviewedByMe: false
    },
    unread: {
      unreadCount: 2,
      hasNewApproval: true,
      hasNewChangesRequested: true,
      hasNewComment: true,
      hasNewReviewRequest: false,
      hasAiAlert: false
    },
    aiStatus: 'completed',
    aiVerdict: 'needs_changes',
    aiVerdictHeadline: '並行リクエスト時の競合指摘は妥当なためロック処理の追加を推奨',
    aiAnalyzedHeadOid: 'def5678'
  }
]

const sampleAnalyses: Record<string, AiPrAnalysisResult> = {
  'acme/web-app#142': {
    prKey: 'acme/web-app#142',
    analyzedHeadOid: 'abc1234',
    analyzedCommentIds: [],
    analyzedAt: 1797810000000,
    driverEngine: 'agy',
    analystEngine: 'claude',
    notionTickets: [
      {
        url: 'https://www.notion.so/acme/Checkout-Idempotency-9f8e7d6c',
        title: '決済 API 冪等キー対応仕様',
        summary: '二重決済防止のため POST /checkout に Idempotency-Key ヘッダー検証を導入する',
        acceptanceCriteria: ['同一キーの再送時は前回レスポンスを返すこと'],
        constraints: ['TTL は 24 時間'],
        status: 'fetched',
        fetchedAt: 1797810000000
      }
    ],
    driverPlan: {
      focusAreas: ['TTL 設定値', '競合時の排他制御'],
      ticketCheckpoints: ['24 時間 TTL が守られているか'],
      commentTargets: []
    },
    summary: {
      overview: 'POST /checkout エンドポイントに Redis ベースの冪等キー検証ミドルウェアを追加する変更。',
      intentAndBackground: '通信リトライによる二重課金を防止するため。',
      walkthrough: ['ミドルウェアでキーを検証', '24 時間キャッシュを保存'],
      fileExplanations: [
        {
          path: 'src/checkout/idempotency.ts',
          changeSummary: 'Redis NX ロックを用いた冪等キー管理を実装',
          technicalDetail: 'SET NX EX 86400 で 24 時間保持する。',
          riskLevel: 'low'
        }
      ]
    },
    overallVerdict: {
      verdict: 'approvable',
      headline: 'Notion 仕様の冪等性要件を満たしており承認可能',
      rationale: 'Redis NX ロックと 24 時間 TTL が仕様通り実装されており異常系テストも網羅されている。',
      ticketAlignment: '受入条件をすべて充足している。',
      findings: [],
      suggestedReviewEvent: 'APPROVE',
      suggestedReviewBody: 'Notion 仕様通りの冪等キー制御と TTL 設定を確認しました。\n\n異常系のテストケースも網羅されており問題ありません。'
    },
    commentEvaluations: []
  }
}

const samplePresets: RepoReviewerPreset[] = [
  {
    id: 'preset:acme',
    repo: 'acme/web-app',
    label: 'Webチーム標準',
    reviewers: ['sato-san', 'tanaka-lead', 'yuki-dev']
  }
]

const sampleNotifications: NotificationItem[] = [
  {
    id: 'n1',
    prKey: 'acme/web-app#139',
    repo: 'acme/web-app',
    prNumber: 139,
    prTitle: 'refactor(auth): セッション更新トークンのローテーション処理を整理',
    kind: 'approved',
    actor: 'sato-san',
    summary: '@sato-san が PR を承認 (Approved)',
    createdAt: 1797809500000,
    read: false
  },
  {
    id: 'n2',
    prKey: 'acme/web-app#142',
    repo: 'acme/web-app',
    prNumber: 142,
    prTitle: 'feat(checkout): 決済リトライ時の冪等キー検証を追加',
    kind: 'review_requested',
    actor: 'teammate-ken',
    summary: '@teammate-ken からレビュー依頼が届いた',
    createdAt: 1797810000000,
    read: false
  }
]

const populatedStorage = {
  'prReviews.viewerLogin': 'axshia',
  'prReviews.monitoredRepos': ['acme/web-app'],
  'prReviews.prs': samplePrs,
  'prReviews.presets': samplePresets,
  'prReviews.notifications': sampleNotifications,
  'prReviews.analyses': sampleAnalyses,
  'prReviews.lastSyncedAt': 1797810100000
}

export default defineCheck({
  empty: {},
  inbox: {
    storage: populatedStorage
  },
  myPrs: {
    storage: populatedStorage,
    persisted: {
      plugin: { mainTab: 'mine' }
    }
  },
  presetsAndAlerts: {
    storage: populatedStorage,
    persisted: {
      plugin: { mainTab: 'presets' }
    }
  }
})
