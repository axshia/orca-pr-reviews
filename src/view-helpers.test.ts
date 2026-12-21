import { assert, describe, test } from 'orca/testing'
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
  extractFindingDigest,
  resolveFindingSnippet
} from './snippet-anchor'
import {
  buildCardReviewerRowModel,
  buildFallbackAvatarDataUri,
  computeTabBadgeStats,
  countHiddenInboxPrs,
  filterInboxPrs
} from './panel-helpers'
import { computeStatusBarState, decoratePrCardsWithState } from './state-diff'
import type { PrChangedFile, PrSummaryCard } from './types'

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
          'data-external-url="https://www.notion.so/acme/Spec-123"><code class="md-code">UserPolicy#allow?</code></a>'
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
