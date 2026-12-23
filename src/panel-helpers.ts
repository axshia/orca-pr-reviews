import { baseNameOf } from './file-tree'
import type {
  AiOverallVerdictKind,
  CiRollupState,
  CommentAdvice,
  CommentAdviceKind,
  NotificationItem,
  PrCommentAdviceState,
  PrDetailData,
  PrReviewThread,
  PrSummaryCard,
  RepoCollaboratorEntry,
  RepoReviewerPreset,
  ReviewDecision,
  ReviewerStatusEntry
} from './types'

export type ToneKind = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export function verdictBadgeInfo(verdict: AiOverallVerdictKind | string): {
  label: string
  tone: ToneKind
} {
  switch (verdict) {
    case 'approvable':
      return { label: 'AI: 承認可能', tone: 'success' }
    case 'needs_changes':
      return { label: 'AI: 修正すべき', tone: 'warning' }
    case 'not_approvable':
      return { label: 'AI: 承認不可', tone: 'danger' }
    case 'critical_defect':
      return { label: 'AI: 致命的な欠陥あり', tone: 'danger' }
    default:
      return { label: 'AI: 要確認', tone: 'warning' }
  }
}

export type AdviceChoice = 'fix' | 'no_fix'

/** defaultChoice は、最初に選んでおく対応。質問は修正するかを選ばないので、返信だけの no_fix にする。 */
export function adviceKindInfo(kind: CommentAdviceKind): {
  label: string
  tone: ToneKind
  defaultChoice: AdviceChoice
} {
  switch (kind) {
    case 'must_fix':
      return { label: '修正すべき', tone: 'danger', defaultChoice: 'fix' }
    case 'should_fix':
      return {
        label: 'どちらかというと修正した方が良い',
        tone: 'warning',
        defaultChoice: 'fix'
      }
    case 'rather_not':
      return {
        label: 'どちらかというと修正しない方が良い',
        tone: 'accent',
        defaultChoice: 'no_fix'
      }
    case 'must_not':
      return { label: '修正すべきではない', tone: 'neutral', defaultChoice: 'no_fix' }
    case 'question':
      return { label: '質問', tone: 'accent', defaultChoice: 'no_fix' }
  }
}

export function reviewDecisionBadgeInfo(decision: ReviewDecision): {
  label: string
  tone: ToneKind
} | null {
  switch (decision) {
    case 'APPROVED':
      return { label: 'Approved', tone: 'success' }
    case 'CHANGES_REQUESTED':
      return { label: 'Changes Requested', tone: 'danger' }
    case 'REVIEW_REQUIRED':
      return { label: 'レビュー待ち', tone: 'warning' }
    default:
      return null
  }
}

export function ciBadgeInfo(ci: CiRollupState): { label: string; tone: ToneKind } | null {
  switch (ci) {
    case 'SUCCESS':
      return { label: 'CI 成功', tone: 'success' }
    case 'FAILURE':
    case 'ERROR':
      return { label: 'CI 失敗', tone: 'danger' }
    case 'PENDING':
    case 'EXPECTED':
      return { label: 'CI 実行中', tone: 'warning' }
    default:
      return null
  }
}

export function reviewerStatusPresentation(entry: ReviewerStatusEntry): {
  symbol: string
  statusText: string
  tone: ToneKind
} {
  switch (entry.state) {
    case 'APPROVED':
      return { symbol: '✓', statusText: 'Approved', tone: 'success' }
    case 'CHANGES_REQUESTED':
      return { symbol: '!', statusText: 'Changes Requested', tone: 'danger' }
    case 'COMMENTED':
      return { symbol: '#', statusText: 'Commented', tone: 'accent' }
    case 'DISMISSED':
      return { symbol: '−', statusText: 'Dismissed', tone: 'neutral' }
    default:
      return { symbol: '•', statusText: 'レビュー待ち', tone: 'warning' }
  }
}

export function matchingPresetsForRepo(
  presets: RepoReviewerPreset[],
  repo: string
): RepoReviewerPreset[] {
  const lower = repo.toLowerCase()
  return presets.filter((p) => p.repo.toLowerCase() === lower || p.repo === '*')
}

const DEFAULT_REVIEWER_PRESET_LABEL = 'デフォルトレビュアー'

/**
 * PR カードのボタンに使うプリセットを 1 つ選ぶ。
 * リポジトリを指定したプリセットを '*'（全リポジトリ共通）より優先し、
 * その中では「デフォルトレビュアー」という名前のものを優先する。
 */
export function selectPrimaryPresetForRepo(
  presets: ReadonlyArray<RepoReviewerPreset>,
  repo: string
): RepoReviewerPreset | null {
  const matching = matchingPresetsForRepo(presets as RepoReviewerPreset[], repo)
  if (matching.length === 0) return null

  const lower = repo.toLowerCase()
  const exact = matching.filter((p) => p.repo.toLowerCase() === lower)
  const candidates = exact.length > 0 ? exact : matching
  return (
    candidates.find((p) => p.label.trim() === DEFAULT_REVIEWER_PRESET_LABEL) ?? candidates[0] ?? null
  )
}

export type DefaultReviewerButtonState =
  | {
      kind: 'hidden'
      preset: RepoReviewerPreset | null
      eligibleReviewers: string[]
      assignedReviewers: string[]
      missingReviewers: string[]
    }
  | {
      kind: 'none_assigned' | 'partial_assigned'
      preset: RepoReviewerPreset
      eligibleReviewers: string[]
      assignedReviewers: string[]
      missingReviewers: string[]
      buttonLabel: string
      pendingLabel: string
      tooltip: string
    }

/**
 * PR カードの「デフォルトレビュアー」ボタンを出すかどうかと、その文言を決める。
 *
 * プリセットのメンバーのうち、まだ PR に関わっていない人が残っているときだけボタンを出す。
 * 全員が依頼済み・レビュー済みならボタンは不要なので hidden を返す。
 * 一部だけ済んでいるときは、押すと誰が追加されるかが分かる文言に変える。
 */
