import type { PrBranchInfo, PrSummaryCard } from './types'

/*
 * PR 一覧で、スタックド PR（ほかの Open PR のブランチに向けて作られた PR）をまとめるための処理。
 * レビューコメントを送信前にためておく「スタック」（PendingReviewCommentItem）とは関係ない。
 */

// 複数の PR を集めるための統合ブランチ。
// develop → main のリリース PR や epic/... → main の PR が Open だと、統合ブランチに向けた PR がすべてその PR に続く 2 番目以降と判定されてしまう。
// 統合ブランチに向けた PR は 1 件ずつレビューするので、main に向けた PR と同じく 1 番目として扱う。
const INTEGRATION_BRANCH_RE =
  /^(?:(?:main|master|develop|development|staging|production)$|(?:epic|release)\/)/i

export type PrStackPlacement = {
  // 下から数えた順番。1 番目はほかの Open PR に依存しない
  position: number
  // 最も上の PR の position。1 つの PR から枝分かれしたスタックでは、PR の件数より小さくなる
  size: number
  // 1 番目の PR から、この PR 自身までの番号。枝分かれした別の枝の PR は含めない
  lineage: number[]
}

export type StackedPrGroup = {
  // 通常のカードで表示する PR。スタックに含まれない PR では placement が null
  lead: { pr: PrSummaryCard; placement: PrStackPlacement | null }
  // lead の下にスリムなカードで並べる PR。親の PR の直後にその子が並ぶ
  followers: { pr: PrSummaryCard; placement: PrStackPlacement }[]
}

/**
 * 一覧に表示する PR を、スタックごとのグループに分ける。
 *
 * 親の PR は、タブ・検索・「承認済」や「下書き」のトグルで visiblePrs から外れることがある。
 * 自分が関係しない PR なら、一覧にも取得されない。
 * それでも position がずれないよう、親子関係は openPrs（リポジトリの Open PR）から求める。
 * openPrs に同じ PR が複数あるときは、先にある方のブランチを使う。
 *
 * 親をたどっても visiblePrs の PR に行き着かない PR は、それぞれが lead になる。
 * グループは、lead の作成の新しい順に並べる。
 * 更新順では、コメントが付くたびに一覧の位置が変わり、PR を探しにくいため。
 */
export function groupPrsByStack(
  visiblePrs: PrSummaryCard[],
  openPrs: PrBranchInfo[]
): StackedPrGroup[] {
  const uniqueOpenPrs = uniqueByKey(openPrs)
  const parentByHead = indexParentsByHead(uniqueOpenPrs)

  // 1 番目の PR から自身までの並び。値の長さが position になる
  const lineageByKey = new Map<string, PrBranchInfo[]>()
  const sizeByRootKey = new Map<string, number>()
  for (const pr of uniqueOpenPrs) {
    const lineage = collectLineage(pr, parentByHead)
    lineageByKey.set(pr.key, lineage)
    const rootKey = lineage[0].key
    sizeByRootKey.set(rootKey, Math.max(sizeByRootKey.get(rootKey) ?? 0, lineage.length))
  }

  const lineageOf = (pr: PrSummaryCard): PrBranchInfo[] => lineageByKey.get(pr.key) ?? [pr]
  const toPlacement = (pr: PrSummaryCard): PrStackPlacement => {
    const lineage = lineageOf(pr)
    return {
      position: lineage.length,
      size: sizeByRootKey.get(lineage[0].key) ?? lineage.length,
      lineage: lineage.map((ancestor) => ancestor.number)
    }
  }

  const visibleByKey = new Map(visiblePrs.map((pr) => [pr.key, pr]))
  const groups = new Map<string, { lead: PrSummaryCard; followers: PrSummaryCard[] }>()
  for (const pr of visiblePrs) {
    const leadKey = lineageOf(pr).find((ancestor) => visibleByKey.has(ancestor.key))?.key
    const lead = (leadKey && visibleByKey.get(leadKey)) || pr
    const group = groups.get(lead.key) ?? { lead, followers: [] }
    groups.set(lead.key, group)
    if (pr.key !== lead.key) group.followers.push(pr)
  }

  const newestFirst = [...groups.values()].sort(
    (a, b) =>
      Date.parse(b.lead.createdAt) - Date.parse(a.lead.createdAt) || b.lead.number - a.lead.number
  )
  return newestFirst.map(({ lead, followers }) => {
    const leadPlacement = toPlacement(lead)
    return {
      lead: { pr: lead, placement: leadPlacement.size > 1 ? leadPlacement : null },
      followers: followers
        .map((pr) => ({ pr, placement: toPlacement(pr) }))
        .sort((a, b) => compareLineage(a.placement.lineage, b.placement.lineage))
    }
  })
}

