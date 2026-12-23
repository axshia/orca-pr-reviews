import { afterEach, assert, describe, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { CommandRunner } from './exec'
import { GitHubClient } from './github'
import { groupPrsByStack, pickStackedPrs, type StackedPrGroup } from './pr-stack'
import type { PrBranchInfo, PrSummaryCard } from './types'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setWorkerTestConfig({ runner: null, disableTimers: false })
})

// groupPrsByStack が参照するフィールドだけを持つ PR を作る
function buildPr(number: number, head: string, base: string, repo = 'acme/app'): PrSummaryCard {
  return {
    key: `${repo}#${number}`,
    repo,
    number,
    headRefName: head,
    baseRefName: base,
    createdAt: '2026-12-01T00:00:00Z'
  } as PrSummaryCard
}

function summarize(groups: StackedPrGroup[]): string[] {
  return groups.map(({ lead, followers }) =>
    [lead, ...followers]
      .map(
        ({ pr, placement }) =>
          `#${pr.number}(${placement ? `${placement.position}/${placement.size}` : '-'})`
      )
      .join(' ')
  )
}

describe('groupPrsByStack', () => {
  const first = buildPr(10, 'feat/a', 'main')
  const second = buildPr(11, 'feat/b', 'feat/a')
  const third = buildPr(9, 'feat/c', 'feat/b')
  const single = buildPr(20, 'feat/z', 'main')

  describe('スタックの PR が順不同で並んでいる場合', () => {
    const prs = [third, single, first, second]

    test('スタックの 1 番目を lead にし、2 番目以降を base の順に followers へ並べること', () => {
      const [, group] = groupPrsByStack(prs, prs)
      assert.deepEqual(summarize([group]), ['#10(1/3) #11(2/3) #9(3/3)'])
      assert.deepEqual(group.lead.placement?.lineage, [10])
      assert.deepEqual(group.followers[1].placement.lineage, [10, 11, 9])
    })
  })

  describe('スタックの 2 番目以降が、ほかの PR よりあとに作成されている場合', () => {
    const created = (pr: PrSummaryCard, day: number) => ({
      ...pr,
      createdAt: `2026-12-0${day}T00:00:00Z`
    })
    const older = created(single, 1)
    const newer = created(buildPr(21, 'feat/y', 'main'), 3)
    const stack = [created(first, 2), created(second, 4), created(third, 5)]

    test('渡した順番によらず、グループを lead の作成の新しい順に並べること', () => {
      for (const prs of [
        [older, ...stack, newer],
        [...[...stack].reverse(), newer, older]
      ]) {
        assert.deepEqual(summarize(groupPrsByStack(prs, prs)), [
          '#21(-)',
          '#10(1/3) #11(2/3) #9(3/3)',
          '#20(-)'
        ])
      }
    })
  })

  describe('作成の時刻が同じ PR がある場合', () => {
    test('渡した順番によらず、番号の大きい順に並べること', () => {
      const a = buildPr(21, 'feat/y', 'main')
      const b = buildPr(22, 'feat/x', 'main')
      for (const prs of [
        [a, b],
        [b, a]
      ]) {
        assert.deepEqual(summarize(groupPrsByStack(prs, prs)), ['#22(-)', '#21(-)'])
      }
    })
  })

  describe('スタックの一部が一覧に表示されない場合', () => {
    const openPrs = [first, second, third]

    test('スタックの 1 番目が表示されないとき、2 番目を lead にし、position はスタック全体での順番のままにすること', () => {
      assert.deepEqual(summarize(groupPrsByStack([third, second], openPrs)), ['#11(2/3) #9(3/3)'])
    })

    test('途中の PR が表示されないとき、残りの PR をスタックの 1 番目の PR と同じグループにすること', () => {
      assert.deepEqual(summarize(groupPrsByStack([third, first], openPrs)), ['#10(1/3) #9(3/3)'])
    })

    test('スタックの 1 番目だけが表示されるとき、表示されない PR も size に含めること', () => {
      assert.deepEqual(summarize(groupPrsByStack([first], openPrs)), ['#10(1/3)'])
    })
  })

  describe('1 つの PR から枝分かれしている場合', () => {
    // #10 ← #11 ← #9 と、#10 ← #12 ← #13
    const secondOfOther = buildPr(12, 'feat/d', 'feat/a')
    const thirdOfOther = buildPr(13, 'feat/e', 'feat/d')
    const prs = [thirdOfOther, third, secondOfOther, second, first]

    test('親の PR の直後にその子を並べ、lineage に別の枝の PR を含めないこと', () => {
      const groups = groupPrsByStack(prs, prs)
      assert.deepEqual(summarize(groups), ['#10(1/3) #11(2/3) #9(3/3) #12(2/3) #13(3/3)'])
      assert.deepEqual(groups[0].followers.at(-1)?.placement.lineage, [10, 12, 13])
    })

    test('枝分かれの元の PR が表示されないとき、枝ごとに別のグループにすること', () => {
      const visible = prs.filter((pr) => pr !== first)
      assert.deepEqual(summarize(groupPrsByStack(visible, prs)), [
        '#12(2/3) #13(3/3)',
        '#11(2/3) #9(3/3)'
      ])
    })
  })

  describe('同じ PR の base が、openPrs の前と後ろの要素で異なる場合', () => {
    test('先にある方の base を使うこと', () => {
      const retargeted = buildPr(11, 'feat/b', 'main')
      assert.deepEqual(summarize(groupPrsByStack([first, retargeted], [first, retargeted, second])), [
        '#11(-)',
        '#10(-)'
      ])
    })
  })

  describe('統合ブランチから作られた PR がある場合', () => {
    for (const [head, base] of [
      ['develop', 'main'],
      ['Develop', 'main'],
      ['development', 'main'],
      ['staging', 'main'],
      ['production', 'main'],
      ['epic/calendar', 'main'],
      ['release/1.2', 'main'],
      ['main', 'develop'],
      ['master', 'develop']
    ]) {
      test(`${head} → ${base} の PR があっても、${head} に向けた PR を 2 番目にしないこと`, () => {
        const prs = [buildPr(30, head, base), buildPr(31, 'feat/x', head)]
        assert.deepEqual(summarize(groupPrsByStack(prs, prs)), ['#31(-)', '#30(-)'])
      })
    }

    test('名前の一部に統合ブランチ名を含むだけのブランチから作られた PR は、スタックとして扱うこと', () => {
      const prs = [buildPr(30, 'develop-tools', 'main'), buildPr(31, 'feat/x', 'develop-tools')]
      assert.deepEqual(summarize(groupPrsByStack(prs, prs)), ['#30(1/2) #31(2/2)'])
    })
  })

  describe('リポジトリが異なる PR 同士でブランチ名が一致した場合', () => {
    test('別々のグループにすること', () => {
      const other = buildPr(11, 'feat/b', 'feat/a', 'acme/other')
      const prs = [first, other]
      assert.deepEqual(summarize(groupPrsByStack(prs, prs)), ['#11(-)', '#10(-)'])
    })
  })

  describe('同じブランチから複数の PR が作られている場合', () => {
    test('一覧の並び順によらず、番号の小さい PR を親にすること', () => {
      const toStaging = buildPr(15, 'feat/a', 'staging')
      for (const prs of [
        [toStaging, first, second],
        [second, first, toStaging]
      ]) {
        const group = groupPrsByStack(prs, prs).find(({ followers }) => followers.length > 0)
        assert.equal(group?.lead.pr.number, 10)
      }
    })
  })

  describe('base の参照が循環している場合', () => {
    test('循環している PR をスタックとして扱わず、すべての PR を 1 回ずつ返すこと', () => {
      const prs = [
        buildPr(40, 'feat/x', 'feat/y'),
        buildPr(41, 'feat/y', 'feat/x'),
        buildPr(42, 'feat/w', 'feat/x')
      ]
      assert.deepEqual(summarize(groupPrsByStack(prs, prs)), ['#42(-)', '#41(-)', '#40(-)'])
    })
  })
})

