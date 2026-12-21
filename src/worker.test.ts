import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { extractNotionUrls, parseGitHubRepoFromRemote, parseRepositorySettingList } from './exec'
import { GitHubClient } from './github'
import { chunkTextByLines, formatJapanesePrComment, utf8ByteLength } from './japanese-format'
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
})