export function resolveDefaultReviewerPresetAction(
  pr: Pick<PrSummaryCard, 'authorLogin' | 'requestedReviewers' | 'reviewerStatuses' | 'roles'>,
  presets: ReadonlyArray<RepoReviewerPreset>,
  repo: string,
  viewerLogin?: string | null
): DefaultReviewerButtonState {
  // レビュアーを設定するのは PR の作成者なので、自分の PR 以外ではボタンを出さない
  const preset = pr.roles.isAuthor ? selectPrimaryPresetForRepo(presets, repo) : null
  if (!preset) {
    return {
      kind: 'hidden',
      preset: null,
      eligibleReviewers: [],
      assignedReviewers: [],
      missingReviewers: []
    }
  }

  // GitHub は PR の作成者へのレビュー依頼を受け付けないため、作成者と自分はプリセットに入っていても対象から外す
  const ineligibleLower = new Set(
    [pr.authorLogin, viewerLogin ?? '']
      .map((login) => login.trim().toLowerCase())
      .filter(Boolean)
  )
  const seenLower = new Set<string>()
  const eligibleReviewers: string[] = []
  for (const raw of preset.reviewers) {
    const login = String(raw ?? '').trim()
    const lower = login.toLowerCase()
    if (!login || seenLower.has(lower) || ineligibleLower.has(lower)) continue
    seenLower.add(lower)
    eligibleReviewers.push(login)
  }
  if (eligibleReviewers.length === 0) {
    return { kind: 'hidden', preset, eligibleReviewers: [], assignedReviewers: [], missingReviewers: [] }
  }

  // レビューを提出した人は GitHub の reviewRequests から外れて latestReviews に移る。
  // 依頼中（requestedReviewers）だけを見ると、コメント済み・変更要求済み・承認済みの人を未アサインと誤判定するため、両方を見る
  const coveredLowerSet = new Set<string>()
  for (const login of pr.requestedReviewers ?? []) {
    const lower = String(login ?? '').trim().toLowerCase()
    if (lower) coveredLowerSet.add(lower)
  }
  for (const status of pr.reviewerStatuses ?? []) {
    const lower = String(status?.login ?? '').trim().toLowerCase()
    if (lower) coveredLowerSet.add(lower)
  }

  const assignedReviewers = eligibleReviewers.filter((r) => coveredLowerSet.has(r.toLowerCase()))
  const missingReviewers = eligibleReviewers.filter((r) => !coveredLowerSet.has(r.toLowerCase()))

  if (missingReviewers.length === 0) {
    return { kind: 'hidden', preset, eligibleReviewers, assignedReviewers, missingReviewers: [] }
  }

  if (assignedReviewers.length === 0) {
    return {
      kind: 'none_assigned',
      preset,
      eligibleReviewers,
      assignedReviewers,
      missingReviewers,
      buttonLabel: 'デフォルトレビュアーをセット',
      pendingLabel: 'セット中...',
      tooltip: `デフォルトレビュアーを一括セット: @${missingReviewers.join(', @')}`
    }
  }

  return {
    kind: 'partial_assigned',
    preset,
    eligibleReviewers,
    assignedReviewers,
    missingReviewers,
    buttonLabel: `残りのレビュアーを追加 (${missingReviewers.length}名)`,
    pendingLabel: '追加中...',
    tooltip: `未アサインのデフォルトレビュアーを追加 (${missingReviewers.length}名): @${missingReviewers.join(', @')}`
  }
}

export type ReviewerSetupAction = {
  // open_and_set: Draft を解除してからレビュアーをセットする / set_only: レビュアーのセットだけ / open_only: Draft の解除だけ
  kind: 'open_and_set' | 'set_only' | 'open_only'
  markReady: boolean
  presetId: string | null
  // プリセットの一部がアサイン済みで、残りだけを追加する場合に true
  isPartial: boolean
  label: string
  pendingLabel: string
  tooltip: string
}

/**
 * PR カードに表示する、PR のオープンとデフォルトレビュアーのセットの操作を返す。
 * 先頭が主ボタンで、2 つ目以降は「…」のメニューに入れる。
 *
 * Draft の PR では、2 つの操作をまとめて行う主ボタンと、片方だけを行う操作を返す。
 * セットするレビュアーがいない Draft でも、一覧からオープンできるよう、オープンだけの操作を返す。
 */
export function resolveReviewerSetupActions(
  pr: Pick<PrSummaryCard, 'isDraft' | 'roles'>,
  presetAction: DefaultReviewerButtonState
): ReviewerSetupAction[] {
  const setOnly: ReviewerSetupAction | null =
    presetAction.kind === 'hidden'
      ? null
      : {
          kind: 'set_only',
          markReady: false,
          presetId: presetAction.preset.id,
          isPartial: presetAction.kind === 'partial_assigned',
          label: presetAction.buttonLabel,
          pendingLabel: presetAction.pendingLabel,
          tooltip: presetAction.tooltip
        }
  if (!pr.isDraft) return setOnly ? [setOnly] : []
  if (!pr.roles.isAuthor) return []

  const openOnly: ReviewerSetupAction = {
    kind: 'open_only',
    markReady: true,
    presetId: null,
    isPartial: false,
    label: 'PRオープン',
    pendingLabel: 'PRオープン中...',
    tooltip: 'Draft を解除して、レビューできる状態にする'
  }
  if (!setOnly) return [openOnly]

  const missingCount = presetAction.missingReviewers.length
  return [
    {
      ...setOnly,
      kind: 'open_and_set',
      markReady: true,
      label: setOnly.isPartial
        ? `PRオープンして残りのレビュアーを追加 (${missingCount}名)`
        : 'PRオープンしてレビュアーをセット',
      pendingLabel: 'PRオープン・セット中...',
      tooltip: `Draft を解除してから、${setOnly.tooltip}`
    },
    {
      ...setOnly,
      label: setOnly.isPartial
        ? `残りのレビュアーだけを追加 (${missingCount}名)`
        : 'デフォルトレビュアーだけをセット'
    },
    { ...openOnly, label: 'PRオープンだけ' }
  ]
}

// 「レビュー依頼」タブの「承認済」「下書き」のトグルの状態
export type InboxVisibilityOptions = {
  includeApprovedByMe: boolean
  includeDrafts: boolean
}

export type InboxFilterOptions = InboxVisibilityOptions & { query: string }

export function isInboxCandidatePr(pr: PrSummaryCard): boolean {
  return (
    !pr.roles.isAuthor &&
    (pr.roles.isReviewRequested || pr.roles.isAssigned || pr.roles.isReviewedByMe)
  )
}

/**
 * レビュー依頼一覧のフィルタリング。
 * デフォルトでは「下書き (Draft)」および「自分が既に承認済み (myReviewState === 'APPROVED')」の PR を除外する。
 */
export function filterInboxPrs(prs: PrSummaryCard[], options: InboxFilterOptions): PrSummaryCard[] {
  const q = options.query.trim().toLowerCase()
  return prs.filter((pr) => {
    if (!isInboxCandidatePr(pr)) return false
    if (!options.includeDrafts && pr.isDraft) return false
    if (!options.includeApprovedByMe && pr.myReviewState === 'APPROVED') return false
    return matchesSearchQuery(pr, q)
  })
}

/**
 * 「承認済」「下書き」のトグルに表示する件数を返す。
 *
 * 下書きの PR を自分が承認していることもあり、その PR は両方のトグルをオンにするまで一覧に出ない。
 * トグルを押したときに増減する件数と一致するよう、もう一方のトグルの状態を反映して数える。
 */
export function countInboxTogglePrs(
  prs: PrSummaryCard[],
  { includeApprovedByMe, includeDrafts }: InboxVisibilityOptions
): { approvedByMeCount: number; draftCount: number } {
  return {
    approvedByMeCount: filterInboxPrs(prs, {
      query: '',
      includeApprovedByMe: true,
      includeDrafts
    }).filter((pr) => pr.myReviewState === 'APPROVED').length,
    draftCount: filterInboxPrs(prs, {
      query: '',
      includeApprovedByMe,
      includeDrafts: true
    }).filter((pr) => pr.isDraft).length
  }
}