describe('pickStackedPrs', () => {
  describe('スタック・単独の PR・統合ブランチに向けた PR が混ざっている場合', () => {
    test('スタックに含まれる PR だけを、渡した順に返すこと', () => {
      const prs = [
        buildPr(3, 'feat/c', 'feat/b'),
        buildPr(20, 'feat/z', 'main'),
        buildPr(1, 'feat/a', 'main'),
        buildPr(30, 'epic/calendar', 'main'),
        buildPr(31, 'feat/x', 'epic/calendar'),
        buildPr(2, 'feat/b', 'feat/a'),
        buildPr(4, 'feat/d', 'feat/a', 'acme/other')
      ]
      assert.deepEqual(
        pickStackedPrs(prs, []).map((pr) => pr.number),
        [3, 1, 2]
      )
    })
  })

  describe('親または子が listedPrs にしかない場合', () => {
    const first = buildPr(1, 'feat/a', 'main')
    const second = buildPr(2, 'feat/b', 'feat/a')
    const third = buildPr(3, 'feat/c', 'feat/b')

    test('listedPrs の PR とつながる openPrs の PR を残し、listedPrs にしかない PR は返さないこと', () => {
      assert.deepEqual(pickStackedPrs([first], [second, third]), [first])
      assert.deepEqual(pickStackedPrs([second], [first]), [second])
    })
  })

  describe('同じ PR の base が listedPrs と openPrs で異なる場合', () => {
    test('listedPrs の base で判定すること', () => {
      const first = buildPr(1, 'feat/a', 'main')
      const beforeRetarget = buildPr(2, 'feat/b', 'feat/a')
      const afterRetarget = buildPr(2, 'feat/b', 'main')
      assert.deepEqual(pickStackedPrs([first, beforeRetarget], [afterRetarget]), [])
    })
  })
})

