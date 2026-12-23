import { assert, describe, hostError, test } from 'orca/testing'
import {
  deriveApprovalDisplay,
  enforcePerspectiveHonesty,
  perspectiveStatusPresentation,
  toAnalysisViewModel
} from './analysis-normalizer'
import { resolveAvatarDataUris } from './avatars'
import {
  buildCompactedFileTree,
  detectFileIconKind,
  renderFileTypeIconSvg,
  resolveChangedFileByAiPath
} from './file-tree'
import { renderSafeMarkdownHtml } from './markdown-lite'
import {
  autoBacktickBareCodeIdentifiers,
  buildDefaultFindingReplyDraft,
  extractFindingDigest,
  parseUnifiedPatchDisplayItems,
  resolveFindingSnippet,
  resolveQuoteAnchor
} from './snippet-anchor'
import {
  detectSyntaxLanguage,
  highlightCodeLineHtml,
  renderHighlightedInlineCodeHtml
} from './syntax-highlight'
import {
  buildCardReviewerRowModel,
  buildCommentExcerpt,
  buildFallbackAvatarDataUri,
  buildMentionCandidates,
  buildPrActivityTimeline,
  computeTabBadges,
  countInboxTogglePrs,
  extractReleaseRequestFromComments,
  filterInboxPrs,
  filterMyPrs,
  filterReleaseRequestedPrs,
  findMentionInput,
  findNotificationComments,
  hasCommentByOthers,
  hasReleaseRequestedPrs,
  isAuthorSelfExplanatoryThread,
  isCiAiTriggerComment,
  isPanelRequestTimeout,
  isReleaseRequestedPr,
  resolveDefaultReviewerPresetAction,
  resolveReviewerSetupActions,
  resolveEffectiveLeftTab,
  reviewContentKey,
  selectPrimaryPresetForRepo,
  stripCiAiTriggerComments,
  takeClientRequestId,
  type UnconfirmedPosts
} from './panel-helpers'
import { computeStatusBarState, decoratePrCardsWithState } from './state-diff'
import type {
  AiPrAnalysisResult,
  NotificationItem,
  PrChangedFile,
  PrDetailData,
  PrSummaryCard,
  RepoReviewerPreset
} from './types'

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

describe('filterInboxPrs / countInboxTogglePrs', () => {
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
      assert.deepEqual(
        countInboxTogglePrs([unapprovedPr, approvedByMePr, draftAssignedPr], {
          includeApprovedByMe: false,
          includeDrafts: false
        }),
        { approvedByMeCount: 1, draftCount: 1 }
      )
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

  describe('自分が承認済みの下書き PR がある場合', () => {
    const approvedDraftPr = buildSamplePr({
      key: 'acme/app#4',
      number: 4,
      isDraft: true,
      myReviewState: 'APPROVED'
    })
    const prs = [unapprovedPr, approvedByMePr, draftAssignedPr, approvedDraftPr]

    test('countInboxTogglePrs は、トグルを切り替えたときに一覧で増減する件数を返すこと', () => {
      const toggleCounts = (includeApprovedByMe: boolean, includeDrafts: boolean) =>
        countInboxTogglePrs(prs, { includeApprovedByMe, includeDrafts })
      // 承認済みの下書き（#4）は、両方のトグルがオンのときだけ一覧に表示される
      assert.deepEqual(toggleCounts(false, false), { approvedByMeCount: 1, draftCount: 1 })
      assert.deepEqual(toggleCounts(true, false), { approvedByMeCount: 1, draftCount: 2 })
      assert.deepEqual(toggleCounts(false, true), { approvedByMeCount: 2, draftCount: 1 })
      assert.deepEqual(toggleCounts(true, true), { approvedByMeCount: 2, draftCount: 2 })
    })
  })
})