const RELEASE_REQUEST_KEYWORD = 'リリース申請'
// URL として拾う文字。Markdown のリンクや括弧書きの中の URL で閉じ括弧まで拾わないよう、括弧と山括弧は含めない
const RELEASE_URL_RE = /https?:\/\/[^\s<>"'`()[\]\u0080-\uffff]+/i

function cleanReleaseRequestUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null
  // 文末の句読点や閉じ括弧は URL の一部ではないことがほとんどなので落とす
  const url = rawUrl
    .trim()
    .replace(/&amp;/g, '&')
    .replace(/[)\]>"',.;:!?]+$/, '')
  return /^https?:\/\/[^\s/?#]+/i.test(url) ? url : null
}

/**
 * コメント本文から、他の人の発言の引用とコード例を取り除く。
 * 引用やコードブロックの中の「リリース申請」は本人の申請ではないため、判定の対象にしない。
 */
function stripQuotedAndFencedLines(body: string): string {
  const kept: string[] = []
  let fenceMarker: string | null = null
  for (const line of body.replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
    const fenceMatch = /^\s*(```|~~~)/.exec(line)
    if (fenceMatch) {
      if (fenceMarker === null) fenceMarker = fenceMatch[1]
      else if (fenceMarker === fenceMatch[1]) fenceMarker = null
      continue
    }
    if (fenceMarker !== null) continue
    if (/^\s*>/.test(line)) continue
    kept.push(line)
  }
  return kept.join('\n')
}

function findReleaseRequestUrl(text: string): string | null {
  const keywordIndex = text.indexOf(RELEASE_REQUEST_KEYWORD)
  if (keywordIndex === -1) return null

  // [リリース申請](URL) と <a href="URL">リリース申請</a> は、リンク先がそのまま申請の URL になる
  const markdownLink = /\[[^\]\n]*リリース申請[^\]\n]*\]\(\s*<?(https?:\/\/[^\s)>]+)/i.exec(text)
  const fromMarkdown = cleanReleaseRequestUrl(markdownLink?.[1])
  if (fromMarkdown) return fromMarkdown

  const htmlAnchor =
    /<a\b[^>]*\bhref\s*=\s*["']?(https?:\/\/[^\s"'>]+)["']?[^>]*>[^<]*リリース申請/i.exec(text)
  const fromAnchor = cleanReleaseRequestUrl(htmlAnchor?.[1])
  if (fromAnchor) return fromAnchor

  // 「リリース申請: URL」のように後ろへ書くのが普通なので、キーワードより後ろの URL を優先する
  const after = cleanReleaseRequestUrl(RELEASE_URL_RE.exec(text.slice(keywordIndex))?.[0])
  if (after) return after
  return cleanReleaseRequestUrl(RELEASE_URL_RE.exec(text)?.[0])
}

/**
 * PR の全体コメントから、PR の作成者が書いたリリース申請（「リリース申請: <URL>」）を探す。
 *
 * 申請を出し直したときは新しい URL を使いたいので、新しいコメントから順に見て最初に見つかったものを返す。
 * 作成者以外のコメントと、引用・コードブロックの中の記述は申請として扱わない。
 */
export function extractReleaseRequestFromComments(
  comments: ReadonlyArray<{
    authorLogin?: string | null
    author?: { login?: string | null } | null
    body?: string | null
    createdAt?: string | null
  }>,
  prAuthorLogin: string
): { url: string; commentedAt: string } | null {
  const authorLower = (prAuthorLogin || '').trim().toLowerCase()
  if (!authorLower) return null

  // GitHub は古い順に返すが、呼び出し元の並びに頼らないよう投稿時刻で並べ直す。時刻が読めないものは元の並びで後ろを新しいとみなす
  const newestFirst = comments
    .map((comment, index) => ({ comment, index, ms: Date.parse(String(comment?.createdAt || '')) }))
    .sort((a, b) => {
      if (Number.isFinite(a.ms) && Number.isFinite(b.ms) && a.ms !== b.ms) return b.ms - a.ms
      return b.index - a.index
    })

  for (const { comment } of newestFirst) {
    if (!comment) continue
    const login = String(comment.authorLogin ?? comment.author?.login ?? '')
    if (login.trim().toLowerCase() !== authorLower) continue
    const url = findReleaseRequestUrl(stripQuotedAndFencedLines(String(comment.body ?? '')))
    if (url) return { url, commentedAt: String(comment.createdAt || '') }
  }
  return null
}

/** 自分の PR で、リリース申請のコメントが見つかっているかを返す。 */
export function isReleaseRequestedPr(pr: PrSummaryCard): boolean {
  return Boolean(pr.roles.isAuthor && pr.releaseRequest?.url)
}

/** 「自分の PR」タブ。リリース申請済みの PR は「リリース申請中」タブへ分けるため、ここには含めない。 */
export function filterMyPrs(prs: PrSummaryCard[], query: string): PrSummaryCard[] {
  const q = query.trim().toLowerCase()
  return prs.filter(
    (pr) => pr.roles.isAuthor && !isReleaseRequestedPr(pr) && matchesSearchQuery(pr, q)
  )
}

/** 「リリース申請中」タブ。 */
export function filterReleaseRequestedPrs(prs: PrSummaryCard[], query: string): PrSummaryCard[] {
  const q = query.trim().toLowerCase()
  return prs.filter(
    (pr) => pr.roles.isAuthor && isReleaseRequestedPr(pr) && matchesSearchQuery(pr, q)
  )
}

/**
 * 「リリース申請中」タブを出すかどうか。
 * 検索語では絞り込まない。絞り込むと、タブを開いたまま検索語を入力している途中でタブが消えてしまう。
 */
export function hasReleaseRequestedPrs(prs: PrSummaryCard[]): boolean {
  return prs.some((pr) => isReleaseRequestedPr(pr))
}

export type LeftTab = 'inbox' | 'mine' | 'release' | 'presets'

/**
 * 実際に表示する左カラムのタブを決める。
 * 「リリース申請中」を開いたままリリース申請済みの PR が 0 件になると、タブ自体を出さなくなるので「自分の PR」に戻す。
 */
export function resolveEffectiveLeftTab(activeTab: LeftTab, prs: PrSummaryCard[]): LeftTab {
  if (activeTab === 'release' && !hasReleaseRequestedPrs(prs)) return 'mine'
  return activeTab
}

export type TabBadge = {
  count: number
  // 数えた PR の中に未読があるか。true のときは赤いバッジにする
  hasUnread: boolean
}

/**
 * タブ見出しのバッジに表示する PR の件数と、未読の有無を返す。
 *
 * 件数が一覧とずれないよう、一覧と同じ絞り込みの関数で数える。
 * 検索語では絞り込まない。検索中も、ほかのタブに何件あるかが分かるようにするため。
 */
export function computeTabBadges(
  prs: PrSummaryCard[],
  inboxVisibility: InboxVisibilityOptions
): Record<'inbox' | 'mine' | 'release', TabBadge> {
  const toBadge = (listed: PrSummaryCard[]): TabBadge => ({
    count: listed.length,
    hasUnread: listed.some((pr) => pr.unread.isUnread)
  })
  return {
    inbox: toBadge(filterInboxPrs(prs, { ...inboxVisibility, query: '' })),
    mine: toBadge(filterMyPrs(prs, '')),
    release: toBadge(filterReleaseRequestedPrs(prs, ''))
  }
}

function matchesSearchQuery(pr: PrSummaryCard, q: string): boolean {
  if (!q) return true
  return (
    pr.title.toLowerCase().includes(q) ||
    pr.repo.toLowerCase().includes(q) ||
    String(pr.number).includes(q) ||
    pr.authorLogin.toLowerCase().includes(q) ||
    pr.headRefName.toLowerCase().includes(q)
  )
}

const AVATAR_PALETTE = [
  '#3b82f6',
  '#8b5cf6',
  '#ec4899',
  '#10b981',
  '#f59e0b',
  '#06b6d4',
  '#6366f1',
  '#14b8a6'
]

/**
 * GitHub アバター未取得時または Team レビュアー用の丸型イニシャル SVG data URI を生成する。
 */
export function buildFallbackAvatarDataUri(login: string): string {
  const clean = (login || '?').replace(/^@/, '')
  const baseName = clean.includes('/') ? clean.split('/').pop() || clean : clean
  const rawChar = (baseName[0] || '?').toUpperCase()
  const initial = rawChar.replace(/[&<>"']/g, '?')
  let hash = 0
  for (let i = 0; i < clean.length; i++) {
    hash = (hash * 31 + clean.charCodeAt(i)) | 0
  }
  const bg = AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length]
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="${bg}"/><text x="16" y="21" text-anchor="middle" fill="#ffffff" font-family="-apple-system,BlinkMacSystemFont,sans-serif" font-size="15" font-weight="600">${initial}</text></svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

export type CardSelfReviewerDisplay = {
  login: string
  // 未レビュー（PENDING / DISMISSED / null）の場合は true -> 赤枠で強調
  isUnreviewedRedRing: boolean
  state: ReviewerStatusEntry['state'] | null
  tooltip: string
}

export type CardReviewerRowModel = {
  selfEntry: CardSelfReviewerDisplay | null
  visibleReviewers: ReviewerStatusEntry[]
  overflowCount: number
  overflowLogins: string[]
}

const KNOWN_BOT_LOGINS = new Set([
  'github-actions',
  'dependabot',
  'renovate',
  'copilot-pull-request-reviewer',
  'codecov',
  'sonarcloud'
])

export function isAutomatedBotLogin(login: string, isBotFlag?: boolean): boolean {
  if (isBotFlag) return true
  const lower = (login || '').toLowerCase()
  return lower.endsWith('[bot]') || KNOWN_BOT_LOGINS.has(lower)
}

export function isAutomatedBotReviewer(entry: ReviewerStatusEntry): boolean {
  return isAutomatedBotLogin(entry.login, entry.isBot)
}

/**
 * PR 一覧カード 1 行用のレビュアー表示モデルを構築する。
 * - レビュー依頼（他者 PR）: 先頭に自分を固定配置（未レビュー時は赤枠）し、後ろには「承認した人」のみを並べ、超過分は +N 人にまとめる。
 * - 自分の PR: アサイン済みの未承認レビュアーは出さず、「承認した人（APPROVED）」のみを並べ、超過分は +N 人にまとめる。
 */
export function buildCardReviewerRowModel(params: {
  pr: PrSummaryCard
  viewerLogin: string | null
  maxVisibleOthers: number
}): CardReviewerRowModel {
  const { pr, viewerLogin } = params
  const cap = Math.max(1, params.maxVisibleOthers)
  const viewerLower = (viewerLogin || '').toLowerCase()

  if (!pr.roles.isAuthor) {
    const myEntry = viewerLower
      ? pr.reviewerStatuses.find((r) => r.login.toLowerCase() === viewerLower)
      : undefined
    const myState = myEntry?.state ?? pr.myReviewState ?? null
    const isUnreviewedRedRing =
      myState === null || myState === 'PENDING' || myState === 'DISMISSED'

    const selfTooltip =
      myState === 'APPROVED'
        ? `${viewerLogin}: 承認済み (Approved)`
        : myState === 'CHANGES_REQUESTED'
          ? `${viewerLogin}: 変更要求済み`
          : myState === 'COMMENTED'
            ? `${viewerLogin}: コメント済み（未承認）`
            : `${viewerLogin}: 未レビュー`

    const selfEntry: CardSelfReviewerDisplay | null = viewerLogin
      ? {
          login: viewerLogin,
          isUnreviewedRedRing,
          state: myState,
          tooltip: selfTooltip
        }
      : null

    const approvedOthers = pr.reviewerStatuses.filter(
      (r) =>
        r.state === 'APPROVED' &&
        !isAutomatedBotReviewer(r) &&
        (!viewerLower || r.login.toLowerCase() !== viewerLower)
    )

    const visibleReviewers = approvedOthers.slice(0, cap)
    const overflow = approvedOthers.slice(cap)

    return {
      selfEntry,
      visibleReviewers,
      overflowCount: overflow.length,
      overflowLogins: overflow.map((r) => r.login)
    }
  }

  // 自分の PR: アサイン済みの未承認レビュアーは表示せず、承認済み (APPROVED) の人間レビュアーのみを表示する
  const approvedForMyPr = pr.reviewerStatuses.filter(
    (r) =>
      r.state === 'APPROVED' &&
      !isAutomatedBotReviewer(r) &&
      (!viewerLower || r.login.toLowerCase() !== viewerLower)
  )

  const visibleReviewers = approvedForMyPr.slice(0, cap)
  const overflow = approvedForMyPr.slice(cap)

  return {
    selfEntry: null,
    visibleReviewers,
    overflowCount: overflow.length,
    overflowLogins: overflow.map((r) => r.login)
  }
}

export type TimelineParticipantSummary = {
  login: string
  eventCount: number
  reviewState: ReviewerStatusEntry['state'] | null
  unresolvedThreadCount: number
}

export type PrTimelineThreadComment = {
  id: string
  authorLogin: string
  body: string
  createdAt: string
  timestampMs: number
  url: string
}

export type PrTimelineItem = {
  id: string
  kind: 'review' | 'thread' | 'issue_comment'
  authorLogin: string
  timestampIso: string
  timestampMs: number
  tone: ToneKind
  actionLabel: string
  body: string
  url: string
  // review 種別用
  reviewState?: string
  commentId?: string
  // thread 種別用（1 スレッド = 1 アイテム。返信は replies に畳む）
  threadId?: string
  path?: string
  line?: number | null
  side?: 'LEFT' | 'RIGHT'
  isResolved?: boolean
  isOutdated?: boolean
  rootComment?: PrTimelineThreadComment
  replies?: PrTimelineThreadComment[]
  replyCount?: number
  commentCount?: number
  participantLogins?: string[]
  latestReplyIso?: string | null
  // 発言者絞り込みで、起票者ではなく返信だけが一致したスレッド。返信を開かないと一致箇所が見えないため view 側で自動展開する
  matchedByReplyOnly?: boolean
  // 自分の PR に自分が書いた、他の人の返信がない未解決スレッド。レビュアー向けの解説なので未解決として扱わない
  isSelfExplanatoryNote?: boolean
  // 自分が返信したあとに、ほかの人のコメントが付いていないスレッド。読み返す必要が少ないため、view 側で 1 行に折りたたむ
  isRepliedByViewer?: boolean
  viewerCanReply?: boolean
  viewerCanResolve?: boolean
  viewerCanUnresolve?: boolean
}

export type PrActivityTimelineModel = {
  participants: TimelineParticipantSummary[]
  // 現在の includeResolved 設定で表示対象になる件数（発言者絞り込みの前）
  totalCount: number
  resolvedThreadCount: number
  // 自分の解説スレッド（isSelfExplanatoryNote）を除いた未解決スレッドの件数
  unresolvedThreadCount: number
  // GitHub 上は未解決だが、自分の解説として既定で隠すスレッドの件数。resolvedThreadCount とは重ならない
  selfExplanatoryThreadCount: number
  items: PrTimelineItem[]
  activeAuthorFilter: string | null
}

/**
 * CI 上の AI レビューを起動するためのトリガーコメント（`!ai review` など）かを判定する。
 *
 * 人が読む内容を持たない合図なので、コメント履歴や AI の分析の対象から外すために使う。
 * 前後の空白を除いた本文が `!ai` で始まるものだけを対象にし、文の途中に `!ai` が出てくるコメントや
 * `!aim` のような別の語は対象にしない。
 */
export function isCiAiTriggerComment(body: string | null | undefined): boolean {
  const trimmed = (body ?? '').trim()
  return /^!ai(?=$|[^a-z0-9_])/i.test(trimmed)
}

/**
 * スレッドから AI レビューのトリガーコメントを取り除いたものを返す。
 * トリガーしかないスレッドは comments が空になるので、呼び出し側でスレッドごと表示対象から外す。
 */
export function stripCiAiTriggerComments(thread: PrReviewThread): PrReviewThread {
  const meaningfulComments = thread.comments.filter((c) => !isCiAiTriggerComment(c.body))
  if (meaningfulComments.length === thread.comments.length) return thread
  return { ...thread, comments: meaningfulComments }
}

/** コードの位置を `order_summary.rb:L42` の形で返す。 */
export function formatCodeLocation(path: string, line: number | null | undefined): string {
  return `${baseNameOf(path)}${line ? `:L${line}` : ''}`
}

const COMMENT_EXCERPT_MAX_CHARS = 90

/**
 * コメントの本文から Markdown と HTML の記号を除き、通知と履歴に 1 行で表示できる長さに切り詰める。
 *
 * 引用した行は、ほかの人の発言をコメントの投稿者の発言と読み違えるため除く。引用だけのコメントでは残す。
 */
export function buildCommentExcerpt(body: string): string {
  // 長い本文では正規表現の処理に数秒かかるため、冒頭を作るのに十分な長さに切ってから処理する
  const withoutComments = body
    .slice(0, 10_000)
    .replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
  const withoutQuotes = withoutComments.replace(/^\s*>.*$/gm, '')
  const text = (withoutQuotes.trim() ? withoutQuotes : withoutComments)
    .replace(/!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>/gi, '（画像）')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    // コードの中の `<UserCard>` や `Promise<void>` は、HTML のタグとして扱わずに残す
    .replace(
      /```.*\n([\s\S]*?)```|`([^`\n]*)`|<\/?[a-z][^>]*>/gi,
      (_, block?: string, code?: string) => block ?? code ?? ' '
    )
    .replace(/^\s*(?:#{1,6}|>+|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\*\*|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(text)
  return chars.length > COMMENT_EXCERPT_MAX_CHARS
    ? `${chars.slice(0, COMMENT_EXCERPT_MAX_CHARS).join('')}…`
    : text
}

/**
 * 通知の対象になったコメントとレビューの ID を返す。
 * targetIds がない以前の通知では、通知の ID（`notif:<PR>:comment:<種別>:<コメントの ID>:<時刻>`）から取り出す。
 * 件数の増加だけで検知した通知には ID がないため、null を返す。
 */
function notificationTargetIds(notif: NotificationItem): string[] | null {
  if (notif.targetIds) return notif.targetIds
  const legacyId = /:comment:(?:ic|rv):(.+):\d+$/.exec(notif.id)?.[1]
  return legacyId ? [legacyId] : null
}

/**
 * 通知の対象を、PR の詳細のコメントとレビューから探し、その ID を返す。
 * 削除や取り消しで見つからないときは空の配列、どのコメントの通知かを特定できないときは null を返す。
 *
 * 承認と変更要求の通知には ID がないため、通知の作成時点で最新だった、同じ人の同じ種類のレビューを対象にする。
 * コードへのコメントは、通知にはレビューの ID しか残っていないため、そのレビューで送信したコメントをすべて対象にする。
 */
export function findNotificationComments(
  notif: NotificationItem,
  detail: PrDetailData
): string[] | null {
  const codeCommentIds = (reviewIds: string[]) =>
    detail.reviewThreads
      .flatMap((t) => t.comments)
      .filter((c) => c.reviewId && reviewIds.includes(c.reviewId))
      .map((c) => c.id)

  if (notif.kind === 'approved' || notif.kind === 'changes_requested') {
    const reviewState = notif.kind === 'approved' ? 'APPROVED' : 'CHANGES_REQUESTED'
    const actorLower = notif.actor.toLowerCase()
    const latest = detail.reviews
      .filter(
        (r) =>
          r.authorLogin.toLowerCase() === actorLower &&
          r.state.toUpperCase() === reviewState &&
          toTimestampMs(r.submittedAt || '') <= notif.createdAt
      )
      .sort((a, b) => toTimestampMs(a.submittedAt || '') - toTimestampMs(b.submittedAt || ''))
      .pop()
    return latest ? [latest.id, ...codeCommentIds([latest.id])] : []
  }

  const targetIds = notificationTargetIds(notif)
  if (!targetIds) return null
  return [
    ...detail.issueComments.filter((c) => targetIds.includes(c.id)).map((c) => c.id),
    ...detail.reviews.filter((r) => targetIds.includes(r.id) && r.body.trim()).map((r) => r.id),
    ...codeCommentIds(targetIds)
  ]
}

/**
 * スレッドに、自分以外の人のコメントが 1 件以上あるかを判定する。
 *
 * PR 一覧のカードの「未解決」は、この条件を満たす未解決のスレッドだけを数える。
 * 自分のコメントしかないスレッドも数えると、他の人からコメントが付いたかどうかを件数から判断できないため。
 * AI レビューのトリガーコメント（`!ai review` など）は、コメント履歴と同じくコメントとして扱わない。
 */
export function hasCommentByOthers(
  comments: { authorLogin: string; body: string }[],
  viewerLogin: string
): boolean {
  const viewerLower = viewerLogin.toLowerCase()
  return comments.some(
    (c) => c.authorLogin.toLowerCase() !== viewerLower && !isCiAiTriggerComment(c.body)
  )
}

/**
 * 自分の PR に自分が起票し、他の人から返信が付いていないスレッドかを判定する。
 *
 * PR の作成者が自分の PR に書くインラインコメントは、レビュアーに向けた解説であることが多い。
 * 作成者本人が読み返す必要はないため、未解決の指摘とは分けて扱う。
 * 他の人から返信が付いたスレッドは会話になっているので対象にしない。
 */
export function isAuthorSelfExplanatoryThread(
  thread: PrReviewThread,
  detail: PrDetailData
): boolean {
  if (detail.summary.roles.isAuthor !== true) return false
  const prAuthorLower = (detail.summary.authorLogin || '').trim().toLowerCase()
  if (!prAuthorLower) return false
  const root = thread.comments[0]
  if (!root || root.authorLogin.toLowerCase() !== prAuthorLower) return false
  return !thread.comments.slice(1).some((c) => c.authorLogin.toLowerCase() !== prAuthorLower)
}

/**
 * worker の応答を待つ間に、Orca がリクエストをタイムアウトにしたかを判定する。
 * worker の処理は続いているため、GitHub への書き込みは反映されることがある。
 * エラーの文面は「host did not answer」など複数あるため、code で判定する。
 */
export function isPanelRequestTimeout(err: unknown): boolean {
  return (err as { code?: unknown } | null | undefined)?.code === 'timeout'
}

/** スレッドの最後のコメントが、ほかの人のコメントへの自分の返信かを判定する。 */
export function isRepliedByViewer(thread: PrReviewThread, viewerLogin: string): boolean {
  const { comments } = stripCiAiTriggerComments(thread)
  const last = comments[comments.length - 1]
  return (
    last?.authorLogin.toLowerCase() === viewerLogin.toLowerCase() &&
    hasCommentByOthers(comments, viewerLogin)
  )
}

export type AdviceTarget = {
  // スレッドの ID。全体コメントとレビューの総評のときは、そのコメントの ID
  id: string
  // 自分以外の人の、最後のコメントの ID
  lastCommentId: string
  // この対象を指す ID。対象の ID と、同期で検知した新着コメント・レビューの ID（`new:` を付けたもの）。
  // レビューの総評と、そのレビューに含まれるスレッドは同じレビューの ID を持つため、`new:` で区別する
  refIds: string[]
  // 最後のコメントの投稿日時（epoch ms）。自動で分析しないものは null
  autoDetectableAt: number | null
  // 自分の返信で区切った、やり取りの 1 回ごとの ID。入力中の返信を、返信したあとの新しいコメントに引き継がないために使う
  roundId: string
  isReplied: boolean
}

/**
 * 自分の PR に付いた、AI が分析するコメントを返す。
 *
 * 返信済みのものも含める。返信したあとのカードに「返信済み」と表示するため。
 * スレッドに属さない Bot の投稿は、CI の結果などの自動の投稿なので含めない。
 */
export function listAdviceTargets(
  detail: PrDetailData,
  { advices, failures, pendingIds, replyTargets }: PrCommentAdviceState
): AdviceTarget[] {
  if (!detail.summary.roles.isAuthor) return []
  const myLogin = detail.summary.authorLogin.toLowerCase()
  const isMine = (c: { authorLogin: string }): boolean => c.authorLogin.toLowerCase() === myLogin
  const targets: AdviceTarget[] = []

  for (const thread of detail.reviewThreads) {
    const { comments } = stripCiAiTriggerComments(thread)
    const others = comments.filter((c) => !isMine(c))
    const lastByOthers = others[others.length - 1]
    if (!lastByOthers) continue
    const isReplied = comments[comments.length - 1] !== lastByOthers
    if (thread.isResolved && !isReplied) continue
    const mine = comments.filter(isMine)
    targets.push({
      id: thread.id,
      lastCommentId: lastByOthers.id,
      refIds: [
        thread.id,
        ...others.flatMap((c) => (c.reviewId ? [c.id, c.reviewId] : [c.id])).map(toDetectedId)
      ],
      autoDetectableAt: toTimestampMs(lastByOthers.createdAt),
      roundId: `${thread.id}:${mine[mine.length - 1]?.id ?? ''}`,
      isReplied
    })
  }

  const generalComments = [
    ...detail.reviews
      .filter((r) => ['CHANGES_REQUESTED', 'COMMENTED', 'APPROVED'].includes(r.state))
      .map((r) => ({
        ...r,
        createdAt: r.submittedAt ?? '',
        // 承認の本文は「LGTM」だけのことが多いので、利用者がボタンを押したときだけ分析する
        isAutoDetectable: r.state !== 'APPROVED'
      })),
    ...detail.issueComments.map((c) => ({ ...c, isAutoDetectable: true }))
  ]
  const myComments = detail.issueComments.filter((c) => isMine(c) && !isCiAiTriggerComment(c.body))
  const isRepliedByMe = (target: { id: string; createdAt: string }): boolean =>
    myComments.some((mine) => {
      const repliedId = replyTargets[String(mine.databaseId)]
      if (repliedId) return repliedId === target.id
      // どのコメントへの返信か分からないときは、それより前のコメントに返信したとみなす。
      // ただし、分析の結果・失敗・分析中の表示があるコメントは、別の用件のコメントで表示が消えないように、返信済みにしない。
      // 同期で検知して順番を待っているもの（`new:` の付いた ID）は、検知する前に返信していることがあるので、返信済みにする
      const hasAdviceState =
        target.id in advices || target.id in failures || pendingIds.includes(target.id)
      return !hasAdviceState && toTimestampMs(mine.createdAt) > toTimestampMs(target.createdAt)
    })
  for (const c of generalComments) {
    if (isMine(c) || isAutomatedBotLogin(c.authorLogin, c.authorIsBot)) continue
    if (!c.body.trim() || isCiAiTriggerComment(c.body)) continue
    targets.push({
      id: c.id,
      lastCommentId: c.id,
      refIds: c.isAutoDetectable ? [c.id, toDetectedId(c.id)] : [c.id],
      autoDetectableAt: c.isAutoDetectable ? toTimestampMs(c.createdAt) : null,
      roundId: c.id,
      isReplied: isRepliedByMe(c)
    })
  }
  return targets
}

/** 同期で検知した新着コメント・レビューの ID を、分析の対象の ID と区別できる形にする。 */
export function toDetectedId(commentId: string): string {
  return `new:${commentId}`
}

export type AdviceView =
  | { status: 'analyzed'; advice: CommentAdvice; roundId: string }
  | { status: 'replied'; advice: CommentAdvice }
  | { status: 'failed'; reason: string }
  | { status: 'analyzing' | 'unanalyzed' }

/** 分析の対象ごとに、カードに表示する状態を返す。キーは対象の ID。 */
export function buildAdviceViews(
  detail: PrDetailData,
  state: PrCommentAdviceState
): Map<string, AdviceView> {
  const views = new Map<string, AdviceView>()
  for (const target of listAdviceTargets(detail, state)) {
    const advice = state.advices[target.id]
    if (target.isReplied) {
      // 分析していないコメントに返信したときは、カードに追加で伝えることがない
      if (advice) views.set(target.id, { status: 'replied', advice })
      continue
    }
    const failedId = target.refIds.find((id) => id in state.failures)
    if (advice?.lastCommentId === target.lastCommentId) {
      views.set(target.id, { status: 'analyzed', advice, roundId: target.roundId })
    } else if (target.refIds.some((id) => state.pendingIds.includes(id))) {
      views.set(target.id, { status: 'analyzing' })
    } else if (failedId) {
      views.set(target.id, { status: 'failed', reason: state.failures[failedId] })
    } else {
      views.set(target.id, { status: 'unanalyzed' })
    }
  }
  return views
}

function toTimestampMs(iso: string): number {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

/**
 * PR 詳細のレビュー・インラインスレッド・全体コメントを統合し、
 * 発言者別の集計と時系列タイムラインを構築する。
 *
 * インラインスレッドは返信の数だけカードが並ぶと会話の流れを追えないため、1 スレッドを 1 アイテムにまとめる。
 * 解決済みスレッドと自分の解説スレッドは既定で items から外す（includeResolved: true で含める）。
 * AI レビューのトリガーコメント（`!ai review` など）は読む内容がないため、表示設定によらず items・件数・参加者から外す。
 * alwaysShowIds のコメントは、Bot の投稿や解決済みのスレッドでも表示する。通知から開いたコメントが、履歴に出ないことを避けるため。
 */
export function buildPrActivityTimeline(
  detail: PrDetailData,
  options?: {
    authorFilter?: string | null
    sortOrder?: 'asc' | 'desc'
    includeResolved?: boolean
    alwaysShowIds?: readonly string[]
    viewerLogin?: string | null
  }
): PrActivityTimelineModel {
  const includeResolved = options?.includeResolved === true
  const alwaysShowIds = new Set(options?.alwaysShowIds)
  const statusByLower = new Map<string, ReviewerStatusEntry>()
  for (const rs of detail.summary.reviewerStatuses) {
    statusByLower.set(rs.login.toLowerCase(), rs)
  }

  const nonThreadItems: PrTimelineItem[] = []
  const threadItems: PrTimelineItem[] = []

  // 1. レビューイベント（承認・変更要求・本文付き総評コメント。空の COMMENTED ラッパーは重複防止のため除外）
  for (const rev of detail.reviews) {
    const rsEntry = statusByLower.get(rev.authorLogin.toLowerCase())
    if (isAutomatedBotLogin(rev.authorLogin, rsEntry?.isBot) && !alwaysShowIds.has(rev.id)) {
      continue
    }
    const upper = rev.state.toUpperCase()
    // 本文が AI レビューのトリガーだけのレビューは、本文なしとして扱う。
    // 承認と変更要求はレビューの状態そのものに意味があるためイベントを残し、COMMENTED は下の判定で落ちる
    const reviewBody = isCiAiTriggerComment(rev.body) ? '' : rev.body
    const hasBody = Boolean(reviewBody.trim())
    if (upper !== 'APPROVED' && upper !== 'CHANGES_REQUESTED' && !hasBody) {
      continue
    }

    const tone: ToneKind =
      upper === 'APPROVED' ? 'success' : upper === 'CHANGES_REQUESTED' ? 'danger' : 'accent'
    const actionLabel =
      upper === 'APPROVED'
        ? '承認しました'
        : upper === 'CHANGES_REQUESTED'
          ? '修正を依頼しました'
          : 'レビュー総評コメント'
    const iso = rev.submittedAt || detail.summary.updatedAt

    nonThreadItems.push({
      id: `rev:${rev.id}`,
      kind: 'review',
      authorLogin: rev.authorLogin,
      timestampIso: iso,
      timestampMs: toTimestampMs(iso),
      tone,
      actionLabel,
      body: reviewBody,
      url: rev.url,
      reviewState: upper,
      commentId: rev.id
    })
  }

  // 2. インラインコードスレッド。
  // Bot（Copilot・CodeRabbit など）が起票したスレッドもレビュー指摘そのものなので落とさない。
  // Bot の除外は、スレッドに属さないレビューと全体コメント（CI のステータス通知など）だけに適用する。
  let resolvedThreadCount = 0
  let unresolvedThreadCount = 0
  let selfExplanatoryThreadCount = 0
  for (const rawThread of detail.reviewThreads) {
    // トリガーコメントを除いた残りでスレッドを組み立てる。トリガーしかないスレッドは root がなくなり、件数にも数えない
    const thread = stripCiAiTriggerComments(rawThread)
    const root = thread.comments[0]
    if (!root) continue

    // 解決済みのスレッドは「解決済み」として数えるため、解説扱いにするのは未解決のものだけにする
    const isSelfExplanatoryNote =
      !thread.isResolved && isAuthorSelfExplanatoryThread(thread, detail)
    if (thread.isResolved) {
      resolvedThreadCount += 1
    } else if (isSelfExplanatoryNote) {
      selfExplanatoryThreadCount += 1
    } else {
      unresolvedThreadCount += 1
    }

    const toComment = (c: (typeof thread.comments)[number]): PrTimelineThreadComment => ({
      id: c.id,
      authorLogin: c.authorLogin,
      body: c.body,
      createdAt: c.createdAt,
      timestampMs: toTimestampMs(c.createdAt),
      url: c.url
    })
    const rootComment = toComment(root)
    const replies = thread.comments.slice(1).map(toComment)

    const participantLogins: string[] = []
    const seenLower = new Set<string>()
    for (const c of thread.comments) {
      const lower = c.authorLogin.toLowerCase()
      if (seenLower.has(lower)) continue
      seenLower.add(lower)
      participantLogins.push(c.authorLogin)
    }

    const side: 'LEFT' | 'RIGHT' = thread.diffSide === 'LEFT' ? 'LEFT' : 'RIGHT'
    threadItems.push({
      id: `th:${thread.id}`,
      kind: 'thread',
      authorLogin: root.authorLogin,
      // 返信が付くたびにカードの位置が動くと追いにくいため、並び順は起票時刻で固定する
      timestampIso: root.createdAt,
      timestampMs: rootComment.timestampMs,
      tone: thread.isResolved || isSelfExplanatoryNote ? 'neutral' : 'warning',
      actionLabel: 'コードにコメント',
      body: root.body,
      url: root.url,
      commentId: root.id,
      threadId: thread.id,
      path: root.path || thread.path,
      line: thread.line ?? thread.originalLine ?? root.line ?? root.originalLine ?? null,
      side,
      isResolved: thread.isResolved,
      isOutdated: thread.isOutdated,
      rootComment,
      replies,
      replyCount: replies.length,
      commentCount: thread.comments.length,
      participantLogins,
      latestReplyIso: replies.length > 0 ? replies[replies.length - 1].createdAt : null,
      isSelfExplanatoryNote,
      isRepliedByViewer: isRepliedByViewer(thread, options?.viewerLogin ?? ''),
      viewerCanReply: thread.viewerCanReply,
      viewerCanResolve: thread.viewerCanResolve,
      viewerCanUnresolve: thread.viewerCanUnresolve
    })
  }

  // 3. 一般 PR コメント (IssueComment)
  for (const ic of detail.issueComments) {
    const rsEntry = statusByLower.get(ic.authorLogin.toLowerCase())
    if (isAutomatedBotLogin(ic.authorLogin, rsEntry?.isBot) && !alwaysShowIds.has(ic.id)) {
      continue
    }
    if (isCiAiTriggerComment(ic.body)) continue
    nonThreadItems.push({
      id: `ic:${ic.id}`,
      kind: 'issue_comment',
      authorLogin: ic.authorLogin,
      timestampIso: ic.createdAt,
      timestampMs: toTimestampMs(ic.createdAt),
      tone: 'neutral',
      actionLabel: '全体コメント',
      body: ic.body,
      url: ic.url,
      commentId: ic.id
    })
  }

  const visibleThreadItems = includeResolved
    ? threadItems
    : threadItems.filter(
        (item) =>
          (!item.isResolved && !item.isSelfExplanatoryNote) ||
          [item.rootComment, ...(item.replies ?? [])].some((c) => c && alwaysShowIds.has(c.id))
      )
  const scopedItems: PrTimelineItem[] = [...nonThreadItems, ...visibleThreadItems]

  const sortOrder = options?.sortOrder ?? 'asc'
  scopedItems.sort((a, b) =>
    sortOrder === 'desc' ? b.timestampMs - a.timestampMs : a.timestampMs - b.timestampMs
  )

  // 参加者の集計。押しても 1 件も出ない絞り込みチップを作らないよう、表示対象のアイテムだけから数える。
  // スレッドは起票者だけでなく返信者も 1 コメント = 1 件として数える。
  const participantMap = new Map<
    string,
    { login: string; eventCount: number; unresolvedThreadIds: Set<string> }
  >()
  const countParticipant = (login: string, unresolvedThreadId: string | null): void => {
    const lower = login.toLowerCase()
    let entry = participantMap.get(lower)
    if (!entry) {
      entry = { login, eventCount: 0, unresolvedThreadIds: new Set<string>() }
      participantMap.set(lower, entry)
    }
    entry.eventCount += 1
    if (unresolvedThreadId) entry.unresolvedThreadIds.add(unresolvedThreadId)
  }
  for (const item of scopedItems) {
    if (item.kind !== 'thread') {
      countParticipant(item.authorLogin, null)
      continue
    }
    const unresolvedId =
      item.isResolved || item.isSelfExplanatoryNote ? null : item.threadId || null
    if (item.rootComment) countParticipant(item.rootComment.authorLogin, unresolvedId)
    for (const reply of item.replies ?? []) {
      countParticipant(reply.authorLogin, unresolvedId)
    }
  }

  const stateRank = (st: ReviewerStatusEntry['state'] | null): number => {
    if (st === 'CHANGES_REQUESTED') return 0
    if (st === 'APPROVED') return 1
    if (st === 'COMMENTED') return 2
    return 3
  }

  const participants: TimelineParticipantSummary[] = Array.from(participantMap.entries())
    .map(([lower, p]) => ({
      login: p.login,
      eventCount: p.eventCount,
      reviewState: statusByLower.get(lower)?.state ?? null,
      unresolvedThreadCount: p.unresolvedThreadIds.size
    }))
    .sort((a, b) => {
      const ra = stateRank(a.reviewState)
      const rb = stateRank(b.reviewState)
      if (ra !== rb) return ra - rb
      if (b.eventCount !== a.eventCount) return b.eventCount - a.eventCount
      return a.login.localeCompare(b.login)
    })

  const rawFilter = (options?.authorFilter || '').trim().toLowerCase()
  const validFilter =
    rawFilter && participantMap.has(rawFilter) ? participantMap.get(rawFilter)!.login : null

  let items = scopedItems
  if (validFilter) {
    const filterLower = validFilter.toLowerCase()
    items = []
    for (const item of scopedItems) {
      if (item.kind !== 'thread') {
        if (item.authorLogin.toLowerCase() === filterLower) items.push(item)
        continue
      }
      const rootMatches = item.authorLogin.toLowerCase() === filterLower
      const replyMatches = (item.replies ?? []).some(
        (reply) => reply.authorLogin.toLowerCase() === filterLower
      )
      if (rootMatches) {
        items.push(item)
      } else if (replyMatches) {
        items.push({ ...item, matchedByReplyOnly: true })
      }
    }
  }

  return {
    participants,
    totalCount: scopedItems.length,
    resolvedThreadCount,
    unresolvedThreadCount,
    selfExplanatoryThreadCount,
    items,
    activeAuthorFilter: validFilter
  }
}

/** 送信したが、投稿できたことを確認できていないコメントとレビュー。入力欄ごとの draftKey に、内容と ID の組を持つ。 */
export type UnconfirmedPosts = Record<string, Map<string, string>>

/**
 * 投稿に付ける ID を返し、投稿できたことを確認できるまで unconfirmed に記録する。
 *
 * 投稿できたことを確認できていない送信と内容が同じなら、そのときと同じ ID を返す。GitHub に投稿済みのときに、二重に投稿しないため。
 * 投稿に失敗していた場合は、worker が同じ ID でもう一度投稿する。
 */
export function takeClientRequestId(
  unconfirmed: UnconfirmedPosts,
  draftKey: string,
  content: string
): string {
  const ids = (unconfirmed[draftKey] ??= new Map())
  const clientRequestId =
    ids.get(content) ?? `post:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
  ids.set(content, clientRequestId)
  return clientRequestId
}

/** takeClientRequestId で、同じ内容のレビューの再送かを判定するための文字列を返す。 */
export function reviewContentKey(review: {
  event: string
  body: string
  inlineComments: object[]
  generalStackBodies: string[]
  headOid: string
}): string {
  const { headOid, ...content } = review
  const hasText = Boolean(
    review.body || review.inlineComments.length || review.generalStackBodies.length
  )
  // 本文もコメントもない承認は、commit を含めないと、新しい commit への承認を再送とみなしてしまう
  return JSON.stringify(hasText ? content : { ...content, headOid })
}

/** 入力中の宛先。start は「@」の位置、query は「@」とカーソルの間の文字。 */
export type MentionInput = { start: number; query: string }

/**
 * カーソルの直前が宛先の入力なら返す。
 *
 * GitHub は、直前が英数字・「_」・「`」の「@」をメンションとして扱わないので、対象にしない。
 * 全角の「＠」もメンションにならないが、日本語の入力中は全角になるため、対象に含める。
 */
export function findMentionInput(text: string, caret: number): MentionInput | null {
  const query = /(?:^|[^A-Za-z0-9_`])[@＠]([^\s@＠]*)$/.exec(text.slice(0, caret))?.[1]
  return query === undefined ? null : { start: caret - query.length - 1, query }
}

export type MentionUser = {
  login: string
  name: string | null
  // この人を選ぶ数字。割り当てがなければ空文字
  numberKey: string
}

export type MentionGroup = { label: string; users: MentionUser[] }

/**
 * 宛先の候補を PR の作成者、レビュアー、その他のメンバーの順に並べ、選択する人（activeLogin）とあわせて返す。
 * 自分、Bot、チームは候補に含めない。
 *
 * 選択する人は、候補にいる人の中から、次の順に決める。
 * - pickedLogin: ↑↓ で選んだ人
 * - ID が query と完全に一致する人。query の数字を番号として扱うときは、該当なしとする
 * - keptLogin: メンバーの取得が終わる直前に選択中だった人。取得が終わると先頭の人と番号が変わるので、
 *   Enter を押す直前に別の人へ変わらないようにする
 * - 番号の人、または先頭の人
 *
 * query の末尾の数字を番号として扱うときは（isNumberInput）、数字の前までの文字で絞り込む。
 */
export function buildMentionCandidates(params: {
  pr: Pick<PrSummaryCard, 'authorLogin' | 'reviewerStatuses'>
  members: RepoCollaboratorEntry[]
  hasAllMembers: boolean
  viewerLogin: string
  query: string
  pickedLogin: string
  keptLogin: string
}): { groups: MentionGroup[]; activeLogin: string } {
  const toSearchKey = (text: string) => text.normalize('NFKC').toLowerCase()
  const query = toSearchKey(params.query)
  const members = params.members.slice().sort((a, b) => a.login.localeCompare(b.login))
  const memberByLogin = new Map(members.map((m) => [toSearchKey(m.login), m]))
  const reviewers = params.pr.reviewerStatuses.filter((r) => !r.isTeam)

  // 作成者のアカウントが削除されている PR では、authorLogin が ghost か空文字になる
  const listed = new Set(['', 'ghost', toSearchKey(params.viewerLogin)])
  for (const r of reviewers) {
    if (isAutomatedBotReviewer(r)) listed.add(toSearchKey(r.login))
  }
  const toEntries = (logins: string[]) =>
    logins.flatMap((login) => {
      const loginKey = toSearchKey(login)
      if (listed.has(loginKey) || isAutomatedBotLogin(login)) return []
      listed.add(loginKey)
      const name = memberByLogin.get(loginKey)?.name ?? null
      return [{ login, name, loginKey, nameKey: toSearchKey(name ?? '') }]
    })
  const allGroups = [
    { label: 'PR の作成者', entries: toEntries([params.pr.authorLogin]) },
    { label: 'レビュアー', entries: toEntries(reviewers.map((r) => r.login)) },
    { label: 'その他のメンバー', entries: toEntries(members.map((m) => m.login)) }
  ]
  const isLoginPrefix = (text: string) =>
    allGroups.some((g) => g.entries.some((e) => e.loginKey.startsWith(text)))

  /**
   * 末尾の 1 桁の数字を番号として扱うかを判定する。text で始まる ID の人がいれば、ID を入力しているとみなす。
   * メンバーが揃っていない間は、その判定ができないので、番号として扱わない。
   *
   * 「@」の直後の 1 文字は、どちらの場合でも番号として扱う。数字で始まる ID の人は、続けて入力すれば絞り込める。
   */
  const isNumberInput = (text: string) =>
    /(?:^|\D)\d$/.test(text) &&
    (text.length === 1 || (params.hasAllMembers && !isLoginPrefix(text)))

  const filterGroups = (text: string): MentionGroup[] => {
    const groups = allGroups.map(({ label, entries }) => {
      const hits = entries.filter((e) => e.loginKey.includes(text) || e.nameKey.includes(text))
      // ID の先頭が一致する人を、グループの中で先に並べる
      const ordered = [
        ...hits.filter((e) => e.loginKey.startsWith(text)),
        ...hits.filter((e) => !e.loginKey.startsWith(text))
      ]
      return { label, users: ordered.map(({ login, name }) => ({ login, name, numberKey: '' })) }
    })
    const users = groups.flatMap((g) => g.users)
    for (const [index, user] of users.slice(0, 9).entries()) {
      const key = String(index + 1)
      if (isNumberInput(text + key)) user.numberKey = key
    }
    return groups.filter((g) => g.users.length > 0)
  }

  const usersOf = (groups: MentionGroup[]) => groups.flatMap((g) => g.users)
  const numberedGroups = isNumberInput(query) ? filterGroups(query.slice(0, -1)) : []
  const numbered = usersOf(numberedGroups).find((u) => u.numberKey === query.slice(-1))
  const groups = numbered ? numberedGroups : filterGroups(query)
  const users = usersOf(groups)
  const exact = numbered ? undefined : users.find((u) => toSearchKey(u.login) === query)
  const priority = [params.pickedLogin, exact?.login, params.keptLogin, (numbered ?? users[0])?.login]
  return { groups, activeLogin: priority.find((l) => users.some((u) => u.login === l)) ?? '' }
}