/**
 * openPrs のうち、スタックに含まれる PR だけを返す。
 *
 * Orca は、保存する値とパネルへ送る内容をそれぞれ 256 KiB までに制限している。
 * Open PR が多いと全件では上限を超えるので、順番を求めるのに使わない PR を保存前に除く。
 *
 * openPrs は件数に上限があり、一覧の PR（listedPrs）を含まないことがある。
 * 一覧の PR とだけつながる PR を除かないよう、groupPrsByStack に渡すときと同じ組み合わせで親子を判定する。
 */
export function pickStackedPrs(
  openPrs: PrBranchInfo[],
  listedPrs: PrBranchInfo[]
): PrBranchInfo[] {
  const candidates = uniqueByKey([...listedPrs, ...openPrs])
  const parentByHead = indexParentsByHead(candidates)
  const stackedKeys = new Set<string>()
  for (const pr of candidates) {
    const parent = parentByHead.get(branchKey(pr.repo, pr.baseRefName))
    if (!parent) continue
    stackedKeys.add(parent.key)
    stackedKeys.add(pr.key)
  }
  return openPrs.filter((pr) => stackedKeys.has(pr.key))
}

/** 同じ PR が複数あるときは、先にある方を残す。 */
function uniqueByKey(prs: PrBranchInfo[]): PrBranchInfo[] {
  const prByKey = new Map<string, PrBranchInfo>()
  for (const pr of prs) {
    if (!prByKey.has(pr.key)) prByKey.set(pr.key, pr)
  }
  return [...prByKey.values()]
}

/** ほかの PR の親になりうる PR を、head のブランチから引けるようにする。 */
function indexParentsByHead(openPrs: PrBranchInfo[]): Map<string, PrBranchInfo> {
  const parentByHead = new Map<string, PrBranchInfo>()
  for (const pr of openPrs) {
    if (INTEGRATION_BRANCH_RE.test(pr.headRefName)) continue
    const headKey = branchKey(pr.repo, pr.headRefName)
    const existing = parentByHead.get(headKey)
    // 同じブランチから複数の PR が作られているときに、更新順の変化で親が入れ替わらないよう、番号の小さい方に固定する
    if (!existing || pr.number < existing.number) parentByHead.set(headKey, pr)
  }
  return parentByHead
}

function branchKey(repo: string, branch: string): string {
  return `${repo}:${branch}`
}

/**
 * 1 番目の PR から pr 自身までを、下から順に返す。
 * base の向きが循環していて 1 番目を決められないときは、スタックとして扱わないよう pr だけを返す。
 */
function collectLineage(pr: PrBranchInfo, parentByHead: Map<string, PrBranchInfo>): PrBranchInfo[] {
  const lineage = [pr]
  const seenKeys = new Set([pr.key])
  let parent = parentByHead.get(branchKey(pr.repo, pr.baseRefName))
  while (parent) {
    if (seenKeys.has(parent.key)) return [pr]
    seenKeys.add(parent.key)
    lineage.unshift(parent)
    parent = parentByHead.get(branchKey(parent.repo, parent.baseRefName))
  }
  return lineage
}

/**
 * 枝分かれしたスタックで、親の PR の直後にその子が並ぶよう、1 番目からの番号の並びを先頭から比べる。
 * position の順に並べると、別の枝の PR の上に積まれているように見えてしまう。
 */
function compareLineage(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return a.length - b.length
}