describe('computeTabBadges / decoratePrCardsWithState', () => {
  describe('未閲覧の未承認レビュー依頼 PR 1件・承認済 PR 1件・下書き PR 1件・新着イベント2件付きの自 PR 1件がある場合', () => {
    test('新着イベントの件数によらず、一覧に表示する PR の件数を返し、未読があることを hasUnread で返すこと', () => {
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

      assert.deepEqual(
        computeTabBadges(decorated, { includeApprovedByMe: false, includeDrafts: false }),
        {
          inbox: { count: 1, hasUnread: true },
          mine: { count: 1, hasUnread: true },
          release: { count: 0, hasUnread: false }
        }
      )
    })
  })

  describe('既読の未承認 PR・既読の承認済み PR・未読の下書き PR のレビュー依頼が 1 件ずつある場合', () => {
    const readPr = buildSamplePr({ key: 'acme/app#1', myReviewState: 'PENDING' })
    const read = { ...readPr.unread, isUnread: false }
    const prs = [
      { ...readPr, unread: read },
      buildSamplePr({ key: 'acme/app#2', myReviewState: 'APPROVED', unread: read }),
      buildSamplePr({ key: 'acme/app#3', isDraft: true, unread: { ...read, isUnread: true } })
    ]

    test('「承認済」と「下書き」を表示しているときは、それらの PR も「レビュー依頼」の件数に含めること', () => {
      const inboxCount = (includeApprovedByMe: boolean, includeDrafts: boolean): number =>
        computeTabBadges(prs, { includeApprovedByMe, includeDrafts }).inbox.count
      assert.equal(inboxCount(true, false), 2)
      assert.equal(inboxCount(false, true), 2)
      assert.equal(inboxCount(true, true), 3)
    })

    test('未読の PR が一覧に表示されていないときは、hasUnread を false にすること', () => {
      const inboxBadge = (includeDrafts: boolean) =>
        computeTabBadges(prs, { includeApprovedByMe: false, includeDrafts }).inbox
      assert.deepEqual(inboxBadge(false), { count: 1, hasUnread: false })
      assert.deepEqual(inboxBadge(true), { count: 2, hasUnread: true })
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

describe('buildCardReviewerRowModel', () => {
  describe('レビュー依頼 PR で自分が未レビューかつ承認者3名・未承認者2名・Bot1名が存在し上限2名を指定した場合', () => {
    test('先頭に赤枠フラグ true の自分を固定配置し、承認済み人間レビュアーのみ2名＋超過 +1 人を返すこと', () => {
      const pr = buildSamplePr({
        authorLogin: 'ken',
        myReviewState: 'PENDING',
        roles: {
          isAuthor: false,
          isAssigned: false,
          isReviewRequested: true,
          isReviewedByMe: false
        },
        reviewerStatuses: [
          { login: 'axshia', state: 'PENDING', submittedAt: null },
          { login: 'pending-user', state: 'PENDING', submittedAt: null },
          { login: 'comment-user', state: 'COMMENTED', submittedAt: '2026-12-21T01:00:00Z' },
          {
            login: 'claude-reviewer',
            state: 'APPROVED',
            submittedAt: '2026-12-21T01:00:00Z',
            isBot: true
          },
          { login: 'alice', state: 'APPROVED', submittedAt: '2026-12-21T01:00:00Z' },
          { login: 'bob', state: 'APPROVED', submittedAt: '2026-12-21T01:05:00Z' },
          { login: 'charlie', state: 'APPROVED', submittedAt: '2026-12-21T01:10:00Z' }
        ]
      })

      const row = buildCardReviewerRowModel({
        pr,
        viewerLogin: 'axshia',
        maxVisibleOthers: 2
      })

      assert.ok(row.selfEntry)
      assert.equal(row.selfEntry.login, 'axshia')
      assert.equal(row.selfEntry.isUnreviewedRedRing, true)
      assert.deepEqual(
        row.visibleReviewers.map((r) => r.login),
        ['alice', 'bob']
      )
      assert.equal(row.overflowCount, 1)
      assert.deepEqual(row.overflowLogins, ['charlie'])
    })
  })

  describe('レビュー依頼 PR で自分が承認済み (APPROVED) の場合', () => {
    test('先頭の自分エントリの赤枠フラグが false になり承認済み配列に自分が重複しないこと', () => {
      const pr = buildSamplePr({
        myReviewState: 'APPROVED',
        reviewerStatuses: [
          { login: 'axshia', state: 'APPROVED', submittedAt: '2026-12-21T02:00:00Z' },
          { login: 'alice', state: 'APPROVED', submittedAt: '2026-12-21T01:00:00Z' }
        ]
      })

      const row = buildCardReviewerRowModel({
        pr,
        viewerLogin: 'axshia',
        maxVisibleOthers: 5
      })

      assert.ok(row.selfEntry)
      assert.equal(row.selfEntry.isUnreviewedRedRing, false)
      assert.deepEqual(
        row.visibleReviewers.map((r) => r.login),
        ['alice']
      )
    })
  })

  describe('自分が作成した PR で承認済み2名・未レビュー3名・コメント済み1名・Bot1名がアサインされている場合', () => {
    test('未承認のアサイン済みレビュアーや Bot は出さず承認済みの人間2名のみを返すこと', () => {
      const myPr = buildSamplePr({
        authorLogin: 'axshia',
        roles: {
          isAuthor: true,
          isAssigned: true,
          isReviewRequested: false,
          isReviewedByMe: false
        },
        reviewerStatuses: [
          { login: 'pending-a', state: 'PENDING', submittedAt: null },
          { login: 'pending-b', state: 'PENDING', submittedAt: null },
          { login: 'commented-c', state: 'COMMENTED', submittedAt: '2026-12-21T01:00:00Z' },
          { login: 'approved-1', state: 'APPROVED', submittedAt: '2026-12-21T01:10:00Z' },
          { login: 'approved-2', state: 'APPROVED', submittedAt: '2026-12-21T01:20:00Z' },
          { login: 'github-actions', state: 'APPROVED', submittedAt: '2026-12-21T01:30:00Z', isBot: true }
        ]
      })

      const row = buildCardReviewerRowModel({
        pr: myPr,
        viewerLogin: 'axshia',
        maxVisibleOthers: 10
      })

      assert.equal(row.selfEntry, null)
      assert.deepEqual(
        row.visibleReviewers.map((r) => r.login),
        ['approved-1', 'approved-2']
      )
      assert.equal(row.overflowCount, 0)
    })
  })
})

describe('buildCommentExcerpt', () => {
  describe('Markdown と HTML を含むコメントを渡した場合', () => {
    test('記号と HTML コメントを除き、1 行にまとめて返すこと', () => {
      const body = [
        '<!-- marker -->',
        '## 確認結果',
        '- **user_id** が `nil` のとき、[仕様](https://example.com/spec) と違います',
        '```suggestion',
        'return if a < b',
        '```',
        '<details><summary>詳細</summary>![図](https://example.com/a.png)</details>'
      ].join('\n')
      assert.equal(
        buildCommentExcerpt(body),
        '確認結果 user_id が nil のとき、仕様 と違います return if a < b 詳細 （画像）'
      )
    })
  })

  describe('コードの中に山括弧を含むコメントを渡した場合', () => {
    test('コードブロックの中身を残すこと', () => {
      assert.equal(
        buildCommentExcerpt('```suggestion\n  <UserCard :user="user" />\n```'),
        '<UserCard :user="user" />'
      )
      // GitHub のコメントには、改行が CRLF のものがある
      assert.equal(buildCommentExcerpt('```ruby\r\nreturn if a\r\n```'), 'return if a')
    })

    test('インラインコードの中身を残し、外側の HTML のタグだけを除くこと', () => {
      assert.equal(
        buildCommentExcerpt('`<UserCard>` は `Promise<void>` を<br>返す<b>関数</b>です'),
        '<UserCard> は Promise<void> を 返す 関数 です'
      )
    })
  })

  describe('ほかの人の発言を引用したコメントを渡した場合', () => {
    test('引用した行を除き、投稿者の発言だけを返すこと', () => {
      assert.equal(
        buildCommentExcerpt('> ここは nil になりませんか？\n> 確認してください\n\nなりません'),
        'なりません'
      )
    })

    test('引用だけのコメントでは、引用した文章を返すこと', () => {
      assert.equal(buildCommentExcerpt('> ここは nil になりませんか？'), 'ここは nil になりませんか？')
    })
  })

  describe('長い HTML コメントで始まり、切り詰めで閉じ記号がなくなる場合', () => {
    test('HTML コメントの中身を返さないこと', () => {
      assert.equal(buildCommentExcerpt(`<!-- ${'a'.repeat(10_000)} -->本文`), '')
    })
  })

  describe('90 文字を超えるコメントを渡した場合', () => {
    test('絵文字を途中で分割せず、90 文字で切り詰めて … を付けること', () => {
      assert.equal(buildCommentExcerpt('😀'.repeat(91)), `${'😀'.repeat(90)}…`)
      assert.equal(buildCommentExcerpt('あ'.repeat(90)), 'あ'.repeat(90))
    })
  })
})

describe('buildPrActivityTimeline', () => {
  // 未解決スレッド T1（bob 起票・ken 返信）、解決済みスレッド T2（alice 起票・bob 返信）、
  // Bot が起票した未解決スレッド T3、承認・修正依頼・空の COMMENTED レビュー、全体コメント、Bot の投稿を混ぜた PR 詳細
  function buildMixedActivityDetail(): PrDetailData {
    const threadComment = (
      id: string,
      databaseId: number,
      authorLogin: string,
      body: string,
      path: string,
      line: number,
      createdAt: string,
      replyToDatabaseId: number | null
    ) => ({
      id,
      databaseId,
      authorLogin,
      body,
      path,
      line,
      originalLine: line,
      diffHunk: '',
      createdAt,
      url: `https://github.com/acme/app/pull/1#discussion_r${databaseId}`,
      replyToDatabaseId
    })

    return {
      summary: buildSamplePr({
        reviewerStatuses: [
          { login: 'alice', state: 'APPROVED', submittedAt: '2026-12-21T03:00:00Z' },
          { login: 'bob', state: 'CHANGES_REQUESTED', submittedAt: '2026-12-21T02:00:00Z' }
        ]
      }),
      body: '',
      reviews: [
        {
          id: 'R1',
          databaseId: 1,
          authorLogin: 'bob',
          state: 'COMMENTED',
          body: '',
          submittedAt: '2026-12-21T01:00:00Z',
          url: 'https://github.com/acme/app/pull/1#pullrequestreview-1'
        },
        {
          id: 'R2',
          databaseId: 2,
          authorLogin: 'bob',
          state: 'CHANGES_REQUESTED',
          body: 'ロック範囲の修正をお願いします。',
          submittedAt: '2026-12-21T02:00:00Z',
          url: 'https://github.com/acme/app/pull/1#pullrequestreview-2'
        },
        {
          id: 'R3',
          databaseId: 3,
          authorLogin: 'alice',
          state: 'APPROVED',
          body: '',
          submittedAt: '2026-12-21T03:00:00Z',
          url: 'https://github.com/acme/app/pull/1#pullrequestreview-3'
        },
        {
          id: 'R4',
          databaseId: 4,
          authorLogin: 'github-actions',
          state: 'COMMENTED',
          body: 'CI report',
          submittedAt: '2026-12-21T03:30:00Z',
          url: 'https://github.com/acme/app/pull/1#pullrequestreview-4'
        }
      ],
      reviewThreads: [
        {
          id: 'T1',
          isResolved: false,
          isOutdated: false,
          path: 'app/models/report.rb',
          line: 15,
          originalLine: 15,
          diffSide: 'RIGHT',
          comments: [
            threadComment(
              'C1',
              101,
              'bob',
              'with_lock の外で参照していませんか？',
              'app/models/report.rb',
              15,
              '2026-12-21T01:00:00Z',
              null
            ),
            threadComment(
              'C2',
              102,
              'ken',
              '修正しました！',
              'app/models/report.rb',
              15,
              '2026-12-21T02:30:00Z',
              101
            )
          ]
        },
        {
          id: 'T2',
          isResolved: true,
          isOutdated: false,
          path: 'app/controllers/reports_controller.rb',
          line: 8,
          originalLine: 8,
          diffSide: 'RIGHT',
          comments: [
            threadComment(
              'C3',
              103,
              'alice',
              'strong parameters に追加が必要です。',
              'app/controllers/reports_controller.rb',
              8,
              '2026-12-21T01:30:00Z',
              null
            ),
            threadComment(
              'C4',
              104,
              'bob',
              '同意です。',
              'app/controllers/reports_controller.rb',
              8,
              '2026-12-21T01:45:00Z',
              103
            )
          ]
        },
        {
          id: 'T3',
          isResolved: false,
          isOutdated: false,
          path: 'app/models/report.rb',
          line: 30,
          originalLine: 30,
          diffSide: 'RIGHT',
          comments: [
            threadComment(
              'C5',
              105,
              'coderabbitai[bot]',
              'nil の場合に例外が発生します。',
              'app/models/report.rb',
              30,
              '2026-12-21T00:30:00Z',
              null
            )
          ]
        }
      ],
      issueComments: [
        {
          id: 'IC1',
          databaseId: 201,
          authorLogin: 'alice',
          body: '動作確認も完了しました。',
          createdAt: '2026-12-21T02:50:00Z',
          url: 'https://github.com/acme/app/pull/1#issuecomment-201'
        },
        {
          id: 'IC2',
          databaseId: 202,
          authorLogin: 'github-actions',
          body: 'Coverage 92%',
          createdAt: '2026-12-21T02:55:00Z',
          url: 'https://github.com/acme/app/pull/1#issuecomment-202'
        }
      ],
      files: [],
      fetchedAt: 1000
    }
  }

  describe('includeResolved を指定せず、未解決・解決済み・Bot 起票のスレッドが混在する PR 詳細を渡した場合', () => {
    test('解決済みスレッドを除き、スレッドを 1 件にまとめた時系列と表示対象だけの参加者集計を返すこと', () => {
      const tl = buildPrActivityTimeline(buildMixedActivityDetail(), { sortOrder: 'asc' })

      // 空の R1、Bot の R4 と IC2、解決済みの T2 が除外される。Bot が起票した T3 はレビュー指摘なので残る
      assert.deepEqual(
        tl.items.map((i) => i.id),
        ['th:T3', 'th:T1', 'rev:R2', 'ic:IC1', 'rev:R3']
      )
      assert.equal(tl.totalCount, 5)
      assert.equal(tl.resolvedThreadCount, 1)
      assert.equal(tl.unresolvedThreadCount, 2)
      // 隠している T2 のコメント（alice の起票・bob の返信）は件数に含めない
      assert.deepEqual(
        tl.participants.map((p) => `${p.login}:${p.eventCount}`),
        ['bob:2', 'alice:2', 'coderabbitai[bot]:1', 'ken:1']
      )
    })

    test('返信付きスレッドを rootComment と replies を持つ kind: thread の 1 件として返すこと', () => {
      const tl = buildPrActivityTimeline(buildMixedActivityDetail(), { sortOrder: 'asc' })
      const threadItems = tl.items.filter((i) => i.threadId === 'T1')
      assert.equal(threadItems.length, 1)

      const item = threadItems[0]
      assert.equal(item.kind, 'thread')
      assert.equal(item.rootComment?.id, 'C1')
      assert.equal(item.rootComment?.authorLogin, 'bob')
      assert.deepEqual(
        (item.replies ?? []).map((r) => `${r.id}:${r.authorLogin}`),
        ['C2:ken']
      )
      assert.equal(item.replyCount, 1)
      assert.equal(item.commentCount, 2)
      assert.equal(item.path, 'app/models/report.rb')
      assert.equal(item.line, 15)
      assert.equal(item.side, 'RIGHT')
      assert.equal(item.isResolved, false)
      assert.deepEqual(item.participantLogins, ['bob', 'ken'])
      assert.equal(item.latestReplyIso, '2026-12-21T02:30:00Z')
      // 返信が付いても並び順が動かないよう、時刻は起票時のものを使う
      assert.equal(item.timestampIso, '2026-12-21T01:00:00Z')
    })
  })

  describe('alwaysShowIds に、既定では表示しないコメントを指定した場合', () => {
    test('Bot の全体コメントとレビュー、解決済みのスレッドを、指定したものだけ表示すること', () => {
      const idsFor = (...alwaysShowIds: string[]) => {
        const tl = buildPrActivityTimeline(buildMixedActivityDetail(), {
          sortOrder: 'asc',
          alwaysShowIds
        })
        assert.equal(tl.totalCount, tl.items.length)
        return tl.items.map((i) => i.id)
      }
      const defaults = ['th:T3', 'th:T1', 'rev:R2', 'ic:IC1', 'rev:R3']
      const added = (...ids: string[]) => idsFor(...ids).filter((id) => !defaults.includes(id))

      assert.deepEqual(added('IC2'), ['ic:IC2'])
      assert.deepEqual(added('R4'), ['rev:R4'])
      assert.deepEqual(added('C3'), ['th:T2'])
      assert.deepEqual(added('C4'), ['th:T2'])
      assert.deepEqual(added('C1'), [])
    })
  })

  describe('includeResolved: true を指定した場合', () => {
    test('解決済みスレッドを isResolved: true の 1 件として含め、参加者集計にもそのコメントを加えること', () => {
      const tl = buildPrActivityTimeline(buildMixedActivityDetail(), {
        sortOrder: 'asc',
        includeResolved: true
      })

      assert.deepEqual(
        tl.items.map((i) => i.id),
        ['th:T3', 'th:T1', 'th:T2', 'rev:R2', 'ic:IC1', 'rev:R3']
      )
      assert.equal(tl.totalCount, 6)
      assert.equal(tl.resolvedThreadCount, 1)

      const resolved = tl.items.find((i) => i.id === 'th:T2')
      assert.equal(resolved?.isResolved, true)
      assert.equal(resolved?.tone, 'neutral')
      assert.equal(resolved?.replyCount, 1)
      assert.deepEqual(
        tl.participants.map((p) => `${p.login}:${p.eventCount}`),
        ['bob:3', 'alice:3', 'coderabbitai[bot]:1', 'ken:1']
      )
    })

    test('sortOrder: desc を指定すると起票時刻の新しい順に並べること', () => {
      const tl = buildPrActivityTimeline(buildMixedActivityDetail(), {
        sortOrder: 'desc',
        includeResolved: true
      })
      assert.deepEqual(
        tl.items.map((i) => i.id),
        ['rev:R3', 'ic:IC1', 'rev:R2', 'th:T2', 'th:T1', 'th:T3']
      )
    })
  })

  describe('authorFilter に起票者または返信者のログインを指定した場合', () => {
    test('大文字小文字を区別せず、その人が起票したスレッドと本人のレビューだけを返すこと', () => {
      const tl = buildPrActivityTimeline(buildMixedActivityDetail(), {
        authorFilter: 'BOB',
        sortOrder: 'asc'
      })
      assert.equal(tl.activeAuthorFilter, 'bob')
      assert.deepEqual(
        tl.items.map((i) => i.id),
        ['th:T1', 'rev:R2']
      )
      assert.equal(tl.items[0].matchedByReplyOnly, undefined)
      // 絞り込んでも、タブに出す全体の件数は変えない
      assert.equal(tl.totalCount, 5)
    })

    test('返信だけを書いた人で絞り込むと、そのスレッドを matchedByReplyOnly: true 付きで残すこと', () => {
      const kenOnly = buildPrActivityTimeline(buildMixedActivityDetail(), {
        authorFilter: 'ken',
        sortOrder: 'asc'
      })
      assert.deepEqual(
        kenOnly.items.map((i) => `${i.id}:${i.matchedByReplyOnly === true}`),
        ['th:T1:true']
      )
      // 返信者で絞り込んでも、スレッドの中身（起票コメントと全返信）は欠けない
      assert.equal(kenOnly.items[0].rootComment?.id, 'C1')
      assert.equal(kenOnly.items[0].replyCount, 1)

      const bobWithResolved = buildPrActivityTimeline(buildMixedActivityDetail(), {
        authorFilter: 'bob',
        sortOrder: 'asc',
        includeResolved: true
      })
      assert.deepEqual(
        bobWithResolved.items.map((i) => `${i.id}:${i.matchedByReplyOnly === true}`),
        ['th:T1:false', 'th:T2:true', 'rev:R2:false']
      )
    })

    test('表示対象に 1 件も投稿がないログインを指定すると絞り込みを無効にして全件を返すこと', () => {
      const tl = buildPrActivityTimeline(buildMixedActivityDetail(), {
        authorFilter: 'nobody',
        sortOrder: 'asc'
      })
      assert.equal(tl.activeAuthorFilter, null)
      assert.equal(tl.items.length, 5)
    })
  })

  // PR の作成者（ken）が自分で起票した未解決スレッドを 1 本だけ持つ PR 詳細。返信と自分の PR かどうかを差し替えて使う
  function buildAuthorNoteDetail(options: {
    viewerIsAuthor: boolean
    replyAuthors: string[]
    isResolved?: boolean
  }): PrDetailData {
    const comment = (id: string, databaseId: number, authorLogin: string, minute: number) => ({
      id,
      databaseId,
      authorLogin,
      body: `${authorLogin} のコメント`,
      path: 'app/models/report.rb',
      line: 12,
      originalLine: 12,
      diffHunk: '',
      createdAt: `2026-12-21T01:${String(minute).padStart(2, '0')}:00Z`,
      url: `https://github.com/acme/app/pull/1#discussion_r${databaseId}`,
      replyToDatabaseId: databaseId === 301 ? null : 301
    })
    const base = buildSamplePr({ authorLogin: 'ken' })
    return {
      summary: { ...base, roles: { ...base.roles, isAuthor: options.viewerIsAuthor } },
      body: '',
      reviews: [],
      issueComments: [],
      reviewThreads: [
        {
          id: 'N1',
          isResolved: options.isResolved === true,
          isOutdated: false,
          path: 'app/models/report.rb',
          line: 12,
          originalLine: 12,
          diffSide: 'RIGHT',
          comments: [
            comment('NC1', 301, 'Ken', 0),
            ...options.replyAuthors.map((login, idx) => comment(`NC${idx + 2}`, 302 + idx, login, idx + 1))
          ]
        }
      ],
      files: [],
      fetchedAt: 1000
    }
  }

  describe('自分の PR に自分が起票し、他の人の返信がない未解決スレッドを渡した場合', () => {
    test('既定では items から外し、未解決の件数にも既定表示の件数にも数えないこと', () => {
      const tl = buildPrActivityTimeline(
        buildAuthorNoteDetail({ viewerIsAuthor: true, replyAuthors: [] })
      )
      assert.deepEqual(tl.items, [])
      assert.equal(tl.unresolvedThreadCount, 0)
      assert.equal(tl.resolvedThreadCount, 0)
      assert.equal(tl.selfExplanatoryThreadCount, 1)
      assert.equal(tl.totalCount, 0)
      assert.deepEqual(tl.participants, [])
    })

    test('includeResolved: true では isSelfExplanatoryNote を立てた neutral のアイテムとして含めること', () => {
      const tl = buildPrActivityTimeline(
        buildAuthorNoteDetail({ viewerIsAuthor: true, replyAuthors: [] }),
        { includeResolved: true }
      )
      assert.deepEqual(
        tl.items.map((i) => `${i.id}:${i.isSelfExplanatoryNote}:${i.tone}`),
        ['th:N1:true:neutral']
      )
      // 表示しても未解決の指摘としては数えない
      assert.equal(tl.unresolvedThreadCount, 0)
      assert.equal(tl.selfExplanatoryThreadCount, 1)
      assert.equal(tl.participants[0].unresolvedThreadCount, 0)
    })

    test('alwaysShowIds に含まれるコメントのスレッドは、既定でも表示すること', () => {
      const tl = buildPrActivityTimeline(
        buildAuthorNoteDetail({ viewerIsAuthor: true, replyAuthors: [] }),
        { alwaysShowIds: ['NC1'] }
      )
      assert.deepEqual(
        tl.items.map((i) => i.id),
        ['th:N1']
      )
    })

    test('自分の追記だけが続くスレッドも、ログインの大文字小文字を区別せず解説として扱うこと', () => {
      const tl = buildPrActivityTimeline(
        buildAuthorNoteDetail({ viewerIsAuthor: true, replyAuthors: ['ken', 'KEN'] })
      )
      assert.deepEqual(tl.items, [])
      assert.equal(tl.selfExplanatoryThreadCount, 1)
    })
  })

  describe('自分の PR に自分が起票したスレッドへ、他の人から返信が付いている場合', () => {
    test('解説として隠さず、既定で表示して未解決に数えること', () => {
      const tl = buildPrActivityTimeline(
        buildAuthorNoteDetail({ viewerIsAuthor: true, replyAuthors: ['ken', 'bob'] })
      )
      assert.deepEqual(
        tl.items.map((i) => `${i.id}:${i.isSelfExplanatoryNote}:${i.tone}`),
        ['th:N1:false:warning']
      )
      assert.equal(tl.unresolvedThreadCount, 1)
      assert.equal(tl.selfExplanatoryThreadCount, 0)
    })
  })

  describe('viewerLogin を渡した場合', () => {
    const cases: [string, string[], boolean][] = [
      ['ほかの人のコメントに、自分が返信した', ['bob', 'ken'], true],
      ['自分が返信したあとに、ほかの人がコメントした', ['ken', 'bob'], false],
      ['自分のコメントしかない', ['ken'], false]
    ]
    cases.forEach(([name, replyAuthors, expected]) => {
      test(`最後の発言が自分で、ほかの人の発言もあるスレッドだけを返信済みにすること: ${name}`, () => {
        const tl = buildPrActivityTimeline(
          buildAuthorNoteDetail({ viewerIsAuthor: true, replyAuthors }),
          { viewerLogin: 'ken', includeResolved: true }
        )
        assert.equal(tl.items[0].isRepliedByViewer, expected)
      })
    })
  })

  describe('他の人の PR で、PR の作成者が自分で起票したスレッドを渡した場合', () => {
    test('レビューする側には読む対象なので、通常の未解決スレッドとして表示すること', () => {
      const tl = buildPrActivityTimeline(
        buildAuthorNoteDetail({ viewerIsAuthor: false, replyAuthors: [] })
      )
      assert.deepEqual(
        tl.items.map((i) => `${i.id}:${i.isSelfExplanatoryNote}:${i.tone}`),
        ['th:N1:false:warning']
      )
      assert.equal(tl.unresolvedThreadCount, 1)
      assert.equal(tl.selfExplanatoryThreadCount, 0)
    })
  })

  describe('自分の PR に自分が起票したスレッドが解決済みの場合', () => {
    test('解説ではなく解決済みとして数え、件数が二重にならないこと', () => {
      const detail = buildAuthorNoteDetail({
        viewerIsAuthor: true,
        replyAuthors: [],
        isResolved: true
      })
      const tl = buildPrActivityTimeline(detail, { includeResolved: true })
      assert.equal(tl.resolvedThreadCount, 1)
      assert.equal(tl.selfExplanatoryThreadCount, 0)
      assert.deepEqual(
        tl.items.map((i) => `${i.id}:${i.isSelfExplanatoryNote}:${i.isResolved}`),
        ['th:N1:false:true']
      )
      // スレッド単体の判定は解決状態を見ない（差分ペインは解決済みの畳み表示を優先する）
      assert.equal(isAuthorSelfExplanatoryThread(detail.reviewThreads[0], detail), true)
    })
  })

  describe('PR の作成者のログインが空の PR 詳細を渡した場合', () => {
    test('起票者のログインも空のスレッドを、誤って自分の解説として隠さないこと', () => {
      const detail = buildAuthorNoteDetail({ viewerIsAuthor: true, replyAuthors: [] })
      detail.summary.authorLogin = ''
      detail.reviewThreads[0].comments[0].authorLogin = ''
      assert.equal(isAuthorSelfExplanatoryThread(detail.reviewThreads[0], detail), false)
      assert.equal(buildPrActivityTimeline(detail).unresolvedThreadCount, 1)
    })
  })

  describe('自分の PR に自分が起票したスレッドへ、他の人が AI レビューのトリガーだけを返信している場合', () => {
    test('トリガーは返信として数えず、自分の解説スレッドとして既定で隠すこと', () => {
      const detail = buildAuthorNoteDetail({ viewerIsAuthor: true, replyAuthors: ['bob'] })
      detail.reviewThreads[0].comments[1].body = '!ai review'
      const tl = buildPrActivityTimeline(detail)
      assert.deepEqual(tl.items, [])
      assert.equal(tl.selfExplanatoryThreadCount, 1)
      assert.equal(tl.unresolvedThreadCount, 0)
    })
  })

  // AI レビューのトリガーコメント（!ai review など）を、全体コメント・レビュー・スレッドのそれぞれに混ぜた PR 詳細
  function buildAiTriggerDetail(): PrDetailData {
    const comment = (
      id: string,
      databaseId: number,
      authorLogin: string,
      body: string,
      createdAt: string,
      replyToDatabaseId: number | null
    ) => ({
      id,
      databaseId,
      authorLogin,
      body,
      path: 'app/models/report.rb',
      line: 20,
      originalLine: 20,
      diffHunk: '',
      createdAt,
      url: `https://github.com/acme/app/pull/1#discussion_r${databaseId}`,
      replyToDatabaseId
    })
    const thread = (
      id: string,
      isResolved: boolean,
      comments: ReturnType<typeof comment>[]
    ): PrDetailData['reviewThreads'][number] => ({
      id,
      isResolved,
      isOutdated: false,
      path: 'app/models/report.rb',
      line: 20,
      originalLine: 20,
      diffSide: 'RIGHT',
      comments
    })
    return {
      summary: buildSamplePr({
        authorLogin: 'ken',
        reviewerStatuses: [{ login: 'bob', state: 'APPROVED', submittedAt: '2026-12-21T03:00:00Z' }]
      }),
      body: '',
      reviews: [
        {
          id: 'R1',
          databaseId: 1,
          authorLogin: 'dave',
          state: 'COMMENTED',
          body: '!ai review',
          submittedAt: '2026-12-21T00:10:00Z',
          url: 'https://github.com/acme/app/pull/1#pullrequestreview-1'
        },
        {
          id: 'R2',
          databaseId: 2,
          authorLogin: 'bob',
          state: 'APPROVED',
          body: '!ai',
          submittedAt: '2026-12-21T03:00:00Z',
          url: 'https://github.com/acme/app/pull/1#pullrequestreview-2'
        },
        {
          id: 'R3',
          databaseId: 3,
          authorLogin: 'carol',
          state: 'CHANGES_REQUESTED',
          body: '\n!AI review\n',
          submittedAt: '2026-12-21T03:30:00Z',
          url: 'https://github.com/acme/app/pull/1#pullrequestreview-3'
        }
      ],
      issueComments: [
        {
          id: 'IC1',
          databaseId: 201,
          authorLogin: 'ken',
          body: '  !ai review  ',
          createdAt: '2026-12-21T00:20:00Z',
          url: 'https://github.com/acme/app/pull/1#issuecomment-201'
        },
        {
          id: 'IC2',
          databaseId: 202,
          authorLogin: 'dave',
          body: '!AI',
          createdAt: '2026-12-21T00:30:00Z',
          url: 'https://github.com/acme/app/pull/1#issuecomment-202'
        },
        {
          id: 'IC3',
          databaseId: 203,
          authorLogin: 'alice',
          body: '以前は !ai review を実行しました。今回は手動で確認しています。',
          createdAt: '2026-12-21T02:00:00Z',
          url: 'https://github.com/acme/app/pull/1#issuecomment-203'
        }
      ],
      reviewThreads: [
        // トリガーしかない未解決スレッド
        thread('T1', false, [comment('C1', 101, 'ken', '!ai review', '2026-12-21T00:40:00Z', null)]),
        // トリガーで起票され、Bot がレビュー結果を返信したスレッド
        thread('T2', false, [
          comment('C2', 102, 'ken', '!ai review', '2026-12-21T01:00:00Z', null),
          comment('C3', 103, 'coderabbitai[bot]', 'nil の場合に例外が発生します。', '2026-12-21T01:05:00Z', 102)
        ]),
        // トリガーしかない解決済みスレッド
        thread('T3', true, [comment('C4', 104, 'dave', '!AI', '2026-12-21T01:20:00Z', null)])
      ],
      files: [],
      fetchedAt: 1000
    }
  }

  describe('AI レビューのトリガーコメントが全体コメント・レビュー・スレッドに混ざった PR 詳細を渡した場合', () => {
    test('トリガーだけの全体コメント・COMMENTED レビュー・スレッドを items から外し、実際のコメントだけを残すこと', () => {
      const tl = buildPrActivityTimeline(buildAiTriggerDetail(), { sortOrder: 'asc' })
      assert.deepEqual(
        tl.items.map((i) => i.id),
        ['th:T2', 'ic:IC3', 'rev:R2', 'rev:R3']
      )
      // 文の途中に !ai が出てくるだけのコメントは、本文を変えずに残す
      assert.equal(
        tl.items[1].body,
        '以前は !ai review を実行しました。今回は手動で確認しています。'
      )
    })

    test('承認と変更要求のレビューは、トリガーの本文を空にしたイベントとして残すこと', () => {
      const tl = buildPrActivityTimeline(buildAiTriggerDetail(), { sortOrder: 'asc' })
      const approved = tl.items.find((i) => i.id === 'rev:R2')
      const changesRequested = tl.items.find((i) => i.id === 'rev:R3')
      assert.ok(approved)
      assert.ok(changesRequested)
      assert.deepEqual(
        [approved.reviewState, approved.body, approved.tone],
        ['APPROVED', '', 'success']
      )
      assert.deepEqual(
        [changesRequested.reviewState, changesRequested.body, changesRequested.tone],
        ['CHANGES_REQUESTED', '', 'danger']
      )
    })

    test('トリガーで起票されたスレッドは、残った Bot の返信を起票コメントとして組み立て直すこと', () => {
      const tl = buildPrActivityTimeline(buildAiTriggerDetail(), { sortOrder: 'asc' })
      const item = tl.items[0]
      assert.equal(item.authorLogin, 'coderabbitai[bot]')
      assert.equal(item.rootComment?.id, 'C3')
      assert.equal(item.body, 'nil の場合に例外が発生します。')
      assert.equal(item.commentId, 'C3')
      assert.equal(item.timestampIso, '2026-12-21T01:05:00Z')
      assert.deepEqual(item.replies, [])
      assert.equal(item.replyCount, 0)
      assert.equal(item.commentCount, 1)
      assert.deepEqual(item.participantLogins, ['coderabbitai[bot]'])
      assert.equal(item.latestReplyIso, null)
    })

    test('トリガーしかないスレッドを未解決にも解決済みにも数えず、件数と参加者にトリガーの投稿者を含めないこと', () => {
      const tl = buildPrActivityTimeline(buildAiTriggerDetail(), { sortOrder: 'asc' })
      assert.equal(tl.unresolvedThreadCount, 1)
      assert.equal(tl.resolvedThreadCount, 0)
      assert.equal(tl.selfExplanatoryThreadCount, 0)
      assert.equal(tl.totalCount, 4)
      // ken と dave はトリガーしか投稿していないので、絞り込みチップに出さない
      assert.deepEqual(
        tl.participants.map((p) => `${p.login}:${p.eventCount}`).sort(),
        ['alice:1', 'bob:1', 'carol:1', 'coderabbitai[bot]:1']
      )
    })

    test('includeResolved: true でも、トリガーしかない解決済みスレッドを表示しないこと', () => {
      const tl = buildPrActivityTimeline(buildAiTriggerDetail(), {
        sortOrder: 'asc',
        includeResolved: true
      })
      assert.deepEqual(
        tl.items.map((i) => i.id),
        ['th:T2', 'ic:IC3', 'rev:R2', 'rev:R3']
      )
      assert.equal(tl.totalCount, 4)
    })

    test('トリガーしか投稿していないログインでの絞り込みを無効にして全件を返すこと', () => {
      const tl = buildPrActivityTimeline(buildAiTriggerDetail(), {
        sortOrder: 'asc',
        authorFilter: 'ken'
      })
      assert.equal(tl.activeAuthorFilter, null)
      assert.equal(tl.items.length, 4)
    })
  })
})

describe('findNotificationComments', () => {
  const review = (id: string, authorLogin: string, state: string, body: string, day: number) => ({
    id,
    databaseId: null,
    authorLogin,
    state,
    body,
    submittedAt: `2026-12-${day}T00:00:00Z`,
    url: ''
  })
  const threadComment = (id: string, reviewId: string) => ({
    id,
    reviewId,
    databaseId: null,
    authorLogin: 'bob',
    body: '確認してください',
    path: 'app/report.rb',
    line: 1,
    originalLine: 1,
    diffHunk: '',
    createdAt: '2026-12-21T00:00:00Z',
    url: '',
    replyToDatabaseId: null
  })
  const thread = (id: string, comments: ReturnType<typeof threadComment>[]) => ({
    id,
    isResolved: false,
    isOutdated: false,
    path: 'app/report.rb',
    line: 1,
    originalLine: 1,
    diffSide: 'RIGHT' as const,
    comments
  })
  const detail: PrDetailData = {
    summary: buildSamplePr({}),
    body: '',
    reviews: [
      review('APPROVED_NEW', 'alice', 'APPROVED', '', 22),
      review('APPROVED_OLD', 'alice', 'APPROVED', '', 20),
      review('CHANGES', 'bob', 'CHANGES_REQUESTED', '', 20),
      review('CHANGES_WITH_CODE', 'dave', 'CHANGES_REQUESTED', '', 20),
      review('WITH_BODY', 'bob', 'COMMENTED', '確認しました', 20),
      review('CODE_ONLY', 'bob', 'COMMENTED', '', 20)
    ],
    reviewThreads: [
      thread('T1', [threadComment('C1', 'OTHER'), threadComment('C2', 'CODE_ONLY')]),
      thread('T2', [threadComment('C3', 'CODE_ONLY')]),
      thread('T3', [threadComment('C4', 'CHANGES_WITH_CODE')])
    ],
    issueComments: [
      {
        id: 'ISSUE',
        databaseId: null,
        authorLogin: 'bob',
        body: '全体を確認しました',
        createdAt: '2026-12-21T00:00:00Z',
        url: ''
      }
    ],
    files: [],
    fetchedAt: 0
  }
  const find = (overrides: Partial<NotificationItem>) =>
    findNotificationComments(
      {
        id: 'n1',
        prKey: 'acme/app#1',
        repo: 'acme/app',
        prNumber: 1,
        prTitle: '',
        kind: 'commented',
        actor: 'bob',
        summary: '',
        createdAt: Date.parse('2026-12-21T00:00:00Z'),
        read: false,
        ...overrides
      },
      detail
    )

  describe('コメントの通知を渡した場合', () => {
    test('全体コメントと本文のあるレビューは、ID が一致するものを返すこと', () => {
      assert.deepEqual(find({ targetIds: ['ISSUE', 'WITH_BODY'] }), ['ISSUE', 'WITH_BODY'])
    })

    test('本文のないレビューは、そのレビューで送信したコードへのコメントをすべて返すこと', () => {
      assert.deepEqual(find({ targetIds: ['CODE_ONLY'] }), ['C2', 'C3'])
    })

    test('削除されて見つからないときは、空の配列を返すこと', () => {
      assert.deepEqual(find({ targetIds: ['DELETED'] }), [])
    })
  })

  describe('targetIds のない以前の通知を渡した場合', () => {
    test('通知の ID に含まれるコメントとレビューを返すこと', () => {
      assert.deepEqual(find({ id: 'notif:acme/app#1:comment:ic:ISSUE:1797981691080' }), ['ISSUE'])
      assert.deepEqual(find({ id: 'notif:acme/app#1:comment:rv:CODE_ONLY:1797981691080' }), [
        'C2',
        'C3'
      ])
    })

    test('件数の増加だけで検知した通知では、null を返すこと', () => {
      assert.equal(find({ id: 'notif:acme/app#1:comment:12:1797981691080' }), null)
    })
  })

  describe('承認または変更要求の通知を渡した場合', () => {
    const approved = { kind: 'approved', actor: 'Alice' } as const

    test('通知の作成時点で最新だった、同じ人の同じ種類のレビューを返すこと', () => {
      assert.deepEqual(find(approved), ['APPROVED_OLD'])
      const createdAt = Date.parse('2026-12-23T00:00:00Z')
      assert.deepEqual(find({ ...approved, createdAt }), ['APPROVED_NEW'])
      assert.deepEqual(find({ kind: 'changes_requested', actor: 'bob' }), ['CHANGES'])
    })

    test('レビューと一緒に送信したコードへのコメントも返すこと', () => {
      assert.deepEqual(find({ kind: 'changes_requested', actor: 'dave' }), [
        'CHANGES_WITH_CODE',
        'C4'
      ])
    })

    test('取り消されて見つからないときは、空の配列を返すこと', () => {
      assert.deepEqual(find({ kind: 'changes_requested', actor: 'alice' }), [])
    })
  })
})

describe('hasCommentByOthers', () => {
  // comments は「投稿者: 本文」の形で渡す
  const check = (comments: string[], viewerLogin = 'ken') =>
    hasCommentByOthers(
      comments.map((c) => {
        const [authorLogin, body] = c.split(': ')
        return { authorLogin, body }
      }),
      viewerLogin
    )

  describe('自分以外の人か Bot のコメントを含む場合', () => {
    test('起票者が自分でも他の人でも true を返すこと', () => {
      assert.equal(check(['bob: 直してください']), true)
      assert.equal(check(['bob: 直してください', 'ken: 直しました']), true)
      assert.equal(check(['ken: 解説', 'bob: 質問です']), true)
      assert.equal(check(['github-actions: 指摘', 'ken: 直しました']), true)
    })
  })

  describe('自分のコメントしかない場合', () => {
    test('ログインの大文字小文字を区別せず false を返すこと', () => {
      assert.equal(check(['ken: 解説']), false)
      assert.equal(check(['Ken: 解説', 'ken: 補足']), false)
      assert.equal(check(['ken: 解説'], 'Ken'), false)
    })
  })

  describe('他の人のコメントが AI レビューのトリガーだけの場合', () => {
    test('トリガーをコメントとして扱わず false を返すこと', () => {
      assert.equal(check(['ken: 解説', 'bob: !ai review']), false)
      assert.equal(check(['bob: !ai review']), false)
    })
  })

  describe('自分のログインが空の場合', () => {
    test('投稿者を自分と判定せず true を返すこと', () => {
      assert.equal(check(['ken: 解説'], ''), true)
    })
  })
})

describe('isPanelRequestTimeout', () => {
  describe('worker の応答を待つ間に、Orca がタイムアウトにした場合', () => {
    test('エラーの文面に関係なく true を返すこと', () => {
      for (const message of [
        'host did not answer',
        '[plugin:pr-reviews] pr.postComment timed out after 90000ms'
      ]) {
        assert.equal(isPanelRequestTimeout(hostError('timeout', message)), true)
      }
    })
  })

  describe('worker が、GitHub のタイムアウトのエラーを返した場合', () => {
    test('false を返すこと', () => {
      assert.equal(isPanelRequestTimeout(new Error('HTTP 504: Gateway Timeout')), false)
      assert.equal(isPanelRequestTimeout('gh がタイムアウトした'), false)
    })
  })
})

describe('takeClientRequestId', () => {
  describe('投稿できたことを確認できていない送信がある場合', () => {
    test('内容が変わったら別の ID を返し、前と同じ内容に戻したら、そのときと同じ ID を返すこと', () => {
      const unconfirmed: UnconfirmedPosts = {}
      const first = takeClientRequestId(unconfirmed, 'reply-thread:T1', '修正しました')
      assert.equal(takeClientRequestId(unconfirmed, 'reply-thread:T1', '修正しました'), first)

      const edited = takeClientRequestId(unconfirmed, 'reply-thread:T1', '修正しました。')
      assert.notEqual(edited, first)
      assert.equal(takeClientRequestId(unconfirmed, 'reply-thread:T1', '修正しました。'), edited)
      assert.equal(takeClientRequestId(unconfirmed, 'reply-thread:T1', '修正しました'), first)
    })

    test('別の入力欄からの送信には、内容が同じでも別の ID を返すこと', () => {
      const unconfirmed: UnconfirmedPosts = {}
      const first = takeClientRequestId(unconfirmed, 'reply-thread:T1', '修正しました')
      assert.notEqual(takeClientRequestId(unconfirmed, 'reply-thread:T2', '修正しました'), first)
      assert.equal(takeClientRequestId(unconfirmed, 'reply-thread:T1', '修正しました'), first)
    })
  })

  describe('入力欄の送信の記録を削除した場合', () => {
    test('内容が同じでも別の ID を返すこと', () => {
      const unconfirmed: UnconfirmedPosts = {}
      const first = takeClientRequestId(unconfirmed, 'reply-thread:T1', '修正しました')
      delete unconfirmed['reply-thread:T1']
      assert.notEqual(takeClientRequestId(unconfirmed, 'reply-thread:T1', '修正しました'), first)
    })
  })
})

describe('reviewContentKey', () => {
  const approval = {
    event: 'APPROVE',
    body: '',
    inlineComments: [],
    generalStackBodies: [],
    headOid: 'oid1'
  }
  const lineComment = { path: 'src/a.ts', line: 3, side: 'RIGHT', body: '確認してください' }

  describe('本文かコメントがある場合', () => {
    const reviews = [
      { ...approval, body: 'LGTM' },
      { ...approval, inlineComments: [lineComment] },
      { ...approval, generalStackBodies: ['確認してください'] }
    ]

    test('新しい commit が追加されても、同じ文字列を返すこと', () => {
      for (const review of reviews) {
        assert.equal(reviewContentKey({ ...review, headOid: 'oid2' }), reviewContentKey(review))
      }
    })

    test('種類、本文、行へのコメント、行のないコメントのどれが変わっても、別の文字列を返すこと', () => {
      const keys = [
        ...reviews,
        { ...approval, event: 'COMMENT', body: 'LGTM' },
        { ...approval, body: 'LGTM。' },
        { ...approval, inlineComments: [{ ...lineComment, line: 4 }] },
        { ...approval, inlineComments: [lineComment, lineComment] },
        { ...approval, generalStackBodies: ['確認しました'] }
      ].map(reviewContentKey)
      assert.equal(new Set(keys).size, keys.length)
    })
  })

  describe('本文もコメントもない承認の場合', () => {
    test('新しい commit が追加されたら、別の文字列を返すこと', () => {
      assert.equal(reviewContentKey({ ...approval }), reviewContentKey(approval))
      assert.notEqual(reviewContentKey({ ...approval, headOid: 'oid2' }), reviewContentKey(approval))
    })
  })
})

describe('isCiAiTriggerComment / stripCiAiTriggerComments', () => {
  describe('前後の空白を除くと !ai で始まる本文を渡した場合', () => {
    test('大文字小文字と、全角空白を含む前後の空白を区別せずトリガーと判定すること', () => {
      const triggers = [
        '!ai',
        '!AI',
        '!Ai review',
        '  !ai review \n',
        '\n!AI review\n',
        '!AI　review',
        '　!ai　',
        '\t!ai\treview',
        '!ai:run',
        '!ai: review',
        '!ai-review',
        '!ai\nreview this PR'
      ]
      for (const body of triggers) {
        assert.equal(isCiAiTriggerComment(body), true, JSON.stringify(body))
      }
    })
  })

  describe('!ai で始まらない本文、または !ai に英数字が続く本文を渡した場合', () => {
    test('トリガーと判定しないこと', () => {
      const nonTriggers = [
        '',
        '   ',
        '!aim',
        '!ai2',
        '!ai_review',
        '! ai review',
        'ai review',
        'LGTM! !ai review 済',
        '以前は !ai review を実行しました',
        '> !ai review',
        '`!ai review`'
      ]
      for (const body of nonTriggers) {
        assert.equal(isCiAiTriggerComment(body), false, JSON.stringify(body))
      }
    })

    test('本文が null や undefined でも例外を出さず false を返すこと', () => {
      assert.equal(isCiAiTriggerComment(null), false)
      assert.equal(isCiAiTriggerComment(undefined), false)
    })
  })

  describe('トリガーと実際のコメントが混ざったスレッドを渡した場合', () => {
    const buildThread = (bodies: string[]): PrDetailData['reviewThreads'][number] => ({
      id: 'T1',
      isResolved: false,
      isOutdated: false,
      path: 'app/models/report.rb',
      line: 3,
      originalLine: 3,
      diffSide: 'RIGHT',
      comments: bodies.map((body, idx) => ({
        id: `C${idx + 1}`,
        databaseId: 500 + idx,
        authorLogin: 'ken',
        body,
        path: 'app/models/report.rb',
        line: 3,
        originalLine: 3,
        diffHunk: '',
        createdAt: '2026-12-21T01:00:00Z',
        url: `https://github.com/acme/app/pull/1#discussion_r${500 + idx}`,
        replyToDatabaseId: idx === 0 ? null : 500
      }))
    })

    test('トリガーだけを取り除き、元のスレッドは書き換えないこと', () => {
      const thread = buildThread(['!ai review', '実際の指摘です。', '  !AI  ', '返信です。'])
      const stripped = stripCiAiTriggerComments(thread)
      assert.deepEqual(
        stripped.comments.map((c) => c.id),
        ['C2', 'C4']
      )
      assert.equal(stripped.id, 'T1')
      assert.equal(thread.comments.length, 4)
    })

    test('トリガーしかないスレッドは comments を空にして返すこと', () => {
      assert.deepEqual(stripCiAiTriggerComments(buildThread(['!ai review', '!ai'])).comments, [])
    })

    test('トリガーを含まないスレッドは同じオブジェクトをそのまま返すこと', () => {
      const thread = buildThread(['実際の指摘です。', '返信です。'])
      assert.equal(stripCiAiTriggerComments(thread), thread)
    })
  })
})

describe('extractReleaseRequestFromComments', () => {
  const SLACK_URL = 'https://onecareer.slack.com/archives/C04910V97PF/p1797889287219179'

  describe('PR の作成者が「リリース申請: URL」と全体コメントに書いている場合', () => {
    test('URL とコメントの投稿時刻を返すこと', () => {
      const result = extractReleaseRequestFromComments(
        [
          { author: { login: 'reviewer' }, body: 'LGTM です', createdAt: '2026-12-20T01:00:00Z' },
          {
            author: { login: 'axshia' },
            body: `リリース申請: ${SLACK_URL}`,
            createdAt: '2026-12-21T02:03:04Z'
          }
        ],
        'axshia'
      )
      assert.deepEqual(result, { url: SLACK_URL, commentedAt: '2026-12-21T02:03:04Z' })
    })

    test('ログイン名の大文字・小文字と前後の空白が違っても作成者として扱うこと', () => {
      const result = extractReleaseRequestFromComments(
        [{ authorLogin: 'Axshia', body: `リリース申請: ${SLACK_URL}`, createdAt: '2026-12-21T02:03:04Z' }],
        ' axshia '
      )
      assert.equal(result?.url, SLACK_URL)
    })

    test('URL の直後の句読点や閉じ括弧を URL に含めないこと', () => {
      const result = extractReleaseRequestFromComments(
        [
          {
            author: { login: 'axshia' },
            body: `リリース申請しました（${SLACK_URL}）。`,
            createdAt: '2026-12-21T02:03:04Z'
          }
        ],
        'axshia'
      )
      assert.equal(result?.url, SLACK_URL)
    })
  })

  describe('キーワードと URL を別の書き方で書いている場合', () => {
    test('キーワードの次の行に URL がある形から URL を返すこと', () => {
      const result = extractReleaseRequestFromComments(
        [
          {
            author: { login: 'axshia' },
            body: `リリース申請\n${SLACK_URL}\n\nよろしくお願いします。`,
            createdAt: '2026-12-21T02:03:04Z'
          }
        ],
        'axshia'
      )
      assert.equal(result?.url, SLACK_URL)
    })

    test('Markdown のリンク [リリース申請](URL) からリンク先を返すこと', () => {
      const result = extractReleaseRequestFromComments(
        [
          {
            author: { login: 'axshia' },
            body: `参考: https://example.com/spec\n\n[リリース申請](${SLACK_URL}) を出しました。`,
            createdAt: '2026-12-21T02:03:04Z'
          }
        ],
        'axshia'
      )
      assert.equal(result?.url, SLACK_URL)
    })

    test('HTML のリンク <a href="URL">リリース申請</a> からリンク先を返すこと', () => {
      const result = extractReleaseRequestFromComments(
        [
          {
            author: { login: 'axshia' },
            body: `<a href="${SLACK_URL}">リリース申請</a>`,
            createdAt: '2026-12-21T02:03:04Z'
          }
        ],
        'axshia'
      )
      assert.equal(result?.url, SLACK_URL)
    })

    test('キーワードより前にも URL があるときは、キーワードより後ろの URL を返すこと', () => {
      const result = extractReleaseRequestFromComments(
        [
          {
            author: { login: 'axshia' },
            body: `仕様: https://example.com/spec\nリリース申請: ${SLACK_URL}`,
            createdAt: '2026-12-21T02:03:04Z'
          }
        ],
        'axshia'
      )
      assert.equal(result?.url, SLACK_URL)
    })
  })

  describe('作成者がリリース申請を 2 回書いている場合', () => {
    const olderUrl = 'https://onecareer.slack.com/archives/C04910V97PF/p1797000000000001'
    const older = {
      author: { login: 'axshia' },
      body: `リリース申請: ${olderUrl}`,
      createdAt: '2026-12-19T00:00:00Z'
    }
    const newer = {
      author: { login: 'axshia' },
      body: `リリース申請: ${SLACK_URL}`,
      createdAt: '2026-12-21T02:03:04Z'
    }

    test('新しい方のコメントの URL と投稿時刻を返すこと', () => {
      assert.deepEqual(extractReleaseRequestFromComments([older, newer], 'axshia'), {
        url: SLACK_URL,
        commentedAt: '2026-12-21T02:03:04Z'
      })
    })

    test('コメントが新しい順に並んでいても、投稿時刻が新しい方を返すこと', () => {
      assert.equal(extractReleaseRequestFromComments([newer, older], 'axshia')?.url, SLACK_URL)
    })
  })

  describe('リリース申請として扱わないコメントしかない場合', () => {
    test('作成者以外が書いた「リリース申請: URL」では null を返すこと', () => {
      const result = extractReleaseRequestFromComments(
        [
          {
            author: { login: 'reviewer' },
            body: `リリース申請: ${SLACK_URL}`,
            createdAt: '2026-12-21T02:03:04Z'
          }
        ],
        'axshia'
      )
      assert.equal(result, null)
    })

    test('キーワードがなく URL だけのコメントでは null を返すこと', () => {
      const result = extractReleaseRequestFromComments(
        [{ author: { login: 'axshia' }, body: `スレッド: ${SLACK_URL}`, createdAt: '2026-12-21T02:03:04Z' }],
        'axshia'
      )
      assert.equal(result, null)
    })

    test('キーワードだけで URL がないコメントでは null を返すこと', () => {
      const result = extractReleaseRequestFromComments(
        [
          {
            author: { login: 'axshia' },
            body: 'リリース申請はこのあと出します。',
            createdAt: '2026-12-21T02:03:04Z'
          }
        ],
        'axshia'
      )
      assert.equal(result, null)
    })

    test('キーワードが引用（>）の中にしかないコメントでは null を返すこと', () => {
      const result = extractReleaseRequestFromComments(
        [
          {
            author: { login: 'axshia' },
            body: `> リリース申請: ${SLACK_URL}\n\nこちらは別の PR の話です。`,
            createdAt: '2026-12-21T02:03:04Z'
          }
        ],
        'axshia'
      )
      assert.equal(result, null)
    })

    test('キーワードがコードブロックの中にしかないコメントでは null を返すこと', () => {
      const result = extractReleaseRequestFromComments(
        [
          {
            author: { login: 'axshia' },
            body: ['書式の例:', '```', `リリース申請: ${SLACK_URL}`, '```'].join('\n'),
            createdAt: '2026-12-21T02:03:04Z'
          }
        ],
        'axshia'
      )
      assert.equal(result, null)
    })

    test('PR の作成者のログイン名が空のときは null を返すこと', () => {
      const result = extractReleaseRequestFromComments(
        [{ author: { login: '' }, body: `リリース申請: ${SLACK_URL}`, createdAt: '2026-12-21T02:03:04Z' }],
        ''
      )
      assert.equal(result, null)
    })

    test('http / https 以外のスキームの URL しかないコメントでは null を返すこと', () => {
      const result = extractReleaseRequestFromComments(
        [
          {
            author: { login: 'axshia' },
            body: 'リリース申請: slack://channel?team=T1&id=C04910V97PF',
            createdAt: '2026-12-21T02:03:04Z'
          }
        ],
        'axshia'
      )
      assert.equal(result, null)
    })
  })
})

describe('filterMyPrs / filterReleaseRequestedPrs / hasReleaseRequestedPrs / computeTabBadges', () => {
  const authorRoles = {
    isAuthor: true,
    isAssigned: false,
    isReviewRequested: false,
    isReviewedByMe: false
  }
  const releaseRequest = {
    url: 'https://onecareer.slack.com/archives/C04910V97PF/p1797889287219179',
    commentedAt: '2026-12-21T02:03:04Z'
  }
  const viewedUnread = {
    neverViewed: false,
    unreadEventCount: 0,
    isUnread: false,
    hasNewApproval: false,
    hasNewChangesRequested: false,
    hasNewComment: false,
    hasNewReviewRequest: false,
    hasAiAlert: false
  }

  describe('リリース申請していない自分の PR 2件・申請済みの自分の PR 1件・他人の PR 1件がある場合', () => {
    const prs: PrSummaryCard[] = [
      buildSamplePr({
        key: 'acme/app#1',
        title: 'feat: plain one',
        authorLogin: 'axshia',
        roles: authorRoles,
        unread: viewedUnread
      }),
      buildSamplePr({
        key: 'acme/app#2',
        title: 'feat: plain two',
        authorLogin: 'axshia',
        roles: authorRoles,
        unread: { ...viewedUnread, unreadEventCount: 3, isUnread: true }
      }),
      buildSamplePr({
        key: 'acme/app#3',
        title: 'feat: releasing',
        authorLogin: 'axshia',
        roles: authorRoles,
        releaseRequest,
        unread: { ...viewedUnread, neverViewed: true, isUnread: true }
      }),
      // 他人の PR に releaseRequest が付いていても、自分の PR ではないのでどちらのタブにも出さない
      buildSamplePr({ key: 'acme/app#4', title: 'feat: others', releaseRequest })
    ]

    test('filterMyPrs は申請していない自分の PR だけを返すこと', () => {
      assert.deepEqual(
        filterMyPrs(prs, '').map((pr) => pr.key),
        ['acme/app#1', 'acme/app#2']
      )
    })

    test('filterReleaseRequestedPrs は申請済みの自分の PR だけを返すこと', () => {
      assert.deepEqual(
        filterReleaseRequestedPrs(prs, '').map((pr) => pr.key),
        ['acme/app#3']
      )
    })

    test('どの自分の PR も 2 つのタブの片方にだけ入ること', () => {
      const mineKeys = filterMyPrs(prs, '').map((pr) => pr.key)
      const releaseKeys = filterReleaseRequestedPrs(prs, '').map((pr) => pr.key)
      assert.equal(mineKeys.filter((key) => releaseKeys.includes(key)).length, 0)
      assert.equal(mineKeys.length + releaseKeys.length, 3)
    })

    test('isReleaseRequestedPr は申請済みの自分の PR でだけ true を返すこと', () => {
      assert.deepEqual(
        prs.map((pr) => isReleaseRequestedPr(pr)),
        [false, false, true, false]
      )
    })

    test('hasReleaseRequestedPrs は true を返すこと', () => {
      assert.equal(hasReleaseRequestedPrs(prs), true)
    })

    test('検索で絞り込むと、それぞれのタブの中だけで絞り込むこと', () => {
      assert.deepEqual(
        filterMyPrs(prs, 'releasing').map((pr) => pr.key),
        []
      )
      assert.deepEqual(
        filterReleaseRequestedPrs(prs, 'releasing').map((pr) => pr.key),
        ['acme/app#3']
      )
      assert.deepEqual(
        filterReleaseRequestedPrs(prs, 'plain').map((pr) => pr.key),
        []
      )
    })

    test('computeTabBadges は自分の PR の件数と申請中の件数を重複させずに分けて返すこと', () => {
      const badges = computeTabBadges(prs, { includeApprovedByMe: false, includeDrafts: false })
      assert.deepEqual(badges.mine, { count: 2, hasUnread: true })
      assert.deepEqual(badges.release, { count: 1, hasUnread: true })
    })

    test('resolveEffectiveLeftTab は release をそのまま返すこと', () => {
      assert.equal(resolveEffectiveLeftTab('release', prs), 'release')
    })
  })

  describe('リリース申請済みの自分の PR が 1 件もない場合', () => {
    const prs: PrSummaryCard[] = [
      buildSamplePr({ key: 'acme/app#1', authorLogin: 'axshia', roles: authorRoles }),
      // url が空の releaseRequest は申請として扱わない
      buildSamplePr({
        key: 'acme/app#2',
        authorLogin: 'axshia',
        roles: authorRoles,
        releaseRequest: { url: '', commentedAt: '' }
      }),
      buildSamplePr({ key: 'acme/app#3', releaseRequest })
    ]

    test('hasReleaseRequestedPrs は false を返すこと', () => {
      assert.equal(hasReleaseRequestedPrs(prs), false)
    })

    test('filterReleaseRequestedPrs は空を返し、filterMyPrs は自分の PR をすべて返すこと', () => {
      assert.deepEqual(filterReleaseRequestedPrs(prs, ''), [])
      assert.deepEqual(
        filterMyPrs(prs, '').map((pr) => pr.key),
        ['acme/app#1', 'acme/app#2']
      )
    })

    test('computeTabBadges は申請中の件数を 0 で返すこと', () => {
      const badges = computeTabBadges(prs, { includeApprovedByMe: false, includeDrafts: false })
      assert.deepEqual(badges.release, { count: 0, hasUnread: false })
      assert.equal(badges.mine.count, 2)
    })

    test('resolveEffectiveLeftTab は release を mine に読み替え、他のタブはそのまま返すこと', () => {
      assert.equal(resolveEffectiveLeftTab('release', prs), 'mine')
      assert.equal(resolveEffectiveLeftTab('inbox', prs), 'inbox')
      assert.equal(resolveEffectiveLeftTab('mine', prs), 'mine')
      assert.equal(resolveEffectiveLeftTab('presets', prs), 'presets')
    })
  })
})

describe('selectPrimaryPresetForRepo', () => {
  function buildPreset(overrides: Partial<RepoReviewerPreset>): RepoReviewerPreset {
    return { id: 'preset-1', repo: 'acme/app', label: 'チーム全員', reviewers: ['A'], ...overrides }
  }

  describe('リポジトリに合うプリセットが 1 件もない場合', () => {
    test('null を返すこと', () => {
      assert.equal(selectPrimaryPresetForRepo([], 'acme/app'), null)
      assert.equal(
        selectPrimaryPresetForRepo([buildPreset({ repo: 'acme/other' })], 'acme/app'),
        null
      )
    })
  })

  describe('リポジトリ指定のプリセットと * のプリセットの両方がある場合', () => {
    test('並び順が後でもリポジトリ指定のプリセットを返すこと', () => {
      const presets = [
        buildPreset({ id: 'wild', repo: '*', label: 'デフォルトレビュアー' }),
        buildPreset({ id: 'exact', repo: 'Acme/App', label: 'チーム全員' })
      ]
      assert.equal(selectPrimaryPresetForRepo(presets, 'acme/app')?.id, 'exact')
    })
  })

  describe('リポジトリ指定のプリセットが複数ある場合', () => {
    test('ラベルが「デフォルトレビュアー」のプリセットを返すこと', () => {
      const presets = [
        buildPreset({ id: 'first', label: 'チーム全員' }),
        buildPreset({ id: 'default', label: ' デフォルトレビュアー ' })
      ]
      assert.equal(selectPrimaryPresetForRepo(presets, 'acme/app')?.id, 'default')
    })

    test('「デフォルトレビュアー」がなければ先頭のプリセットを返すこと', () => {
      const presets = [
        buildPreset({ id: 'first', label: 'チーム全員' }),
        buildPreset({ id: 'second', label: 'QA' })
      ]
      assert.equal(selectPrimaryPresetForRepo(presets, 'acme/app')?.id, 'first')
    })
  })

  describe('* のプリセットしかない場合', () => {
    test('* の中でラベルが「デフォルトレビュアー」のプリセットを返すこと', () => {
      const presets = [
        buildPreset({ id: 'wild-first', repo: '*', label: 'チーム全員' }),
        buildPreset({ id: 'wild-default', repo: '*', label: 'デフォルトレビュアー' })
      ]
      assert.equal(selectPrimaryPresetForRepo(presets, 'acme/app')?.id, 'wild-default')
    })
  })
})

describe('resolveDefaultReviewerPresetAction', () => {
  const authorRoles = {
    isAuthor: true,
    isAssigned: true,
    isReviewRequested: false,
    isReviewedByMe: false
  }
  const defaultPreset: RepoReviewerPreset = {
    id: 'preset-default',
    repo: 'acme/app',
    label: 'デフォルトレビュアー',
    reviewers: ['A', 'B', 'C', 'D']
  }

  // 自分（axshia）が作成した PR。レビュアーの状態だけをテストごとに差し替える
  function buildAuthoredPr(overrides: Partial<PrSummaryCard>): PrSummaryCard {
    return buildSamplePr({
      authorLogin: 'axshia',
      roles: authorRoles,
      requestedReviewers: [],
      reviewerStatuses: [],
      myReviewState: null,
      ...overrides
    })
  }

  describe('プリセットのメンバーが 1 人も依頼・レビューされていない場合', () => {
    test('none_assigned を返し、全員を未アサインとして「デフォルトレビュアーをセット」を出すこと', () => {
      const action = resolveDefaultReviewerPresetAction(
        buildAuthoredPr({}),
        [defaultPreset],
        'acme/app',
        'axshia'
      )
      assert.equal(action.kind, 'none_assigned')
      assert.deepEqual(action.missingReviewers, ['A', 'B', 'C', 'D'])
      assert.deepEqual(action.assignedReviewers, [])
      assert.equal(action.preset.id, 'preset-default')
      assert.equal(action.buttonLabel, 'デフォルトレビュアーをセット')
      assert.equal(action.pendingLabel, 'セット中...')
      assert.equal(action.tooltip, 'デフォルトレビュアーを一括セット: @A, @B, @C, @D')
    })

    test('プリセット外の bot がコメントしていても none_assigned のままであること', () => {
      const action = resolveDefaultReviewerPresetAction(
        buildAuthoredPr({
          reviewerStatuses: [
            { login: 'github-actions', state: 'COMMENTED', submittedAt: null, isBot: true }
          ]
        }),
        [defaultPreset],
        'acme/app',
        'axshia'
      )
      assert.equal(action.kind, 'none_assigned')
      assert.deepEqual(action.missingReviewers, ['A', 'B', 'C', 'D'])
    })

    test('プリセットに PR の作成者が入っていても、作成者を対象から外して none_assigned を返すこと', () => {
      const action = resolveDefaultReviewerPresetAction(
        buildAuthoredPr({}),
        [{ ...defaultPreset, reviewers: ['A', 'Axshia', 'B', 'C', 'D'] }],
        'acme/app',
        'axshia'
      )
      assert.equal(action.kind, 'none_assigned')
      assert.deepEqual(action.eligibleReviewers, ['A', 'B', 'C', 'D'])
      assert.deepEqual(action.missingReviewers, ['A', 'B', 'C', 'D'])
    })

    test('プリセットの空文字と大文字・小文字違いの重複を除き、最初に出た表記で返すこと', () => {
      const action = resolveDefaultReviewerPresetAction(
        buildAuthoredPr({}),
        [{ ...defaultPreset, reviewers: [' A ', '', 'a', 'B', '  ', 'b'] }],
        'acme/app',
        'axshia'
      )
      assert.deepEqual(action.eligibleReviewers, ['A', 'B'])
    })
  })

  describe('プリセットのメンバー全員が依頼中・承認済み・コメント済み・変更要求済みのどれかである場合', () => {
    test('hidden を返し、未アサインを 0 人とすること', () => {
      const action = resolveDefaultReviewerPresetAction(
        buildAuthoredPr({
          requestedReviewers: ['A'],
          reviewerStatuses: [
            { login: 'A', state: 'PENDING', submittedAt: null },
            { login: 'B', state: 'APPROVED', submittedAt: '2026-12-21T00:00:00Z' },
            { login: 'C', state: 'COMMENTED', submittedAt: '2026-12-21T00:00:00Z' },
            { login: 'D', state: 'CHANGES_REQUESTED', submittedAt: '2026-12-21T00:00:00Z' }
          ]
        }),
        [defaultPreset],
        'acme/app',
        'axshia'
      )
      assert.equal(action.kind, 'hidden')
      assert.equal(action.preset?.id, 'preset-default')
      assert.deepEqual(action.assignedReviewers, ['A', 'B', 'C', 'D'])
      assert.deepEqual(action.missingReviewers, [])
    })

    test('requestedReviewers だけに全員が入っている場合も hidden を返すこと', () => {
      const action = resolveDefaultReviewerPresetAction(
        buildAuthoredPr({ requestedReviewers: ['A', 'B', 'C', 'D'] }),
        [defaultPreset],
        'acme/app',
        'axshia'
      )
      assert.equal(action.kind, 'hidden')
    })

    test('reviewerStatuses だけに全員が入っている場合（DISMISSED を含む）も hidden を返すこと', () => {
      const action = resolveDefaultReviewerPresetAction(
        buildAuthoredPr({
          reviewerStatuses: [
            { login: 'A', state: 'APPROVED', submittedAt: '2026-12-21T00:00:00Z' },
            { login: 'B', state: 'DISMISSED', submittedAt: '2026-12-21T00:00:00Z' },
            { login: 'C', state: 'PENDING', submittedAt: null },
            { login: 'D', state: 'COMMENTED', submittedAt: '2026-12-21T00:00:00Z' }
          ]
        }),
        [defaultPreset],
        'acme/app',
        'axshia'
      )
      assert.equal(action.kind, 'hidden')
    })
  })

  describe('プリセット ABCD のうち A が承認済み・B が依頼中で、C と D が未アサインの場合', () => {
    const action = resolveDefaultReviewerPresetAction(
      buildAuthoredPr({
        // GitHub が返すログイン名の大文字・小文字がプリセットと違っても同じ人として扱う
        requestedReviewers: ['b'],
        reviewerStatuses: [{ login: 'A', state: 'APPROVED', submittedAt: '2026-12-21T00:00:00Z' }]
      }),
      [defaultPreset],
      'acme/app',
      'axshia'
    )

    test('partial_assigned を返し、未アサインを C と D だけにすること', () => {
      assert.equal(action.kind, 'partial_assigned')
      assert.deepEqual(action.assignedReviewers, ['A', 'B'])
      assert.deepEqual(action.missingReviewers, ['C', 'D'])
    })

    test('ボタンの文言を「残りのレビュアーを追加 (2名)」にし、ツールチップに追加される人を出すこと', () => {
      if (action.kind === 'hidden') {
        assert.ok(false, 'hidden ではないこと')
        return
      }
      assert.equal(action.buttonLabel, '残りのレビュアーを追加 (2名)')
      assert.equal(action.pendingLabel, '追加中...')
      assert.equal(action.tooltip, '未アサインのデフォルトレビュアーを追加 (2名): @C, @D')
    })
  })

  describe('ボタンを出さない PR・プリセットの場合', () => {
    test('自分が作成者ではない PR では、プリセットを選ばずに hidden を返すこと', () => {
      const action = resolveDefaultReviewerPresetAction(
        buildSamplePr({ authorLogin: 'ken' }),
        [defaultPreset],
        'acme/app',
        'axshia'
      )
      assert.deepEqual(action, {
        kind: 'hidden',
        preset: null,
        eligibleReviewers: [],
        assignedReviewers: [],
        missingReviewers: []
      })
    })

    test('リポジトリに合うプリセットがない場合は hidden を返すこと', () => {
      const action = resolveDefaultReviewerPresetAction(
        buildAuthoredPr({}),
        [{ ...defaultPreset, repo: 'acme/other' }],
        'acme/app',
        'axshia'
      )
      assert.equal(action.kind, 'hidden')
      assert.equal(action.preset, null)
    })

    test('プリセットのメンバーが PR の作成者だけの場合は hidden を返すこと', () => {
      const action = resolveDefaultReviewerPresetAction(
        buildAuthoredPr({}),
        [{ ...defaultPreset, reviewers: ['axshia', 'AXSHIA'] }],
        'acme/app',
        'axshia'
      )
      assert.equal(action.kind, 'hidden')
      assert.equal(action.preset?.id, 'preset-default')
      assert.deepEqual(action.eligibleReviewers, [])
    })
  })

  describe('リポジトリ指定のプリセットと * のプリセットでメンバーが違う場合', () => {
    test('リポジトリ指定のプリセットのメンバーで判定すること', () => {
      const action = resolveDefaultReviewerPresetAction(
        buildAuthoredPr({ requestedReviewers: ['X', 'Y'] }),
        [
          { id: 'wild', repo: '*', label: 'デフォルトレビュアー', reviewers: ['X', 'Y'] },
          { ...defaultPreset, reviewers: ['A', 'B'] }
        ],
        'acme/app',
        'axshia'
      )
      assert.equal(action.kind, 'none_assigned')
      assert.equal(action.preset?.id, 'preset-default')
      assert.deepEqual(action.missingReviewers, ['A', 'B'])
    })
  })
})

describe('resolveReviewerSetupActions', () => {
  const preset: RepoReviewerPreset = {
    id: 'preset-default',
    repo: 'acme/app',
    label: 'デフォルトレビュアー',
    reviewers: ['A', 'B', 'C']
  }

  function resolveFor(overrides: Partial<PrSummaryCard>, presets = [preset]) {
    const pr = buildSamplePr({
      authorLogin: 'axshia',
      roles: { isAuthor: true, isAssigned: true, isReviewRequested: false, isReviewedByMe: false },
      requestedReviewers: [],
      reviewerStatuses: [],
      ...overrides
    })
    return resolveReviewerSetupActions(
      pr,
      resolveDefaultReviewerPresetAction(pr, presets, pr.repo, 'axshia')
    )
  }
  const kindAndLabel = (actions: ReturnType<typeof resolveFor>) =>
    actions.map((a) => [a.kind, a.label])

  describe('Open の PR の場合', () => {
    test('レビュアーが未アサインなら、「デフォルトレビュアーをセット」だけを返すこと', () => {
      const actions = resolveFor({ isDraft: false })
      assert.deepEqual(kindAndLabel(actions), [['set_only', 'デフォルトレビュアーをセット']])
      assert.equal(actions[0]?.markReady, false)
    })

    test('レビュアー全員がアサイン済みなら、操作を返さないこと', () => {
      assert.deepEqual(resolveFor({ isDraft: false, requestedReviewers: ['A', 'B', 'C'] }), [])
    })
  })

  describe('Draft の PR の場合', () => {
    test('レビュアーが未アサインなら、オープンとレビュアーのセットをまとめた操作を先頭にし、個別の操作を続けて返すこと', () => {
      const actions = resolveFor({ isDraft: true })
      assert.deepEqual(kindAndLabel(actions), [
        ['open_and_set', 'PRオープンしてレビュアーをセット'],
        ['set_only', 'デフォルトレビュアーだけをセット'],
        ['open_only', 'PRオープンだけ']
      ])
      // 「レビュアーだけをセット」で Draft が解除されると、レビューに出す前の PR が公開されてしまう
      assert.deepEqual(
        actions.map((a) => [a.markReady, a.presetId]),
        [
          [true, 'preset-default'],
          [false, 'preset-default'],
          [true, null]
        ]
      )
      assert.equal(
        actions[0]?.tooltip,
        'Draft を解除してから、デフォルトレビュアーを一括セット: @A, @B, @C'
      )
    })

    test('レビュアーの一部がアサイン済みなら、残りの人数を操作の文言に含めること', () => {
      const actions = resolveFor({ isDraft: true, requestedReviewers: ['A'] })
      assert.deepEqual(kindAndLabel(actions), [
        ['open_and_set', 'PRオープンして残りのレビュアーを追加 (2名)'],
        ['set_only', '残りのレビュアーだけを追加 (2名)'],
        ['open_only', 'PRオープンだけ']
      ])
      assert.deepEqual(
        actions.map((a) => a.isPartial),
        [true, true, false]
      )
    })

    test('レビュアー全員がアサイン済み、またはプリセットがないなら、「PRオープン」だけを返すこと', () => {
      const expected = [['open_only', 'PRオープン']]
      assert.deepEqual(
        kindAndLabel(resolveFor({ isDraft: true, requestedReviewers: ['A', 'B', 'C'] })),
        expected
      )
      assert.deepEqual(kindAndLabel(resolveFor({ isDraft: true }, [])), expected)
    })

    test('自分が作成した PR でなければ、操作を返さないこと', () => {
      const roles = {
        isAuthor: false,
        isAssigned: false,
        isReviewRequested: true,
        isReviewedByMe: false
      }
      assert.deepEqual(resolveFor({ isDraft: true, authorLogin: 'ken', roles }), [])
    })
  })
})

describe('buildCompactedFileTree / detectFileIconKind', () => {
  describe('単一子ディレクトリが連続するパスと複数言語ファイルが混在する場合', () => {
    test('単一子フォルダを a/b/c 形式に連結してファイル数を集計し拡張子別の種別アイコンを判定すること', () => {
      const files: PrChangedFile[] = [
        {
          filename: 'app/controllers/api/v1/users_controller.rb',
          status: 'modified',
          additions: 12,
          deletions: 3,
          changes: 15,
          patchChunks: []
        },
        {
          filename: 'app/controllers/api/v1/posts_controller.rb',
          status: 'added',
          additions: 30,
          deletions: 0,
          changes: 30,
          patchChunks: []
        },
        {
          filename: 'spec/requests/users_spec.rb',
          status: 'modified',
          additions: 20,
          deletions: 1,
          changes: 21,
          patchChunks: []
        },
        {
          filename: 'README.md',
          status: 'modified',
          additions: 2,
          deletions: 0,
          changes: 2,
          patchChunks: []
        }
      ]

      const tree = buildCompactedFileTree(files)
      assert.equal(tree.length, 3)
      assert.equal(tree[0].kind, 'dir')
      if (tree[0].kind === 'dir') {
        assert.equal(tree[0].name, 'app/controllers/api/v1')
        assert.equal(tree[0].fileCount, 2)
      }
      assert.equal(tree[1].kind, 'dir')
      if (tree[1].kind === 'dir') {
        assert.equal(tree[1].name, 'spec/requests')
        assert.equal(tree[1].fileCount, 1)
      }
      assert.equal(tree[2].kind, 'file')

      assert.equal(detectFileIconKind('app/models/user.rb'), 'ruby')
      assert.equal(detectFileIconKind('spec/models/user_spec.rb'), 'test')
      assert.equal(detectFileIconKind('src/components/Card.tsx'), 'tsx')
      assert.equal(detectFileIconKind('config/database.yml'), 'yaml')
      assert.match(renderFileTypeIconSvg('app/models/user.rb'), /^<svg /)
      assert.match(renderFileTypeIconSvg('index.html'), /&lt;&gt;/)
      assert.ok(!renderFileTypeIconSvg('test').includes('22c55e'))

      assert.equal(
        resolveChangedFileByAiPath(files, './app/controllers/api/v1/users_controller.rb:L42')
          ?.filename,
        'app/controllers/api/v1/users_controller.rb'
      )
      assert.equal(resolveChangedFileByAiPath(files, 'nonexistent/file.rb'), null)
    })
  })
})

describe('renderSafeMarkdownHtml / computeStatusBarState', () => {
  describe('HTML コメント・XSS タグ・コード付きリンクラベル・括弧囲み裸 URL を含む Markdown を渡した場合', () => {
    test('script タグを無害化しコード付きリンクと裸 URL を正確に構造化してステータスバーが branch アイコンを使わないこと', () => {
      const md = [
        '<!-- PR テンプレートの説明コメント -->',
        '## 変更概要',
        '- [x] [`UserPolicy#allow?`](https://www.notion.so/acme/Spec-123) の権限判定を修正',
        '参照: <https://example.com/docs> / "https://example.com/quoted"',
        '<script>alert(1)</script>'
      ].join('\n')

      const html = renderSafeMarkdownHtml(md)
      assert.ok(!html.includes('PR テンプレートの説明コメント'))
      assert.ok(!html.includes('TOK_'))
      assert.ok(!html.includes('<script>'))
      assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
      assert.ok(html.includes('<h3 class="md-h md-h2">変更概要</h3>'))
      assert.ok(
        html.includes(
          'data-external-url="https://www.notion.so/acme/Spec-123"><code class="md-code lang-ruby"><span class="tok-typ">UserPolicy</span>#<span class="tok-fn">allow?</span></code></a>'
        )
      )
      assert.ok(html.includes('data-external-url="https://example.com/docs"'))
      assert.ok(html.includes('data-external-url="https://example.com/quoted"'))

      const waitingBar = computeStatusBarState({
        prs: [buildSamplePr({ myReviewState: 'PENDING' })],
        notifications: [],
        activeJobsCount: 0
      })
      assert.equal(waitingBar.icon, 'bell')

      const idleBar = computeStatusBarState({
        prs: [buildSamplePr({ myReviewState: 'APPROVED' })],
        notifications: [],
        activeJobsCount: 0
      })
      assert.equal(idleBar.icon, 'check')
    })
  })
})

describe('renderSafeMarkdownHtml の HTML タグと画像', () => {
  const IMG_PLACEHOLDER =
    'src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"'

  /**
   * 生成された HTML に、許可した要素と属性以外が含まれていないことを確かめる。
   * 入力由来の `<` はエスケープされている前提なので、残ったタグを正規表現で列挙して検査できる。
   */
  function assertOnlyAllowedMarkup(html: string): void {
    const allowedAttrsByTag: Record<string, string[]> = {
      a: ['href', 'role', 'tabindex', 'class', 'data-external-url'],
      img: ['class', 'src', 'data-remote-src', 'alt', 'width', 'height'],
      span: ['class'],
      p: ['class'],
      h2: ['class'],
      h3: ['class'],
      h4: ['class'],
      h5: ['class'],
      div: ['class'],
      table: ['class'],
      thead: [],
      tbody: [],
      tr: [],
      th: [],
      td: [],
      ul: ['class'],
      ol: ['class'],
      li: ['class'],
      blockquote: ['class'],
      pre: ['class'],
      code: ['class'],
      details: ['class', 'open'],
      summary: ['class'],
      hr: ['class'],
      br: [],
      strong: [],
      em: [],
      sub: [],
      sup: [],
      del: [],
      s: [],
      kbd: []
    }
    const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^<>]*)?)\/?>/g
    let m: RegExpExecArray | null
    while ((m = tagRe.exec(html)) !== null) {
      const name = m[1]
      const allowedAttrs = allowedAttrsByTag[name]
      assert.ok(allowedAttrs, `許可していないタグ <${name}> が出力された: ${html}`)
      const attrRe = /([a-zA-Z-]+)(?:="([^"]*)")?/g
      let a: RegExpExecArray | null
      while ((a = attrRe.exec(m[2])) !== null) {
        assert.ok(
          allowedAttrs.includes(a[1]),
          `<${name}> に許可していない属性 ${a[1]} が出力された: ${html}`
        )
        if (name === 'a' && a[1] === 'href') assert.equal(a[2], '#')
        if (name === 'img' && a[1] === 'src') assert.ok((a[2] || '').startsWith('data:image/gif;base64,'))
        if (a[1] === 'data-external-url' || a[1] === 'data-remote-src') {
          assert.ok(/^https?:\/\//.test(a[2] || ''), `http(s) 以外の URL が出力された: ${html}`)
        }
      }
    }
    // エスケープされなかった `<` は、上で検査したタグの開始だけになる
    assert.equal(html.replace(tagRe, '').includes('<'), false, `タグ以外の < が残っている: ${html}`)
  }

  describe('http(s) の href を持つ <a> タグを渡した場合', () => {
    test('実体参照をデコードした URL を data-external-url に持つ ext-link として描画すること', () => {
      const html = renderSafeMarkdownHtml('<a href="https://example.com/a?x=1&amp;y=2">リンク</a>')
      assert.equal(
        html,
        '<p class="md-p"><a href="#" role="link" tabindex="0" class="ext-link" data-external-url="https://example.com/a?x=1&amp;y=2">リンク</a></p>'
      )
    })

    test('引用符なし・単一引用符の href もリンクにし、<a> の入れ子は外側だけをリンクにすること', () => {
      const html = renderSafeMarkdownHtml(
        "<a href=https://example.com/unquoted>u</a> <a href='https://a.example'>a <a href=\"https://b.example\">b</a> c</a>"
      )
      assert.ok(html.includes('data-external-url="https://example.com/unquoted">u</a>'))
      assert.ok(html.includes('data-external-url="https://a.example">a b</a> c'))
      assert.ok(!html.includes('https://b.example'))
      assertOnlyAllowedMarkup(html)
    })
  })

  describe('<img> タグまたは Markdown の画像記法を渡した場合', () => {
    test('src を 1x1 のプレースホルダーにし、元 URL を data-remote-src に退避した md-img として描画すること', () => {
      const html = renderSafeMarkdownHtml(
        '<img src="https://github.com/user-attachments/assets/abc.png" width="400" alt="スクショ" />'
      )
      assert.equal(
        html,
        `<p class="md-p"><span class="md-img-wrap"><img class="md-img" ${IMG_PLACEHOLDER} data-remote-src="https://github.com/user-attachments/assets/abc.png" alt="スクショ" width="400" /></span></p>`
      )
    })

    test('![alt](url) をリンクより先に画像として描画し、リンクで包んだバッジ画像も保つこと', () => {
      const plain = renderSafeMarkdownHtml('![図](https://example.com/pic.png)')
      assert.equal(
        plain,
        `<p class="md-p"><span class="md-img-wrap"><img class="md-img" ${IMG_PLACEHOLDER} data-remote-src="https://example.com/pic.png" alt="図" /></span></p>`
      )

      const badge = renderSafeMarkdownHtml(
        '[![badge](https://example.com/b.png)](https://example.com/ci)'
      )
      assert.ok(
        badge.includes(
          `data-external-url="https://example.com/ci"><span class="md-img-wrap"><img class="md-img" ${IMG_PLACEHOLDER} data-remote-src="https://example.com/b.png" alt="badge" /></span></a>`
        )
      )
    })

    test('1〜1200 の範囲外の width / height と、http(s) 以外の src を持つ画像を無効にすること', () => {
      const oversized = renderSafeMarkdownHtml(
        '<p align="center"><img src="https://example.com/a.png" width="9999" height="20"></p>'
      )
      assert.ok(!oversized.includes('width='))
      assert.ok(oversized.includes('height="20"'))
      assert.ok(!oversized.includes('align'))

      const relative = renderSafeMarkdownHtml('<img src="/local/secret.png"> <img src="data:image/svg+xml,x">')
      assert.ok(!relative.includes('<img'))
      assert.ok(relative.includes('&lt;img src='))
    })
  })

  describe('見出し・改行・<details> などのブロックタグを渡した場合', () => {
    test('タグをパネル用に 1 段下げ、class には元の深さを残した見出しとして描画すること', () => {
      assert.equal(renderSafeMarkdownHtml('<h1>見出し1</h1>'), '<h2 class="md-h md-h1">見出し1</h2>')
      assert.equal(renderSafeMarkdownHtml('<h2>見出し2</h2>'), '<h3 class="md-h md-h2">見出し2</h3>')
      assert.equal(renderSafeMarkdownHtml('<h3>見出し3</h3>'), '<h4 class="md-h md-h3">見出し3</h4>')
      assert.equal(renderSafeMarkdownHtml('<h4>見出し4</h4>'), '<h5 class="md-h md-h4">見出し4</h5>')
      assert.equal(renderSafeMarkdownHtml('<h6>見出し6</h6>'), '<h5 class="md-h md-h4">見出し6</h5>')
    })

    test('<br> の各表記を <br /> に正規化すること', () => {
      assert.equal(
        renderSafeMarkdownHtml('a<br>b<br/>c<br />d'),
        '<p class="md-p">a<br />b<br />c<br />d</p>'
      )
    })

    test('閉じタグのない <summary> を補って <details> を閉じ、後続の要素を巻き込まないこと', () => {
      assert.equal(
        renderSafeMarkdownHtml('<details><summary>折りたたみ中身</details>'),
        '<details class="md-details"><summary class="md-summary">折りたたみ中身</summary></details>'
      )
    })

    test('open 属性付きの <details> の中で Markdown のコードブロックと箇条書きを描画すること', () => {
      const html = renderSafeMarkdownHtml(
        '<details open>\n<summary><b>ログ</b></summary>\n\n```ruby\nputs 1\n```\n\n- item\n</details>\n後続'
      )
      assert.ok(
        html.startsWith(
          '<details class="md-details" open><summary class="md-summary"><strong>ログ</strong></summary><pre class="md-pre lang-ruby">'
        )
      )
      assert.ok(html.endsWith('<ul class="md-list"><li>item</li></ul></details><p class="md-p">後続</p>'))
    })

    test('補助的なインラインタグを属性なしで描画し、コードスパン内のタグは文字のまま残すこと', () => {
      const html = renderSafeMarkdownHtml(
        '`<details>` <kbd class="x">Ctrl</kbd> H<sub>2</sub>O x<sup>2</sup> <del>旧</del> <s>旧</s> <i>斜体</i>'
      )
      assert.ok(html.includes('&lt;details&gt;'))
      assert.ok(html.includes('<kbd>Ctrl</kbd> H<sub>2</sub>O x<sup>2</sup> <del>旧</del> <s>旧</s> <em>斜体</em>'))
      assertOnlyAllowedMarkup(html)
    })
  })

  describe('許可していないタグや型表記の山括弧を含む文章を渡した場合', () => {
    test('タグとして解釈せず、文字のままエスケープして表示すること', () => {
      assert.equal(
        renderSafeMarkdownHtml('#<Class:0x000> a < b と <User> と Array<String>'),
        '<p class="md-p">#&lt;Class:0x000&gt; a &lt; b と &lt;User&gt; と Array&lt;String&gt;</p>'
      )
      const table = renderSafeMarkdownHtml('<table><tr><td>セル</td></tr></table>')
      assert.ok(!table.includes('<table'))
      assert.ok(table.includes('&lt;table&gt;'))
    })
  })

  describe('スクリプトを実行させようとする HTML を渡した場合', () => {
    const hostilePayloads: string[] = [
      '<img src=x onerror=alert(1)>',
      '<img src="https://example.com/a.png" onerror="alert(1)" onload=alert(2)>',
      '<details ontoggle=alert(1) open>x</details>',
      '<h1 onclick=alert(1)>t</h1>',
      '<a href="https://example.com" onclick="alert(1)" onmouseover=alert(2)>x</a>',
      '<a href="javascript:alert(1)">x</a>',
      '<a href="&#106;avascript:alert(1)">x</a>',
      '<a href="&#x6A;avascript&colon;alert(1)">x</a>',
      '<a href="java&#9;script:alert(1)">x</a>',
      '<a href=" javascript:alert(1)">x</a>',
      '<a href="data:text/html,<script>alert(1)</script>">x</a>',
      '<a href="vbscript:msgbox(1)">x</a>',
      '<script>alert(1)</script>',
      '<SCRIPT SRC=https://evil.example/x.js></SCRIPT>',
      '<svg onload=alert(1)>',
      '<svg><script>alert(1)</script></svg>',
      '<iframe src="https://evil.example"></iframe>',
      '<iframe srcdoc="<script>alert(1)</script>">',
      '<img src="https://example.com/a.png" style="background:url(javascript:alert(1))">',
      '<p style="background:url(https://evil.example/track)">x</p>',
      '<img src="https://example.com/a.png" alt=\'x" onerror="alert(1)\'>',
      '<img src="https://example.com/a.png"onerror=alert(1)>',
      '<img src="https://example.com/a.png" width="1" onerror=alert(1) height="1">',
      '<img/src="https://example.com/a.png"/onerror=alert(1)>',
      '<a href="https://example.com"><img src=x onerror=alert(1)></a>',
      '<details open ontoggle="alert(1)"><summary onclick=alert(1)>s</summary></details>',
      '<object data="https://evil.example"></object><embed src="https://evil.example">',
      '<form action="https://evil.example"><input name=x><button>go</button></form>',
      '<math><mtext><script>alert(1)</script></mtext></math>',
      '<style>*{background:url(https://evil.example)}</style>',
      '<base href="https://evil.example/">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<link rel="stylesheet" href="https://evil.example/x.css">',
      '![x](javascript:alert(1))',
      '[x](javascript:alert(1))',
      '![a" onerror="alert(1)](https://example.com/a.png)',
      '[<b onclick=alert(1)>x](https://example.com)</b>',
      '<a href="https://example.com/\u0000TOK_0\u0000">x</a>',
      '<<script>script>alert(1)<</script>/script>',
      '<img src="https://example.com/a.png" alt="</span><script>alert(1)</script>">'
    ]

    test('許可した要素と属性だけを出力し、イベントハンドラー・style・スクリプト系の URL を残さないこと', () => {
      for (const payload of hostilePayloads) {
        const html = renderSafeMarkdownHtml(payload)
        assertOnlyAllowedMarkup(html)
        // 属性として成立するイベントハンドラーと style が残っていないこと。
        // 引用符の中（エスケープ済みの属性値）と本文に文字として残る分は実行されないため、属性値を空にしてから属性名だけを見る
        for (const tag of html.match(/<[a-zA-Z][^<>]*>/g) ?? []) {
          const namesOnly = tag.replace(/="[^"]*"/g, '=""')
          assert.ok(!/\son[a-z]+\s*=/i.test(namesOnly), `イベントハンドラー属性が残っている: ${tag}`)
          assert.ok(!/\sstyle\s*=/i.test(namesOnly), `style 属性が残っている: ${tag}`)
        }
        // NUL 区切りの退避トークンを本文から偽造できないこと
        assert.ok(!html.includes('\u0000'))
      }
    })

    test('javascript: の href を持つ <a> はリンクにせず、中身の文字だけを残すこと', () => {
      assert.equal(renderSafeMarkdownHtml('<a href="javascript:alert(1)">x</a>'), '<p class="md-p">x</p>')
      assert.equal(
        renderSafeMarkdownHtml('<a href="&#106;avascript:alert(1)">x</a>'),
        '<p class="md-p">x</p>'
      )
    })

    test('alt に引用符を入れた属性の差し込みを、エスケープした alt の文字列として閉じ込めること', () => {
      const html = renderSafeMarkdownHtml(
        '<img src="https://example.com/a.png" alt=\'x" onerror="alert(1)\'>'
      )
      assert.ok(html.includes('alt="x&quot; onerror=&quot;alert(1)"'))
    })
  })

  describe('閉じ忘れたタグや対応のない閉じタグを渡した場合', () => {
    test('開いたタグをその段落の中で閉じ、余った閉じタグを捨てて後続の表示へ書式を漏らさないこと', () => {
      assert.equal(
        renderSafeMarkdownHtml('<strong>閉じ忘れ <em>入れ子'),
        '<p class="md-p"><strong>閉じ忘れ <em>入れ子</em></strong></p>'
      )
      assert.equal(
        renderSafeMarkdownHtml('</details></a></strong>余った閉じタグ'),
        '<p class="md-p">余った閉じタグ</p>'
      )
      assert.equal(
        renderSafeMarkdownHtml('<ul><li>一<li>二<ul><li>入れ子</li></ul></li></ul>'),
        '<ul class="md-list"><li>一</li><li>二<ul class="md-list"><li>入れ子</li></ul></li></ul>'
      )
    })

    test('対のタグが Markdown のリンクをまたぐ場合は、対のタグを文字のまま残して入れ子を崩さないこと', () => {
      const html = renderSafeMarkdownHtml('[<b>太字](https://example.com)</b> 後続')
      assert.ok(!html.includes('<strong>'))
      assert.ok(html.includes('&lt;b&gt;太字</a>'))
      assertOnlyAllowedMarkup(html)
    })
  })

  describe('Markdown の # 〜 ###### の見出しを渡した場合', () => {
    test('深さごとに md-h1 〜 md-h4 の class を付け、5 段目以降は md-h4 にまとめること', () => {
      const html = renderSafeMarkdownHtml(
        ['# 大見出し', '## 中見出し', '### 小見出し', '#### 細目', '###### 最下層'].join('\n')
      )
      assert.equal(
        html,
        [
          '<h2 class="md-h md-h1">大見出し</h2>',
          '<h3 class="md-h md-h2">中見出し</h3>',
          '<h4 class="md-h md-h3">小見出し</h4>',
          '<h5 class="md-h md-h4">細目</h5>',
          '<h5 class="md-h md-h4">最下層</h5>'
        ].join('')
      )
    })
  })

  describe('GFM のパイプ表を渡した場合', () => {
    test('見出し行と本文行を md-table として描画し、セルの中のインライン書式を解釈すること', () => {
      const html = renderSafeMarkdownHtml(
        ['前文', '', '| 項目 | 内容 |', '| --- | :---: |', '| **A** | `x` を返す |', '| B | 2 |', '', '後文'].join(
          '\n'
        )
      )
      assert.equal(
        html,
        '<p class="md-p">前文</p>' +
          '<div class="md-table-wrap"><table class="md-table">' +
          '<thead><tr><th>項目</th><th>内容</th></tr></thead>' +
          '<tbody>' +
          '<tr><td><strong>A</strong></td><td><code class="md-code lang-ruby"><span class="tok-id">x</span></code> を返す</td></tr>' +
          '<tr><td>B</td><td>2</td></tr>' +
          '</tbody></table></div>' +
          '<p class="md-p">後文</p>'
      )
    })

    test('行頭と行末の | がない表も描画し、足りないセルは空で埋めて余ったセルは捨てること', () => {
      const html = renderSafeMarkdownHtml(['a | b', '--- | ---', '1', '1 | 2 | 3'].join('\n'))
      // 3 行目は | を含まないため表の行にならず、そこで表が終わる
      assert.equal(
        html,
        '<div class="md-table-wrap"><table class="md-table"><thead><tr><th>a</th><th>b</th></tr></thead><tbody></tbody></table></div>' +
          '<p class="md-p">1</p><p class="md-p">1 | 2 | 3</p>'
      )
      const padded = renderSafeMarkdownHtml(['| a | b |', '|---|---|', '| 1 |', '| 1 | 2 | 3 |'].join('\n'))
      assert.ok(padded.includes('<tr><td>1</td><td></td></tr><tr><td>1</td><td>2</td></tr>'))
    })

    test('エスケープした \\| とインラインコードの中の | でセルを分けないこと', () => {
      const html = renderSafeMarkdownHtml(
        ['| 式 | 意味 |', '| --- | --- |', '| a \\| b | `x || y` と `p \\| q` |'].join('\n')
      )
      assert.ok(html.includes('<td>a | b</td>'))
      assert.equal((html.match(/<td>/g) ?? []).length, 2)
      assert.ok(html.includes('x || y'))
      assert.ok(html.includes('p | q'))
      assertOnlyAllowedMarkup(html)
    })

    test('区切り行がない行、列数が合わない行、コードブロックの中の行は表にしないこと', () => {
      assert.equal(
        renderSafeMarkdownHtml('| a | b |\n| 1 | 2 |'),
        '<p class="md-p">| a | b |</p><p class="md-p">| 1 | 2 |</p>'
      )
      assert.ok(!renderSafeMarkdownHtml('| a | b | c |\n| --- | --- |').includes('<table'))
      const fenced = renderSafeMarkdownHtml('```\n| a | b |\n| --- | --- |\n```')
      assert.ok(!fenced.includes('<table'))
      assert.ok(fenced.includes('| a | b |'))
    })

    test('<details> の中の表も描画し、表のあとで <details> を正しく閉じること', () => {
      const html = renderSafeMarkdownHtml(
        ['<details><summary>詳細</summary>', '', '| a | b |', '| --- | --- |', '| 1 | 2 |', '</details>', '後文'].join(
          '\n'
        )
      )
      assert.ok(
        html.endsWith(
          '<tbody><tr><td>1</td><td>2</td></tr></tbody></table></div></details><p class="md-p">後文</p>'
        )
      )
      assertOnlyAllowedMarkup(html)
    })

    test('セルにスクリプトを実行させようとする HTML を入れても、許可した要素と属性だけを出力すること', () => {
      const hostileCells: string[] = [
        '<script>alert(1)</script>',
        '<img src=x onerror=alert(1)>',
        '<img src="https://example.com/a.png" onerror="alert(1)">',
        '<a href="javascript:alert(1)">x</a>',
        '<td onclick=alert(1)>x</td></tr></table><script>alert(1)</script>',
        '</td></tr></tbody></table></div><iframe src="https://evil.example"></iframe>',
        '<table style="position:fixed"><tr><td>x',
        '<strong>閉じ忘れ <em>入れ子',
        '[<b onclick=alert(1)>x](https://example.com)</b>',
        '<svg onload=alert(1)>',
        '`<script>alert(1)</script>`',
        '<details open ontoggle=alert(1)><summary>s</summary>'
      ]
      for (const cell of hostileCells) {
        const html = renderSafeMarkdownHtml(
          [`| ${cell} | 見出し |`, '| --- | --- |', `| 本文 | ${cell} |`].join('\n')
        )
        assertOnlyAllowedMarkup(html)
        assert.ok(!html.includes('\u0000'))
        for (const tag of html.match(/<[a-zA-Z][^<>]*>/g) ?? []) {
          const namesOnly = tag.replace(/="[^"]*"/g, '=""')
          assert.ok(!/\son[a-z]+\s*=/i.test(namesOnly), `イベントハンドラー属性が残っている: ${tag}`)
          assert.ok(!/\sstyle\s*=/i.test(namesOnly), `style 属性が残っている: ${tag}`)
        }
        // 表の枠はこのモジュールが出す 1 組だけで、セルの中身から表を閉じたり増やしたりできない
        assert.equal((html.match(/<table/g) ?? []).length, 1, html)
        assert.equal((html.match(/<\/table>/g) ?? []).length, 1, html)
        assert.ok(html.endsWith('</tbody></table></div>'), html)
      }
    })

    test('列数とセル数の上限を超える表は、巨大な DOM を作らず文字のまま残すこと', () => {
      const wideHeader = `|${' a |'.repeat(40)}`
      const wideSeparator = `|${' --- |'.repeat(40)}`
      assert.ok(!renderSafeMarkdownHtml([wideHeader, wideSeparator].join('\n')).includes('<table'))

      const manyRows = ['| a | b |', '| --- | --- |']
      for (let i = 0; i < 5000; i++) manyRows.push('| 1 | 2 |')
      const html = renderSafeMarkdownHtml(manyRows.join('\n'))
      assert.ok((html.match(/<td>/g) ?? []).length <= 4000)
    })
  })
})

describe('resolveFindingSnippet / extractFindingDigest / autoBacktickBareCodeIdentifiers', () => {
  const sampleFiles: PrChangedFile[] = [
    {
      filename: 'application/config/withdrawal_masklist.yml',
      status: 'modified',
      additions: 4,
      deletions: 0,
      changes: 4,
      patchChunks: [
        [
          '@@ -559,4 +559,8 @@ tables:',
          '   report_submission_reviews:',
          '     _rows: all',
          '+  report_publication_events:',
          '+    _rows: all',
          '+    reason: nullify',
          '   reporter_emails:',
          '     _rows: all'
        ].join('\n')
      ]
    },
    {
      filename: 'application/app/models/common_report/publication_event.rb',
      status: 'added',
      additions: 10,
      deletions: 0,
      changes: 10,
      patchChunks: [
        [
          '@@ -0,0 +1,10 @@',
          '+  # 公開・非公開操作の履歴（追記のみで、作成後は変更しない）',
          '+  class CommonReport::PublicationEvent < ApplicationRecord',
          '+    enum :event_type, { publish: 0, unpublish: 1, republish: 2 }, prefix: true',
          '+    validates :reason, presence: true, if: :event_type_unpublish?',
          '+  end'
        ].join('\n')
      ]
    }
  ]

  describe('codeQuote なし保存済み指摘と codeQuote 付き指摘がそれぞれ存在する場合', () => {
    test('トークン希少度推定および厳密引用一致の双方で該当行番号を含む周辺 diff スニペットを返し、長文 detail を問題1文・対応1文・補足に分離すること', () => {
      const legacyFinding = {
        severity: 'warning' as const,
        file: 'application/config/withdrawal_masklist.yml',
        title: '退会マスキング（reason: nullify）後の unpublish 行がモデルバリデーション不正になる',
        detail:
          'withdrawal_masklist.yml で reason: nullify を適用すると unpublish 行の reason が NULL になり presence バリデーションと矛盾する。適用処理は diff 外のため要確認である。バックフィルを update_columns で行うか on: :create に限定する検討が必要。'
      }

      const resolvedHeuristic = resolveFindingSnippet(sampleFiles, legacyFinding)
      assert.ok(resolvedHeuristic.snippet)
      assert.equal(resolvedHeuristic.snippet.source, 'estimated')
      assert.ok(
        resolvedHeuristic.snippet.rows.some((r) => r.content.includes('reason: nullify') && r.isFocus)
      )

      const digest = extractFindingDigest(legacyFinding)
      assert.match(digest.problem, /矛盾する。$/)
      assert.match(digest.action, /検討が必要。$/)
      assert.match(digest.extraDetail, /要確認である。$/)

      const exactFinding = {
        severity: 'warning' as const,
        file: 'application/app/models/common_report/publication_event.rb',
        title: 'unpublish 時必須バリデーション',
        detail: '詳細',
        codeQuote: 'validates :reason, presence: true, if: :event_type_unpublish?'
      }
      const resolvedExact = resolveFindingSnippet(sampleFiles, exactFinding)
      assert.ok(resolvedExact.snippet)
      assert.equal(resolvedExact.snippet.source, 'exact')
      assert.ok(
        resolvedExact.snippet.rows.some(
          (r) => r.content.includes('validates :reason') && r.newLine === 4
        )
      )

      const autoCoded = autoBacktickBareCodeIdentifiers(
        'withdrawal_masklist.yml と AllRows#report_publication_event_ids と scope.common_reports.select(:id) と if: :event_type_unpublish? を確認する'
      )
      assert.ok(autoCoded.includes('`withdrawal_masklist.yml`'))
      assert.ok(autoCoded.includes('`AllRows#report_publication_event_ids`'))
      assert.ok(autoCoded.includes('`scope.common_reports.select(:id)`'))
      assert.ok(autoCoded.includes('`if: :event_type_unpublish?`'))
    })
  })
})

describe('detectSyntaxLanguage / highlightCodeLineHtml / renderHighlightedInlineCodeHtml', () => {
  describe('複数言語の差分コード行・XSS 文字列・インラインコードを渡した場合', () => {
    test('言語別にトークンを色分けしつつ HTML タグを確実にエスケープすること', () => {
      assert.equal(detectSyntaxLanguage('app/models/user.rb'), 'ruby')
      assert.equal(detectSyntaxLanguage('src/view.tsx'), 'tsx')
      assert.equal(detectSyntaxLanguage('infra/main.tf'), 'hcl')
      assert.equal(detectSyntaxLanguage('config/settings.yml'), 'yaml')
      assert.equal(detectSyntaxLanguage('db/query.sql'), 'sql')

      const rubyHtml = highlightCodeLineHtml(
        'validates :reason, presence: true # 必須チェック',
        'ruby'
      )
      assert.ok(rubyHtml.includes('<span class="tok-kw">validates</span>'))
      assert.ok(rubyHtml.includes('<span class="tok-sym">:reason</span>'))
      assert.ok(rubyHtml.includes('<span class="tok-lit">true</span>'))
      assert.ok(rubyHtml.includes('<span class="tok-cmt"># 必須チェック</span>'))

      const tsxHtml = highlightCodeLineHtml(
        'const el = <ReviewerBadge count={3} />;',
        'tsx'
      )
      assert.ok(tsxHtml.includes('<span class="tok-kw">const</span>'))
      assert.ok(tsxHtml.includes('<span class="tok-tag">ReviewerBadge</span>'))
      assert.ok(tsxHtml.includes('<span class="tok-num">3</span>'))

      const xssHtml = highlightCodeLineHtml('const s = "<script>alert(1)</script>";', 'ts')
      assert.ok(!xssHtml.includes('<script>'))
      assert.ok(xssHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))

      const pathInline = renderHighlightedInlineCodeHtml('application/db/schema.rb:L42')
      assert.ok(pathInline.includes('class="md-code lang-ruby"'))
      assert.ok(pathInline.includes('<span class="tok-cmt">application/db/</span>'))
      assert.ok(pathInline.includes('<span class="tok-kw">schema.rb</span>'))
      assert.ok(pathInline.includes('<span class="tok-lit">:L42</span>'))

      const sqlInline = renderHighlightedInlineCodeHtml('SELECT id FROM users WHERE active = 1')
      assert.ok(sqlInline.includes('class="md-code lang-sql"'))
      assert.ok(sqlInline.includes('<span class="tok-kw">SELECT</span>'))
    })
  })
})

describe('parseUnifiedPatchDisplayItems / resolveQuoteAnchor / buildDefaultFindingReplyDraft', () => {
  const multiChunkFile: PrChangedFile = {
    filename: 'app/services/publisher.rb',
    status: 'modified',
    additions: 6,
    deletions: 2,
    changes: 8,
    patchChunks: [
      [
        '@@ -10,5 +10,7 @@ class Publisher',
        '   def call',
        '--- sql comment deleted',
        '+++ Header marker added',
        '+    report.with_lock do',
        '+      report.publish!',
        '+    end'
      ].join('\n'),
      [
        '+    report.with_lock do',
        '+      report.notify!',
        '+    end',
        '   end'
      ].join('\n')
    ]
  }

  describe('チャンク分割されたパッチ内に --- や +++ で始まる追加・削除行と重複行が含まれる場合', () => {
    test('行番号をずらさず厳密に復元し、2行引用で重複行を一意に特定し、指摘返信下書きに句点ごとの空行を入れること', () => {
      const items = parseUnifiedPatchDisplayItems(multiChunkFile.patchChunks.join('\n'))
      const rows = items.filter((i) => i.itemKind === 'row')

      // 1行目: ctx (old 10, new 10)
      assert.equal(rows[0].oldLine, 10)
      assert.equal(rows[0].newLine, 10)
      // 2行目: '--- sql comment deleted' はファイルヘッダーではなく old 11 の削除行
      assert.equal(rows[1].kind, 'del')
      assert.equal(rows[1].oldLine, 11)
      assert.equal(rows[1].content, '-- sql comment deleted')
      // 3行目: '+++ Header marker added' は new 11 の追加行
      assert.equal(rows[2].kind, 'add')
      assert.equal(rows[2].newLine, 11)
      assert.equal(rows[2].content, '++ Header marker added')
      // チャンク境界を跨いだ 2 つ目の report.with_lock do も new 15 として欠落せず続くこと
      assert.equal(rows[6].newLine, 15)

      // 自明すぎる 'end' 単体引用はアンカー拒否 (null)
      assert.equal(resolveQuoteAnchor(multiChunkFile, 'end'), null)

      // 1行引用 'report.with_lock do' は2箇所あるため ambiguous
      const dupAnchor = resolveQuoteAnchor(multiChunkFile, 'report.with_lock do')
      assert.ok(dupAnchor)
      assert.equal(dupAnchor.status, 'ambiguous')
      assert.equal(dupAnchor.line, 12)

      // 2行引用なら 2 つ目のブロック (new 15..16) に一意特定 (exact)
      const exactSecond = resolveQuoteAnchor(
        multiChunkFile,
        'report.with_lock do\nreport.notify!'
      )
      assert.ok(exactSecond)
      assert.equal(exactSecond.status, 'exact')
      assert.equal(exactSecond.line, 15)
      assert.equal(exactSecond.endLine, 16)

      const draft = buildDefaultFindingReplyDraft({
        title: 'ロック順序の確認',
        detail: '',
        problem: 'トランザクション外で状態を参照しており競合の懸念が高い。',
        action: '関連経路のロック方針を確認して検討したい。'
      })
      assert.ok(!draft.includes('確認してご確認'))
      assert.ok(
        draft.includes(
          'トランザクション外で状態を参照しており競合の懸念がありそうです。\n\n関連経路のロック方針をご検討いただけますでしょうか。'
        )
      )
    })
  })
})

describe('enforcePerspectiveHonesty / toAnalysisViewModel', () => {
  describe('仕様書チケットが未添付で、アナリストが unverified とした観点をドライバーが pass に変更した場合', () => {
    test('誠実性ゲートが pass への昇格と仕様整合の緑判定を阻止し、該当指摘がある観点を warn に引き上げること', () => {
      const perspectives = enforcePerspectiveHonesty({
        analystPerspectives: {
          placement: {
            status: 'pass',
            basis: 'diff',
            summary: '責務配置は妥当です。',
            checked: ['app/models 配下の責務分離'],
            notChecked: []
          },
          security: {
            status: 'unverified',
            basis: 'diff',
            summary: '認可呼び出し元が差分外です。',
            checked: [],
            notChecked: ['Controller 側の policy 呼び出し']
          },
          performance: {
            status: 'pass',
            basis: 'diff',
            summary: 'クエリ増加はありません。',
            checked: ['インデックス定義の確認'],
            notChecked: []
          },
          conventions: {
            status: 'pass',
            basis: 'diff',
            summary: '規約準拠',
            checked: [],
            notChecked: []
          },
          spec: {
            status: 'pass',
            basis: 'pr_body',
            summary: 'PR 本文と一致しています。',
            checked: ['PR 本文の要件'],
            notChecked: []
          }
        },
        driverPerspectives: {
          // ドライバーが unverified を pass に上書きしようとしても拒否されること
          security: { status: 'pass', summary: '問題ありません。' }
        },
        notionTickets: [
          {
            url: 'https://www.notion.so/acme/Coding-Guideline-111',
            title: 'Rails 実装ガイドライン',
            docKind: 'guideline',
            summary: '規約',
            acceptanceCriteria: [],
            constraints: [],
            status: 'fetched',
            fetchedAt: 1000
          }
        ],
        findings: [
          {
            severity: 'warning',
            perspective: 'performance',
            file: 'db/schema.rb',
            title: '複合インデックス順序の確認',
            detail: '詳細'
          }
        ],
        hasPrBody: true,
        hasTruncatedDiff: false
      })

      assert.equal(perspectives.placement.status, 'pass')
      assert.equal(perspectives.security.status, 'unverified')
      assert.equal(perspectives.performance.status, 'warn')
      // checked が空の pass は unverified に格下げされること
      assert.equal(perspectives.conventions.status, 'unverified')
      // guideline のみで spec チケットがない場合は spec が unverified になること
      assert.equal(perspectives.spec.status, 'unverified')
    })
  })

  describe('書き直した確認項目の件数がアナリストの項目の件数と違う場合', () => {
    test('書き直した項目を採用せず、確認済み項目の追加と未確認項目の削除を防ぐこと', () => {
      const perspectives = enforcePerspectiveHonesty({
        analystPerspectives: {
          placement: { status: 'pass', basis: 'diff', checked: [], notChecked: [] },
          security: {
            status: 'pass',
            basis: 'diff',
            checked: ['policy'],
            notChecked: ['Controller 側の認可']
          }
        },
        driverPerspectives: {
          placement: { status: 'pass', checked: ['確認しました'], notChecked: [] },
          security: { status: 'pass', checked: ['policy の呼び出し'], notChecked: [] }
        },
        notionTickets: [],
        findings: [],
        hasPrBody: true,
        hasTruncatedDiff: false
      })

      // アナリストが何も確認していない状態の pass は、unverified に格下げされること
      assert.equal(perspectives.placement.status, 'unverified')
      assert.deepEqual(perspectives.placement.checked, [])
      assert.deepEqual(perspectives.security.checked, ['policy の呼び出し'])
      assert.deepEqual(perspectives.security.notChecked, ['Controller 側の認可'])
    })
  })

  describe('保存済みの旧形式解析データと formatVersion: 2 解析データをそれぞれ渡した場合', () => {
    test('旧形式は人間が書いた PR タイトルを what に採用して5観点を null とし、v2 は plain 要約と5観点を保持すること', () => {
      const legacyAnalysis: AiPrAnalysisResult = {
        prKey: 'acme/app#1890',
        analyzedHeadOid: 'oid1',
        analyzedAt: 1000,
        driverModel: 'gemini',
        analystCli: 'claude',
        notionTickets: [],
        summary: {
          overview: '長い旧形式の概要文です。2文目です。',
          intentAndBackground: '背景の1文目です。背景の2文目です。背景の3文目です。',
          walkthrough: ['手順1', '手順2'],
          fileExplanations: []
        },
        overallVerdict: {
          verdict: 'approvable',
          headline: '承認可能',
          rationale: '理由',
          ticketAlignment: '整合',
          findings: [],
          suggestedReviewEvent: 'APPROVE',
          suggestedReviewBody: ''
        }
      }

      const legacyVm = toAnalysisViewModel(
        legacyAnalysis,
        { title: '[REPORT] feat(admin): クチコミ公開履歴イベントの記録を追加' },
        []
      )
      assert.equal(legacyVm.format, 'legacy')
      assert.equal(legacyVm.plain.what, 'クチコミ公開履歴イベントの記録を追加')
      assert.equal(legacyVm.perspectives, null)
      // 旧形式（5観点未評価）は緑色 (success) ではなく accent になること
      assert.equal(legacyVm.approval.tone, 'accent')

      // 未確認観点 (unverified) や一部差分確認 (diff_partial) が残る場合は緑色にならないこと
      const partialPres = perspectiveStatusPresentation({
        status: 'pass',
        basis: 'diff_partial',
        summary: '一部確認',
        checked: ['models'],
        notChecked: [],
        source: 'gate'
      })
      assert.equal(partialPres.tone, 'neutral')

      const unverifiedApproval = deriveApprovalDisplay(
        'approvable',
        enforcePerspectiveHonesty({
          analystPerspectives: {
            placement: { status: 'pass', basis: 'diff', checked: ['models'], notChecked: [] },
            security: { status: 'unverified', basis: 'diff', checked: [], notChecked: ['認可'] },
            performance: { status: 'pass', basis: 'diff', checked: ['index'], notChecked: [] },
            conventions: { status: 'pass', basis: 'diff', checked: ['rubocop'], notChecked: [] },
            spec: { status: 'unverified', basis: 'pr_body', checked: [], notChecked: [] }
          },
          driverPerspectives: null,
          notionTickets: [],
          findings: [],
          hasPrBody: true,
          hasTruncatedDiff: false
        }),
        []
      )
      assert.equal(unverifiedApproval.tone, 'accent')

      const v2Analysis: AiPrAnalysisResult = {
        ...legacyAnalysis,
        formatVersion: 2,
        summary: {
          ...legacyAnalysis.summary,
          plain: {
            what: '管理画面の公開操作を履歴テーブルに記録する変更です。',
            why: ['誰がいつ非公開にしたか追跡できるようにするためです。'],
            how: ['操作時に履歴レコードを1件追加します。'],
            impact: ['既存の公開判定ロジックは変わりません。']
          }
        },
        overallVerdict: {
          ...legacyAnalysis.overallVerdict,
          reviewPerspectives: enforcePerspectiveHonesty({
            analystPerspectives: {
              placement: { status: 'pass', basis: 'diff', checked: ['models'], notChecked: [] },
              security: { status: 'pass', basis: 'diff', checked: ['params'], notChecked: [] },
              performance: { status: 'pass', basis: 'diff', checked: ['index'], notChecked: [] },
              conventions: { status: 'pass', basis: 'diff', checked: ['rubocop'], notChecked: [] },
              spec: { status: 'pass', basis: 'spec_doc', checked: ['仕様書'], notChecked: [] }
            },
            driverPerspectives: null,
            notionTickets: [
              {
                url: 'https://www.notion.so/acme/Spec-999',
                title: '公開履歴仕様',
                docKind: 'spec',
                summary: '仕様',
                acceptanceCriteria: [],
                constraints: [],
                status: 'fetched',
                fetchedAt: 1000
              }
            ],
            findings: [],
            hasPrBody: true,
            hasTruncatedDiff: false
          })
        }
      }

      const v2Vm = toAnalysisViewModel(v2Analysis, { title: 'feat: history' }, [])
      assert.equal(v2Vm.format, 'v2')
      assert.equal(v2Vm.approval.label, '承認可能')
      assert.ok(v2Vm.perspectives)
      assert.equal(v2Vm.perspectives.spec.status, 'pass')
    })
  })
})

describe('コメントの入力欄で「@」を入力した場合', () => {
  test('カーソルの直前にある「@」の位置と、その後ろの文字を返すこと', () => {
    assert.deepEqual(findMentionInput('@', 1), { start: 0, query: '' })
    assert.deepEqual(findMentionInput('確認お願いします@al', 11), { start: 8, query: 'al' })
    assert.deepEqual(findMentionInput('@alice 修正しました。\n@bo', 18), { start: 15, query: 'bo' })
    assert.deepEqual(findMentionInput('@alice、@bo', 10), { start: 7, query: 'bo' })
    assert.deepEqual(findMentionInput('＠alice、＠bo', 10), { start: 7, query: 'bo' })
    assert.deepEqual(findMentionInput('@alice さん', 3), { start: 0, query: 'al' })
  })

  test('GitHub がメンションとして扱わない「@」と、入力し終えた宛先では、null を返すこと', () => {
    for (const text of ['', 'alice', 'alice@', 'ALICE@', 'user1@', 'foo_@', '`@', '@alice ', '@alice\n']) {
      assert.equal(findMentionInput(text, text.length), null, JSON.stringify(text))
    }
  })
})

describe('「@」に続く文字で宛先の候補を絞り込む場合', () => {
  const member = (login: string, name: string | null = null) => ({ login, name, avatarUrl: '' })
  type Params = Parameters<typeof buildMentionCandidates>[0]
  const build = (query: string, overrides: Partial<Omit<Params, 'query'>> = {}) => {
    const { groups, activeLogin } = buildMentionCandidates({
      pr: { authorLogin: 'bob', reviewerStatuses: [] },
      members: [],
      hasAllMembers: true,
      viewerLogin: 'me',
      pickedLogin: '',
      keptLogin: '',
      ...overrides,
      query
    })
    const users = groups.flatMap((g) => g.users)
    return {
      groups: groups.map((g) => `${g.label}: ${g.users.map((u) => u.login).join(', ')}`),
      users,
      numberKeys: users.map((u) => u.numberKey),
      activeLogin
    }
  }
  const members = (...logins: string[]) => ({ members: logins.map((l) => member(l)) })
  const reviewer = (login: string, flags: { isBot?: boolean; isTeam?: boolean } = {}) => ({
    login,
    state: 'PENDING' as const,
    submittedAt: null,
    ...flags
  })

  test('PR の作成者、レビュアー、その他のメンバーの順に、同じ人を 1 回だけ返すこと', () => {
    const pr = { authorLogin: 'bob', reviewerStatuses: [reviewer('dave'), reviewer('bob'), reviewer('carol')] }
    const result = build('', { pr, ...members('Zoe', 'erin', 'Carol', 'bob', 'alice') })
    assert.deepEqual(result.groups, [
      'PR の作成者: bob',
      'レビュアー: dave, carol',
      'その他のメンバー: alice, erin, Zoe'
    ])
    assert.equal(result.activeLogin, 'bob')
  })

  test('自分、Bot、チーム、アカウントが削除された作成者を含めないこと', () => {
    const reviewerStatuses = [
      reviewer('Me'),
      reviewer('review-app', { isBot: true }),
      // チームの名前は、メンバーの ID と同じことがある
      reviewer('erin', { isTeam: true })
    ]
    for (const authorLogin of ['me', 'dependabot', 'ghost', '']) {
      const result = build('', {
        pr: { authorLogin, reviewerStatuses },
        ...members('me', 'renovate[bot]', 'review-app', 'erin')
      })
      assert.deepEqual(result.groups, ['その他のメンバー: erin'], authorLogin)
    }
  })

  test('メンバーを取得できていなくても、PR の作成者とレビュアーを返すこと', () => {
    const pr = { authorLogin: 'bob', reviewerStatuses: [reviewer('carol')] }
    const result = build('', { pr, hasAllMembers: false })
    assert.deepEqual(result.groups, ['PR の作成者: bob', 'レビュアー: carol'])
  })

  test('ID または名前に入力した文字を含む人に絞り込み、ID の先頭が一致する人を先に返すこと', () => {
    const list = { members: [member('Carol', '鈴木 一郎'), member('daniel'), member('Erin', 'Erin Lee'), member('Lee')] }
    assert.deepEqual(build('鈴木', list).users, [{ login: 'Carol', name: '鈴木 一郎', numberKey: '1' }])
    assert.deepEqual(build('LE', list).groups, ['その他のメンバー: Lee, Erin'])
    assert.deepEqual(build('ｌｅ', list).groups, ['その他のメンバー: Lee, Erin'])
    assert.deepEqual(build('zzz', list).users, [])
    assert.equal(build('zzz', list).activeLogin, '')
  })

  test('メンバーの一覧と大文字・小文字が違っていても、PR の作成者の名前を返すこと', () => {
    assert.deepEqual(build('', { members: [member('Bob', 'Bob Smith')] }).users, [
      { login: 'bob', name: 'Bob Smith', numberKey: '1' }
    ])
  })

  test('ID が完全に一致する人がいれば、先頭の人ではなく、その人を選択すること', () => {
    const pr = { authorLogin: 'kentaro', reviewerStatuses: [] }
    const list = { pr, ...members('Taro', 'taro2') }
    assert.equal(build('tar', list).activeLogin, 'kentaro')
    assert.equal(build('taro', list).activeLogin, 'Taro')
    assert.equal(build('ｔａｒｏ', list).activeLogin, 'Taro')
  })

  test('メンバーの取得の前に選択中だった人を保ち、ID が完全に一致する人が見つかれば、その人を選択すること', () => {
    const pr = { authorLogin: 'kentaro', reviewerStatuses: [] }
    const list = { pr, ...members('3', 'taro', 'taro2'), keptLogin: 'taro2' }
    assert.equal(build('tar', list).activeLogin, 'taro2')
    assert.equal(build('taro', list).activeLogin, 'taro')
    // 番号として扱う数字は、同じ ID の人がいても、完全に一致したとみなさない
    assert.equal(build('3', list).activeLogin, 'taro2')
  })

  test('↑↓ で選んだ人がいれば、ID が完全に一致する人や番号の人より優先すること', () => {
    const list = { ...members('taro', 'taro2', 'tarou'), pickedLogin: 'tarou', keptLogin: 'taro2' }
    for (const query of ['', 'taro', '1']) {
      assert.equal(build(query, list).activeLogin, 'tarou', query)
    }
  })

  test('選択していた人が候補にいなければ、先頭の人を選択すること', () => {
    const list = { ...members('taro', 'tarou'), pickedLogin: 'erin', keptLogin: 'erin' }
    assert.equal(build('tar', list).activeLogin, 'taro')
  })

  test('グループをまたいで、先頭の 9 人に番号を割り当てること', () => {
    const result = build('', members('a', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'))
    assert.deepEqual(result.numberKeys, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', ''])
  })

  test('数字を入力すると、数字の前までの文字で絞り込んだまま、その番号の人を選択すること', () => {
    const list = members('dan', 'dave', 'erin')
    for (const [query, count, login] of [
      ['3', 4, 'dave'],
      ['３', 4, 'dave'],
      ['da2', 2, 'dave']
    ] as const) {
      const result = build(query, list)
      assert.equal(result.activeLogin, login, query)
      assert.equal(result.users.length, count, query)
    }
  })

  test('番号の人がいない数字は、宛先の一部とみなし、該当する人がいなければ候補を返さないこと', () => {
    for (const query of ['0', '9', 'da3', '2a']) {
      assert.deepEqual(build(query, members('dan', 'dave', 'erin')).users, [], query)
    }
  })

  test('2 桁以上の数字は、番号として扱わないこと', () => {
    for (const query of ['12', '120', 'n12']) {
      assert.deepEqual(build(query, members('dan1', 'erin1')).users, [], query)
    }
    assert.deepEqual(build('user1', members('user1', 'user10', 'user12')).numberKeys, ['', '', ''])
  })

  test('入力した文字で始まる ID の人がいれば、末尾の数字を番号として扱わないこと', () => {
    const list = members('taro', 'Taro2', 'tarou', 'taro34')
    assert.deepEqual(build('taro', list).groups, ['その他のメンバー: taro, Taro2, taro34, tarou'])
    assert.deepEqual(build('taro', list).numberKeys, ['1', '', '', '4'])
    assert.equal(build('taro2', list).activeLogin, 'Taro2')
    assert.equal(build('taro34', list).activeLogin, 'taro34')
    assert.equal(build('taro4', list).activeLogin, 'tarou')

    const pr = { authorLogin: 'bob', reviewerStatuses: [reviewer('dan2')] }
    assert.deepEqual(build('dan', { pr, ...members('dan', 'xdan1') }).numberKeys, ['1', '', '3'])
  })

  test('数字で始まる ID の人がいても、「@」の直後の 1 文字の数字は番号として扱うこと', () => {
    const list = members('3anna', '23andme', 'dan')
    assert.deepEqual(build('', list).groups, ['PR の作成者: bob', 'その他のメンバー: 23andme, 3anna, dan'])
    assert.deepEqual(build('', list).numberKeys, ['1', '2', '3', '4'])
    assert.equal(build('2', list).users.length, 4)
    assert.equal(build('4', list).activeLogin, 'dan')
    assert.equal(build('3', members('3anna', 'dan')).activeLogin, 'dan')
    assert.equal(build('3a', list).activeLogin, '3anna')
    assert.deepEqual(build('23', list).groups, ['その他のメンバー: 23andme'])
  })

  test('メンバーが揃っていない間は、「@」の直後の数字だけを番号として扱うこと', () => {
    const pr = { authorLogin: 'devon', reviewerStatuses: [reviewer('david')] }
    assert.equal(build('2', { pr, hasAllMembers: false }).activeLogin, 'david')
    assert.deepEqual(build('d', { pr, hasAllMembers: false }).numberKeys, ['', ''])
    assert.deepEqual(build('d1', { pr, hasAllMembers: false }).users, [])
    assert.equal(build('d1', { pr }).activeLogin, 'devon')
  })
})
