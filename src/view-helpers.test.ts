import { assert, describe, test } from 'orca/testing'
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
  buildFallbackAvatarDataUri,
  buildPrActivityTimeline,
  computeTabBadgeStats,
  countHiddenInboxPrs,
  filterInboxPrs
} from './panel-helpers'
import { computeStatusBarState, decoratePrCardsWithState } from './state-diff'
import type { AiPrAnalysisResult, PrChangedFile, PrDetailData, PrSummaryCard } from './types'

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

describe('buildPrActivityTimeline', () => {
  describe('承認・修正依頼・空の COMMENTED レビュー・インラインスレッド返信・全体コメント・Bot が混在する PR 詳細の場合', () => {
    test('空ラッパーと Bot を除外して時系列統合し、参加者アイコン別の件数集計と特定メンバーへの絞り込みができること', () => {
      const detail: PrDetailData = {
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
              {
                id: 'C1',
                databaseId: 101,
                authorLogin: 'bob',
                body: 'with_lock の外で参照していませんか？',
                path: 'app/models/report.rb',
                line: 15,
                originalLine: 15,
                diffHunk: '',
                createdAt: '2026-12-21T01:00:00Z',
                url: 'https://github.com/acme/app/pull/1#discussion_r101',
                replyToDatabaseId: null
              },
              {
                id: 'C2',
                databaseId: 102,
                authorLogin: 'ken',
                body: '修正しました！',
                path: 'app/models/report.rb',
                line: 15,
                originalLine: 15,
                diffHunk: '',
                createdAt: '2026-12-21T02:30:00Z',
                url: 'https://github.com/acme/app/pull/1#discussion_r102',
                replyToDatabaseId: 101
              }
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
          }
        ],
        files: [],
        fetchedAt: 1000
      }

      const allTl = buildPrActivityTimeline(detail, { sortOrder: 'asc' })
      // 空の R1 と Bot の R4 が除外され、C1 -> R2 -> C2 -> IC1 -> R3 の 5 件になること
      assert.equal(allTl.totalCount, 5)
      assert.deepEqual(
        allTl.items.map((i) => i.id),
        ['tc:C1', 'rev:R2', 'tc:C2', 'ic:IC1', 'rev:R3']
      )
      assert.deepEqual(
        allTl.participants.map((p) => `${p.login}:${p.eventCount}`),
        ['bob:2', 'alice:2', 'ken:1']
      )

      const bobOnly = buildPrActivityTimeline(detail, { authorFilter: 'BOB', sortOrder: 'asc' })
      assert.equal(bobOnly.activeAuthorFilter, 'bob')
      assert.deepEqual(
        bobOnly.items.map((i) => i.id),
        ['tc:C1', 'rev:R2']
      )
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
      assert.ok(html.includes('<h3 class="md-h md-h3">変更概要</h3>'))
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
  describe('仕様書チケットが未添付かつアナリストが unverified とした観点を Gemini が pass に変更した場合', () => {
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
        geminiPerspectives: {
          // Gemini が unverified を pass に上書きしようとしても拒否されること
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
        },
        commentEvaluations: []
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
          geminiPerspectives: null,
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
            geminiPerspectives: null,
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