function ok(data: unknown) {
  return { exitCode: 0, stdout: JSON.stringify({ data }), stderr: '', timedOut: false }
}

function branchNode(number: number, headRefName: string, baseRefName: string, repo = 'acme/app') {
  return { number, headRefName, baseRefName, repository: { nameWithOwner: repo } }
}

describe('GitHubClient.fetchOpenPrBranches', () => {
  describe('21 件のリポジトリを渡し、その中にアクセスできないリポジトリが含まれる場合', () => {
    test('Open PR を 20 リポジトリずつ取得し、アクセスできたリポジトリの分だけを返すこと', async () => {
      const payloads: { query: string; variables: Record<string, string> }[] = []
      const client = new GitHubClient(async (spec) => {
        payloads.push(JSON.parse(spec.stdin || '{}'))
        if (payloads.length === 2) {
          return ok({
            repo0: { pullRequests: { nodes: [branchNode(2, 'feat/b', 'feat/a', 'acme/r20')] } }
          })
        }
        // gh は、一部のリポジトリにアクセスできないとき、取得できた data と errors の両方を出力して exitCode 1 で終わる
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            data: {
              repo0: { pullRequests: { nodes: [branchNode(1, 'feat/a', 'main', 'acme/r0')] } },
              repo1: null
            },
            errors: [{ type: 'NOT_FOUND', path: ['repo1'], message: 'Could not resolve' }]
          }),
          stderr: 'gh: Could not resolve',
          timedOut: false
        }
      })

      const branches = await client.fetchOpenPrBranches(
        Array.from({ length: 21 }, (_, i) => `acme/r${i}`)
      )

      assert.equal(payloads.length, 2)
      assert.match(payloads[0].query, /pullRequests\(states: OPEN,/)
      assert.equal(payloads[0].variables.name19, 'r19')
      assert.deepEqual(payloads[1].variables, { owner0: 'acme', name0: 'r20' })
      assert.deepEqual(branches, [
        { key: 'acme/r0#1', repo: 'acme/r0', number: 1, headRefName: 'feat/a', baseRefName: 'main' },
        { key: 'acme/r20#2', repo: 'acme/r20', number: 2, headRefName: 'feat/b', baseRefName: 'feat/a' }
      ] satisfies PrBranchInfo[])
    })
  })
})

