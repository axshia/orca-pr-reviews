import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { extractNotionUrls, parseGitHubRepoFromRemote, parseRepositorySettingList } from './exec'
import { GitHubClient } from './github'
import { chunkTextByLines, formatJapanesePrComment, utf8ByteLength } from './japanese-format'
import {
  createImageResolver,
  MAX_IMAGE_BYTES,
  type ImageTransport,
  type ImageTransportResponse
} from './media'
import { computeStatusBarState, evaluatePrStateTransitions } from './state-diff'
import type { PrSummaryCard } from './types'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setWorkerTestConfig({ runner: null, disableTimers: false })
})

function makePr(overrides: Partial<PrSummaryCard> = {}): PrSummaryCard {
  return {
    key: 'acme/app#10',
    graphqlId: 'PR_10',
    repo: 'acme/app',
    number: 10,
    title: 'feat: ユーザープロフィール編集 API',
    url: 'https://github.com/acme/app/pull/10',
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-21T00:00:00Z',
    headRefName: 'feat/profile',
    baseRefName: 'main',
    headRefOid: 'oid111',
    additions: 40,
    deletions: 10,
    changedFiles: 2,
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    ciState: 'SUCCESS',
    authorLogin: 'axshia',
    assignees: [],
    requestedReviewers: [],
    reviewerStatuses: [],
    commentCount: 0,
    totalThreadCount: 0,
    unresolvedThreadCount: 0,
    notionUrls: ['https://www.notion.so/acme/Profile-Spec-123456'],
    roles: {
      isAuthor: true,
      isAssigned: false,
      isReviewRequested: false,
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
    myReviewState: null,
    aiStatus: 'idle',
    aiVerdict: null,
    aiVerdictHeadline: null,
    aiAnalyzedHeadOid: null,
    ...overrides
  }
}

describe('formatJapanesePrComment', () => {
  describe('1行に複数の日本語文が含まれる場合', () => {
    test('句点「。」ごとに1行の空行を挿入した文字列を返すこと', () => {
      const input =
        'ご指摘ありがとうございます。該当箇所でロック取得前に状態を参照していたため修正しました。再確認をお願いします。'
      const expected = [
        'ご指摘ありがとうございます。',
        '',
        '該当箇所でロック取得前に状態を参照していたため修正しました。',
        '',
        '再確認をお願いします。'
      ].join('\n')
      assert.equal(formatJapanesePrComment(input), expected)
    })
  })

  describe('1行1文で改行区切りされた複数行の日本語文を渡した場合', () => {
    test('各文の間に1行の空行を補完して返すこと', () => {
      const input = '**確認結果** 仕様書と照合しました。\n問題ありませんでした。'
      const expected = '**確認結果** 仕様書と照合しました。\n\n問題ありませんでした。'
      assert.equal(formatJapanesePrComment(input), expected)
    })
  })

  describe('コードブロック・箇条書き・Markdown テーブルを含む場合', () => {
    test('非散文ブロックは分割せず散文の句点後にのみ空行を挿入すること', () => {
      const input = [
        '確認しました。以下の通り修正済みです。',
        '- テストを追加しました。カバレッジも確認済みです。',
        '| 項目 | 説明です。補足です。 |',
        '```ts',
        'const msg = "エラーです。再試行してください。";',
        '```'
      ].join('\n')
      const formatted = formatJapanesePrComment(input)
      assert.ok(formatted.includes('確認しました。\n\n以下の通り修正済みです。'))
      assert.ok(formatted.includes('- テストを追加しました。カバレッジも確認済みです。'))
      assert.ok(formatted.includes('| 項目 | 説明です。補足です。 |'))
      assert.ok(formatted.includes('const msg = "エラーです。再試行してください。";'))
    })
  })

  describe('引用行の直後に通常の日本語散文が続く場合や太字・URL・HTMLタグ内に句点を含む場合', () => {
    test('引用直後の空行を補完しつつ太字マーカーや URL・HTML タグを途中で切断しないこと', () => {
      const input = [
        '> 元のコメント',
        '確認して修正しました。問題ありません。',
        '**重要です。必ず確認してください。** 補足です。',
        '参照: https://example.com/a。b です。次の文です。',
        '<details><summary>詳細です。開きます。</summary>'
      ].join('\n')
      const formatted = formatJapanesePrComment(input)
      assert.ok(formatted.includes('> 元のコメント\n\n確認して修正しました。\n\n問題ありません。'))
      assert.ok(formatted.includes('**重要です。必ず確認してください。** 補足です。'))
      assert.ok(formatted.includes('https://example.com/a。b です。\n\n次の文です。'))
      assert.ok(formatted.includes('<details><summary>詳細です。開きます。</summary>'))
    })
  })
})

describe('chunkTextByLines', () => {
  describe('4,000 バイト上限を超える長大な diff テキストを渡した場合', () => {
    test('全チャンクを 4,000 バイト以下の配列に分割して返すこと', () => {
      const largeDiff = Array.from(
        { length: 600 },
        (_, i) => `+const line${i} = "テスト変更行_${i}";`
      ).join('\n')
      const chunks = chunkTextByLines(largeDiff, 4_000)
      assert.ok(chunks.length >= 4)
      for (const chunk of chunks) {
        assert.ok(utf8ByteLength(chunk) <= 4_000)
      }
    })
  })

  describe('単一行で上限バイト数を超える超長大行を含むパッチを渡した場合', () => {
    test('改行を注入して偽の diff 行を増やすことなく1行のまま上限バイト以下に切り詰めること', () => {
      const patch = `@@ -1,1 +1,2 @@\n+${'a'.repeat(1_200)}\n+const after = 1;`
      const chunks = chunkTextByLines(patch, 400)
      const joined = chunks.join('\n')
      assert.equal(joined.split('\n').length, 3)
      for (const chunk of chunks) {
        assert.ok(utf8ByteLength(chunk) <= 400)
      }
    })
  })
})

describe('parseGitHubRepoFromRemote', () => {
  describe('GitHub の標準 SSH・SSH エイリアス・HTTPS URL を渡した場合', () => {
    test('owner/repo を返すこと', () => {
      assert.equal(parseGitHubRepoFromRemote('git@github.com:acme/web-app.git'), 'acme/web-app')
      assert.equal(
        parseGitHubRepoFromRemote('git@github.com-work:acme/web-app.git'),
        'acme/web-app'
      )
      assert.equal(
        parseGitHubRepoFromRemote('https://github.com/acme/web-app.git'),
        'acme/web-app'
      )
    })
  })

  describe('GitHub 以外のホスト URL を渡した場合', () => {
    test('null を返すこと', () => {
      assert.equal(parseGitHubRepoFromRemote('git@gitlab.com:acme/web-app.git'), null)
    })
  })
})

describe('extractNotionUrls / parseRepositorySettingList', () => {
  describe('PR 本文に Markdown リンクと裸の Notion URL が重複して含まれる場合', () => {
    test('末尾記号を除いた一意の Notion URL 配列を出現順で返すこと', () => {
      const md =
        '仕様: [チケット](https://www.notion.so/acme/Spec-123abc)\n関連: https://acme-team.notion.site/Design-999xyz, https://www.notion.so/acme/Spec-123abc'
      assert.deepEqual(extractNotionUrls(md), [
        'https://www.notion.so/acme/Spec-123abc',
        'https://acme-team.notion.site/Design-999xyz'
      ])
    })
  })

  describe('大文字小文字違いの重複を含むリポジトリ文字列を渡した場合', () => {
    test('大文字小文字を区別せず重複除去した owner/repo 配列を返すこと', () => {
      assert.deepEqual(parseRepositorySettingList('acme/app, acme/api\nACME/app'), [
        'acme/app',
        'acme/api'
      ])
    })
  })
})

describe('GitHubClient.fetchPullRequestDetail', () => {
  describe('複数ページ（--slurp）の diff パッチ内に matrix[i][j] を含む場合', () => {
    test('パッチ内の ][ を破損させず全ファイルの patchChunks を保持して返すこと', async () => {
      const client = new GitHubClient(async (spec) => {
        if (spec.args.includes('graphql')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              data: {
                viewer: { login: 'axshia' },
                repository: {
                  pullRequest: {
                    id: 'PR_1',
                    number: 1,
                    title: 'matrix patch',
                    body: '',
                    url: 'https://github.com/acme/app/pull/1',
                    state: 'OPEN',
                    isDraft: false,
                    createdAt: '2026-12-20T00:00:00Z',
                    updatedAt: '2026-12-21T00:00:00Z',
                    headRefName: 'feat/m',
                    baseRefName: 'main',
                    headRefOid: 'oid1',
                    additions: 2,
                    deletions: 0,
                    changedFiles: 2,
                    mergeable: 'MERGEABLE',
                    reviewDecision: null,
                    repository: { nameWithOwner: 'acme/app' },
                    author: { login: 'axshia' },
                    assignees: { nodes: [] },
                    reviewRequests: { nodes: [] },
                    latestReviews: { nodes: [] },
                    reviews: { totalCount: 0, nodes: [] },
                    comments: { totalCount: 0, nodes: [] },
                    reviewThreads: { totalCount: 0, nodes: [] },
                    commits: { nodes: [] }
                  }
                }
              }
            }),
            stderr: '',
            timedOut: false
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            [
              {
                filename: 'a.ts',
                status: 'modified',
                additions: 1,
                deletions: 0,
                changes: 1,
                patch: '+const v = matrix[i][j];'
              }
            ],
            [
              {
                filename: 'b.md',
                status: 'modified',
                additions: 1,
                deletions: 0,
                changes: 1,
                patch: '+See [link][ref] here'
              }
            ]
          ]),
          stderr: '',
          timedOut: false
        }
      })

      const detail = await client.fetchPullRequestDetail('acme/app#1')
      assert.equal(detail.detail.files.length, 2)
      assert.equal(detail.detail.files[0].patchChunks[0], '+const v = matrix[i][j];')
      assert.equal(detail.detail.files[1].patchChunks[0], '+See [link][ref] here')
    })
  })

  describe('Fine-grained PAT で一部フィールドが FORBIDDEN となり gh が exitCode 1 と data を同時に返した場合', () => {
    test('例外にせず stdout の data から PR 一覧を正常に抽出して返すこと', async () => {
      const client = new GitHubClient(async () => ({
        exitCode: 1,
        stdout: JSON.stringify({
          data: {
            rateLimit: { remaining: 4800 },
            viewer: { login: 'axshia' },
            authored: {
              nodes: [
                {
                  id: 'PR_99',
                  number: 99,
                  title: 'feat: partial forbidden',
                  body: '',
                  url: 'https://github.com/acme/app/pull/99',
                  state: 'OPEN',
                  isDraft: false,
                  createdAt: '2026-12-20T00:00:00Z',
                  updatedAt: '2026-12-21T00:00:00Z',
                  headRefName: 'feat/p',
                  baseRefName: 'main',
                  headRefOid: 'oid99',
                  additions: 1,
                  deletions: 0,
                  changedFiles: 1,
                  mergeable: 'MERGEABLE',
                  reviewDecision: null,
                  repository: { nameWithOwner: 'acme/app' },
                  author: { login: 'axshia' },
                  assignees: { nodes: [] },
                  reviewRequests: { nodes: [{ requestedReviewer: null }] },
                  latestReviews: { nodes: [] },
                  reviews: { totalCount: 0, nodes: [] },
                  comments: { totalCount: 0, nodes: [] },
                  reviewThreads: { totalCount: 0, nodes: [] },
                  commits: { nodes: [] }
                }
              ]
            },
            assigned: { nodes: [] },
            requested: { nodes: [] },
            reviewed: { nodes: [] }
          },
          errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by personal access token' }]
        }),
        stderr: 'gh: Resource not accessible by personal access token',
        timedOut: false
      }))

      const res = await client.fetchPullRequests(['acme/app'])
      assert.equal(res.viewerLogin, 'axshia')
      assert.equal(res.prs.length, 1)
      assert.equal(res.prs[0].key, 'acme/app#99')
    })
  })
})

