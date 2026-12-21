import { assert, describe, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { AiPrAnalysisResult, DashboardSnapshot, PrDetailData, PrSummaryCard } from './types'

function createSampleFixtures(): {
  snapshot: DashboardSnapshot
  detailByKey: Record<string, PrDetailData>
  analysisByKey: Record<string, AiPrAnalysisResult>
} {
  const inboxPr: PrSummaryCard = {
    key: 'acme/web#55',
    graphqlId: 'PR_55',
    repo: 'acme/web',
    number: 55,
    title: 'feat: 請求書 PDF エクスポート機能',
    url: 'https://github.com/acme/web/pull/55',
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-12-20T10:00:00Z',
    updatedAt: '2026-12-21T08:00:00Z',
    headRefName: 'feat/invoice-pdf',
    baseRefName: 'main',
    headRefOid: 'sha55',
    additions: 88,
    deletions: 12,
    changedFiles: 2,
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    ciState: 'SUCCESS',
    authorLogin: 'ken',
    assignees: ['ken'],
    requestedReviewers: ['axshia'],
    reviewerStatuses: [{ login: 'axshia', state: 'PENDING', submittedAt: null }],
    commentCount: 0,
    totalThreadCount: 0,
    unresolvedThreadCount: 0,
    notionUrls: ['https://www.notion.so/acme/Invoice-Spec-55'],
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
    aiVerdictHeadline: '仕様通り実装されており承認可能',
    aiAnalyzedHeadOid: 'sha55'
  }

  const myPr: PrSummaryCard = {
    key: 'acme/web#56',
    graphqlId: 'PR_56',
    repo: 'acme/web',
    number: 56,
    title: 'fix: 通知バッジの未読カウントずれを修正',
    url: 'https://github.com/acme/web/pull/56',
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-12-21T01:00:00Z',
    updatedAt: '2026-12-21T08:30:00Z',
    headRefName: 'fix/badge-count',
    baseRefName: 'main',
    headRefOid: 'sha56',
    additions: 15,
    deletions: 4,
    changedFiles: 1,
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    ciState: 'SUCCESS',
    authorLogin: 'axshia',
    assignees: ['axshia'],
    requestedReviewers: [],
    reviewerStatuses: [{ login: 'alice', state: 'APPROVED', submittedAt: '2026-12-21T08:20:00Z' }],
    commentCount: 0,
    totalThreadCount: 1,
    unresolvedThreadCount: 1,
    notionUrls: [],
    roles: {
      isAuthor: true,
      isAssigned: true,
      isReviewRequested: false,
      isReviewedByMe: false
    },
    unread: {
      unreadCount: 1,
      hasNewApproval: true,
      hasNewChangesRequested: false,
      hasNewComment: true,
      hasNewReviewRequest: false,
      hasAiAlert: false
    },
    aiStatus: 'completed',
    aiVerdict: 'needs_changes',
    aiVerdictHeadline: '初期ロード時の null ガード追加を推奨',
    aiAnalyzedHeadOid: 'sha56'
  }

  const analysis56: AiPrAnalysisResult = {
    prKey: 'acme/web#56',
    analyzedHeadOid: 'sha56',
    analyzedCommentIds: ['C_1'],
    analyzedAt: 1797810000000,
    driverEngine: 'agy',
    analystEngine: 'claude',
    notionTickets: [],
    driverPlan: { focusAreas: ['null 安全性'], ticketCheckpoints: [], commentTargets: [] },
    summary: {
      overview: '未読通知数の集計フィルタを修正する変更。',
      intentAndBackground: '既読通知が二重減算される不具合の解消。',
      walkthrough: ['filter 条件の整理'],
      fileExplanations: [
        {
          path: 'src/badge.ts',
          changeSummary: '未読フィルタを !n.read に統一',
          technicalDetail: '配列が空のときも 0 を返す。',
          riskLevel: 'low'
        }
      ]
    },
    overallVerdict: {
      verdict: 'needs_changes',
      headline: '初期ロード時の null ガード追加を推奨',
      rationale: 'items が undefined のケースを考慮するとより安全になる。',
      ticketAlignment: '該当チケットなし',
      findings: [],
      suggestedReviewEvent: 'REQUEST_CHANGES',
      suggestedReviewBody: '確認コメントです。'
    },
    commentEvaluations: [
      {
        commentId: 'C_1',
        threadId: 'T_1',
        authorLogin: 'bob',
        path: 'src/badge.ts',
        line: 12,
        commentExcerpt: 'items が空配列以外のケースも考慮したいです',
        validity: 'valid_must_fix',
        rationale: 'API 初期値で undefined が渡る経路が存在するため指摘は妥当。',
        suggestedAction: '(items ?? []).filter(...) に変更する。',
        draftReply:
          'ご指摘ありがとうございます。\n\n初期値で undefined が渡るケースを考慮しフォールバックを追加しました。'
      }
    ]
  }

  const detail56: PrDetailData = {
    summary: myPr,
    body: '未読バッジ修正 PR',
    reviews: [],
    issueComments: [],
    reviewThreads: [
      {
        id: 'T_1',
        isResolved: false,
        isOutdated: false,
        path: 'src/badge.ts',
        line: 12,
        originalLine: 12,
        comments: [
          {
            id: 'C_1',
            databaseId: 901,
            authorLogin: 'bob',
            body: 'items が空配列以外のケースも考慮したいです',
            path: 'src/badge.ts',
            line: 12,
            originalLine: 12,
            diffHunk:
              '@@ -10,3 +10,3 @@\n-return items.length\n+return items.filter(x => !x.read).length',
            createdAt: '2026-12-21T08:25:00Z',
            url: 'https://github.com/acme/web/pull/56#discussion_r901',
            replyToDatabaseId: null
          }
        ]
      }
    ],
    files: [
      {
        filename: 'src/badge.ts',
        status: 'modified',
        additions: 15,
        deletions: 4,
        changes: 19,
        patchChunks: [],
        patchDeferred: true
      }
    ],
    fetchedAt: 1797810000000
  }

  const snapshot: DashboardSnapshot = {
    viewerLogin: 'axshia',
    monitoredRepos: ['acme/web'],
    prs: [inboxPr, myPr],
    presets: [
      {
        id: 'preset_web',
        repo: 'acme/web',
        label: 'Web必須組',
        reviewers: ['alice', 'bob']
      }
    ],
    notifications: [
      {
        id: 'notif_1',
        prKey: 'acme/web#56',
        repo: 'acme/web',
        prNumber: 56,
        prTitle: myPr.title,
        kind: 'approved',
        actor: 'alice',
        summary: '@alice が PR を承認 (Approved)',
        createdAt: 1797810000000,
        read: false
      }
    ],
    unreadTotal: 1,
    activeJobs: [],
    worktrees: [
      {
        workspaceId: 'ws_1',
        name: 'feat-new',
        path: '/tmp/ws',
        branch: 'feat/new-api',
        repo: 'acme/web'
      }
    ],
    focusedWorkspaceId: 'ws_1',
    lastSyncedAt: 1797810000000,
    isSyncing: false,
    syncError: null,
    settings: {
      repositories: '',
      autoDiscoverOrcaProjects: true,
      pollIntervalSeconds: 180,
      autoAssignSelf: true,
      desktopNotifications: true,
      autoAiCheck: true,
      analystCli: 'claude',
      notionToolPrefix: 'mcp__claude_ai_Notion__',
      aiTimeoutSeconds: 300
    }
  }

  return {
    snapshot,
    detailByKey: {
      'acme/web#56': detail56,
      'acme/web#55': {
        ...detail56,
        summary: inboxPr,
        reviewThreads: [],
        files: [
          {
            filename: 'src/invoice.ts',
            status: 'added',
            additions: 88,
            deletions: 12,
            changes: 100,
            patchChunks: ['@@ -0,0 +1,2 @@\n+export function exportPdf() {}']
          }
        ]
      }
    },
    analysisByKey: {
      'acme/web#56': analysis56
    }
  }
}

describe('Panel コンポーネント', () => {
  describe('自分の PR でレビュアープリセット適用と AI 返信案からのスレッド返信を行う場合', () => {
    test('pr.applyReviewerPreset と pr.replyToThread に期待通りの引数を送信すること', async () => {
      const { snapshot, detailByKey, analysisByKey } = createSampleFixtures()
      let presetApplied: { prKey: string; presetId?: string } | null = null
      let repliedPayload: { prKey: string; threadId: string; body: string } | null = null

      const host = mockHost({
        requests: {
          'dashboard.getState': () => ({ snapshot }),
          'notifications.markRead': () => ({ snapshot: { ...snapshot, unreadTotal: 0 } }),
          'pr.getDetail': ({ prKey }) => ({
            detail: detailByKey[prKey],
            analysis: analysisByKey[prKey] ?? null,
            job: null
          }),
          'pr.getFilePatch': () => ({
            patchChunks: ['@@ -10,1 +10,1 @@\n+return items.filter(Boolean).length']
          }),
          'pr.applyReviewerPreset': ({ prKey, presetId }) => {
            presetApplied = { prKey, presetId }
            return {
              appliedReviewers: ['alice', 'bob'],
              snapshot,
              detail: detailByKey[prKey]
            }
          },
          'pr.replyToThread': ({ prKey, threadId, body }) => {
            repliedPayload = { prKey, threadId, body }
            return {
              detail: detailByKey[prKey],
              snapshot
            }
          }
        }
      })

      const view = await mount(panel, { host })

      await view.select({ label: 'PR 管理メニュー' }, 'mine')
      await view.press({ text: 'Web必須組を一発セット' })
      assert.deepEqual(presetApplied, { prKey: 'acme/web#56', presetId: 'preset_web' })

      await view.press({ text: /コメント妥当性/ })
      assert.ok(view.find({ text: /妥当・修正推奨/ }))

      await view.press({ text: 'AI 返信案をセット' })
      await view.press({ text: '返信を送信' })

      assert.ok(repliedPayload)
      assert.equal((repliedPayload as { threadId: string }).threadId, 'T_1')
      assert.ok(
        (repliedPayload as { body: string }).body.includes('ご指摘ありがとうございます。')
      )

      // 自分の PR のレビュー送信タブでは COMMENT に強制され APPROVE 誤送信を防ぐこと
      await view.select({ label: 'PR 詳細セクション' }, 'review')
      assert.ok(view.find({ text: 'レビューを送信 (COMMENT)' }))

      // 遅延パッチ対象ファイルは差分タブでオンデマンド取得されること
      await view.select({ label: 'PR 詳細セクション' }, 'diff')
      assert.ok(view.find({ text: /src\/badge\.ts/ }))

      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.warnings, [])
      assert.deepEqual(view.refusals, [])
      await view.unmount()
    })
  })

  describe('新規 PR 作成フォーム入力と他者の PR への Approve レビュー送信を行う場合', () => {
    test('Notion URL を結合した本文で pr.create を呼び出し他者 PR には APPROVE で pr.submitReview を呼び出すこと', async () => {
      const { snapshot, detailByKey, analysisByKey } = createSampleFixtures()
      let createdPayload: any = null
      let submittedReview: any = null

      const host = mockHost({
        requests: {
          'dashboard.getState': () => ({ snapshot }),
          'notifications.markRead': () => ({ snapshot }),
          'pr.getDetail': ({ prKey }) => ({
            detail: detailByKey[prKey],
            analysis: analysisByKey[prKey] ?? null,
            job: null
          }),
          'pr.create': (input) => {
            createdPayload = input
            return {
              createdPr: null,
              url: 'https://github.com/acme/web/pull/99',
              snapshot
            }
          },
          'pr.submitReview': (input) => {
            submittedReview = input
            return {
              detail: detailByKey[input.prKey],
              snapshot
            }
          }
        }
      })

      const view = await mount(panel, { host })

      await view.select({ label: 'PR 管理メニュー' }, 'create')
      await view.type({ label: 'PR タイトル' }, 'feat: 新規決済フロー', { replace: true })
      await view.type(
        { label: '関連 Notion チケット URL' },
        'https://www.notion.so/acme/Pay-99',
        { replace: true }
      )
      await view.type({ label: 'PR 本文' }, '決済 API を追加しました。', { replace: true })
      await view.press({ text: 'PR を作成（自分を自動アサイン）' })

      assert.ok(createdPayload)
      assert.equal(createdPayload.repo, 'acme/web')
      assert.equal(createdPayload.headBranch, 'feat/new-api')
      assert.ok(String(createdPayload.body).includes('https://www.notion.so/acme/Pay-99'))

      await view.select({ label: 'PR 管理メニュー' }, 'inbox')
      await view.press({ text: '詳細・差分を見る' })
      await view.select({ label: 'PR 詳細セクション' }, 'diff')
      assert.ok(view.find({ text: /src\/invoice\.ts/ }))

      await view.select({ label: 'PR 詳細セクション' }, 'review')
      await view.press({ text: 'レビューを送信 (APPROVE)' })
      assert.ok(submittedReview)
      assert.equal(submittedReview.prKey, 'acme/web#55')
      assert.equal(submittedReview.event, 'APPROVE')

      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.warnings, [])
      assert.deepEqual(view.refusals, [])
      await view.unmount()
    })
  })
})