describe('worker の同期で更新する openPrBranches', () => {
  const stackNodes = [branchNode(1, 'feat/a', 'main'), branchNode(2, 'feat/b', 'feat/a')]
  const stackBranches: PrBranchInfo[] = [
    { key: 'acme/app#1', repo: 'acme/app', number: 1, headRefName: 'feat/a', baseRefName: 'main' },
    { key: 'acme/app#2', repo: 'acme/app', number: 2, headRefName: 'feat/b', baseRefName: 'feat/a' }
  ]

  // 一覧の取得には #2 だけを返し、ブランチの取得には respondBranches の応答を返す
  function buildRunner(
    respondBranches: (variables: Record<string, string>) => ReturnType<CommandRunner>
  ): CommandRunner {
    return async (spec) => {
      const { query = '', variables } = JSON.parse(spec.stdin || '{}')
      if (query.includes('query OpenPrBranches')) return respondBranches(variables)
      if (query.includes('query PrList')) {
        return ok({
          viewer: { login: 'axshia' },
          authored: { nodes: [] },
          assigned: { nodes: [] },
          requested: { nodes: [stackNodes[1]] },
          reviewed: { nodes: [] }
        })
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false }
    }
  }

  const settings = { autoAiCheck: false, autoAssignSelf: false }

  describe('1 回目の同期で openPrBranches の取得に成功し、2 回目の同期で取得に失敗した場合', () => {
    test('2 回目の同期をエラーにせず、前回の openPrBranches を snapshot に残すこと', async () => {
      let requestCount = 0
      workerModule.__setWorkerTestConfig({
        disableTimers: true,
        runner: buildRunner(async () => {
          requestCount++
          return requestCount === 1
            ? ok({ repo0: { pullRequests: { nodes: [...stackNodes, branchNode(3, 'feat/z', 'main')] } } })
            : { exitCode: 1, stdout: '', stderr: 'HTTP 502', timedOut: false }
        })
      })
      const worker = await mountWorker(workerModule, {
        host: mockHost({ settings: { ...settings, repositories: 'acme/app' } })
      })

      const succeeded = await worker.request('pr.refresh')
      assert.deepEqual(succeeded.snapshot.openPrBranches, stackBranches)

      const failed = await worker.request('pr.refresh')
      assert.equal(requestCount, 2)
      assert.equal(failed.snapshot.syncError, null)
      assert.deepEqual(failed.snapshot.openPrBranches, stackBranches)
    })
  })

  describe('監視対象のリポジトリが 1 件もない場合', () => {
    test('一覧で見つかった PR のリポジトリから openPrBranches を取得すること', async () => {
      const requested: Record<string, string>[] = []
      workerModule.__setWorkerTestConfig({
        disableTimers: true,
        runner: buildRunner(async (variables) => {
          requested.push(variables)
          return ok({ repo0: { pullRequests: { nodes: stackNodes } } })
        })
      })
      const worker = await mountWorker(workerModule, { host: mockHost({ settings }) })

      const { snapshot } = await worker.request('pr.refresh')
      assert.deepEqual(snapshot.monitoredRepos, [])
      assert.deepEqual(requested, [{ owner0: 'acme', name0: 'app' }])
      assert.deepEqual(snapshot.openPrBranches, stackBranches)
    })
  })

  describe('openPrBranches の保存が上限サイズの超過で失敗した場合', () => {
    test('同期をエラーにせず、PR の一覧を更新すること', async () => {
      const storage = new Map<string, unknown>()
      let rejectedCount = 0
      workerModule.__setWorkerTestConfig({
        disableTimers: true,
        runner: buildRunner(async () => ok({ repo0: { pullRequests: { nodes: stackNodes } } }))
      })
      const worker = await mountWorker(workerModule, {
        host: mockHost({
          settings: { ...settings, repositories: 'acme/app' },
          results: {
            'storage.get': ({ key }: { key: string }) => ({ value: storage.get(key) ?? null }),
            'storage.set': ({ key, value }: { key: string; value: unknown }) => {
              if (key === 'prReviews.openPrBranches.v1') {
                rejectedCount++
                throw hostError('invalid_params', 'value exceeds 262144 bytes')
              }
              storage.set(key, value)
              return { ok: true }
            }
          }
        })
      })

      const { snapshot } = await worker.request('pr.refresh')
      assert.equal(rejectedCount, 1)
      assert.equal(snapshot.syncError, null)
      assert.deepEqual(
        snapshot.prs.map((pr) => pr.key),
        ['acme/app#2']
      )
    })
  })
})