describe('GitHubClient のリリース申請の検出', () => {
  const RELEASE_URL = 'https://onecareer.slack.com/archives/C04910V97PF/p1797889287219179'

  // GraphQL が返す PR の node。テストごとに作成者とコメントだけを差し替える
  function buildRawPrNode(overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      id: 'PR_1',
      number: 1,
      title: 'feat: release target',
      body: '',
      url: 'https://github.com/acme/app/pull/1',
      state: 'OPEN',
      isDraft: false,
      createdAt: '2026-12-20T00:00:00Z',
      updatedAt: '2026-12-21T00:00:00Z',
      headRefName: 'feat/r',
      baseRefName: 'main',
      headRefOid: 'oid1',
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      mergeable: 'MERGEABLE',
      reviewDecision: null,
      repository: { nameWithOwner: 'acme/app' },
      author: { login: 'axshia' },
      assignees: { nodes: [] },
      reviewRequests: { nodes: [] },
      latestReviews: { nodes: [] },
      reviews: { totalCount: 0, nodes: [] },
      comments: { totalCount: 0, nodes: [] },
      reviewThreads: { totalCount: 0, nodes: [] },
      commits: { nodes: [] },
      ...overrides
    }
  }

  const releaseComment = {
    author: { login: 'axshia' },
    body: `リリース申請: ${RELEASE_URL}`,
    createdAt: '2026-12-21T02:03:04Z'
  }

  function buildListResponse(nodes: {
    authored?: Record<string, unknown>[]
    assigned?: Record<string, unknown>[]
  }): string {
    return JSON.stringify({
      data: {
        rateLimit: { remaining: 4800 },
        viewer: { login: 'axshia' },
        authored: { nodes: nodes.authored ?? [] },
        assigned: { nodes: nodes.assigned ?? [] },
        requested: { nodes: [] },
        reviewed: { nodes: [] }
      }
    })
  }

  describe('自分の PR の全体コメントに作成者の「リリース申請: URL」がある場合', () => {
    test('fetchPullRequests は自分の PR にだけ releaseRequest を入れて返すこと', async () => {
      const client = new GitHubClient(async () => ({
        exitCode: 0,
        stdout: buildListResponse({
          authored: [
            buildRawPrNode({ releaseCheckComments: { nodes: [releaseComment] } }),
            buildRawPrNode({
              id: 'PR_2',
              number: 2,
              releaseCheckComments: {
                nodes: [{ author: { login: 'axshia' }, body: 'CI を直した', createdAt: '2026-12-21T00:00:00Z' }]
              }
            })
          ],
          assigned: [
            // 他人の PR は、本人が申請を書いていても判定の対象にしない
            buildRawPrNode({
              id: 'PR_3',
              number: 3,
              author: { login: 'ken' },
              releaseCheckComments: {
                nodes: [{ ...releaseComment, author: { login: 'ken' } }]
              }
            })
          ]
        }),
        stderr: '',
        timedOut: false
      }))

      const res = await client.fetchPullRequests(['acme/app'])
      const byKey = new Map(res.prs.map((pr) => [pr.key, pr]))
      assert.deepEqual(byKey.get('acme/app#1')?.releaseRequest, {
        url: RELEASE_URL,
        commentedAt: '2026-12-21T02:03:04Z'
      })
      assert.equal(byKey.get('acme/app#2')?.releaseRequest, undefined)
      assert.equal(byKey.get('acme/app#3')?.releaseRequest, undefined)
    })

    test('fetchPullRequests は判定用のコメントを authored の検索でだけ取ること', async () => {
      const queries: string[] = []
      const client = new GitHubClient(async (spec) => {
        queries.push(String(JSON.parse(String(spec.stdin)).query))
        return { exitCode: 0, stdout: buildListResponse({}), stderr: '', timedOut: false }
      })

      await client.fetchPullRequests(['acme/app'])
      assert.equal(queries.length, 1)
      assert.match(queries[0], /authored: search\([^)]*\) \{ nodes \{ \.\.\.AuthoredPrCard \} \}/)
      assert.match(queries[0], /assigned: search\([^)]*\) \{ nodes \{ \.\.\.PrCard \} \}/)
      assert.match(queries[0], /requested: search\([^)]*\) \{ nodes \{ \.\.\.PrCard \} \}/)
      assert.match(queries[0], /reviewed: search\([^)]*\) \{ nodes \{ \.\.\.PrCard \} \}/)
      assert.equal(queries[0].split('releaseCheckComments: comments(last: 40)').length - 1, 1)
    })

    test('fetchPullRequestDetail は comments から同じ releaseRequest を summary に入れて返すこと', async () => {
      const client = new GitHubClient(async (spec) => {
        if (spec.args.includes('graphql')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              data: {
                viewer: { login: 'axshia' },
                repository: {
                  pullRequest: buildRawPrNode({
                    comments: {
                      totalCount: 2,
                      nodes: [
                        {
                          id: 'IC_1',
                          databaseId: 1,
                          author: { login: 'ken' },
                          body: 'LGTM です',
                          createdAt: '2026-12-20T05:00:00Z',
                          url: 'https://github.com/acme/app/pull/1#issuecomment-1'
                        },
                        {
                          id: 'IC_2',
                          databaseId: 2,
                          ...releaseComment,
                          url: 'https://github.com/acme/app/pull/1#issuecomment-2'
                        }
                      ]
                    }
                  })
                }
              }
            }),
            stderr: '',
            timedOut: false
          }
        }
        return { exitCode: 0, stdout: JSON.stringify([[]]), stderr: '', timedOut: false }
      })

      const res = await client.fetchPullRequestDetail('acme/app#1')
      assert.deepEqual(res.detail.summary.releaseRequest, {
        url: RELEASE_URL,
        commentedAt: '2026-12-21T02:03:04Z'
      })
    })
  })

  describe('他人の PR の全体コメントに「リリース申請: URL」がある場合', () => {
    test('fetchPullRequestDetail は summary に releaseRequest を入れないこと', async () => {
      const client = new GitHubClient(async (spec) => {
        if (spec.args.includes('graphql')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              data: {
                viewer: { login: 'axshia' },
                repository: {
                  pullRequest: buildRawPrNode({
                    author: { login: 'ken' },
                    comments: {
                      totalCount: 1,
                      nodes: [
                        {
                          id: 'IC_1',
                          databaseId: 1,
                          ...releaseComment,
                          author: { login: 'ken' },
                          url: 'https://github.com/acme/app/pull/1#issuecomment-1'
                        }
                      ]
                    }
                  })
                }
              }
            }),
            stderr: '',
            timedOut: false
          }
        }
        return { exitCode: 0, stdout: JSON.stringify([[]]), stderr: '', timedOut: false }
      })

      const res = await client.fetchPullRequestDetail('acme/app#1')
      assert.equal(res.detail.summary.releaseRequest, undefined)
    })
  })

  describe('判定用のコメントを含む一覧の応答が上限サイズを超えた場合', () => {
    test('コメントを取らないクエリでやり直し、releaseRequest なしで PR 一覧を返すこと', async () => {
      const queries: string[] = []
      const client = new GitHubClient(async (spec) => {
        const query = String(JSON.parse(String(spec.stdin)).query)
        queries.push(query)
        if (query.includes('releaseCheckComments')) {
          return { exitCode: 0, stdout: '{"data":{"viewer"', stderr: '', timedOut: false, truncated: true }
        }
        return {
          exitCode: 0,
          stdout: buildListResponse({ authored: [buildRawPrNode({})] }),
          stderr: '',
          timedOut: false
        }
      })

      const res = await client.fetchPullRequests(['acme/app'])
      assert.equal(queries.length, 2)
      assert.equal(queries[1].includes('releaseCheckComments'), false)
      assert.equal(queries[1].includes('AuthoredPrCard'), false)
      assert.equal(res.prs.length, 1)
      assert.equal(res.prs[0].key, 'acme/app#1')
      assert.equal(res.prs[0].releaseRequest, undefined)
    })
  })

  describe('一覧の取得が上限サイズの超過以外の理由で失敗した場合', () => {
    test('やり直さずに失敗させること', async () => {
      let callCount = 0
      const client = new GitHubClient(async () => {
        callCount++
        return { exitCode: 1, stdout: '', stderr: '', timedOut: true }
      })

      await assert.rejects(() => client.fetchPullRequests(['acme/app']))
      assert.equal(callCount, 1)
    })
  })
})

