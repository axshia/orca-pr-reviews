import { assert, describe, test } from 'orca/testing'
import { resolveAvatarDataUris } from './avatars'
import {
  buildFallbackAvatarDataUri,
  computeTabBadgeStats,
  countHiddenInboxPrs,
  filterInboxPrs
} from './panel-helpers'
import { decoratePrCardsWithState } from './state-diff'
import type { PrSummaryCard } from './types'

function buildSamplePr(overrides: Partial<PrSummaryCard>): PrSummaryCard {
  return {
    key: 'acme/app#1',
    graphqlId: 'PR_1',
    repo: 'acme/app',
    number: 1,
    title: 'sample pr',
    url: 'https://github.com/acme/app/pull/1',
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-21T00:00:00Z',
    headRefName: 'feat/a',
    baseRefName: 'main',
    headRefOid: 'oid1',
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    ciState: 'SUCCESS',
    authorLogin: 'ken',
    assignees: [],
    requestedReviewers: ['axshia'],
    reviewerStatuses: [{ login: 'axshia', state: 'PENDING', submittedAt: null }],
    myReviewState: 'PENDING',
    commentCount: 0,
    totalThreadCount: 0,
    unresolvedThreadCount: 0,
    notionUrls: [],
    roles: {
      isAuthor: false,
      isAssigned: false,
      isReviewRequested: true,
      isReviewedByMe: false
    },
    unread: {
      neverViewed: true,
      unreadEventCount: 0,
      isUnread: true,
      hasNewApproval: false,
      hasNewChangesRequested: false,
      hasNewComment: false,
      hasNewReviewRequest: false,
      hasAiAlert: false
    },
    aiStatus: 'idle',
    aiVerdict: null,
    aiVerdictHeadline: null,
    aiAnalyzedHeadOid: null,
    ...overrides
  }
}

describe('filterInboxPrs / countHiddenInboxPrs', () => {
  const unapprovedPr = buildSamplePr({ key: 'acme/app#1', number: 1, myReviewState: 'PENDING' })
  const approvedByMePr = buildSamplePr({
    key: 'acme/app#2',
    number: 2,
    myReviewState: 'APPROVED',
    roles: { isAuthor: false, isAssigned: true, isReviewRequested: false, isReviewedByMe: true }
  })
  const draftAssignedPr = buildSamplePr({
    key: 'acme/app#3',
    number: 3,
    isDraft: true,
    myReviewState: 'PENDING',
    roles: { isAuthor: false, isAssigned: true, isReviewRequested: true, isReviewedByMe: false }
  })

  describe('includeApprovedByMe: false かつ includeDrafts: false のデフォルト状態の場合', () => {
    test('自分が承認済みの PR と下書き PR を除外し未承認の非 Draft PR のみを返すこと', () => {
      const filtered = filterInboxPrs([unapprovedPr, approvedByMePr, draftAssignedPr], {
        query: '',
        includeApprovedByMe: false,
        includeDrafts: false
      })
      assert.deepEqual(
        filtered.map((p) => p.key),
        ['acme/app#1']
      )
      assert.deepEqual(countHiddenInboxPrs([unapprovedPr, approvedByMePr, draftAssignedPr]), {
        approvedByMeCount: 1,
        draftCount: 1
      })
    })
  })

  describe('includeApprovedByMe: true かつ includeDrafts: true を指定した場合', () => {
    test('承認済み PR と下書き PR を含めた全レビュー対象 PR を返すこと', () => {
      const filtered = filterInboxPrs([unapprovedPr, approvedByMePr, draftAssignedPr], {
        query: '',
        includeApprovedByMe: true,
        includeDrafts: true
      })
      assert.equal(filtered.length, 3)
    })
  })
})

describe('computeTabBadgeStats / decoratePrCardsWithState', () => {
  describe('未閲覧の未承認レビュー依頼 PR 1件・承認済 PR 1件・下書き PR 1件・新着イベント2件付きの自 PR 1件がある場合', () => {
    test('レビュー依頼バッジは未承認非Draft数の 1 かつ赤バッジ判定 true、自 PR バッジは新着数 2 を返すこと', () => {
      const rawPrs: PrSummaryCard[] = [
        buildSamplePr({ key: 'acme/app#1', myReviewState: 'PENDING', isDraft: false }),
        buildSamplePr({ key: 'acme/app#2', myReviewState: 'APPROVED', isDraft: false }),
        buildSamplePr({ key: 'acme/app#3', myReviewState: 'PENDING', isDraft: true }),
        buildSamplePr({
          key: 'acme/app#4',
          authorLogin: 'axshia',
          roles: {
            isAuthor: true,
            isAssigned: true,
            isReviewRequested: false,
            isReviewedByMe: false
          }
        })
      ]

      const decorated = decoratePrCardsWithState(
        rawPrs,
        [
          {
            id: 'n1',
            prKey: 'acme/app#4',
            repo: 'acme/app',
            prNumber: 4,
            prTitle: 'my pr',
            kind: 'approved',
            actor: 'alice',
            summary: 'approved',
            createdAt: 1000,
            read: false
          },
          {
            id: 'n2',
            prKey: 'acme/app#4',
            repo: 'acme/app',
            prNumber: 4,
            prTitle: 'my pr',
            kind: 'commented',
            actor: 'bob',
            summary: 'commented',
            createdAt: 1001,
            read: false
          }
        ],
        {},
        {},
        { 'acme/app#4': 999 }
      )

      // #1 は未閲覧のため neverViewed: true、#4 は閲覧済みのため neverViewed: false
      assert.equal(decorated[0].unread.neverViewed, true)
      assert.equal(decorated[3].unread.neverViewed, false)

      const stats = computeTabBadgeStats(decorated)
      assert.equal(stats.inboxUnapprovedCount, 1)
      assert.equal(stats.inboxHasUnread, true)
      assert.equal(stats.myUnreadOrNewCount, 2)
      assert.equal(stats.myTotalCount, 1)
    })
  })
})

describe('resolveAvatarDataUris / buildFallbackAvatarDataUri', () => {
  describe('GitHub アバター URL が取得可能な場合と未取得ユーザーの場合', () => {
    test('取得成功分は base64 data URI に変換しフォールバックは SVG data URI を返すこと', async () => {
      const targets = new Map<string, string>([
        ['Axshia', 'https://avatars.githubusercontent.com/u/12345?v=4']
      ])
      const resolved = await resolveAvatarDataUris({
        targets,
        existing: {},
        fetcher: async () => ({
          contentType: 'image/png',
          bytes: new Uint8Array([137, 80, 78, 71])
        })
      })
      assert.equal(resolved.changed, true)
      assert.match(resolved.dataUris.axshia, /^data:image\/png;base64,/)

      const fallback = buildFallbackAvatarDataUri('org/team-backend')
      assert.match(fallback, /^data:image\/svg\+xml;utf8,/)
    })
  })
})