describe('evaluatePrStateTransitions', () => {
  describe('初回同期で自分が作成した未アサイン PR が存在する場合', () => {
    test('通知や過去 PR の一斉 AI チェックを発火させず自動アサイン対象のみを返すこと', () => {
      const pr = makePr({ assignees: [] })
      const out = evaluatePrStateTransitions({
        previous: { initialized: false, seenByPr: {} },
        prs: [pr],
        viewerLogin: 'axshia',
        autoAssignSelf: true,
        autoAiCheck: true,
        existingAnalyses: {}
      })
      assert.equal(out.newNotifications.length, 0)
      assert.equal(out.prsToAutoAssign.length, 1)
      assert.equal(out.prsNeedingAiCheck.length, 0)
    })
  })

  describe('2回目以降の同期で他者のスレッド返信と承認が追加され自分のコメントも混在する場合', () => {
    test('自分のコメントは除外しつつ他者の返信と承認を未読通知および AI 再チェック対象に含めること', () => {
      const initial = evaluatePrStateTransitions({
        previous: { initialized: false, seenByPr: {} },
        prs: [
          makePr({
            assignees: ['axshia'],
            latestActivityTokens: [{ id: 'tc:1', authorLogin: 'sato' }],
            reviewerStatuses: [{ login: 'sato', state: 'PENDING', submittedAt: null }]
          })
        ],
        viewerLogin: 'axshia',
        autoAssignSelf: true,
        autoAiCheck: true,
        existingAnalyses: {}
      })

      const second = evaluatePrStateTransitions({
        previous: initial.nextTracker,
        prs: [
          makePr({
            assignees: ['axshia'],
            latestActivityTokens: [
              { id: 'tc:1', authorLogin: 'sato' },
              { id: 'tc:2', authorLogin: 'axshia' },
              { id: 'tc:3', authorLogin: 'sato' }
            ],
            reviewerStatuses: [
              { login: 'sato', state: 'APPROVED', submittedAt: '2026-12-21T09:00:00Z' }
            ]
          })
        ],
        viewerLogin: 'axshia',
        autoAssignSelf: true,
        autoAiCheck: true,
        existingAnalyses: {
          'acme/app#10': {
            prKey: 'acme/app#10',
            analyzedHeadOid: 'oid111'
          } as any
        }
      })

      assert.equal(second.newNotifications.length, 2)
      const commentNotif = second.newNotifications.find((n) => n.kind === 'commented')
      assert.ok(commentNotif)
      assert.match(commentNotif.summary, /1 件追加/)
      assert.equal(second.prsNeedingAiCheck.length, 1)
    })
  })
})

describe('computeStatusBarState', () => {
  describe('未読の承認通知のみが1件存在する場合', () => {
    test('tone が success で未読件数を含むステータスバー状態を返すこと', () => {
      const bar = computeStatusBarState({
        prs: [makePr()],
        notifications: [
          {
            id: 'n1',
            prKey: 'acme/app#10',
            repo: 'acme/app',
            prNumber: 10,
            prTitle: 'feat',
            kind: 'approved',
            actor: 'sato',
            summary: '承認',
            createdAt: 1000,
            read: false
          }
        ],
        activeJobsCount: 0
      })
      assert.equal(bar.tone, 'success')
      assert.match(bar.text, /新着 1/)
    })
  })
})

describe('worker 統合リクエスト処理', () => {
  describe('未アサインの自 PR 同期・プリセット適用・AI チェック実行を順に行った場合', () => {
    test('自動アサイン実行・作成者および承認済メンバーを除外したレビュアー依頼・AI 解析結果保存を行うこと', async () => {
      const calls: { cmd: string; args: string[]; stdin?: string }[] = []

      workerModule.__setWorkerTestConfig({
        disableTimers: true,
        runner: async (spec) => {
          calls.push({ cmd: spec.command, args: spec.args, stdin: spec.stdin })

          if (spec.command === 'git' && spec.args.includes('get-url')) {
            return {
              exitCode: 0,
              stdout: 'git@github.com:acme/app.git\n',
              stderr: '',
              timedOut: false
            }
          }

          if (spec.command === 'gh' && spec.args[0] === 'api' && spec.args[1] === 'graphql') {
            const payload = JSON.parse(spec.stdin || '{}')
            if (String(payload.query).includes('query PrList')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  data: {
                    viewer: { login: 'axshia' },
                    authored: {
                      nodes: [
                        {
                          id: 'PR_10',
                          number: 10,
                          title: 'feat: 決済リトライ追加',
                          body: 'チケット: https://www.notion.so/acme/Retry-Spec-99999999aaaa1111bbbb2222cccc3333?pvs=4',
                          url: 'https://github.com/acme/app/pull/10',
                          state: 'OPEN',
                          isDraft: false,
                          createdAt: '2026-12-20T00:00:00Z',
                          updatedAt: '2026-12-21T01:00:00Z',
                          headRefName: 'feat/retry',
                          baseRefName: 'main',
                          headRefOid: 'head999',
                          additions: 25,
                          deletions: 3,
                          changedFiles: 1,
                          mergeable: 'MERGEABLE',
                          reviewDecision: 'REVIEW_REQUIRED',
                          repository: { nameWithOwner: 'acme/app' },
                          author: { login: 'axshia' },
                          assignees: { nodes: [] },
                          reviewRequests: { nodes: [] },
                          latestReviews: {
                            nodes: [
                              {
                                author: { login: 'already-approved' },
                                state: 'APPROVED',
                                submittedAt: '2026-12-21T00:30:00Z'
                              }
                            ]
                          },
                          reviews: { totalCount: 0, nodes: [] },
                          comments: { totalCount: 0, nodes: [] },
                          reviewThreads: {
                            totalCount: 1,
                            nodes: [{ isResolved: false, comments: { totalCount: 1, nodes: [] } }]
                          },
                          commits: {
                            nodes: [
                              {
                                commit: {
                                  oid: 'head999',
                                  statusCheckRollup: { state: 'SUCCESS' }
                                }
                              }
                            ]
                          }
                        }
                      ]
                    },
                    assigned: { nodes: [] },
                    requested: { nodes: [] },
                    reviewed: { nodes: [] }
                  }
                }),
                stderr: '',
                timedOut: false
              }
            }

            if (String(payload.query).includes('query PrDetail')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  data: {
                    viewer: { login: 'axshia' },
                    repository: {
                      pullRequest: {
                        id: 'PR_10',
                        number: 10,
                        title: 'feat: 決済リトライ追加',
                        body: 'チケット: https://www.notion.so/acme/Retry-Spec-99999999aaaa1111bbbb2222cccc3333?pvs=4',
                        url: 'https://github.com/acme/app/pull/10',
                        state: 'OPEN',
                        isDraft: false,
                        createdAt: '2026-12-20T00:00:00Z',
                        updatedAt: '2026-12-21T01:00:00Z',
                        headRefName: 'feat/retry',
                        baseRefName: 'main',
                        headRefOid: 'head999',
                        additions: 25,
                        deletions: 3,
                        changedFiles: 1,
                        mergeable: 'MERGEABLE',
                        reviewDecision: 'REVIEW_REQUIRED',
                        repository: { nameWithOwner: 'acme/app' },
                        author: { login: 'axshia' },
                        assignees: { nodes: [{ login: 'axshia' }] },
                        reviewRequests: { nodes: [] },
                        latestReviews: { nodes: [] },
                        reviews: { totalCount: 0, nodes: [] },
                        comments: { totalCount: 0, nodes: [] },
                        reviewThreads: {
                          totalCount: 1,
                          nodes: [
                            {
                              id: 'PRRT_1',
                              isResolved: false,
                              isOutdated: false,
                              path: 'src/retry.ts',
                              line: 18,
                              originalLine: 18,
                              comments: {
                                nodes: [
                                  {
                                    id: 'PRRC_1',
                                    databaseId: 501,
                                    body: '最大リトライ回数が無限ループになりませんか？',
                                    path: 'src/retry.ts',
                                    line: 18,
                                    originalLine: 18,
                                    diffHunk: '@@ -15,3 +15,6 @@\n+while (attempts < maxRetries)',
                                    createdAt: '2026-12-21T01:00:00Z',
                                    url: 'https://github.com/acme/app/pull/10#discussion_r501',
                                    author: { login: 'reviewer-bob' },
                                    replyTo: null
                                  }
                                ]
                              }
                            }
                          ]
                        },
                        commits: {
                          nodes: [
                            {
                              commit: {
                                oid: 'head999',
                                statusCheckRollup: { state: 'SUCCESS' }
                              }
                            }
                          ]
                        }
                      }
                    }
                  }
                }),
                stderr: '',
                timedOut: false
              }
            }
          }

          if (
            spec.command === 'gh' &&
            spec.args[0] === 'api' &&
            spec.args.some((a) => a.includes('/files'))
          ) {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                [
                  {
                    filename: 'src/retry.ts',
                    status: 'modified',
                    additions: 25,
                    deletions: 3,
                    changes: 28,
                    patch: '@@ -1,3 +1,6 @@\n+export const MAX_RETRIES = 3;'
                  }
                ]
              ]),
              stderr: '',
              timedOut: false
            }
          }

          if (spec.command === 'gh' && spec.args[0] === 'pr' && spec.args[1] === 'edit') {
            return {
              exitCode: 0,
              stdout: 'https://github.com/acme/app/pull/10\n',
              stderr: '',
              timedOut: false
            }
          }

          if (spec.command === 'claude') {
            if (spec.args.includes('--strict-mcp-config')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  is_error: false,
                  structured_output: {
                    overviewFact: '最大3回のリトライ制御を追加',
                    intentAnalysis: '一時的通信障害への耐性向上',
                    walkthroughSteps: ['MAX_RETRIES = 3 を定義'],
                    fileFindings: [
                      {
                        path: 'src/retry.ts',
                        changeSummary: '最大3回リトライ処理を追加',
                        technicalDetail: 'attempts をインクリメントして上限で抜ける。',
                        riskLevel: 'low'
                      }
                    ],
                    ticketVerification: 'Notion 仕様の最大3回要件と一致',
                    potentialIssues: [],
                    commentFindings: [
                      {
                        commentId: 'PRRC_1',
                        factualAssessment: 'catch 内で attempts が増えない',
                        matchesCodeAndSpec: 'accurate_issue',
                        recommendedHandling: 'catch 内で加算する'
                      }
                    ]
                  }
                }),
                stderr: '',
                timedOut: false
              }
            }
            // Claude がクエリパラメータなしの正規化 Notion URL を返してもページ ID で一致することを確認
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                is_error: false,
                structured_output: {
                  tickets: [
                    {
                      url: 'https://www.notion.so/Retry-Spec-99999999-aaaa-1111-bbbb-2222cccc3333',
                      title: '決済リトライ仕様',
                      summary: '一時エラー時に最大3回リトライする',
                      acceptanceCriteria: ['最大3回で打ち切ること'],
                      constraints: [],
                      found: true,
                      errorReason: ''
                    }
                  ]
                }
              }),
              stderr: '',
              timedOut: false
            }
          }

          if (spec.command === 'agy') {
            const schemaIdx = spec.args.indexOf('--json-schema')
            const schemaStr = schemaIdx >= 0 ? spec.args[schemaIdx + 1] : ''
            if (schemaStr.includes('focusAreas')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  status: 'SUCCESS',
                  structured_output: {
                    focusAreas: ['ループ終了条件'],
                    ticketCheckpoints: ['最大3回の上限'],
                    commentTargets: [
                      { commentId: 'PRRC_1', questionToVerify: '例外発生時にカウンタが進むか' }
                    ]
                  }
                }),
                stderr: '',
                timedOut: false
              }
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                status: 'SUCCESS',
                structured_output: {
                  summary: {
                    overview: '決済通信エラー時のリトライ処理を追加する PR。',
                    intentAndBackground: '一時エラーでの決済失敗を防ぐため。',
                    walkthrough: ['MAX_RETRIES 定数の追加'],
                    fileExplanations: [
                      {
                        path: 'src/retry.ts',
                        changeSummary: 'リトライ制御関数の追加',
                        technicalDetail: '例外時のカウンタ更新位置に修正余地あり。',
                        riskLevel: 'medium'
                      }
                    ]
                  },
                  overallVerdict: {
                    verdict: 'needs_changes',
                    headline: '例外時のリトライ回数加算漏れを修正すべき',
                    rationale: 'catch 経路でカウンタが進まない可能性がある。',
                    ticketAlignment: '上限3回の方針自体は Notion チケット通り。',
                    findings: [],
                    suggestedReviewEvent: 'REQUEST_CHANGES',
                    suggestedReviewBody: 'リトライ上限の扱いに懸念があります。確認をお願いします。'
                  },
                  commentEvaluations: [
                    {
                      commentId: 'PRRC_1',
                      validity: 'valid_must_fix',
                      rationale: 'catch ブロックで attempts が増えないため指摘は妥当。',
                      suggestedAction: 'catch 内で attempts を加算する。',
                      draftReply:
                        'ご指摘ありがとうございます。catch 経路で attempts が加算されていなかったため修正します。'
                    }
                  ]
                }
              }),
              stderr: '',
              timedOut: false
            }
          }

          return { exitCode: 0, stdout: '', stderr: '', timedOut: false }
        }
      })

      const host = mockHost({
        settings: {
          autoAiCheck: false,
          autoAssignSelf: true
        },
        results: {
          'project.list': {
            projects: [{ id: 'p1', name: 'app', kind: 'git', hostId: 'local', path: '/repo/app' }],
            truncated: false
          },
          'workspace.list': { workspaces: [], truncated: false },
          'workspace.readContext': null,
          'statusBar.update': { ok: true },
          'notifications.show': { delivered: true }
        }
      })

      const worker = await mountWorker(workerModule, { host })

      const refreshRes = await worker.request('pr.refresh')
      assert.equal(refreshRes.snapshot.prs.length, 1)
      assert.ok(
        calls.some(
          (c) =>
            c.cmd === 'gh' && c.args.includes('--add-assignee') && c.args.includes('@me')
        )
      )

      const presetRes = await worker.request('presets.save', {
        preset: {
          repo: 'acme/app',
          label: 'チーム全員',
          reviewers: ['alice', 'axshia', 'already-approved', 'bob']
        }
      })
      const savedId = presetRes.presets[0].id

      const applyRes = await worker.request('pr.applyReviewerPreset', {
        prKey: 'acme/app#10',
        presetId: savedId
      })
      assert.deepEqual(applyRes.appliedReviewers, ['alice', 'bob'])

      await worker.request('pr.runAiCheck', { prKey: 'acme/app#10', refreshNotion: true })
      for (let i = 0; i < 30; i++) {
        const det = await worker.request('pr.getDetail', { prKey: 'acme/app#10' })
        if (det.analysis) break
        await new Promise((r) => setTimeout(r, 20))
      }

      const beforeView = refreshRes.snapshot.prs[0]
      assert.equal(beforeView.unread.neverViewed, true)

      const detailRes = await worker.request('pr.getDetail', { prKey: 'acme/app#10' })
      // 詳細取得時に既読（閲覧済み）として記録されること
      assert.equal(detailRes.snapshot.prs[0].unread.neverViewed, false)
      assert.ok(detailRes.analysis)
      assert.equal(detailRes.analysis.overallVerdict.verdict, 'needs_changes')
      assert.equal(detailRes.analysis.notionTickets[0].status, 'fetched')
      assert.equal(detailRes.analysis.notionTickets[0].title, '決済リトライ仕様')
      assert.ok(
        detailRes.analysis.commentEvaluations[0].draftReply.includes(
          'ご指摘ありがとうございます。\n\ncatch 経路で attempts が加算されていなかったため修正します。'
        )
      )

      assert.deepEqual(worker.refusals, [])
      await worker.deactivate()
    })
  })

  describe('プリセットの一部が依頼中・コメント済み・変更要求済みの自分の PR にプリセットを適用した場合', () => {
    test('まだ関わっていないメンバーだけにレビューを依頼し、依頼中・レビュー済みの人には依頼し直さないこと', async () => {
      const editArgs: string[][] = []

      // 自分（axshia）の PR。A は依頼中、B はコメント済み、E は変更要求済み、C と D は未アサイン
      const prNode = {
        id: 'PR_30',
        number: 30,
        title: 'feat: partial reviewers',
        body: '',
        url: 'https://github.com/acme/app/pull/30',
        state: 'OPEN',
        isDraft: false,
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-21T01:00:00Z',
        headRefName: 'feat/partial',
        baseRefName: 'main',
        headRefOid: 'oid30',
        additions: 3,
        deletions: 1,
        changedFiles: 1,
        mergeable: 'MERGEABLE',
        reviewDecision: 'CHANGES_REQUESTED',
        repository: { nameWithOwner: 'acme/app' },
        author: { login: 'axshia' },
        assignees: { nodes: [{ login: 'axshia' }] },
        reviewRequests: {
          nodes: [{ requestedReviewer: { __typename: 'User', login: 'A' } }]
        },
        latestReviews: {
          nodes: [
            { author: { login: 'B' }, state: 'COMMENTED', submittedAt: '2026-12-21T00:10:00Z' },
            {
              author: { login: 'E' },
              state: 'CHANGES_REQUESTED',
              submittedAt: '2026-12-21T00:20:00Z'
            }
          ]
        },
        reviews: { totalCount: 0, nodes: [] },
        comments: { totalCount: 0, nodes: [] },
        reviewThreads: { totalCount: 0, nodes: [] },
        commits: { nodes: [] }
      }

      workerModule.__setWorkerTestConfig({
        disableTimers: true,
        runner: async (spec) => {
          if (spec.command === 'git' && spec.args.includes('get-url')) {
            return { exitCode: 0, stdout: 'git@github.com:acme/app.git\n', stderr: '', timedOut: false }
          }
          if (spec.command === 'gh' && spec.args[0] === 'api' && spec.args[1] === 'graphql') {
            const payload = JSON.parse(spec.stdin || '{}')
            if (String(payload.query).includes('query PrList')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  data: {
                    viewer: { login: 'axshia' },
                    authored: { nodes: [prNode] },
                    assigned: { nodes: [] },
                    requested: { nodes: [] },
                    reviewed: { nodes: [] }
                  }
                }),
                stderr: '',
                timedOut: false
              }
            }
            if (String(payload.query).includes('query PrDetail')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  data: { viewer: { login: 'axshia' }, repository: { pullRequest: prNode } }
                }),
                stderr: '',
                timedOut: false
              }
            }
          }
          if (
            spec.command === 'gh' &&
            spec.args[0] === 'api' &&
            spec.args.some((a) => a.includes('/files'))
          ) {
            return { exitCode: 0, stdout: JSON.stringify([[]]), stderr: '', timedOut: false }
          }
          if (spec.command === 'gh' && spec.args[0] === 'pr' && spec.args[1] === 'edit') {
            editArgs.push(spec.args)
            return {
              exitCode: 0,
              stdout: 'https://github.com/acme/app/pull/30\n',
              stderr: '',
              timedOut: false
            }
          }
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false }
        }
      })

      const host = mockHost({
        settings: { autoAiCheck: false, autoAssignSelf: false },
        results: {
          'project.list': {
            projects: [{ id: 'p1', name: 'app', kind: 'git', hostId: 'local', path: '/repo/app' }],
            truncated: false
          },
          'workspace.list': { workspaces: [], truncated: false },
          'workspace.readContext': null,
          'statusBar.update': { ok: true },
          'notifications.show': { delivered: true }
        }
      })
      const worker = await mountWorker(workerModule, { host })

      const refreshRes = await worker.request('pr.refresh')
      assert.deepEqual(refreshRes.snapshot.prs[0].requestedReviewers, ['A'])

      const presetRes = await worker.request('presets.save', {
        preset: {
          repo: 'acme/app',
          label: 'デフォルトレビュアー',
          reviewers: ['A', 'B', 'E', 'axshia', 'C', 'D']
        }
      })

      const applyRes = await worker.request('pr.applyReviewerPreset', {
        prKey: 'acme/app#30',
        presetId: presetRes.presets[0].id
      })
      assert.deepEqual(applyRes.appliedReviewers, ['C', 'D'])

      const reviewerEdits = editArgs.filter((args) => args.includes('--add-reviewer'))
      assert.equal(reviewerEdits.length, 1)
      assert.equal(reviewerEdits[0][reviewerEdits[0].indexOf('--add-reviewer') + 1], 'C,D')
    })
  })

  describe('コラボレーター検索・レビュアー更新・スタックしたインライン指摘の一括レビュー送信を行った場合', () => {
    test('assignableUsers 取得とキャッシュ、作成者を除外したレビュアー増減、有効行の threads 一括送信とハンク外指摘の総評統合および GraphQL 更新エラー検知を行うこと', async () => {
      let assignableCalls = 0
      let batchReviewCalls = 0
      let lastReviewMutationVars: Record<string, any> | null = null
      let lastEditArgs: string[] = []
      let shouldFailMutation = false
      let currentRemoteHeadOid = 'oid20'
      let currentRemotePatch =
        '@@ -10,2 +10,4 @@\n const a = 1;\n+const b = 2;\n+const c = 3;\n const d = 4;'

      workerModule.__setWorkerTestConfig({
        disableTimers: true,
        runner: async (spec) => {
          if (spec.command === 'gh' && spec.args[0] === 'api' && spec.args[1] === 'graphql') {
            const payload = JSON.parse(spec.stdin || '{}')
            const q = String(payload.query || '')

            if (q.includes('query RepoAssignableUsers')) {
              assignableCalls += 1
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  data: {
                    repository: {
                      assignableUsers: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            login: 'alice',
                            name: 'Alice Sato',
                            avatarUrl: 'https://avatars.example/alice.png'
                          },
                          {
                            login: 'bob',
                            name: 'Bob Suzuki',
                            avatarUrl: 'https://avatars.example/bob.png'
                          }
                        ]
                      }
                    }
                  }
                }),
                stderr: '',
                timedOut: false
              }
            }

            if (q.includes('mutation AddPrBatchReview')) {
              batchReviewCalls += 1
              lastReviewMutationVars = payload.variables
              if (shouldFailMutation) {
                return {
                  exitCode: 1,
                  stdout: JSON.stringify({
                    data: { addPullRequestReview: null },
                    errors: [{ message: 'User already has a pending review' }]
                  }),
                  stderr: '',
                  timedOut: false
                }
              }
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  data: {
                    addPullRequestReview: {
                      pullRequestReview: { id: 'PRR_1', state: payload.variables.event }
                    }
                  }
                }),
                stderr: '',
                timedOut: false
              }
            }

            if (q.includes('query PrList')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  data: {
                    viewer: { login: 'axshia' },
                    authored: { nodes: [] },
                    assigned: { nodes: [] },
                    requested: {
                      nodes: [
                        {
                          id: 'PR_20',
                          number: 20,
                          title: 'feat: バッチレビュー対象 PR',
                          body: '',
                          url: 'https://github.com/acme/app/pull/20',
                          state: 'OPEN',
                          isDraft: false,
                          createdAt: '2026-12-20T00:00:00Z',
                          updatedAt: '2026-12-21T01:00:00Z',
                          headRefName: 'feat/batch',
                          baseRefName: 'main',
                          headRefOid: 'oid20',
                          additions: 5,
                          deletions: 1,
                          changedFiles: 1,
                          mergeable: 'MERGEABLE',
                          reviewDecision: 'REVIEW_REQUIRED',
                          repository: { nameWithOwner: 'acme/app' },
                          author: { login: 'ken' },
                          assignees: { nodes: [] },
                          reviewRequests: { nodes: [] },
                          latestReviews: { nodes: [] },
                          reviews: { totalCount: 0, nodes: [] },
                          comments: { totalCount: 0, nodes: [] },
                          reviewThreads: { totalCount: 0, nodes: [] },
                          commits: { nodes: [] }
                        }
                      ]
                    },
                    reviewed: { nodes: [] }
                  }
                }),
                stderr: '',
                timedOut: false
              }
            }

            if (q.includes('query PrDetail')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  data: {
                    viewer: { login: 'axshia' },
                    repository: {
                      pullRequest: {
                        id: 'PR_20',
                        number: 20,
                        title: 'feat: バッチレビュー対象 PR',
                        body: '',
                        url: 'https://github.com/acme/app/pull/20',
                        state: 'OPEN',
                        isDraft: false,
                        createdAt: '2026-12-20T00:00:00Z',
                        updatedAt: '2026-12-21T01:00:00Z',
                        headRefName: 'feat/batch',
                        baseRefName: 'main',
                        headRefOid: currentRemoteHeadOid,
                        additions: 5,
                        deletions: 1,
                        changedFiles: 1,
                        mergeable: 'MERGEABLE',
                        reviewDecision: 'REVIEW_REQUIRED',
                        repository: { nameWithOwner: 'acme/app' },
                        author: { login: 'ken' },
                        assignees: { nodes: [] },
                        reviewRequests: { nodes: [] },
                        latestReviews: { nodes: [] },
                        reviews: { totalCount: 0, nodes: [] },
                        comments: { totalCount: 0, nodes: [] },
                        reviewThreads: { totalCount: 0, nodes: [] },
                        commits: { nodes: [] }
                      }
                    }
                  }
                }),
                stderr: '',
                timedOut: false
              }
            }
          }

          if (
            spec.command === 'gh' &&
            spec.args[0] === 'api' &&
            spec.args.some((a) => a.includes('/files'))
          ) {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                [
                  {
                    filename: 'src/service.ts',
                    status: 'modified',
                    additions: 2,
                    deletions: 0,
                    changes: 2,
                    patch: currentRemotePatch
                  }
                ]
              ]),
              stderr: '',
              timedOut: false
            }
          }

          if (spec.command === 'gh' && spec.args[0] === 'pr' && spec.args[1] === 'edit') {
            lastEditArgs = spec.args
            return { exitCode: 0, stdout: '', stderr: '', timedOut: false }
          }

          return { exitCode: 0, stdout: '', stderr: '', timedOut: false }
        }
      })

      const host = mockHost({
        settings: { autoAiCheck: false, autoAssignSelf: false },
        results: {
          'project.list': { projects: [], truncated: false },
          'workspace.list': { workspaces: [], truncated: false },
          'workspace.readContext': null,
          'statusBar.update': { ok: true },
          'notifications.show': { delivered: true }
        }
      })

      const worker = await mountWorker(workerModule, { host })
      await worker.request('pr.refresh')

      const dir1 = await worker.request('repo.getReviewerDirectory', { repo: 'acme/app' })
      assert.equal(dir1.source, 'assignableUsers')
      assert.equal(dir1.users.length, 2)
      assert.equal(assignableCalls, 1)

      // 2回目はキャッシュから返り GraphQL を再実行しないこと
      const dir2 = await worker.request('repo.getReviewerDirectory', { repo: 'acme/app' })
      assert.equal(dir2.users.length, 2)
      assert.equal(assignableCalls, 1)

      // PR 作成者 ken は追加対象から自動除外されること
      const upd = await worker.request('pr.updateReviewRequests', {
        prKey: 'acme/app#20',
        add: ['alice', 'ken'],
        remove: ['bob']
      })
      assert.deepEqual(upd.added, ['alice'])
      assert.deepEqual(upd.removed, ['bob'])
      assert.ok(lastEditArgs.includes('--add-reviewer'))
      assert.ok(lastEditArgs.includes('alice'))
      assert.ok(lastEditArgs.includes('--remove-reviewer'))

      // フレーム間共有スタックの保存と取得が PR 単位で正確に動作すること
      await worker.request('stack.setForPr', {
        prKey: 'acme/app#20',
        items: [
          {
            id: 'stk-1',
            prKey: 'acme/app#20',
            headOid: 'oid20',
            sourceKind: 'diff_line',
            path: 'src/service.ts',
            line: 11,
            side: 'RIGHT',
            body: 'テストコメントです。',
            codePreview: 'const b = 2;',
            createdAt: 1000
          }
        ],
        reviewDraft: '総評ドラフト'
      })
      const loadedStacks = await worker.request('stack.getAll')
      assert.equal(loadedStacks.stacksByPr['acme/app#20']?.length, 1)
      assert.equal(loadedStacks.reviewDraftsByPr['acme/app#20'], '総評ドラフト')

      // 有効行 (L11) は threads に入り、diff 外の行 (L999) は総評 body に句点空行付きで統合されること
      const submitRes1 = await worker.request('pr.submitReview', {
        prKey: 'acme/app#20',
        clientRequestId: 'req-dedupe-1',
        event: 'COMMENT',
        body: '全体を確認しました。1点コメントしています。',
        expectedHeadOid: 'oid20',
        inlineComments: [
          {
            path: 'src/service.ts',
            line: 11,
            side: 'RIGHT',
            body: 'ここの初期値を確認しました。問題なさそうです。',
            headOid: 'oid20',
            codePreview: 'const b = 2;'
          },
          {
            path: 'src/service.ts',
            line: 999,
            side: 'RIGHT',
            body: '差分外の呼び出し元も確認お願いします。念のためです。'
          }
        ]
      })
      assert.equal(submitRes1.submitted, true)
      assert.equal(batchReviewCalls, 1)

      // 同一 clientRequestId での再送時は GitHub mutation を重複実行しないこと
      const submitDedupe = await worker.request('pr.submitReview', {
        prKey: 'acme/app#20',
        clientRequestId: 'req-dedupe-1',
        event: 'COMMENT',
        body: '全体を確認しました。1点コメントしています。'
      })
      assert.equal(submitDedupe.submitted, true)
      assert.equal(batchReviewCalls, 1)

      // リモートで新しいコミットがプッシュされ対象行のコードが別内容に変わった場合は誤行投稿を阻止して headMoved を返すこと
      currentRemoteHeadOid = 'oid21_new'
      currentRemotePatch =
        '@@ -10,2 +10,4 @@\n const a = 1;\n+const completelyDifferentLine = 99;\n+const b = 2;\n const d = 4;'
      const movedRes = await worker.request('pr.submitReview', {
        prKey: 'acme/app#20',
        clientRequestId: 'req-head-moved',
        event: 'COMMENT',
        body: '',
        expectedHeadOid: 'oid20',
        inlineComments: [
          {
            path: 'src/service.ts',
            line: 11,
            side: 'RIGHT',
            body: '旧 L11 への指摘です。',
            headOid: 'oid20',
            codePreview: 'const b = 2;'
          }
        ]
      })
      assert.equal(movedRes.submitted, false)
      assert.equal(movedRes.headMoved?.currentHeadOid, 'oid21_new')
      assert.equal(batchReviewCalls, 1)

      // 元に戻して GraphQL mutation エラー検証
      currentRemoteHeadOid = 'oid20'
      currentRemotePatch =
        '@@ -10,2 +10,4 @@\n const a = 1;\n+const b = 2;\n+const c = 3;\n const d = 4;'

      assert.ok(lastReviewMutationVars)
      assert.equal(lastReviewMutationVars.pullRequestId, 'PR_20')
      assert.equal(lastReviewMutationVars.commitOID, 'oid20')
      assert.equal(lastReviewMutationVars.threads.length, 1)
      assert.equal(lastReviewMutationVars.threads[0].path, 'src/service.ts')
      assert.equal(lastReviewMutationVars.threads[0].line, 11)
      assert.equal(
        lastReviewMutationVars.threads[0].body,
        'ここの初期値を確認しました。\n\n問題なさそうです。'
      )
      assert.ok(lastReviewMutationVars.body.includes('**`src/service.ts:L999`**'))
      assert.ok(
        lastReviewMutationVars.body.includes(
          '差分外の呼び出し元も確認お願いします。\n\n念のためです。'
        )
      )

      // GraphQL mutation が data と同時に errors を返した場合は握りつぶさず失敗させること
      shouldFailMutation = true
      await assert.rejects(
        () =>
          worker.request('pr.submitReview', {
            prKey: 'acme/app#20',
            event: 'COMMENT',
            body: '',
            inlineComments: [
              {
                path: 'src/service.ts',
                line: 11,
                side: 'RIGHT',
                body: '再送テストです。'
              }
            ]
          }),
        /GitHub GraphQL 更新エラー/
      )

      await worker.deactivate()
    })
  })
})

describe('createImageResolver / media.getImageDataUri', () => {
  const FAKE_GH_TOKEN = 'fake-gh-token-for-tests-0123456789'
  // PNG のシグネチャで始まる最小限のバイト列。中身の形式判定はマジックバイトだけを見る
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')

  type TransportCall = { url: string; authorization: string | null }

  function okPng(overrides: Partial<ImageTransportResponse> = {}): ImageTransportResponse {
    return {
      status: 200,
      location: null,
      contentType: 'image/png',
      tooLarge: false,
      bytes: PNG_BYTES,
      ...overrides
    }
  }

  function redirectTo(location: string): ImageTransportResponse {
    return { status: 302, location, contentType: null, tooLarge: false, bytes: null }
  }

  /** URL ごとの応答を返し、送られた Authorization ヘッダーを記録する偽の transport。 */
  function makeFakeTransport(
    routes: Record<string, (call: TransportCall) => ImageTransportResponse>
  ): { transport: ImageTransport; calls: TransportCall[] } {
    const calls: TransportCall[] = []
    const transport: ImageTransport = async (url, init) => {
      const call = { url, authorization: init.headers.Authorization ?? null }
      calls.push(call)
      const route = routes[url]
      if (!route) return { status: 404, location: null, contentType: null, tooLarge: false, bytes: null }
      return route(call)
    }
    return { transport, calls }
  }

  function makeResolver(
    routes: Record<string, (call: TransportCall) => ImageTransportResponse>,
    options: { addressesByHost?: Record<string, string[]> } = {}
  ) {
    const fake = makeFakeTransport(routes)
    let tokenReadCount = 0
    const resolver = createImageResolver({
      getGitHubToken: async () => {
        tokenReadCount += 1
        return FAKE_GH_TOKEN
      },
      transport: fake.transport,
      resolveHostAddresses: async (hostname) =>
        options.addressesByHost?.[hostname] ?? ['93.184.216.34']
    })
    return { resolver, calls: fake.calls, tokenReadCount: () => tokenReadCount }
  }

  describe('github.com と *.githubusercontent.com の画像 URL を渡した場合', () => {
    test('GitHub のトークンを Authorization に付けて取得し、PNG の data URI を返すこと', async () => {
      const { resolver, calls } = makeResolver({
        'https://github.com/user-attachments/assets/abc.png': () => okPng(),
        'https://private-user-images.githubusercontent.com/1/a.png': () => okPng()
      })

      const res = await resolver.resolve('https://github.com/user-attachments/assets/abc.png')
      assert.ok(res.dataUri?.startsWith('data:image/png;base64,iVBORw0KGgo'))
      await resolver.resolve('https://private-user-images.githubusercontent.com/1/a.png')

      assert.deepEqual(
        calls.map((c) => c.authorization),
        [`Bearer ${FAKE_GH_TOKEN}`, `Bearer ${FAKE_GH_TOKEN}`]
      )
    })

    test('署名付きクエリ（jwt・X-Amz-Signature）を持つ URL にはトークンを重ねて送らないこと', async () => {
      const signedJwt = 'https://private-user-images.githubusercontent.com/1/a.png?jwt=eyJhbGciOi'
      const signedAmz =
        'https://objects.githubusercontent.com/github-production/a.png?X-Amz-Signature=abc&X-Amz-Expires=300'
      const { resolver, calls } = makeResolver({
        [signedJwt]: () => okPng(),
        [signedAmz]: () => okPng()
      })

      await resolver.resolve(signedJwt)
      await resolver.resolve(signedAmz)
      assert.deepEqual(
        calls.map((c) => c.authorization),
        [null, null]
      )
    })

    test('同じ URL の 2 回目はキャッシュから返し、再取得しないこと', async () => {
      const url = 'https://github.com/user-attachments/assets/cached.png'
      const { resolver, calls } = makeResolver({ [url]: () => okPng() })

      const first = await resolver.resolve(url)
      const second = await resolver.resolve(url)
      assert.equal(second.dataUri, first.dataUri)
      assert.equal(calls.length, 1)
    })
  })

  describe('GitHub 以外のホストの画像 URL を渡した場合', () => {
    test('GitHub のトークンを読み出さず、Authorization なしで取得すること', async () => {
      const { resolver, calls, tokenReadCount } = makeResolver({
        'https://example.com/pic.png': () => okPng()
      })

      const res = await resolver.resolve('https://example.com/pic.png')
      assert.ok(res.dataUri?.startsWith('data:image/png;base64,'))
      assert.deepEqual(calls, [{ url: 'https://example.com/pic.png', authorization: null }])
      assert.equal(tokenReadCount(), 0)
    })

    test('GitHub に似せたホスト名や標準以外のポートにはトークンを送らないこと', async () => {
      const lookalikes = [
        'https://github.com.evil.example/a.png',
        'https://evilgithubusercontent.com/a.png',
        'https://githubusercontent.com.evil.example/a.png',
        'https://notgithub.com/a.png',
        'https://raw.githubusercontent.com.evil.example/a.png',
        'https://github.com:8443/a.png',
        'https://evil.example/a.png?host=github.com',
        'https://evil.example/github.com/a.png',
        'https://evil.example/a.png#@github.com'
      ]
      const routes: Record<string, () => ImageTransportResponse> = {}
      for (const url of lookalikes) {
        routes[url] = () => okPng()
      }
      const { resolver, calls, tokenReadCount } = makeResolver(routes)

      for (const url of lookalikes) {
        await resolver.resolve(url)
      }
      assert.equal(calls.length, lookalikes.length)
      for (const call of calls) {
        assert.equal(call.authorization, null, `トークンが送られた: ${call.url}`)
      }
      assert.equal(tokenReadCount(), 0)
    })

    test('資格情報を埋め込んだ URL（github.com@evil.example）は取得せず invalid_url を返すこと', async () => {
      const { resolver, calls } = makeResolver({})
      const res = await resolver.resolve('https://github.com@evil.example/a.png')
      assert.deepEqual(res, { dataUri: null, reason: 'invalid_url' })
      assert.equal(calls.length, 0)
    })
  })

  describe('GitHub の URL が外部ホストへリダイレクトされる場合', () => {
    test('転送先にはトークンを付けず、最初の GitHub へのリクエストにだけ付けること', async () => {
      const start = 'https://github.com/user-attachments/assets/redirect.png'
      const external = 'https://cdn.evil.example/stolen.png'
      const { resolver, calls } = makeResolver({
        [start]: () => redirectTo(external),
        [external]: () => okPng()
      })

      const res = await resolver.resolve(start)
      assert.ok(res.dataUri)
      assert.deepEqual(calls, [
        { url: start, authorization: `Bearer ${FAKE_GH_TOKEN}` },
        { url: external, authorization: null }
      ])
    })

    test('http や内部アドレスへの転送は追わずに fetch_failed を返すこと', async () => {
      const toHttp = 'https://github.com/user-attachments/assets/to-http.png'
      const toLoopback = 'https://github.com/user-attachments/assets/to-loopback.png'
      const toMetadata = 'https://github.com/user-attachments/assets/to-metadata.png'
      const { resolver, calls } = makeResolver({
        [toHttp]: () => redirectTo('http://example.com/a.png'),
        [toLoopback]: () => redirectTo('https://127.0.0.1/a.png'),
        [toMetadata]: () => redirectTo('https://169.254.169.254/latest/meta-data')
      })

      for (const url of [toHttp, toLoopback, toMetadata]) {
        assert.deepEqual(await resolver.resolve(url), { dataUri: null, reason: 'fetch_failed' })
      }
      // 転送先へのリクエストは 1 件も出ていない
      assert.deepEqual(
        calls.map((c) => c.url),
        [toHttp, toLoopback, toMetadata]
      )
    })

    test('転送が 5 回を超えて続く場合は打ち切って fetch_failed を返すこと', async () => {
      const loop = 'https://example.com/loop.png'
      const { resolver, calls } = makeResolver({ [loop]: () => redirectTo(loop) })
      assert.deepEqual(await resolver.resolve(loop), { dataUri: null, reason: 'fetch_failed' })
      assert.equal(calls.length, 6)
    })
  })

  describe('https 以外・内部向けの URL を渡した場合', () => {
    test('リクエストを 1 件も出さずに invalid_url を返すこと', async () => {
      const { resolver, calls } = makeResolver(
        {},
        { addressesByHost: { 'intranet.example': ['10.0.0.5'], 'rebind.example': ['93.184.216.34', '127.0.0.1'] } }
      )
      const blocked = [
        'http://example.com/a.png',
        'file:///etc/passwd',
        'data:image/png;base64,AAAA',
        'javascript:alert(1)',
        'https://localhost/a.png',
        'https://127.0.0.1/a.png',
        'https://[::1]/a.png',
        'https://10.1.2.3/a.png',
        'https://192.168.0.1/a.png',
        'https://169.254.169.254/latest/meta-data',
        'https://service.internal/a.png',
        // 名前解決の結果に内部アドレスが 1 つでも含まれるホストは拒否する
        'https://intranet.example/a.png',
        'https://rebind.example/a.png',
        'not a url',
        ''
      ]
      for (const url of blocked) {
        assert.deepEqual(
          await resolver.resolve(url),
          { dataUri: null, reason: 'invalid_url' },
          `拒否されなかった: ${url}`
        )
      }
      assert.equal(calls.length, 0)
    })
  })

  describe('画像以外・SVG・上限を超えるサイズの応答が返った場合', () => {
    test('Content-Type が許可リスト外の応答と SVG を unsupported_type として拒否すること', async () => {
      const { resolver } = makeResolver({
        'https://example.com/page.png': () =>
          okPng({ contentType: 'text/html; charset=utf-8', bytes: new TextEncoder().encode('<html></html>') }),
        'https://example.com/vector.svg': () => okPng({ contentType: 'image/svg+xml', bytes: SVG_BYTES }),
        // Content-Type を PNG と偽っても、中身が画像でなければ拒否する
        'https://example.com/fake.png': () => okPng({ contentType: 'image/png', bytes: SVG_BYTES }),
        'https://example.com/no-type.png': () => okPng({ contentType: null })
      })

      for (const url of [
        'https://example.com/page.png',
        'https://example.com/vector.svg',
        'https://example.com/fake.png',
        'https://example.com/no-type.png'
      ]) {
        assert.deepEqual(
          await resolver.resolve(url),
          { dataUri: null, reason: 'unsupported_type' },
          `拒否されなかった: ${url}`
        )
      }
    })

    test('600 KB を超える応答を too_large として拒否し、上限ちょうどは受け入れること', async () => {
      const atLimit = new Uint8Array(MAX_IMAGE_BYTES)
      atLimit.set(PNG_BYTES)
      const overLimit = new Uint8Array(MAX_IMAGE_BYTES + 1)
      overLimit.set(PNG_BYTES)

      const { resolver } = makeResolver({
        'https://example.com/at-limit.png': () => okPng({ bytes: atLimit }),
        'https://example.com/over-limit.png': () => okPng({ bytes: overLimit }),
        // transport が読み込みを途中で打ち切った場合
        'https://example.com/aborted.png': () => okPng({ tooLarge: true, bytes: null })
      })

      assert.equal(MAX_IMAGE_BYTES, 600 * 1024)
      const ok = await resolver.resolve('https://example.com/at-limit.png')
      assert.ok(ok.dataUri)
      // base64 にした応答が plugin.request の上限 1 MiB に収まること
      assert.ok((ok.dataUri?.length ?? 0) < 1024 * 1024)
      assert.deepEqual(await resolver.resolve('https://example.com/over-limit.png'), {
        dataUri: null,
        reason: 'too_large'
      })
      assert.deepEqual(await resolver.resolve('https://example.com/aborted.png'), {
        dataUri: null,
        reason: 'too_large'
      })
    })

    test('404 や transport の例外を fetch_failed として返すこと', async () => {
      const { resolver } = makeResolver({
        'https://example.com/boom.png': () => {
          throw new Error('socket hang up')
        }
      })
      assert.deepEqual(await resolver.resolve('https://example.com/missing.png'), {
        dataUri: null,
        reason: 'fetch_failed'
      })
      assert.deepEqual(await resolver.resolve('https://example.com/boom.png'), {
        dataUri: null,
        reason: 'fetch_failed'
      })
    })
  })

  describe('パネルから media.getImageDataUri を呼んだ場合', () => {
    test('gh auth token で得たトークンを GitHub のホストにだけ送り、外部ホストと不正な URL には送らないこと', async () => {
      const ghCalls: string[][] = []
      const fake = makeFakeTransport({
        'https://github.com/user-attachments/assets/abc.png': () => okPng(),
        'https://example.com/pic.png': () => okPng(),
        'https://example.com/vector.svg': () => okPng({ contentType: 'image/svg+xml', bytes: SVG_BYTES })
      })

      workerModule.__setWorkerTestConfig({
        disableTimers: true,
        imageTransport: fake.transport,
        imageHostResolver: async () => ['93.184.216.34'],
        runner: async (spec) => {
          if (spec.command === 'gh') ghCalls.push(spec.args)
          if (spec.command === 'gh' && spec.args[0] === 'auth' && spec.args[1] === 'token') {
            return { exitCode: 0, stdout: `${FAKE_GH_TOKEN}\n`, stderr: '', timedOut: false }
          }
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false }
        }
      })

      const host = mockHost({
        settings: { autoAiCheck: false, autoAssignSelf: false },
        results: {
          'project.list': { projects: [], truncated: false },
          'workspace.list': { workspaces: [], truncated: false },
          'workspace.readContext': null,
          'statusBar.update': { ok: true },
          'notifications.show': { delivered: true }
        }
      })
      const worker = await mountWorker(workerModule, { host })

      const external = await worker.request('media.getImageDataUri', {
        url: 'https://example.com/pic.png'
      })
      assert.ok(external.dataUri?.startsWith('data:image/png;base64,'))
      // 外部ホストの画像だけなら、トークンの読み出し自体をしない
      assert.equal(
        ghCalls.some((args) => args[0] === 'auth' && args[1] === 'token'),
        false
      )

      const github = await worker.request('media.getImageDataUri', {
        url: 'https://github.com/user-attachments/assets/abc.png'
      })
      assert.ok(github.dataUri?.startsWith('data:image/png;base64,'))

      const svg = await worker.request('media.getImageDataUri', {
        url: 'https://example.com/vector.svg'
      })
      assert.deepEqual(svg, { dataUri: null, reason: 'unsupported_type' })

      const invalid = await worker.request('media.getImageDataUri', { url: 'http://127.0.0.1/a.png' })
      assert.deepEqual(invalid, { dataUri: null, reason: 'invalid_url' })

      assert.deepEqual(fake.calls, [
        { url: 'https://example.com/pic.png', authorization: null },
        {
          url: 'https://github.com/user-attachments/assets/abc.png',
          authorization: `Bearer ${FAKE_GH_TOKEN}`
        },
        { url: 'https://example.com/vector.svg', authorization: null }
      ])
    })

    test('gh auth token の出力がトークンの形式でない場合は Authorization を付けずに取得すること', async () => {
      const fake = makeFakeTransport({
        'https://github.com/user-attachments/assets/abc.png': () => okPng()
      })
      workerModule.__setWorkerTestConfig({
        disableTimers: true,
        imageTransport: fake.transport,
        runner: async (spec) => {
          if (spec.command === 'gh' && spec.args[0] === 'auth' && spec.args[1] === 'token') {
            // 改行を挟んだ値をそのままヘッダーに入れると、ヘッダーの差し込みになる
            return {
              exitCode: 0,
              stdout: 'fake-gh-token\r\nX-Injected: 1 2 3 4 5 6 7 8 9',
              stderr: '',
              timedOut: false
            }
          }
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false }
        }
      })

      const host = mockHost({
        settings: { autoAiCheck: false, autoAssignSelf: false },
        results: {
          'project.list': { projects: [], truncated: false },
          'workspace.list': { workspaces: [], truncated: false },
          'workspace.readContext': null,
          'statusBar.update': { ok: true },
          'notifications.show': { delivered: true }
        }
      })
      const worker = await mountWorker(workerModule, { host })

      const res = await worker.request('media.getImageDataUri', {
        url: 'https://github.com/user-attachments/assets/abc.png'
      })
      assert.ok(res.dataUri)
      assert.deepEqual(fake.calls, [
        { url: 'https://github.com/user-attachments/assets/abc.png', authorization: null }
      ])
    })
  })
})
