import type { OrcaFrameApi } from 'orca/frame'
import {
  PERSPECTIVE_ORDER,
  perspectiveStatusPresentation,
  toAnalysisViewModel
} from './analysis-normalizer'
import {
  baseNameOf,
  buildCompactedFileTree,
  dirNameOf,
  renderFileIconByKindSvg,
  renderFileTypeIconSvg,
  renderFolderIconSvg,
  resolveChangedFileByAiPath,
  type FileTreeNode
} from './file-tree'
import { formatJapanesePrComment } from './japanese-format'
import { renderSafeMarkdownHtml } from './markdown-lite'
import {
  adviceKindInfo,
  type AdviceChoice,
  type AdviceView,
  buildAdviceViews,
  buildCardReviewerRowModel,
  buildCommentExcerpt,
  buildFallbackAvatarDataUri,
  buildMentionCandidates,
  buildPrActivityTimeline,
  type PrTimelineItem,
  ciBadgeInfo,
  computeTabBadges,
  countInboxTogglePrs,
  filterInboxPrs,
  filterMyPrs,
  filterReleaseRequestedPrs,
  findMentionInput,
  findNotificationComments,
  formatCodeLocation,
  hasReleaseRequestedPrs,
  isAuthorSelfExplanatoryThread,
  isAutomatedBotLogin,
  isAutomatedBotReviewer,
  isPanelRequestTimeout,
  isRepliedByViewer,
  type LeftTab,
  type MentionInput,
  type TabBadge,
  matchingPresetsForRepo,
  resolveDefaultReviewerPresetAction,
  resolveEffectiveLeftTab,
  resolveReviewerSetupActions,
  type ReviewerSetupAction,
  reviewContentKey,
  reviewDecisionBadgeInfo,
  reviewerStatusPresentation,
  stripCiAiTriggerComments,
  takeClientRequestId,
  type UnconfirmedPosts,
  verdictBadgeInfo
} from './panel-helpers'
import { groupPrsByStack, type PrStackPlacement, type StackedPrGroup } from './pr-stack'
import './protocol'
import {
  autoBacktickBareCodeIdentifiers,
  buildDefaultFindingReplyDraft,
  extractFindingDigest,
  parseUnifiedPatchDisplayItems,
  parseUnifiedPatchLines,
  resolveFindingSnippet,
  type DiffSnippetWindow
} from './snippet-anchor'
import {
  detectSyntaxLanguage,
  highlightCodeLineHtml,
  type SyntaxLanguage
} from './syntax-highlight'
import type {
  AiFinding,
  AiInlineNote,
  AiJobState,
  AiPrAnalysisResult,
  CommentAdvice,
  DashboardSnapshot,
  NotificationItem,
  PendingReviewCommentItem,
  PostedReply,
  PrChangedFile,
  PrCommentAdviceState,
  PrDetailData,
  PrReviewThread,
  PrSummaryCard,
  RepoCollaboratorEntry,
  RepoReviewerPreset
} from './types'

const orca = (window as unknown as { orca: OrcaFrameApi }).orca

const PREFS_STORAGE_KEY = 'prReviews.uiPrefs.v3'
const STACK_STORAGE_KEY = 'prReviews.pendingStacks.v1'

type LowerSubTab = 'summary' | 'conversation'
// xs（1 ペイン）で表示するペイン。760px 以上ではコード・サマリー・コメント履歴を同時に出すため使わない
type MediumPaneMode = 'summary' | 'diff' | 'comments'
type LayoutMode = 'xs' | 'm' | 'l' | 'xl' | 'xxl'
type FontScale = 'standard' | 'large' | 'xlarge'

type UiPrefs = {
  wantLeftWidth: number
  // 上段（コード差分）の高さ。作業領域に対する割合（%）
  upperCodeHeightPct: number
  // 下段左（サマリー・AI判定）の幅。下段に対する割合（%）
  lowerLeftWidthPct: number
  activeTab: LeftTab
  includeApprovedByMe: boolean
  includeDrafts: boolean
  fontScale?: FontScale
  showAiNotes: boolean
  wrapDiff: boolean
}

type PersistedReviewStacks = {
  stacksByPr: Record<string, PendingReviewCommentItem[]>
  reviewDraftsByPr: Record<string, string>
}

type PickerItemEntry =
  | { kind: 'preset'; key: string; preset: RepoReviewerPreset }
  | { kind: 'user'; key: string; user: RepoCollaboratorEntry; existingState?: string | null }

const avatarMemoryCache: Record<string, string> = {}
const requestedAvatars = new Set<string>()
const scrollMemory = new Map<string, number>()
let isImeComposing = false
let pendingBackgroundRender = false
let isMouseDown = false

const pickerState = {
  open: false,
  mode: 'pr' as 'pr' | 'preset',
  prKey: '',
  presetId: '',
  presetLabel: '',
  repo: '',
  query: '',
  activeKey: '',
  loading: false,
  users: [] as RepoCollaboratorEntry[],
  baselineSet: new Set<string>(),
  stagedSet: new Set<string>(),
  anchorRect: { top: 64, left: 240, bottom: 92, right: 340 },
  triggerSelector: ''
}

type OpenedNotification = {
  item: NotificationItem
  // 対象のコメントとレビューの ID。PR の詳細を取得するまでは空
  commentIds: string[]
  // 対象の位置に合わせてスクロールするか。対象を見つけてから、利用者が対象のペインを操作するまでの間だけ true
  followsTarget: boolean
  // 強調表示を始めた時刻（performance.now()）。対象は、PR の詳細を表示した時点で始まる
  headerFlashAt: number
  targetFlashAt: number | null
}

type AdviceEdit = { choice?: AdviceChoice } & Partial<
  Pick<CommentAdvice, 'plan' | 'replyWhenFixed' | 'replyWhenNotFixed'>
>

// 同じパネルを複数開いているときに、自分が送信した ui.prSelected を見分けるための ID
const VIEW_ID = Math.random().toString(36).slice(2)

const state = {
  prefs: {
    wantLeftWidth: 340,
    upperCodeHeightPct: 54,
    lowerLeftWidthPct: 52,
    activeTab: 'inbox' as LeftTab,
    includeApprovedByMe: false,
    includeDrafts: false,
    showAiNotes: true,
    wrapDiff: true
  } as UiPrefs,
  // 通知・アクティビティ履歴から開いた通知。該当のコメントへの移動と、対象の強調表示に使う
  openedNotification: null as OpenedNotification | null,

  layoutMode: 'xs' as LayoutMode,
  leftRailForced: null as boolean | null,
  treeOpen: false,
  mediumPane: 'summary' as MediumPaneMode,
  // 下段を 2 列に並べられない幅のときに表示する側
  lowerTab: 'summary' as LowerSubTab,
  stackDockExpanded: false,
  kbdPrIndex: -1,

  snapshot: null as DashboardSnapshot | null,
  loading: true,
  busy: false,
  // 実行中の操作（キー → 実行中ラベル）。どのボタンが処理中かをボタン単位で示すために使う
  pendingActions: {} as Record<string, string>,
  // 同期的に終わる操作の結果を、押したボタンの横に短時間だけ出すためのキー
  flashFeedbackKey: null as string | null,
  banner: null as { tone: 'accent' | 'success' | 'warning' | 'danger'; message: string } | null,
  searchQuery: '',

  selectedPrKey: null as string | null,
  detailLoading: false,
  detail: null as PrDetailData | null,
  analysis: null as AiPrAnalysisResult | null,
  job: null as AiJobState | null,
  advice: null as PrCommentAdviceState | null,

  activeDiffFile: '',
  loadingPatchFile: null as string | null,
  collapsedDiffDirs: new Set<string>(),
  collapsedDiffFiles: new Set<string>(),
  forceExpandedDiffFiles: new Set<string>(),
  expandedOverviewKeys: new Set<string>(),
  unresolvedOnly: false,

  pendingReveal: null as {
    file: string
    side: 'LEFT' | 'RIGHT'
    line: number | null
  } | null,
  linkedTarget: null as {
    file: string
    side: 'LEFT' | 'RIGHT'
    line: number | null
  } | null,

  reviewEventsByPr: {} as Record<string, 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'>,
  reviewEventTouchedByPr: {} as Record<string, boolean>,
  reviewDraftsByPr: {} as Record<string, string>,
  generalCommentDraftsByPr: {} as Record<string, string>,
  pendingStacksByPr: {} as Record<string, PendingReviewCommentItem[]>,
  findingReplyDrafts: {} as Record<string, string>,

  openLineDraftKey: null as string | null,
  lineCommentDrafts: {} as Record<string, string>,
  editingStackId: null as string | null,
  editingStackDraft: '',

  threadReplyDrafts: {} as Record<string, string>,
  threadResolveFlags: {} as Record<string, boolean>,
  // 分析の結果のうち、利用者が選び直した対応と書き換えた欄だけを持つ。分析し直したときに、ほかの欄は新しい内容にするため。
  // キーは AdviceTarget の roundId
  adviceEdits: {} as Record<string, AdviceEdit>,
  // 返信を投稿したが、返信が反映された詳細を取得できていない枠の roundId。もう一度返信できないようにする
  repliedRoundIds: new Set<string>(),
  // 送信したが、投稿できたことを確認できていないコメントとレビュー。キーは takeClientRequestId の draftKey
  unconfirmedPosts: {} as UnconfirmedPosts,

  timelineAuthorFilter: null as string | null,
  timelineSortOrder: 'asc' as 'asc' | 'desc',
  openTimelineReplyThreadId: null as string | null,
  // 解決済みスレッドは件数が多く未解決の指摘を埋もれさせるため、既定では隠す
  showResolvedInTimeline: false,
  expandedTimelineIds: new Set<string>(),

  presetEditId: '',
  presetRepo: '',
  presetLabel: 'デフォルトレビュアー',
  presetReviewers: ''
}

function esc(value: unknown): string {
  const s = String(value ?? '')
  return s.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      })[ch] || ch
  )
}

function isImeKeyEvent(ev: KeyboardEvent): boolean {
  return ev.isComposing || ev.keyCode === 229 || isImeComposing
}

function formatRelativeTime(isoOrMs: string | number): string {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs)
  if (!Number.isFinite(ms)) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (diffSec < 60) return 'たった今'
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min}分前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}時間前`
  const days = Math.floor(hr / 24)
  return `${days}日前`
}

function formatDateTime(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  return new Date(ms).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' })
}

function dominantPrLanguage(files: PrChangedFile[]): SyntaxLanguage {
  const counts = new Map<SyntaxLanguage, number>()
  for (const f of files) {
    const lang = detectSyntaxLanguage(f.filename)
    if (lang === 'plain') continue
    counts.set(lang, (counts.get(lang) || 0) + 1)
  }
  let best: SyntaxLanguage = 'ruby'
  let bestCount = 0
  for (const [lang, cnt] of counts.entries()) {
    if (cnt > bestCount) {
      best = lang
      bestCount = cnt
    }
  }
  return best
}

function renderRichAiProseHtml(text: string, hintLang: SyntaxLanguage = 'plain'): string {
  return renderSafeMarkdownHtml(autoBacktickBareCodeIdentifiers(text), hintLang)
}

function avatarSrcFor(login: string): string {
  const lower = (login || '').toLowerCase()
  return avatarMemoryCache[lower] || buildFallbackAvatarDataUri(login)
}

function renderAvatarImg(login: string, sizeClass = ''): string {
  const cls = sizeClass ? `avatar ${sizeClass}` : 'avatar'
  const lower = (login || '').toLowerCase()
  return `<img class="${cls}" data-avatar-login="${esc(lower)}" src="${esc(avatarSrcFor(login))}" alt="${esc(login)}" />`
}

function hydrateMissingAvatarsInDom(): void {
  const imgs = document.querySelectorAll<HTMLImageElement>('img[data-avatar-login]')
  const missing: string[] = []
  for (const img of imgs) {
    const login = img.dataset.avatarLogin
    if (!login || login.includes('/')) continue
    if (avatarMemoryCache[login]) {
      if (img.src !== avatarMemoryCache[login]) {
        img.src = avatarMemoryCache[login]
      }
      continue
    }
    if (!requestedAvatars.has(login)) {
      requestedAvatars.add(login)
      missing.push(login)
    }
  }

  if (missing.length === 0) return

  for (let i = 0; i < missing.length; i += 25) {
    const batch = missing.slice(i, i + 25)
    void orca.plugin
      .request('avatars.get', { logins: batch })
      .then(({ avatars }) => {
        for (const login of batch) {
          const uri = avatars[login]
          if (!uri) {
            // 未取得だった分は次回再試行できるようロック解除
            requestedAvatars.delete(login)
            continue
          }
          avatarMemoryCache[login] = uri
          for (const el of document.querySelectorAll<HTMLImageElement>(
            `img[data-avatar-login="${CSS.escape(login)}"]`
          )) {
            el.src = uri
          }
        }
      })
      .catch(() => {
        for (const login of batch) requestedAvatars.delete(login)
      })
  }
}

// --------------------------------------------------------------------------- Markdown 内の画像と <details> の状態復元

type RemoteImageEntry =
  | { status: 'ok'; src: string }
  | { status: 'failed'; reason: string; failedAt: number }

const MAX_VIEW_IMAGE_CACHE = 40
const MAX_PENDING_IMAGE_REQUESTS = 60
const MAX_CONCURRENT_IMAGE_REQUESTS = 3
const IMAGE_FAILURE_RETRY_MS = 5 * 60 * 1000

// Map の挿入順を LRU の順序として使う
const remoteImageCache = new Map<string, RemoteImageEntry>()
const remoteImageQueue: string[] = []
const remoteImageRequested = new Set<string>()
let remoteImageActiveCount = 0

/**
 * Worker から受け取った data URI を blob URL に変換する。
 * 再描画のたびに数百 KB の data URI を img.src へ入れ直すとデコードが毎回走るため、URL で使い回せる blob にする。
 * 形式はここでもラスタ画像に限定し、Worker 側の検証だけに依存しない。
 */
function dataUriToImageSrc(dataUri: string): string | null {
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUri)
  if (!m) return null
  try {
    const binary = atob(m[2])
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return URL.createObjectURL(new Blob([bytes], { type: m[1] }))
  } catch {
    // blob を作れない環境では data URI をそのまま使う（CSP は data: も許可している）
    return dataUri
  }
}

function releaseRemoteImageEntry(entry: RemoteImageEntry | undefined): void {
  if (entry?.status === 'ok' && entry.src.startsWith('blob:')) {
    URL.revokeObjectURL(entry.src)
  }
}

function storeRemoteImageEntry(url: string, entry: RemoteImageEntry): void {
  releaseRemoteImageEntry(remoteImageCache.get(url))
  remoteImageCache.delete(url)
  remoteImageCache.set(url, entry)
  while (remoteImageCache.size > MAX_VIEW_IMAGE_CACHE) {
    const oldest = remoteImageCache.keys().next().value
    if (oldest === undefined) break
    releaseRemoteImageEntry(remoteImageCache.get(oldest))
    remoteImageCache.delete(oldest)
  }
}

function imageFailureTitle(reason: string): string {
  if (reason === 'too_large') return 'サイズが大きいためパネル内に表示できません。クリックでブラウザで開きます。'
  if (reason === 'unsupported_type') return '対応していない画像形式です。クリックでブラウザで開きます。'
  if (reason === 'skipped') return '画像が多いため読み込みを保留しています。クリックでブラウザで開きます。'
  return '画像を取得できませんでした。クリックでブラウザで開きます。'
}

function applyRemoteImageEntry(img: HTMLImageElement, url: string, entry: RemoteImageEntry): void {
  if (entry.status === 'ok') {
    if (img.getAttribute('src') !== entry.src) img.src = entry.src
    img.classList.remove('is-loading')
    img.classList.add('is-loaded')
    img.title = 'クリックで元の画像をブラウザで開く'
    return
  }
  // 取得できなかった画像は壊れた画像アイコンを出さず、元の URL を開けるリンクに置き換える。
  // URL は textContent と dataset で渡し、HTML 文字列には連結しない。
  const chip = document.createElement('span')
  chip.className = 'md-img-chip'
  chip.setAttribute('role', 'link')
  chip.tabIndex = 0
  chip.dataset.externalUrl = url
  chip.title = `${img.alt ? `${img.alt} — ` : ''}${imageFailureTitle(entry.reason)}`
  chip.textContent = '🖼 画像をブラウザで開く ↗'
  const wrap = img.closest('.md-img-wrap')
  if (wrap) wrap.replaceChildren(chip)
  else img.replaceWith(chip)
}

function pumpRemoteImageQueue(): void {
  while (remoteImageActiveCount < MAX_CONCURRENT_IMAGE_REQUESTS && remoteImageQueue.length > 0) {
    const url = remoteImageQueue.shift()
    if (!url) break
    remoteImageActiveCount += 1
    void orca.plugin
      .request('media.getImageDataUri', { url }, { timeoutMs: 30_000 })
      .then((res): RemoteImageEntry => {
        const src = res.dataUri ? dataUriToImageSrc(res.dataUri) : null
        return src
          ? { status: 'ok', src }
          : { status: 'failed', reason: res.reason || 'fetch_failed', failedAt: Date.now() }
      })
      .catch((): RemoteImageEntry => ({ status: 'failed', reason: 'fetch_failed', failedAt: Date.now() }))
      .then((entry) => {
        storeRemoteImageEntry(url, entry)
        for (const img of document.querySelectorAll<HTMLImageElement>('img.md-img[data-remote-src]')) {
          if (img.dataset.remoteSrc === url) applyRemoteImageEntry(img, url, entry)
        }
        // 取得に失敗した画像はリンクに置き換わり、load イベントが発生しない
        scrollToNotificationTarget()
      })
      .finally(() => {
        remoteImageActiveCount -= 1
        remoteImageRequested.delete(url)
        pumpRemoteImageQueue()
      })
  }
}

/**
 * Markdown 内の画像（プレースホルダー）を実画像に差し替える。
 * フレームの CSP で外部 URL を直接読めないため、Worker が取得した画像を RPC で受け取る。
 * render() のたびに innerHTML ごと作り直されるので、取得済みの画像は同期的に差し替えてちらつきを防ぐ。
 */
function hydrateRemoteImagesInDom(): void {
  const imgs = document.querySelectorAll<HTMLImageElement>('img.md-img[data-remote-src]')
  if (imgs.length === 0) return
  for (const img of imgs) {
    const url = img.dataset.remoteSrc || ''
    if (!url) continue

    const hit = remoteImageCache.get(url)
    if (hit) {
      if (hit.status === 'failed' && Date.now() - hit.failedAt > IMAGE_FAILURE_RETRY_MS) {
        remoteImageCache.delete(url)
      } else {
        // 参照された画像を LRU の末尾へ移す
        remoteImageCache.delete(url)
        remoteImageCache.set(url, hit)
        applyRemoteImageEntry(img, url, hit)
        continue
      }
    }

    if (remoteImageRequested.has(url)) {
      img.classList.add('is-loading')
      continue
    }
    // 画像を大量に貼ったコメントで Worker に取得要求を積み上げないよう、待ち行列の長さを制限する。
    // 溢れた分はキャッシュせずリンク表示にし、行列が空いた後の再描画で取得し直す。
    if (remoteImageRequested.size >= MAX_PENDING_IMAGE_REQUESTS) {
      applyRemoteImageEntry(img, url, { status: 'failed', reason: 'skipped', failedAt: Date.now() })
      continue
    }
    img.classList.add('is-loading')
    remoteImageRequested.add(url)
    remoteImageQueue.push(url)
  }
  pumpRemoteImageQueue()
}

// render() は innerHTML ごと作り直すため、利用者が開閉した <details> の状態が再描画のたびに初期値へ戻ってしまう。
// 開閉の操作を覚えておき、再描画後に同じ <details> へ戻す。キー → 開いているかどうか。
const markdownDetailsOverrides = new Map<string, boolean>()
const MAX_DETAILS_OVERRIDES = 300

/** <details> を再描画の前後で同定するキーを作る。同じ要約文が複数あるときは出現順で区別する。 */
function collectMarkdownDetailsKeys(): { el: HTMLDetailsElement; key: string }[] {
  const prScope = state.selectedPrKey || '__none__'
  const seen = new Map<string, number>()
  const out: { el: HTMLDetailsElement; key: string }[] = []
  for (const el of document.querySelectorAll<HTMLDetailsElement>('details.md-details')) {
    const container = el.closest('[id]')?.id || ''
    const summaryText = (el.querySelector(':scope > summary')?.textContent || '').trim().slice(0, 80)
    const base = `${prScope}|${container}|${summaryText}`
    const ordinal = seen.get(base) ?? 0
    seen.set(base, ordinal + 1)
    out.push({ el, key: `${base}|${ordinal}` })
  }
  return out
}

function rememberMarkdownDetailsToggle(target: HTMLDetailsElement): void {
  const hit = collectMarkdownDetailsKeys().find((entry) => entry.el === target)
  if (!hit) return
  if (markdownDetailsOverrides.size >= MAX_DETAILS_OVERRIDES && !markdownDetailsOverrides.has(hit.key)) {
    markdownDetailsOverrides.clear()
  }
  markdownDetailsOverrides.set(hit.key, target.open)
}

function restoreMarkdownDetailsOpenState(): void {
  if (markdownDetailsOverrides.size === 0) return
  for (const { el, key } of collectMarkdownDetailsKeys()) {
    const override = markdownDetailsOverrides.get(key)
    if (override !== undefined && el.open !== override) el.open = override
  }
}

function isUserTypingInField(): boolean {
  // メニューを開いている間に再描画すると、メニュー内のフォーカスが外れて閉じてしまう
  if (isImeComposing || pickerState.open || getOpenSetupMenu()) return true
  const active = document.activeElement as HTMLElement | null
  if (!active) return false
  if (active.tagName === 'TEXTAREA') return true
  if (active.tagName === 'INPUT') {
    const input = active as HTMLInputElement
    return input.type === 'text' || input.type === 'search' || input.type === 'password'
  }
  return false
}

/**
 * 保留した再描画を反映する。
 * マウスのボタンを押している間に再描画すると、押した要素が差し替わって click が発生しないので、離すまで保留を続ける。
 */
function flushPendingBackgroundRender(): void {
  if (pendingBackgroundRender && !isMouseDown && !isUserTypingInField()) render()
}

function requestRenderFromBackground(): void {
  if (isUserTypingInField()) {
    pendingBackgroundRender = true
    return
  }
  render()
}

// --------------------------------------------------------------------------- Persistence

const saveDraftTimersByPr = new Map<string, number>()

function syncPrStackToWorker(prKey: string, immediate = true): void {
  // このパネルでスタックか総評を変更すると、必ずここを通る
  forgetUnconfirmedReviewIfEmpty(prKey)
  const existingTimer = saveDraftTimersByPr.get(prKey)
  if (existingTimer) {
    window.clearTimeout(existingTimer)
    saveDraftTimersByPr.delete(prKey)
  }

  const pushNow = () => {
    saveDraftTimersByPr.delete(prKey)
    const items = getStackForPr(prKey)
    const reviewDraft = state.reviewDraftsByPr[prKey] || ''
    void orca.plugin
      .request('stack.setForPr', { prKey, items, reviewDraft })
      .catch(() => {})
  }

  if (immediate) {
    pushNow()
  } else {
    const t = window.setTimeout(pushNow, 250)
    saveDraftTimersByPr.set(prKey, t)
  }
}

async function loadStacks(): Promise<void> {
  try {
    const fromWorker = await orca.plugin.request('stack.getAll')
    state.pendingStacksByPr = { ...(fromWorker.stacksByPr ?? {}) }
    state.reviewDraftsByPr = { ...(fromWorker.reviewDraftsByPr ?? {}) }
    return
  } catch {
    // フォールバックでフレーム側 storage を読む
  }
  try {
    const raw = (await orca.storage.get(STACK_STORAGE_KEY)) as Partial<PersistedReviewStacks> | null
    if (raw && typeof raw === 'object') {
      if (raw.stacksByPr && typeof raw.stacksByPr === 'object') {
        state.pendingStacksByPr = raw.stacksByPr
      }
      if (raw.reviewDraftsByPr && typeof raw.reviewDraftsByPr === 'object') {
        state.reviewDraftsByPr = raw.reviewDraftsByPr
      }
    }
  } catch {
    // 初期状態のまま継続
  }
}

function openSafeExternalUrl(url: string | undefined | null): void {
  if (!url || !orca.shell) return
  if (!/^https?:\/\//i.test(url.trim())) return
  void orca.shell.openExternal(url.trim())
}

async function savePrefs(): Promise<void> {
  try {
    await orca.storage.set(PREFS_STORAGE_KEY, state.prefs)
  } catch {
    // メモリ状態で継続
  }
}

async function loadPrefs(): Promise<void> {
  try {
    const raw = (await orca.storage.get(PREFS_STORAGE_KEY)) as Partial<UiPrefs> | null
    if (raw && typeof raw === 'object') {
      if (typeof raw.wantLeftWidth === 'number' && Number.isFinite(raw.wantLeftWidth)) {
        state.prefs.wantLeftWidth = Math.min(480, Math.max(328, raw.wantLeftWidth))
      }
      if (typeof raw.upperCodeHeightPct === 'number' && Number.isFinite(raw.upperCodeHeightPct)) {
        state.prefs.upperCodeHeightPct = clampNumber(
          raw.upperCodeHeightPct,
          UPPER_HEIGHT_PCT_MIN,
          UPPER_HEIGHT_PCT_MAX
        )
      }
      if (typeof raw.lowerLeftWidthPct === 'number' && Number.isFinite(raw.lowerLeftWidthPct)) {
        state.prefs.lowerLeftWidthPct = clampNumber(
          raw.lowerLeftWidthPct,
          LOWER_LEFT_PCT_MIN,
          LOWER_LEFT_PCT_MAX
        )
      }
      if (
        raw.activeTab === 'inbox' ||
        raw.activeTab === 'mine' ||
        raw.activeTab === 'release' ||
        raw.activeTab === 'presets'
      ) {
        state.prefs.activeTab = raw.activeTab
      }
      if (typeof raw.includeApprovedByMe === 'boolean') {
        state.prefs.includeApprovedByMe = raw.includeApprovedByMe
      }
      if (typeof raw.includeDrafts === 'boolean') {
        state.prefs.includeDrafts = raw.includeDrafts
      }
      if (raw.fontScale === 'standard' || raw.fontScale === 'large' || raw.fontScale === 'xlarge') {
        state.prefs.fontScale = raw.fontScale
      }
      if (typeof raw.showAiNotes === 'boolean') {
        state.prefs.showAiNotes = raw.showAiNotes
      }
      if (typeof raw.wrapDiff === 'boolean') {
        state.prefs.wrapDiff = raw.wrapDiff
      }
    }
  } catch {
    // デフォルトを使用
  }
}

function currentEffectiveFontScale(): FontScale {
  if (state.prefs.fontScale) return state.prefs.fontScale
  const fromSetting = state.snapshot?.settings.uiFontScale
  if (fromSetting === 'large' || fromSetting === 'xlarge') return fromSetting
  return 'standard'
}

function applyFontScaleToDocument(): void {
  document.documentElement.dataset.fontScale = currentEffectiveFontScale()
}

function fontScaleButtonLabel(scale: FontScale): string {
  if (scale === 'large') return '文字: 大'
  if (scale === 'xlarge') return '文字: 特大'
  return '文字: 標準'
}

// --------------------------------------------------------------------------- Layout Solver (左: PR 一覧 / 右: 上段コード + 下段サマリー・コメント履歴)

const LEFT_MIN_WIDTH = 328
const LEFT_MAX_WIDTH = 480
const LEFT_RAIL_WIDTH = 44
const TREE_PINNED_WIDTH = 248
// ツリー 248px を固定表示しても差分側に 650px 前後が残る幅
const TREE_PIN_MIN_MAIN_WIDTH = 900
// 下段を左右 2 列に並べても、それぞれ 280px 以上を確保できる幅。これ未満ではタブ切り替えにする
const LOWER_SPLIT_MIN_MAIN_WIDTH = 660
// 一覧を開いたままだと作業領域がこの幅を割る場合は、自動で一覧をレール表示に畳む
const MAIN_AUTO_RAIL_FLOOR = 480
const UPPER_HEIGHT_PCT_MIN = 25
const UPPER_HEIGHT_PCT_MAX = 78
const LOWER_LEFT_PCT_MIN = 34
const LOWER_LEFT_PCT_MAX = 68

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function applyLayoutSolver(frameWidth?: number): void {
  const root = document.getElementById('app')
  if (!root) return
  const measuredW =
    (typeof frameWidth === 'number' && frameWidth > 0 ? frameWidth : 0) ||
    root.clientWidth ||
    window.innerWidth ||
    document.documentElement.clientWidth ||
    0

  const hasPr = Boolean(state.selectedPrKey)

  const applySharedDataset = () => {
    root.dataset.treeOpen = state.treeOpen ? '1' : '0'
    root.dataset.mpane = state.mediumPane
    root.dataset.lowerTab = state.lowerTab
    root.dataset.xspane = hasPr ? 'detail' : 'list'
    root.dataset.notes = state.prefs.showAiNotes ? 'on' : 'off'
    root.dataset.wrap = state.prefs.wrapDiff ? 'on' : 'off'
    root.style.setProperty(
      '--h-upper',
      `${clampNumber(state.prefs.upperCodeHeightPct, UPPER_HEIGHT_PCT_MIN, UPPER_HEIGHT_PCT_MAX)}%`
    )
    root.style.setProperty(
      '--w-lower-left',
      `${clampNumber(state.prefs.lowerLeftWidthPct, LOWER_LEFT_PCT_MIN, LOWER_LEFT_PCT_MAX)}%`
    )
  }

  // 非表示タブでの初期化時 (measuredW <= 0) も dataset 未設定のまま放置せず安全に xs として初期化する
  if (measuredW <= 0) {
    state.layoutMode = 'xs'
    root.dataset.layout = 'xs'
    root.dataset.fullList = hasPr ? '0' : '1'
    root.dataset.leftRail = '0'
    root.dataset.treeMode = 'popover'
    root.dataset.lowerMode = 'single'
    applySharedDataset()
    return
  }

  const W = measuredW
  const mode: LayoutMode =
    W < 760 ? 'xs' : W < 1100 ? 'm' : W < 1380 ? 'l' : W < 1720 ? 'xl' : 'xxl'
  state.layoutMode = mode

  // PR 未選択かつ 1040px 未満（右サイドバーを広げた状態など）では右に黒い空白を作らず一覧を全幅表示する
  const fullListWithoutPr = !hasPr && W < 1040

  const wantLeftW = clampNumber(state.prefs.wantLeftWidth, LEFT_MIN_WIDTH, LEFT_MAX_WIDTH)
  const canUseRail = !fullListWithoutPr && mode !== 'xs'
  // 利用者が明示的に開閉していないときだけ、作業領域が狭すぎる幅で一覧を自動的に畳む
  const autoRail =
    state.leftRailForced === null && hasPr && W - wantLeftW - 5 < MAIN_AUTO_RAIL_FLOOR
  const useRail = canUseRail && (state.leftRailForced === true || autoRail)

  const leftW = useRail ? LEFT_RAIL_WIDTH : wantLeftW
  // 作業領域（上段コード + 下段）の幅。3 列目がなくなったため、ツリーの固定と下段の 2 列化はこの幅だけで決まる
  const mainW = mode === 'xs' ? W : Math.max(0, W - leftW - (useRail ? 0 : 5))
  const treePinned = mode !== 'xs' && hasPr && mainW >= TREE_PIN_MIN_MAIN_WIDTH
  const lowerSplit = mode !== 'xs' && mainW >= LOWER_SPLIT_MIN_MAIN_WIDTH

  root.dataset.layout = mode
  root.dataset.fullList = fullListWithoutPr ? '1' : '0'
  root.dataset.leftRail = useRail ? '1' : '0'
  root.dataset.treeMode = treePinned ? 'pinned' : 'popover'
  // xs はヘッダーの 3 タブで 1 ペインだけを出すため、下段のタブ切り替え（tabs）とは別のモードにする。
  // tabs のままにすると、下段タブ用の表示制御が xs の「コメント」ペインまで隠してしまう。
  root.dataset.lowerMode = mode === 'xs' ? 'single' : lowerSplit ? 'split' : 'tabs'
  applySharedDataset()

  root.style.setProperty('--w-left', `${leftW}px`)
  root.style.setProperty('--w-tree', `${treePinned ? TREE_PINNED_WIDTH : 0}px`)

  // 入力欄の位置が変わり、「@」のある行が隠れることもあるので、宛先の候補を閉じる
  closeMentionMenu()
}

// --------------------------------------------------------------------------- State & Actions

function applySnapshot(snap: DashboardSnapshot): void {
  state.snapshot = snap
  state.loading = false
  applyFontScaleToDocument()
  if (!state.presetRepo && snap.monitoredRepos.length > 0) {
    state.presetRepo = snap.monitoredRepos[0]
  }
}

function getStackForPr(prKey: string): PendingReviewCommentItem[] {
  return state.pendingStacksByPr[prKey] ?? []
}

function getReviewEventForPr(
  pr: PrSummaryCard,
  _analysis: AiPrAnalysisResult | null
): 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT' {
  if (pr.roles.isAuthor) return 'COMMENT'
  const existing = state.reviewEventsByPr[pr.key]
  if (existing && state.reviewEventTouchedByPr[pr.key]) return existing
  // ⌘Enter による意図しないワンキー承認を防ぐため、ユーザーが明示選択するまでは COMMENT を初期値にする
  return 'COMMENT'
}

export function computeFindingStableKey(finding: AiFinding): string {
  const raw = `${finding.severity}|${finding.file || ''}|${finding.title}|${(finding.codeQuote || '').slice(0, 80)}`
  let h = 2166136261
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `fnd-${(h >>> 0).toString(36)}`
}

function findAnalysisFindingByKey(
  analysis: AiPrAnalysisResult | null,
  findingKey: string
): AiFinding | null {
  if (!analysis || !findingKey) return null
  for (const f of analysis.overallVerdict.findings) {
    if (computeFindingStableKey(f) === findingKey) return f
  }
  return null
}

function findingDraftStateKey(prKey: string, findingKey: string): string {
  return `${prKey}::${findingKey}`
}

function getFindingDraftText(prKey: string, findingKey: string, finding: AiFinding): string {
  const k = findingDraftStateKey(prKey, findingKey)
  if (Object.hasOwn(state.findingReplyDrafts, k)) {
    return state.findingReplyDrafts[k]
  }
  return buildDefaultFindingReplyDraft(finding)
}

function lineDraftStateKey(
  prKey: string,
  path: string,
  side: 'LEFT' | 'RIGHT',
  line: number
): string {
  return `${prKey}|${path}::${side}::${line}`
}

// 強調表示の長さ。view.css の notification-flash と同じ値にする
const NOTIFICATION_FLASH_MS = 2_600

function isAiVerdictNotification(item: NotificationItem): boolean {
  return item.kind === 'ai_verdict'
}

/** コメントまたはレビューを対象とする通知かを返す。 */
function isCommentNotification(item: NotificationItem): boolean {
  return (
    item.kind === 'commented' || item.kind === 'approved' || item.kind === 'changes_requested'
  )
}

/** 履歴の通知を開き、該当の PR とコメントへ移動する。 */
function openNotification(notificationId: string): void {
  const item = state.snapshot?.notifications.find((n) => n.id === notificationId)
  if (item) void openPrDetail(item.prKey, { notification: item })
}

/**
 * 開いた通知の対象を、PR の詳細から探す。見つかったら、次の描画から対象の位置までスクロールする。
 *
 * 詳細を取得した直後にだけ呼び出す。
 * 取得する前から表示していた詳細は通知より古いことがあり、同じ人の前回の承認などを対象と取り違えるため。
 */
function locateOpenedNotification(opened: OpenedNotification, detail: PrDetailData): void {
  if (isCommentNotification(opened.item)) {
    const commentIds = findNotificationComments(opened.item, detail)
    opened.commentIds = commentIds ?? []
    // 新着の件数だけが分かり、どのコメントかを特定できない通知では、コメント履歴を表示するだけにする
    if (commentIds === null) return
    if (commentIds.length === 0) {
      state.banner = {
        tone: 'warning',
        message:
          opened.item.kind === 'commented'
            ? '通知のコメントは見つかりませんでした。削除された可能性があります。'
            : '通知のレビューは見つかりませんでした。取り消された可能性があります。'
      }
      return
    }
    // 返信と、返信済みのコメントは既定で折りたたんでいるため、対象を含むものを開く
    for (const id of commentIds) state.expandedTimelineIds.add(id)
    for (const thread of detail.reviewThreads) {
      const hiddenComments = isRepliedByViewer(thread, state.snapshot?.viewerLogin ?? '')
        ? thread.comments
        : thread.comments.slice(1)
      if (hiddenComments.some((c) => commentIds.includes(c.id))) {
        state.expandedTimelineIds.add(thread.id)
      }
    }
  } else if (!isAiVerdictNotification(opened.item) || !state.analysis) {
    return
  }
  opened.targetFlashAt = performance.now()
  opened.followsTarget = true
}

/** 通知の対象になったコメントに付けるピル。強調表示が終わったあとも、どれが対象かを見分けられるようにする。 */
function renderNotificationTargetPillHtml(commentId: string | undefined): string {
  const opened = state.openedNotification
  if (!commentId || !opened?.commentIds.includes(commentId)) return ''
  return `<span class="pill accent">${opened.item.kind === 'commented' ? '通知のコメント' : '通知のレビュー'}</span>`
}

/** 通知の対象になったコメントの要素に付ける属性。スクロールと強調表示の対象を探すために使う。 */
function notificationTargetAttr(commentId: string | undefined): string {
  return commentId && state.openedNotification?.commentIds.includes(commentId)
    ? 'data-notified="1"'
    : ''
}

function findNotificationTargetEls(opened: OpenedNotification): HTMLElement[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      isAiVerdictNotification(opened.item) ? '.rbox.verdict' : '[data-notified]'
    )
  )
}

/**
 * 通知の対象の位置までスクロールする。描画のたびと、画像を読み込むたびに呼び出す。
 * 手前のコメントの画像はあとから表示されるので、1 回だけの移動では、対象が画面の外に押し出されるため。
 */
function scrollToNotificationTarget(): void {
  const opened = state.openedNotification
  if (!opened?.followsTarget) return
  const targetEl = findNotificationTargetEls(opened)[0]
  const scroller = targetEl?.closest<HTMLElement>('.right-scroll')
  // 狭い幅でほかのペインに切り替えている間は、高さが 0 になる
  if (!scroller?.clientHeight) return
  // 直後の再描画でスクロールが途中で止まらないよう、アニメーションなしで移動する
  scroller.scrollTop +=
    targetEl.getBoundingClientRect().top -
    scroller.getBoundingClientRect().top -
    Math.round(scroller.clientHeight * 0.1)
}

/** 利用者が対象のペインの操作を始めたら、対象に合わせたスクロールをやめる。 */
function stopFollowingNotificationTarget(ev: Event): void {
  const opened = state.openedNotification
  if (!opened?.followsTarget) return
  const pane = (ev.target as Element | null)?.closest?.('.right-scroll')
  if (pane?.contains(findNotificationTargetEls(opened)[0] ?? null)) opened.followsTarget = false
}

/**
 * 通知の対象までスクロールし、PR のヘッダーと対象を強調表示する。描画のたびに呼び出す。
 *
 * PR の詳細を取得した直後は、同期の結果などで画面全体が続けて再描画される。
 * 再描画で要素が差し替わるとアニメーションが最初から始まるので、経過した時間の分だけ進めた状態から再開する。
 */
function applyNotificationEffects(): void {
  const opened = state.openedNotification
  if (!opened || opened.item.prKey !== state.selectedPrKey) return

  const flash = (el: HTMLElement, startedAt: number): void => {
    const elapsedMs = performance.now() - startedAt
    if (elapsedMs >= NOTIFICATION_FLASH_MS) return
    el.style.setProperty('--flash-elapsed', `-${Math.round(elapsedMs)}ms`)
    el.classList.add('is-notified')
  }

  const headerEl = document.querySelector<HTMLElement>('.pr-top-header')
  if (headerEl) flash(headerEl, opened.headerFlashAt)
  if (opened.targetFlashAt === null) return

  for (const el of findNotificationTargetEls(opened)) flash(el, opened.targetFlashAt)
  scrollToNotificationTarget()
}

async function openPrDetail(
  prKey: string,
  options?: {
    broadcast?: boolean
    reveal?: { file: string; side?: 'LEFT' | 'RIGHT'; line?: number }
    notification?: NotificationItem
  }
): Promise<void> {
  const changedPr = state.selectedPrKey !== prKey
  state.selectedPrKey = prKey
  state.detailLoading = true

  if (changedPr) {
    state.detail = null
    state.analysis = null
    state.job = null
    state.advice = null
    state.activeDiffFile = ''
    state.collapsedDiffDirs.clear()
    state.collapsedDiffFiles.clear()
    state.forceExpandedDiffFiles.clear()
    state.expandedOverviewKeys.clear()
    state.openLineDraftKey = null
    state.linkedTarget = null
    state.lowerTab = 'summary'
    state.timelineAuthorFilter = null
    state.openTimelineReplyThreadId = null
    state.showResolvedInTimeline = false
    state.expandedTimelineIds.clear()
    state.mediumPane = options?.reveal ? 'diff' : 'summary'
  }
  const notification = options?.notification
  // 前に開いた通知の「見つかりませんでした」を、別の PR や通知の画面に残さない
  if (notification || state.openedNotification) state.banner = null
  const opened: OpenedNotification | null = notification
    ? {
        item: notification,
        // 同じ通知を開き直したときに、表示していた対象が取得中だけ消えないよう引き継ぐ
        commentIds:
          state.openedNotification?.item.id === notification.id
            ? state.openedNotification.commentIds
            : [],
        followsTarget: false,
        headerFlashAt: performance.now(),
        targetFlashAt: null
      }
    : null
  state.openedNotification = opened
  if (notification && isCommentNotification(notification)) {
    state.lowerTab = 'conversation'
    state.mediumPane = 'comments'
    state.timelineAuthorFilter = null
  } else if (notification && isAiVerdictNotification(notification)) {
    state.lowerTab = 'summary'
    state.mediumPane = 'summary'
  }
  if (options?.reveal) {
    state.pendingReveal = {
      file: options.reveal.file,
      side: options.reveal.side ?? 'RIGHT',
      line: options.reveal.line ?? null
    }
  }
  render()

  if (options?.broadcast !== false) {
    void orca.plugin
      .request('pr.selectInViews', {
        prKey,
        sourceViewId: VIEW_ID,
        ...(options?.reveal ? { reveal: options.reveal } : {}),
        ...(notification ? { notificationId: notification.id } : {})
      })
      .catch(() => {})
  }

  try {
    const res = await orca.plugin.request(
      'pr.getDetail',
      { prKey, markViewed: true },
      { timeoutMs: 90_000 }
    )
    applySnapshot(res.snapshot)
    if (state.selectedPrKey !== prKey) return

    state.detail = res.detail
    state.analysis = res.analysis
    state.job = res.job
    state.advice = res.advice
    // 取得中に別の通知を開いたときは、その通知のために取得した詳細で探す
    if (opened && opened === state.openedNotification) locateOpenedNotification(opened, res.detail)

    if (res.detail.files.length > 0 && !state.activeDiffFile) {
      state.activeDiffFile = res.detail.files[0].filename
    }

    // 超大規模ファイルや大量ファイル PR では初期描画負荷を抑えるため自動折りたたみする（未解決スレッドがあるファイルは隠さない）
    // AI レビューのトリガーコメントしかないスレッドは差分ペインに出さないため、開いておく理由に数えない
    const filesWithUnresolved = new Set(
      res.detail.reviewThreads
        .filter(
          (t) => !t.isResolved && t.path && stripCiAiTriggerComments(t).comments.length > 0
        )
        .map((t) => t.path)
    )
    for (const f of res.detail.files) {
      const autoCollapse =
        !filesWithUnresolved.has(f.filename) &&
        (f.changes > 450 ||
          (res.detail.files.length > 35 && res.detail.files.indexOf(f) >= 10))
      if (autoCollapse && !state.forceExpandedDiffFiles.has(f.filename)) {
        state.collapsedDiffFiles.add(f.filename)
      }
    }

    if (!state.reviewEventTouchedByPr[prKey]) {
      state.reviewEventsByPr[prKey] = getReviewEventForPr(res.detail.summary, res.analysis)
    }
  } catch (err) {
    if (state.selectedPrKey === prKey) {
      state.banner = {
        tone: 'danger',
        message: `PR 詳細の取得に失敗: ${err instanceof Error ? err.message : String(err)}`
      }
    }
  } finally {
    if (state.selectedPrKey === prKey) {
      state.detailLoading = false
      render()
      flushPendingDiffReveal()
    }
  }
}

async function loadDeferredFilePatch(prKey: string, file: PrChangedFile): Promise<void> {
  if (!file.patchDeferred || state.loadingPatchFile === file.filename) return
  const actionKey = `load-patch:${file.filename}`
  if (!beginSharedAction(actionKey, '読み込み中...')) return
  state.loadingPatchFile = file.filename
  render()
  try {
    const res = await orca.plugin.request(
      'pr.getFilePatch',
      { prKey, filename: file.filename },
      { timeoutMs: 45_000 }
    )
    if (state.selectedPrKey !== prKey || !state.detail) return
    state.detail = {
      ...state.detail,
      files: state.detail.files.map((f) =>
        f.filename === file.filename
          ? {
              ...f,
              patchChunks: res.patchChunks,
              patchDeferred: false,
              ...(res.patchMissingReason ? { patchMissingReason: res.patchMissingReason } : {})
            }
          : f
      )
    }
  } catch (err) {
    if (state.selectedPrKey === prKey) {
      state.banner = {
        tone: 'danger',
        message: `ファイル差分取得失敗: ${err instanceof Error ? err.message : String(err)}`
      }
    }
  } finally {
    endSharedAction(actionKey)
    if (state.loadingPatchFile === file.filename) {
      state.loadingPatchFile = null
    }
    render()
    flushPendingDiffReveal()
  }
}

function revealInCenterDiff(params: {
  file: string
  side?: 'LEFT' | 'RIGHT'
  line?: number | null
}): void {
  if (!state.detail) return
  const matched = resolveChangedFileByAiPath(state.detail.files, params.file)
  if (!matched) return

  state.activeDiffFile = matched.filename
  state.collapsedDiffFiles.delete(matched.filename)
  state.forceExpandedDiffFiles.add(matched.filename)
  for (const dir of Array.from(state.collapsedDiffDirs)) {
    if (matched.filename.startsWith(`${dir}/`)) {
      state.collapsedDiffDirs.delete(dir)
    }
  }

  // 760px 以上は上段のコードが常に見えているためペインを切り替えない。1 ペインの xs だけ差分へ切り替える。
  if (state.layoutMode === 'xs') {
    state.mediumPane = 'diff'
  }
  state.treeOpen = false

  const side = params.side ?? 'RIGHT'
  const line = params.line ?? null
  state.pendingReveal = { file: matched.filename, side, line }
  state.linkedTarget = { file: matched.filename, side, line }

  if (matched.patchDeferred) {
    void loadDeferredFilePatch(state.detail.summary.key, matched)
    return
  }

  render()
  flushPendingDiffReveal()
}

function flushPendingDiffReveal(): void {
  const req = state.pendingReveal
  if (!req || !state.detail) return
  const fileIdx = state.detail.files.findIndex((f) => f.filename === req.file)
  if (fileIdx < 0) {
    state.pendingReveal = null
    return
  }

  const rowEl =
    req.line && req.line > 0
      ? document.getElementById(`drow-${fileIdx}-${req.side}-${req.line}`)
      : null
  const fileEl = document.getElementById(`dfile-${fileIdx}`)
  const target = rowEl ?? fileEl
  const scroller = document.getElementById('center-diff-scroll')
  if (!target || !scroller) return

  state.pendingReveal = null
  const delta = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top
  const nextTop = Math.max(0, scroller.scrollTop + delta - Math.round(scroller.clientHeight * 0.25))
  scroller.scrollTo({
    top: nextTop,
    behavior: Math.abs(delta) < scroller.clientHeight * 2 ? 'smooth' : 'auto'
  })

  target.classList.remove('is-flash')
  void target.offsetWidth
  target.classList.add('is-flash')
}

// --------------------------------------------------------------------------- Stack Operations

function upsertFindingToStack(findingKey: string, finding: AiFinding): void {
  const det = state.detail
  if (!det) return
  const prKey = det.summary.key
  const rawDraft = getFindingDraftText(prKey, findingKey, finding).trim()
  if (!rawDraft) {
    state.banner = { tone: 'warning', message: 'スタックに追加するコメントを入力してください' }
    render()
    return
  }

  const formatted = formatJapanesePrComment(rawDraft)
  state.findingReplyDrafts[findingDraftStateKey(prKey, findingKey)] = formatted

  const { matchedFile, snippet } = resolveFindingSnippet(det.files, finding)
  // トークン推定行 (estimated) への誤アンカーを防ぐため、厳密引用一致 (exact) の場合のみインライン行スレッドにする
  const isExactAnchor = snippet?.source === 'exact'
  const focusRow = isExactAnchor
    ? snippet?.rows.find((r) => r.isFocus) ?? snippet?.rows[0] ?? null
    : null
  const side: 'LEFT' | 'RIGHT' = focusRow?.kind === 'del' ? 'LEFT' : 'RIGHT'
  const line =
    isExactAnchor && focusRow
      ? side === 'LEFT'
        ? focusRow.oldLine
        : focusRow.newLine
      : null

  const list = [...getStackForPr(prKey)]
  const existingIdx = list.findIndex(
    (item) => item.sourceKind === 'finding' && item.findingKey === findingKey
  )

  const entry: PendingReviewCommentItem = {
    id: existingIdx >= 0 ? list[existingIdx].id : `stk:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
    prKey,
    headOid: det.summary.headRefOid,
    sourceKind: 'finding',
    findingKey,
    path: matchedFile?.filename ?? finding.file ?? null,
    line: line && line > 0 ? line : null,
    side,
    body: formatted,
    codePreview: focusRow?.content.trim() || '',
    createdAt: Date.now()
  }

  if (existingIdx >= 0) {
    list[existingIdx] = entry
  } else {
    list.push(entry)
  }

  state.pendingStacksByPr[prKey] = list
  state.stackDockExpanded = true
  syncPrStackToWorker(prKey, true)
  flashFeedback(
    existingIdx >= 0
      ? `stack-finding-updated:${findingKey}`
      : `stack-finding-added:${findingKey}`
  )
  render()
}

function addDiffLineCommentToStack(
  path: string,
  side: 'LEFT' | 'RIGHT',
  line: number
): void {
  const det = state.detail
  if (!det) return
  const prKey = det.summary.key
  const dKey = lineDraftStateKey(prKey, path, side, line)
  const raw = (state.lineCommentDrafts[dKey] || '').trim()
  if (!raw) return

  const fileObj = det.files.find((f) => f.filename === path)
  const matchedRow =
    fileObj && fileObj.patchChunks.length > 0
      ? parseUnifiedPatchLines(fileObj.patchChunks.join('\n')).find((r) =>
          side === 'LEFT' ? r.oldLine === line : r.newLine === line
        )
      : undefined

  const formatted = formatJapanesePrComment(raw)
  const list = [...getStackForPr(prKey)]
  list.push({
    id: `stk:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
    prKey,
    headOid: det.summary.headRefOid,
    sourceKind: 'diff_line',
    path,
    line,
    side,
    body: formatted,
    ...(matchedRow?.content.trim() ? { codePreview: matchedRow.content.trim() } : {}),
    createdAt: Date.now()
  })

  state.pendingStacksByPr[prKey] = list
  delete state.lineCommentDrafts[dKey]
  state.openLineDraftKey = null
  state.stackDockExpanded = true
  syncPrStackToWorker(prKey, true)
  // 入力欄は追加と同時に閉じるため、結果は下部ドックの見出しに出す
  flashFeedback('stack-added')
  render()
}

function removeStackItem(prKey: string, stackId: string): void {
  const list = getStackForPr(prKey).filter((item) => item.id !== stackId)
  state.pendingStacksByPr[prKey] = list
  if (state.editingStackId === stackId) {
    state.editingStackId = null
    state.editingStackDraft = ''
  }
  syncPrStackToWorker(prKey, true)
  render()
}

function saveEditedStackItem(prKey: string, stackId: string): void {
  const formatted = formatJapanesePrComment(state.editingStackDraft)
  if (!formatted) return
  state.pendingStacksByPr[prKey] = getStackForPr(prKey).map((item) =>
    item.id === stackId ? { ...item, body: formatted } : item
  )
  state.editingStackId = null
  state.editingStackDraft = ''
  syncPrStackToWorker(prKey, true)
  render()
}

// --------------------------------------------------------------------------- Pending Actions & Feedback

function isActionPending(key: string): boolean {
  return Object.hasOwn(state.pendingActions, key)
}

function hasPendingActions(): boolean {
  return Object.keys(state.pendingActions).length > 0
}

/**
 * GitHub へ書き込む操作の開始を記録する。
 * state.busy は書き込みを同時に 1 つしか走らせないための排他で、pendingActions はどのボタンが実行中かを示す表示用。
 * 排他に引っかかったときは false を返す。押したのに何も起きないように見えるのを避けるため、理由をバナーで伝える。
 */
function beginExclusiveAction(key: string, busyLabel: string): boolean {
  if (state.busy || isActionPending(key)) {
    state.banner = {
      tone: 'warning',
      message: '別の操作を実行中です。完了してからもう一度実行してください。'
    }
    render()
    return false
  }
  state.busy = true
  state.pendingActions[key] = busyLabel
  return true
}

function endExclusiveAction(key: string): void {
  state.busy = false
  delete state.pendingActions[key]
}

/** 排他を取らない操作（読み取りや AI の起動）用。同じキーの二重起動だけを防ぐ。 */
function beginSharedAction(key: string, busyLabel: string): boolean {
  if (isActionPending(key)) return false
  state.pendingActions[key] = busyLabel
  return true
}

function endSharedAction(key: string): void {
  delete state.pendingActions[key]
}

function spinnerLabelHtml(label: string): string {
  return `<span class="btn-spinner" aria-hidden="true"></span><span>${esc(label)}</span>`
}

/** 実行中ならスピナー付きの実行中ラベルを、そうでなければ通常のラベルを返す。 */
function actionLabelHtml(key: string, idleLabel: string): string {
  return isActionPending(key) ? spinnerLabelHtml(state.pendingActions[key]) : esc(idleLabel)
}

/** 実行中のボタンを押せなくするための属性。同じ操作の二重送信を UI 側でも止める。 */
function actionBusyAttrs(key: string): string {
  return isActionPending(key) ? ' disabled aria-busy="true"' : ''
}

const FLASH_FEEDBACK_MS = 1400
let flashFeedbackTimer = 0

/**
 * 同期的に終わる操作（整形・スタック追加など）の結果を、押したボタンの横に短時間だけ表示する。
 * 消すときは再描画せず DOM から直接外す。入力中に再描画を走らせるとカーソル位置や IME の変換が乱れるため。
 */
function flashFeedback(key: string): void {
  state.flashFeedbackKey = key
  if (flashFeedbackTimer) window.clearTimeout(flashFeedbackTimer)
  flashFeedbackTimer = window.setTimeout(() => {
    flashFeedbackTimer = 0
    state.flashFeedbackKey = null
    for (const el of document.querySelectorAll('[data-flash-pill]')) {
      el.remove()
    }
  }, FLASH_FEEDBACK_MS)
}

function flashPillHtml(key: string, label: string): string {
  if (state.flashFeedbackKey !== key) return ''
  return `<span class="flash-pill" data-flash-pill="1" role="status">✓ ${esc(label)}</span>`
}

// --------------------------------------------------------------------------- GitHub RPC Handlers

async function handleRefresh(): Promise<void> {
  if (!beginExclusiveAction('refresh', '同期中...')) return
  state.banner = null
  render()
  try {
    const res = await orca.plugin.request('pr.refresh', undefined, { timeoutMs: 90_000 })
    applySnapshot(res.snapshot)
    const targetKey = state.selectedPrKey
    if (targetKey) {
      const det = await orca.plugin.request(
        'pr.getDetail',
        { prKey: targetKey, forceRefresh: true, markViewed: false },
        { timeoutMs: 90_000 }
      )
      if (state.selectedPrKey === targetKey) {
        state.detail = det.detail
        state.analysis = det.analysis
        state.job = det.job
        state.advice = det.advice
      }
    }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `同期エラー: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    endExclusiveAction('refresh')
    render()
  }
}

async function handleRunAiCheck(prKey: string, refreshNotion = false): Promise<void> {
  const actionKey = `run-ai:${prKey}`
  if (!beginSharedAction(actionKey, 'AI解析中...')) return
  render()
  try {
    const res = await orca.plugin.request('pr.runAiCheck', { prKey, refreshNotion })
    if (state.selectedPrKey === prKey) {
      state.job = res.job
    }
    if (state.snapshot) {
      const nextStage: PrSummaryCard['aiStatus'] =
        res.job.stage === 'queued'
          ? 'queued'
          : res.job.stage === 'completed'
            ? 'completed'
            : res.job.stage === 'failed'
              ? 'failed'
              : 'running'
      state.snapshot = {
        ...state.snapshot,
        prs: state.snapshot.prs.map((p) =>
          p.key === prKey ? { ...p, aiStatus: nextStage } : p
        )
      }
    }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `AI チェック起動失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    endSharedAction(actionKey)
    render()
  }
}

async function handleAssignSelf(prKey: string): Promise<void> {
  const actionKey = `assign-self:${prKey}`
  if (!beginExclusiveAction(actionKey, 'アサイン中...')) return
  render()
  try {
    const res = await orca.plugin.request('pr.assignSelf', { prKey }, { timeoutMs: 90_000 })
    applySnapshot(res.snapshot)
    if (state.selectedPrKey === prKey) {
      const det = await orca.plugin.request(
        'pr.getDetail',
        { prKey, forceRefresh: true, markViewed: false },
        { timeoutMs: 90_000 }
      )
      if (state.selectedPrKey === prKey) state.detail = det.detail
    }
    state.banner = { tone: 'success', message: `${prKey} に自分をアサインしました` }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `アサイン失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    endExclusiveAction(actionKey)
    render()
  }
}

function getReviewerSetupActions(snap: DashboardSnapshot, pr: PrSummaryCard): ReviewerSetupAction[] {
  const presets = matchingPresetsForRepo(snap.presets, pr.repo)
  return resolveReviewerSetupActions(
    pr,
    resolveDefaultReviewerPresetAction(pr, presets, pr.repo, snap.viewerLogin)
  )
}

/** PR カードの、PR のオープンとデフォルトレビュアーのセットのボタンを押したときの処理。 */
async function handleReviewerSetup(
  prKey: string,
  kind: ReviewerSetupAction['kind']
): Promise<void> {
  const snap = state.snapshot
  const pr = snap?.prs.find((p) => p.key === prKey)
  const action = snap && pr && getReviewerSetupActions(snap, pr).find((a) => a.kind === kind)
  if (!action) {
    // 一覧を表示したあとに、ほかの画面で PR がオープンされた場合など
    state.banner = {
      tone: 'warning',
      message: 'PR の状態が変わっていたため、一覧を更新しました。もう一度確認してください。'
    }
    render()
    return
  }

  const actionKey = `reviewer-setup:${prKey}`
  if (!beginExclusiveAction(actionKey, action.pendingLabel)) return
  render()
  const { markReady } = action
  try {
    const res = await orca.plugin.request(
      'pr.applyReviewerPreset',
      { prKey, markReady, ...(action.presetId ? { presetId: action.presetId } : {}) },
      { timeoutMs: 90_000 }
    )
    applySnapshot(res.snapshot)
    if (res.detail && state.selectedPrKey === prKey) {
      state.detail = res.detail
    }
    const reviewerMessage =
      res.appliedReviewers.length === 0
        ? '対象メンバーはすべてアサイン済みです'
        : action.isPartial
          ? `@${res.appliedReviewers.join(', @')} をレビュアーに追加しました`
          : `@${res.appliedReviewers.join(', @')} にレビュー依頼をセットしました`
    state.banner = {
      tone: 'success',
      message: [markReady ? `${prKey} をオープンしました` : '', action.presetId ? reviewerMessage : '']
        .filter(Boolean)
        .join('。')
    }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `「${action.label}」に失敗しました: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    endExclusiveAction(actionKey)
    render()
  }
}

const ALREADY_POSTED_MESSAGE = '前回の送信で、すでに投稿されていました'

function postFailureMessage(label: string, err: unknown): string {
  const resendNote = isPanelRequestTimeout(err)
    ? '（同じ内容でもう一度送信しても、二重には投稿されません。内容を変える場合は、投稿されたかを GitHub で確認してください）'
    : ''
  return `${label}: ${err instanceof Error ? err.message : String(err)}${resendNote}`
}

async function handleSubmitBatchReview(): Promise<void> {
  const det = state.detail
  if (!det) return
  const prKey = det.summary.key
  const actionKey = `submit-review:${prKey}`
  const isAuthor = det.summary.roles.isAuthor
  const event = isAuthor ? 'COMMENT' : getReviewEventForPr(det.summary, state.analysis)
  const rawReviewDraft = state.reviewDraftsByPr[prKey] || ''
  const body = rawReviewDraft.trim()
  const stackSnapshot = [...getStackForPr(prKey)]
  const sentStackBodies = new Map(stackSnapshot.map((s) => [s.id, s.body]))

  if (event !== 'APPROVE' && !body && stackSnapshot.length === 0) {
    state.banner = {
      tone: 'warning',
      message: 'コメントをスタックに追加するか、総評コメントを入力してください'
    }
    render()
    return
  }

  const inlineComments: {
    path: string
    line: number
    side: 'LEFT' | 'RIGHT'
    body: string
    headOid?: string
    codePreview?: string
  }[] = []
  const generalStackBodies: string[] = []

  for (const item of stackSnapshot) {
    if (item.path && item.line && item.line > 0) {
      inlineComments.push({
        path: item.path,
        line: item.line,
        side: item.side,
        body: item.body,
        ...(item.headOid ? { headOid: item.headOid } : {}),
        ...(item.codePreview ? { codePreview: item.codePreview } : {})
      })
    } else {
      const prefix = item.path ? `**\`${item.path}\`**\n\n` : ''
      generalStackBodies.push(`${prefix}${item.body}`)
    }
  }

  if (!beginExclusiveAction(actionKey, 'レビュー送信中...')) return

  const clientRequestId = takeClientRequestId(
    state.unconfirmedPosts,
    actionKey,
    reviewContentKey({
      event,
      // worker が整形してから投稿するので、整形の前後を同じ内容として扱う
      body: formatJapanesePrComment(body),
      inlineComments,
      generalStackBodies,
      headOid: det.summary.headRefOid
    })
  )

  render()
  try {
    const res = await orca.plugin.request(
      'pr.submitReview',
      {
        prKey,
        clientRequestId,
        event,
        body,
        expectedHeadOid: det.summary.headRefOid,
        ...(inlineComments.length > 0 ? { inlineComments } : {}),
        ...(generalStackBodies.length > 0 ? { generalStackBodies } : {})
      },
      { timeoutMs: 90_000 }
    )

    if (res.snapshot) applySnapshot(res.snapshot)
    if (res.detail && state.selectedPrKey === prKey) {
      state.detail = res.detail
    }

    if (!res.submitted && res.headMoved) {
      state.banner = {
        tone: 'warning',
        message: res.headMoved.reason
      }
      return
    }

    delete state.unconfirmedPosts[actionKey]
    // 送信リクエスト中に追加・編集されたスタック項目は消さず、送信完了分のみ除去する
    const remaining = getStackForPr(prKey).filter((s) => sentStackBodies.get(s.id) !== s.body)
    state.pendingStacksByPr[prKey] = remaining
    if ((state.reviewDraftsByPr[prKey] || '') === rawReviewDraft) {
      state.reviewDraftsByPr[prKey] = ''
    }
    syncPrStackToWorker(prKey, true)

    if (state.selectedPrKey === prKey && remaining.length === 0) {
      state.stackDockExpanded = false
    }
    const baseMsg = res.alreadyPosted
      ? ALREADY_POSTED_MESSAGE
      : stackSnapshot.length > 0
        ? `スタック ${stackSnapshot.length} 件を含むレビュー (${event}) をまとめて送信しました`
        : `レビュー (${event}) を送信しました`
    state.banner = {
      tone: 'success',
      message: res.refreshWarning
        ? `${baseMsg}（GitHubへの投稿は完了・最新状態の再取得のみ遅延: ${res.refreshWarning}）`
        : baseMsg
    }
  } catch (err) {
    state.banner = { tone: 'danger', message: postFailureMessage('レビュー一括送信失敗', err) }
  } finally {
    endExclusiveAction(actionKey)
    render()
  }
}

/** コメントの分析の枠から送信する返信。 */
type AdviceReply = { targetId: string; roundId: string; body: string }

/** 返信かコメントを投稿し、最新の状態を表示する。onPosted では、入力欄を片付けて、表示するメッセージを返す。 */
async function postReply(params: {
  prKey: string
  actionKey: string
  // 入力欄ごとのキー。同じ入力欄の同じ内容の送信を、再送とみなす
  draftKey: string
  body: string
  busyLabel: string
  failureLabel: string
  request: (clientRequestId: string) => Promise<PostedReply>
  onPosted: (res: PostedReply) => string
}): Promise<void> {
  const { prKey, actionKey, draftKey, body } = params
  if (!beginExclusiveAction(actionKey, params.busyLabel)) return
  const clientRequestId = takeClientRequestId(
    state.unconfirmedPosts,
    draftKey,
    // worker が整形してから投稿するので、整形の前後を同じ内容として扱う
    formatJapanesePrComment(body)
  )
  render()
  try {
    const res = await params.request(clientRequestId)
    delete state.unconfirmedPosts[draftKey]
    if (res.snapshot) applySnapshot(res.snapshot)
    if (state.selectedPrKey === prKey) {
      if (res.detail) state.detail = res.detail
      if (res.advice) state.advice = res.advice
    }
    const postedMessage = params.onPosted(res)
    const message = res.alreadyPosted ? ALREADY_POSTED_MESSAGE : postedMessage
    const warnings = [
      ...(res.resolveError ? [`Resolve には失敗しました: ${res.resolveError}`] : []),
      ...(res.refreshWarning ? [`最新の状態を取得できませんでした: ${res.refreshWarning}`] : [])
    ]
    state.banner = {
      tone: warnings.length > 0 ? 'warning' : 'success',
      message: warnings.length > 0 ? `${message}（${warnings.join(' / ')}）` : message
    }
  } catch (err) {
    state.banner = { tone: 'danger', message: postFailureMessage(params.failureLabel, err) }
  } finally {
    endExclusiveAction(actionKey)
    render()
  }
}

/**
 * 利用者が入力欄を空にしたら、同じ文面の次の送信を、再送ではなく新しい投稿として扱う。
 * 送信中はタイムアウトすることがあり、そのあとの再送と区別できないので、何もしない。
 * 通常の入力欄では、draftKey と actionKey は同じ値なので、送信中かどうかも draftKey で判定する。
 */
function forgetUnconfirmedPostIfEmpty(draftKey: string, value: string): void {
  if (!value.trim() && !isActionPending(draftKey)) delete state.unconfirmedPosts[draftKey]
}

/** スタックと総評の両方が空になったら、次のレビューを、再送ではなく新しい投稿として扱う。 */
function forgetUnconfirmedReviewIfEmpty(prKey: string): void {
  if (getStackForPr(prKey).length > 0) return
  forgetUnconfirmedPostIfEmpty(`submit-review:${prKey}`, state.reviewDraftsByPr[prKey] || '')
}

/** 返信した枠の入力内容を消し、カードを折りたたむ。 */
function clearAdviceReply({ targetId, roundId }: AdviceReply, res: PostedReply): void {
  delete state.adviceEdits[roundId]
  state.expandedTimelineIds.delete(targetId)
  // 返信が反映された詳細を取得できたときは記録しない。GitHub で返信を削除したあとに、もう一度返信できるようにするため
  const isReflected =
    res.detail &&
    res.advice &&
    buildAdviceViews(res.detail, res.advice).get(targetId)?.status !== 'analyzed'
  if (!isReflected) state.repliedRoundIds.add(roundId)
}

/** adviceReply を省略すると、画面の下の入力欄の内容を投稿する。 */
async function handlePostGeneralComment(adviceReply?: AdviceReply): Promise<void> {
  const prKey = state.detail?.summary.key
  if (!prKey) return
  const body = (adviceReply?.body ?? state.generalCommentDraftsByPr[prKey] ?? '').trim()
  if (!body) return

  await postReply({
    prKey,
    actionKey: adviceReply ? `reply-comment:${adviceReply.targetId}` : `post-comment:${prKey}`,
    draftKey: adviceReply?.roundId ?? `post-comment:${prKey}`,
    body,
    busyLabel: '投稿中...',
    failureLabel: 'コメント投稿失敗',
    request: (clientRequestId) =>
      orca.plugin.request(
        'pr.postComment',
        {
          prKey,
          clientRequestId,
          body,
          ...(adviceReply ? { replyToId: adviceReply.targetId } : {})
        },
        { timeoutMs: 90_000 }
      ),
    onPosted: (res) => {
      if (adviceReply) clearAdviceReply(adviceReply, res)
      else state.generalCommentDraftsByPr[prKey] = ''
      return '全体コメントを投稿しました'
    }
  })
}

/** adviceReply を省略すると、通常の返信欄の内容を送信する。 */
async function handleReplyThread(threadId: string, adviceReply?: AdviceReply): Promise<void> {
  const prKey = state.detail?.summary.key
  const body = (adviceReply?.body ?? state.threadReplyDrafts[threadId] ?? '').trim()
  if (!prKey || !body) return
  const resolveThread = Boolean(state.threadResolveFlags[threadId])

  await postReply({
    prKey,
    actionKey: `reply-thread:${threadId}`,
    draftKey: adviceReply?.roundId ?? `reply-thread:${threadId}`,
    body,
    busyLabel: '送信中...',
    failureLabel: '返信失敗',
    request: (clientRequestId) =>
      orca.plugin.request(
        'pr.replyToThread',
        { prKey, clientRequestId, threadId, body, resolveThread },
        { timeoutMs: 90_000 }
      ),
    onPosted: (res) => {
      if (adviceReply) clearAdviceReply(adviceReply, res)
      else state.threadReplyDrafts[threadId] = ''
      if (state.openTimelineReplyThreadId === threadId) state.openTimelineReplyThreadId = null
      state.expandedTimelineIds.delete(threadId)
      delete state.threadResolveFlags[threadId]
      return resolveThread && !res.resolveError
        ? 'スレッドに返信し Resolve しました'
        : 'スレッドに返信しました'
    }
  })
}

/** 表示中の PR の、コメントの分析の状態と、分析の前に取得し直した詳細を反映する。 */
async function refreshCommentAdvice(prKey: string): Promise<void> {
  if (state.selectedPrKey !== prKey) return
  try {
    const { advice, detail } = await orca.plugin.request(
      'pr.getCommentAdvice',
      { prKey },
      { timeoutMs: 90_000 }
    )
    // 詳細の初回の取得中は、openPrDetail が表示の準備とあわせて設定する
    if (state.selectedPrKey !== prKey || !state.detail) return
    state.advice = advice
    if (detail) {
      // 大きなファイルの差分は、利用者が開いたときに読み込んでいる。
      // commit が同じなら差分は変わらないので、読み込んだ差分が消えないように、表示中のものを残す
      const isSameHead = detail.summary.headRefOid === state.detail.summary.headRefOid
      state.detail = isSameHead ? { ...detail, files: state.detail.files } : detail
    }
    requestRenderFromBackground()
  } catch {
    // 次に状態が変わったときか、PR を開き直したときに反映される
  }
}

async function handleAnalyzeComment(targetId: string): Promise<void> {
  const prKey = state.detail?.summary.key
  const actionKey = `analyze-comment:${targetId}`
  if (!prKey || !beginSharedAction(actionKey, '依頼中...')) return
  render()
  try {
    await orca.plugin.request('pr.analyzeComment', { prKey, targetId })
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `コメントの分析を開始できませんでした: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    endSharedAction(actionKey)
    render()
  }
}

/** コメント履歴を表示し、スレッドのカードまでスクロールする。 */
function jumpToThreadAdvice(threadId: string): void {
  state.lowerTab = 'conversation'
  state.mediumPane = 'comments'
  state.timelineAuthorFilter = null
  // 通知から開いた直後は、描画のたびに通知の対象へスクロールする。移動した先から引き戻されないように止める
  if (state.openedNotification) state.openedNotification.followsTarget = false
  render()
  const card = document.querySelector<HTMLElement>(`[data-tl-thread="${CSS.escape(threadId)}"]`)
  const scroller = document.getElementById('lower-timeline-scroll')
  if (!card || !scroller) return
  scroller.scrollTop +=
    card.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12
  card.classList.add('adv-focus')
  window.setTimeout(() => card.classList.remove('adv-focus'), 1_600)
}

async function handleToggleThreadResolved(threadId: string, resolved: boolean): Promise<void> {
  const det = state.detail
  if (!det) return
  const targetKey = det.summary.key
  const actionKey = `resolve-thread:${threadId}`
  if (!beginExclusiveAction(actionKey, resolved ? 'Resolve中...' : '解除中...')) return
  render()
  try {
    const res = await orca.plugin.request(
      'pr.setThreadResolved',
      { prKey: targetKey, threadId, resolved },
      { timeoutMs: 60_000 }
    )
    applySnapshot(res.snapshot)
    if (state.selectedPrKey === targetKey) state.detail = res.detail
    state.banner = {
      tone: 'success',
      message: resolved
        ? state.showResolvedInTimeline
          ? 'スレッドを Resolve しました'
          : 'スレッドを Resolve しました（「解決済みを表示」で再表示できます）'
        : 'スレッドの Resolve を解除しました'
    }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `スレッド状態更新失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    endExclusiveAction(actionKey)
    render()
  }
}

function presetSaveActionKey(presetId: string | undefined | null): string {
  return `save-preset:${presetId || 'new'}`
}

async function handleSavePresetDirect(params?: {
  id?: string
  repo: string
  label: string
  reviewers: string[]
}): Promise<void> {
  const repo = (params?.repo ?? state.presetRepo).trim() || '*'
  const label = (params?.label ?? state.presetLabel).trim() || 'デフォルトレビュアー'
  const reviewers =
    params?.reviewers ??
    state.presetReviewers
      .split(/[\n,\s]+/)
      .map((s) => s.trim().replace(/^@/, ''))
      .filter(Boolean)

  if (reviewers.length === 0) {
    state.banner = { tone: 'warning', message: 'レビュアーを 1 名以上選択してください' }
    render()
    return
  }

  const editId = params ? params.id : state.presetEditId
  const actionKey = presetSaveActionKey(editId)
  if (!beginExclusiveAction(actionKey, '保存中...')) return
  render()
  try {
    const res = await orca.plugin.request('presets.save', {
      preset: {
        ...(editId ? { id: editId } : {}),
        repo,
        label,
        reviewers
      }
    })
    applySnapshot(res.snapshot)
    if (!params) {
      state.presetEditId = ''
      state.presetReviewers = ''
    }
    state.banner = {
      tone: 'success',
      message: `${repo} の「${label}」(${reviewers.length}名) を保存しました`
    }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `プリセット保存失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    endExclusiveAction(actionKey)
    render()
  }
}

async function handleDeletePreset(presetId: string): Promise<void> {
  const actionKey = `delete-preset:${presetId}`
  if (!beginExclusiveAction(actionKey, '削除中...')) return
  render()
  try {
    const res = await orca.plugin.request('presets.delete', { presetId })
    applySnapshot(res.snapshot)
    state.banner = { tone: 'success', message: 'プリセットを削除しました' }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `削除失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    endExclusiveAction(actionKey)
    render()
  }
}

async function handleMarkAllRead(): Promise<void> {
  if (!beginSharedAction('mark-all-read', '処理中...')) return
  render()
  try {
    const res = await orca.plugin.request('notifications.markRead', { all: true })
    applySnapshot(res.snapshot)
    state.banner = { tone: 'success', message: '未読通知をクリアしました' }
  } catch (err) {
    // 既読化は次回同期でも再試行されるが、押した結果が分からないままにしないため失敗も伝える
    state.banner = {
      tone: 'danger',
      message: `未読クリア失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    endSharedAction('mark-all-read')
    render()
  }
}

// --------------------------------------------------------------------------- GitHub-Style Reviewer Picker (#overlay-root)

function getFilteredPickerEntries(): PickerItemEntry[] {
  const q = pickerState.query.trim().replace(/^@/, '').toLowerCase()
  const entries: PickerItemEntry[] = []

  if (pickerState.mode === 'pr' && state.snapshot) {
    const presets = matchingPresetsForRepo(state.snapshot.presets, pickerState.repo)
    for (const p of presets) {
      if (!q || p.label.toLowerCase().includes(q) || p.reviewers.some((r) => r.toLowerCase().includes(q))) {
        entries.push({ kind: 'preset', key: `preset:${p.id}`, preset: p })
      }
    }
  }

  const prSummary =
    pickerState.mode === 'pr'
      ? state.detail?.summary ?? state.snapshot?.prs.find((p) => p.key === pickerState.prKey)
      : null
  const authorLower = (prSummary?.authorLogin || '').toLowerCase()
  const statusByLower = new Map<string, string>()
  for (const rs of prSummary?.reviewerStatuses ?? []) {
    statusByLower.set(rs.login.toLowerCase(), rs.state)
  }

  const rankedUsers = pickerState.users
    .filter((u) => {
      if (authorLower && u.login.toLowerCase() === authorLower) return false
      if (!q) return true
      return (
        u.login.toLowerCase().includes(q) ||
        (u.name ? u.name.toLowerCase().includes(q) : false)
      )
    })
    .slice()
    .sort((a, b) => {
      // トグルごとに行が先頭へ飛んで ↓ Enter 連続操作が壊れないよう、オープン時点の選択状態 (baselineSet) で並びを固定する
      const aChecked = pickerState.baselineSet.has(a.login.toLowerCase()) ? 0 : 1
      const bChecked = pickerState.baselineSet.has(b.login.toLowerCase()) ? 0 : 1
      if (aChecked !== bChecked) return aChecked - bChecked
      if (q) {
        const aPref = a.login.toLowerCase().startsWith(q) ? 0 : 1
        const bPref = b.login.toLowerCase().startsWith(q) ? 0 : 1
        if (aPref !== bPref) return aPref - bPref
      }
      return a.login.localeCompare(b.login)
    })

  for (const u of rankedUsers) {
    entries.push({
      kind: 'user',
      key: `user:${u.login.toLowerCase()}`,
      user: u,
      existingState: statusByLower.get(u.login.toLowerCase()) ?? null
    })
  }

  return entries
}

function openReviewerPicker(params: {
  mode: 'pr' | 'preset'
  repo: string
  prKey?: string
  presetId?: string
  presetLabel?: string
  initialLogins: string[]
  triggerEl: HTMLElement | null
  triggerSelector: string
}): void {
  const rect = params.triggerEl?.getBoundingClientRect() ?? {
    top: 64,
    bottom: 92,
    left: 260,
    right: 360
  }

  const lowerInit = params.initialLogins.map((l) => l.trim().toLowerCase()).filter(Boolean)
  pickerState.open = true
  pickerState.mode = params.mode
  pickerState.repo = params.repo || '*'
  pickerState.prKey = params.prKey || ''
  pickerState.presetId = params.presetId || ''
  pickerState.presetLabel = params.presetLabel || 'デフォルトレビュアー'
  pickerState.query = ''
  pickerState.activeKey = ''
  pickerState.loading = true
  pickerState.baselineSet = new Set(lowerInit)
  pickerState.stagedSet = new Set(lowerInit)
  pickerState.anchorRect = {
    top: rect.top,
    bottom: rect.bottom,
    left: rect.left,
    right: rect.right
  }
  pickerState.triggerSelector = params.triggerSelector

  renderPickerOverlay(true)

  void orca.plugin
    .request('repo.getReviewerDirectory', { repo: pickerState.repo })
    .then((res) => {
      if (!pickerState.open) return
      // 既存の選択メンバーがディレクトリ外でも落ちないようマージする
      const map = new Map<string, RepoCollaboratorEntry>()
      for (const u of res.users) map.set(u.login.toLowerCase(), u)
      for (const initLogin of params.initialLogins) {
        const clean = initLogin.trim()
        if (clean && !map.has(clean.toLowerCase())) {
          map.set(clean.toLowerCase(), { login: clean, name: null, avatarUrl: '' })
        }
      }
      pickerState.users = Array.from(map.values())
      pickerState.loading = false
      const entries = getFilteredPickerEntries()
      pickerState.activeKey = entries[0]?.key || ''
      renderPickerListOnly()
    })
    .catch(() => {
      pickerState.loading = false
      renderPickerListOnly()
    })
}

function closeReviewerPicker(restoreFocus = true): void {
  if (!pickerState.open) return
  const selector = pickerState.triggerSelector
  pickerState.open = false
  const overlay = document.getElementById('overlay-root')
  if (overlay) overlay.innerHTML = ''

  if (pendingBackgroundRender) {
    render()
  }
  if (restoreFocus && selector) {
    const el = document.querySelector<HTMLElement>(selector)
    el?.focus()
  }
}

function togglePickerEntryByKey(key: string): void {
  const entries = getFilteredPickerEntries()
  const hit = entries.find((e) => e.key === key)
  if (!hit) return

  if (hit.kind === 'preset') {
    const presetLowers = hit.preset.reviewers.map((r) => r.toLowerCase())
    const allAlready = presetLowers.every((l) => pickerState.stagedSet.has(l))
    for (const l of presetLowers) {
      if (allAlready) pickerState.stagedSet.delete(l)
      else pickerState.stagedSet.add(l)
    }
  } else {
    const lower = hit.user.login.toLowerCase()
    if (pickerState.stagedSet.has(lower)) pickerState.stagedSet.delete(lower)
    else pickerState.stagedSet.add(lower)
  }
  pickerState.activeKey = key
  renderPickerListOnly()
}

function resolveCanonicalSelectedLogins(): string[] {
  const byLower = new Map<string, string>()
  for (const u of pickerState.users) {
    byLower.set(u.login.toLowerCase(), u.login)
  }
  return Array.from(pickerState.stagedSet).map((l) => byLower.get(l) || l)
}

async function confirmReviewerPicker(alsoSaveDefault = false): Promise<void> {
  if (state.busy) return
  const selectedLogins = resolveCanonicalSelectedLogins()
  const stagedSnapshot = new Set(pickerState.stagedSet)
  const mode = pickerState.mode
  const repo = pickerState.repo
  const prKey = pickerState.prKey
  const presetId = pickerState.presetId
  const presetLabel = pickerState.presetLabel
  const baseline = new Set(pickerState.baselineSet)

  closeReviewerPicker(true)

  if (mode === 'preset') {
    state.presetRepo = repo
    state.presetLabel = presetLabel
    state.presetReviewers = selectedLogins.join(', ')
    await handleSavePresetDirect({
      ...(presetId ? { id: presetId } : {}),
      repo,
      label: presetLabel,
      reviewers: selectedLogins
    })
    return
  }

  const willSaveDefault = alsoSaveDefault && selectedLogins.length > 0
  const add = selectedLogins.filter((l) => !baseline.has(l.toLowerCase()))
  const remove = Array.from(baseline).filter((l) => !stagedSnapshot.has(l))
  if (!willSaveDefault && add.length === 0 && remove.length === 0) return

  // ピッカーは確定と同時に閉じるため、処理中であることは PR ヘッダーの「レビュアー ⚙」ボタンに出す。
  // デフォルト保存とレビュー依頼の更新を 1 つの操作として扱い、2 つの RPC の間でボタンが一瞬戻らないようにする。
  const actionKey = `update-reviewers:${prKey}`
  if (!beginExclusiveAction(actionKey, '保存中...')) return
  render()

  const notes: string[] = []
  const errors: string[] = []
  try {
    if (willSaveDefault) {
      // ユーザーが独自名で作成した別プリセット（「backend」等）を勝手に上書きせず、デフォルトプリセットのみ更新する
      const defaultPresetId = `preset:default:${repo.toLowerCase()}`
      const existingDefault = state.snapshot?.presets.find(
        (p) =>
          p.id === defaultPresetId ||
          (p.repo.toLowerCase() === repo.toLowerCase() && p.label === 'デフォルトレビュアー')
      )
      try {
        const saved = await orca.plugin.request('presets.save', {
          preset: {
            id: existingDefault?.id || defaultPresetId,
            repo,
            label: 'デフォルトレビュアー',
            reviewers: selectedLogins
          }
        })
        applySnapshot(saved.snapshot)
        notes.push(`${repo} の「デフォルトレビュアー」(${selectedLogins.length}名) を保存しました`)
      } catch (err) {
        // デフォルトの保存に失敗しても、この PR へのレビュー依頼は続けて反映する
        errors.push(`プリセット保存失敗: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (add.length > 0 || remove.length > 0) {
      try {
        const res = await orca.plugin.request(
          'pr.updateReviewRequests',
          { prKey, add, remove },
          { timeoutMs: 90_000 }
        )
        applySnapshot(res.snapshot)
        if (res.detail && state.selectedPrKey === prKey) {
          state.detail = res.detail
        }
        notes.unshift(
          `レビュアーを更新しました${res.added.length > 0 ? ` (+${res.added.join(', ')})` : ''}${res.removed.length > 0 ? ` (-${res.removed.join(', ')})` : ''}`
        )
      } catch (err) {
        errors.unshift(`レビュアー更新失敗: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (errors.length > 0) {
      state.banner = { tone: 'danger', message: [...errors, ...notes].join(' / ') }
    } else if (notes.length > 0) {
      state.banner = { tone: 'success', message: notes.join(' / ') }
    }
  } finally {
    endExclusiveAction(actionKey)
    render()
  }
}

function buildPickerListInnerHtml(): string {
  if (pickerState.loading) {
    return `<div class="empty-box" style="padding:18px">リポジトリメンバーを取得中...</div>`
  }

  const entries = getFilteredPickerEntries()
  if (entries.length === 0) {
    const manualLogin = pickerState.query.trim().replace(/^@/, '')
    if (/^[A-Za-z0-9-]+$/.test(manualLogin)) {
      return `
        <div class="picker-item active" data-picker-manual="${esc(manualLogin)}">
          <span class="picker-check">+</span>
          <span><strong>@${esc(manualLogin)}</strong> を直接追加</span>
        </div>
      `
    }
    return `<div class="empty-box" style="padding:18px">該当するメンバーが見つかりません（GitHub ID またはローマ字名で検索）</div>`
  }

  if (!entries.some((e) => e.key === pickerState.activeKey)) {
    pickerState.activeKey = entries[0].key
  }

  const presetItems = entries.filter(
    (e): e is Extract<PickerItemEntry, { kind: 'preset' }> => e.kind === 'preset'
  )
  const userItems = entries.filter(
    (e): e is Extract<PickerItemEntry, { kind: 'user' }> => e.kind === 'user'
  )

  let html = ''
  if (presetItems.length > 0) {
    html += `<div class="picker-group-label">デフォルトプリセット</div>`
    for (const item of presetItems) {
      const allSelected =
        item.preset.reviewers.length > 0 &&
        item.preset.reviewers.every((r) => pickerState.stagedSet.has(r.toLowerCase()))
      const isAct = item.key === pickerState.activeKey
      html += `
        <div
          class="picker-item ${allSelected ? 'checked' : ''} ${isAct ? 'active' : ''}"
          role="option"
          aria-selected="${allSelected}"
          data-picker-key="${esc(item.key)}"
        >
          <span class="picker-check">✓</span>
          <div class="picker-user-info">
            <span class="picker-login">★ ${esc(item.preset.label)}</span>
            <span class="picker-name">(${item.preset.reviewers.length}名: ${esc(item.preset.reviewers.join(', '))})</span>
          </div>
        </div>
      `
    }
  }

  if (userItems.length > 0) {
    html += `<div class="picker-group-label">リポジトリメンバー (${userItems.length})</div>`
    for (const item of userItems) {
      const lower = item.user.login.toLowerCase()
      const checked = pickerState.stagedSet.has(lower)
      const isAct = item.key === pickerState.activeKey
      const stBadge =
        item.existingState === 'APPROVED'
          ? `<span class="pill success">承認済</span>`
          : item.existingState === 'CHANGES_REQUESTED'
            ? `<span class="pill danger">変更要求</span>`
            : item.existingState === 'COMMENTED'
              ? `<span class="pill accent">コメント済</span>`
              : ''
      html += `
        <div
          class="picker-item ${checked ? 'checked' : ''} ${isAct ? 'active' : ''}"
          role="option"
          aria-selected="${checked}"
          data-picker-key="${esc(item.key)}"
        >
          <span class="picker-check">✓</span>
          ${renderAvatarImg(item.user.login)}
          <div class="picker-user-info">
            <span class="picker-login">${esc(item.user.login)}</span>
            ${item.user.name ? `<span class="picker-name">${esc(item.user.name)}</span>` : ''}
          </div>
          ${stBadge}
        </div>
      `
    }
  }

  return html
}

function renderPickerListOnly(): void {
  const listEl = document.getElementById('picker-list')
  if (listEl) {
    listEl.innerHTML = buildPickerListInnerHtml()
    const activeEl = listEl.querySelector<HTMLElement>('.picker-item.active')
    activeEl?.scrollIntoView({ block: 'nearest' })
  }
  const countEl = document.getElementById('picker-selected-count')
  if (countEl) {
    countEl.textContent = `選択中 ${pickerState.stagedSet.size} 名`
  }
  hydrateMissingAvatarsInDom()
}

function renderPickerOverlay(focusInput = false): void {
  const overlay = document.getElementById('overlay-root')
  if (!overlay) return
  if (!pickerState.open) {
    overlay.innerHTML = ''
    return
  }

  const vw = window.innerWidth
  const vh = window.innerHeight
  const popW = Math.min(350, vw - 16)
  const left = Math.max(8, Math.min(vw - popW - 8, pickerState.anchorRect.right - popW))
  const spaceBelow = vh - pickerState.anchorRect.bottom - 12
  const top =
    spaceBelow >= 300
      ? pickerState.anchorRect.bottom + 6
      : Math.max(10, pickerState.anchorRect.top - Math.min(440, vh - 24))

  const titleText =
    pickerState.mode === 'preset'
      ? `デフォルトレビュアー設定 (${pickerState.repo})`
      : `レビュアーを選択 (${pickerState.repo})`

  overlay.innerHTML = `
    <div class="picker-backdrop" data-picker-action="cancel"></div>
    <div class="picker-popover" role="dialog" aria-label="${esc(titleText)}" style="top:${top}px;left:${left}px">
      <div class="picker-head">
        <span>${esc(titleText)}</span>
        <span id="picker-selected-count" class="pr-repo-num">選択中 ${pickerState.stagedSet.size} 名</span>
      </div>
      <div class="picker-search-wrap">
        <input
          id="picker-search-input"
          class="search-input"
          type="search"
          role="combobox"
          aria-expanded="true"
          placeholder="GitHub ID・名前で検索... (↑↓選択 / Enter切替 / ⌘Enter決定)"
          value="${esc(pickerState.query)}"
          autocomplete="off"
        />
      </div>
      <div id="picker-list" class="picker-list" role="listbox" aria-multiselectable="true">
        ${buildPickerListInnerHtml()}
      </div>
      <div class="picker-foot">
        <span class="picker-kbd-hint">↑↓ 移動 · Enter 選択 · ⌘Enter 決定 · Esc 閉じる</span>
        <div class="badges-row">
          ${
            pickerState.mode === 'pr'
              ? `<button type="button" class="btn xs" data-picker-action="confirm-and-save-default" title="このリポジトリのデフォルトとしても保存">デフォルト保存＋適用</button>`
              : ''
          }
          <button type="button" class="btn xs ghost" data-picker-action="cancel">Esc キャンセル</button>
          <button type="button" class="btn xs primary" data-picker-action="confirm">決定</button>
        </div>
      </div>
    </div>
  `

  hydrateMissingAvatarsInDom()
  if (focusInput) {
    const inp = document.getElementById('picker-search-input') as HTMLInputElement | null
    inp?.focus()
  }
}

// --------------------------------------------------------------------------- @ で選ぶ宛先の候補 (#overlay-root)

const MENTION_MENU_MAX_HEIGHT = 300

const mentionState = {
  // 入力中の宛先。該当する人がいなくて候補を表示していない間も保持する
  input: null as MentionInput | null,
  // 「@」を入力した時点の PR。表示中にレビュアーが変わっても、番号と人の対応を変えないために保持する
  pr: null as PrSummaryCard | null,
  // buildMentionCandidates に渡す。どちらも、入力が変わると空文字に戻す
  pickedLogin: '',
  keptLogin: '',
  // Esc か ⌘Enter で候補を閉じた「@」の位置。続けて入力しても、同じ「@」では候補を表示しない
  dismissedStart: null as number | null
}

// リポジトリごとのメンバー。isPartial は、GitHub から取得できず、一部の人しか含まないとき true
const mentionMembers = new Map<string, { users: RepoCollaboratorEntry[]; isPartial: boolean }>()

function getMentionMenu(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.mention-menu')
}

/** フォーカスのある、GitHub に投稿する文面の入力欄を返す。対応方針の欄は投稿しないので対象にしない。 */
function getFocusedCommentInput(): HTMLTextAreaElement | null {
  const active = document.activeElement
  return active instanceof HTMLTextAreaElement && active.dataset.advField !== 'plan' ? active : null
}

function getMentionCandidates(pr: PrSummaryCard, input: MentionInput) {
  const members = mentionMembers.get(pr.repo)
  const { groups, activeLogin } = buildMentionCandidates({
    pr,
    members: members?.users ?? [],
    hasAllMembers: Boolean(members && !members.isPartial),
    viewerLogin: state.snapshot?.viewerLogin || '',
    query: input.query,
    pickedLogin: mentionState.pickedLogin,
    keptLogin: mentionState.keptLogin
  })
  return { groups, logins: groups.flatMap((g) => g.users.map((u) => u.login)), activeLogin }
}

function loadMentionMembers(repo: string): void {
  void orca.plugin
    .request('repo.getReviewerDirectory', { repo })
    .then(({ users, source }) => ({ users, isPartial: source === 'participantsFallback' }))
    .catch(() => mentionMembers.get(repo) ?? { users: [], isPartial: true })
    .then((members) => {
      const { pr, input } = mentionState
      if (!pr || !input) {
        mentionMembers.set(repo, members)
        return
      }
      mentionState.keptLogin = getMentionCandidates(pr, input).activeLogin
      mentionMembers.set(repo, members)
      // 該当する人がいなくて閉じていたときも、見つかれば表示する。
      // ただし、最後の入力と query が違うときは、カーソルを「@」の直後に移しただけなので、閉じたままにする
      if (getMentionMenu() || readMentionInput()?.query === input.query) updateMentionMenu()
    })
}

/** カーソルの直前にある宛先の入力を返す。テキストを選択しているときは null を返す。 */
function readMentionInput(): MentionInput | null {
  const textarea = getFocusedCommentInput()
  if (!textarea || textarea.selectionStart !== textarea.selectionEnd) return null
  return findMentionInput(textarea.value, textarea.selectionEnd)
}

/** 入力欄の内容とカーソルの位置に合わせて、候補を表示する、絞り込む、または閉じる。 */
function updateMentionMenu(): void {
  const textarea = getFocusedCommentInput()
  const pr = state.detail?.summary
  const input = readMentionInput()
  if (input?.start !== mentionState.dismissedStart) mentionState.dismissedStart = null
  if (!textarea || !pr || !input || input.start === mentionState.dismissedStart) {
    closeMentionMenu()
    return
  }

  const previous = mentionState.input
  const isNewMention = previous?.start !== input.start || mentionState.pr?.key !== pr.key
  if (isNewMention || previous?.query !== input.query) {
    mentionState.pickedLogin = ''
    mentionState.keptLogin = ''
  }
  if (isNewMention) {
    mentionState.pr = pr
    loadMentionMembers(pr.repo)
  }
  mentionState.input = input
  renderMentionMenu(textarea, mentionState.pr ?? pr, input)
}

function closeMentionMenu(): void {
  mentionState.input = null
  getMentionMenu()?.remove()
}

function dismissMentionMenu(): void {
  mentionState.dismissedStart = mentionState.input?.start ?? null
  closeMentionMenu()
}

function renderMentionMenu(textarea: HTMLTextAreaElement, pr: PrSummaryCard, input: MentionInput): void {
  const { groups, activeLogin } = getMentionCandidates(pr, input)
  const members = mentionMembers.get(pr.repo)
  const note = !members
    ? 'メンバーを取得中...'
    : members.isPartial
      ? 'メンバーを取得できなかったため、一部の人だけを表示しています'
      : ''
  if (groups.length === 0 && !note) {
    getMentionMenu()?.remove()
    return
  }

  // 要素ごと差し替えると一覧のスクロール位置が先頭に戻るので、表示中は中身だけを差し替える
  if (!getMentionMenu()) {
    document
      .getElementById('overlay-root')
      ?.insertAdjacentHTML(
        'beforeend',
        `<div class="mention-menu" role="listbox" aria-label="宛先の候補"></div>`
      )
  }
  const menuEl = getMentionMenu()
  if (!menuEl) return
  menuEl.innerHTML =
    groups
      .map(
        (group) => `
          <div class="mention-group" role="group" aria-label="${esc(group.label)}">
            <div class="picker-group-label">${esc(group.label)}</div>
            ${group.users
              .map((u) => {
                const isActive = u.login === activeLogin
                return `
                  <div class="picker-item ${isActive ? 'active' : ''}" role="option" aria-selected="${isActive}" data-mention="${esc(u.login)}">
                    <span class="mention-number">${u.numberKey}</span>
                    ${renderAvatarImg(u.login)}
                    <div class="picker-user-info">
                      <span class="picker-login">${esc(u.login)}</span>
                      ${u.name ? `<span class="picker-name">${esc(u.name)}</span>` : ''}
                    </div>
                  </div>
                `
              })
              .join('')}
          </div>
        `
      )
      .join('') + (note ? `<div class="mention-note">${note}</div>` : '')

  placeMentionMenu(menuEl, measureTextareaChar(textarea, input.start))
  menuEl.querySelector('.active')?.scrollIntoView({ block: 'nearest' })
  hydrateMissingAvatarsInDom()
}

/**
 * 入力欄の index の文字の、画面上の位置を返す。
 * textarea の中の文字の位置を取得する API はないので、同じ幅と書式の要素に同じ文字を入れて測る。
 */
function measureTextareaChar(textarea: HTMLTextAreaElement, index: number) {
  const mirror = document.createElement('div')
  const style = window.getComputedStyle(textarea)
  for (const name of ['padding', 'font', 'letter-spacing', 'line-height', 'tab-size', 'overflow-wrap', 'word-break']) {
    mirror.style.setProperty(name, style.getPropertyValue(name))
  }
  mirror.style.cssText += `position:fixed;top:0;left:0;visibility:hidden;box-sizing:border-box;white-space:pre-wrap;width:${textarea.clientWidth}px`
  const char = document.createElement('span')
  char.textContent = textarea.value.charAt(index)
  mirror.append(textarea.value.slice(0, index), char, textarea.value.slice(index + 1))
  document.body.append(mirror)
  const rect = char.getBoundingClientRect()
  mirror.remove()

  const box = textarea.getBoundingClientRect()
  const x = box.left + textarea.clientLeft - textarea.scrollLeft
  const y = box.top + textarea.clientTop - textarea.scrollTop
  return { left: x + rect.left, top: y + rect.top, bottom: y + rect.bottom }
}

/** 候補を「@」のある行の下側に表示する。収まらなければ、上下のうち広い側に表示する。 */
function placeMentionMenu(
  menuEl: HTMLElement,
  char: { left: number; top: number; bottom: number }
): void {
  const gap = 6
  const margin = 8
  const spaceAbove = char.top - gap - margin
  const spaceBelow = window.innerHeight - char.bottom - gap - margin
  const isAbove = spaceBelow < MENTION_MENU_MAX_HEIGHT && spaceAbove > spaceBelow
  const maxLeft = window.innerWidth - menuEl.offsetWidth - margin
  menuEl.style.maxHeight = `${Math.min(MENTION_MENU_MAX_HEIGHT, isAbove ? spaceAbove : spaceBelow)}px`
  menuEl.style.left = `${Math.max(margin, Math.min(char.left, maxLeft))}px`
  menuEl.style.top = isAbove ? '' : `${char.bottom + gap}px`
  menuEl.style.bottom = isAbove ? `${window.innerHeight - char.top + gap}px` : ''
}

/** スクロールに合わせて候補を移動する。「@」のある行が area の外に出たら閉じる。 */
function followMentionScroll(area: Element): void {
  const menuEl = getMentionMenu()
  const textarea = getFocusedCommentInput()
  if (!menuEl || !textarea || !mentionState.input || !area.contains(textarea)) return
  const char = measureTextareaChar(textarea, mentionState.input.start)
  const box = area.getBoundingClientRect()
  if (char.bottom < box.top || char.top > box.bottom) closeMentionMenu()
  else placeMentionMenu(menuEl, char)
}

function insertMention(login: string): void {
  const textarea = getFocusedCommentInput()
  if (!textarea || !mentionState.input) return
  // 変換中に候補をクリックすると、compositionend が発生しないことがある
  isImeComposing = false
  textarea.setSelectionRange(mentionState.input.start, textarea.selectionEnd)
  // setRangeText や value への代入では、それまでの入力を ⌘Z で元に戻せなくなる
  document.execCommand('insertText', false, `@${login} `)
}

/** 候補を表示しているときのキー操作を処理する。処理したら true を返す。 */
function handleMentionMenuKey(ev: KeyboardEvent): boolean {
  if (!getMentionMenu() || !mentionState.input || !mentionState.pr) return false
  if (ev.metaKey || ev.ctrlKey) {
    // ⌘Enter は、候補を閉じて、入力欄ごとの処理（送信やスタックへの追加）に渡す
    if (ev.key === 'Enter') dismissMentionMenu()
    return false
  }
  if (ev.shiftKey || ev.altKey) return false
  if (ev.key === 'Escape') {
    dismissMentionMenu()
    return true
  }

  const { logins, activeLogin } = getMentionCandidates(mentionState.pr, mentionState.input)
  if (logins.length === 0) return false
  if (ev.key === 'Enter' || ev.key === 'Tab') {
    insertMention(activeLogin)
    return true
  }
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    const next = logins.indexOf(activeLogin) + (ev.key === 'ArrowDown' ? 1 : -1)
    mentionState.pickedLogin = logins[(next + logins.length) % logins.length]
    updateMentionMenu()
    return true
  }
  return false
}

// --------------------------------------------------------------------------- Reviewer 1-Line Fitter

function fitReviewerRowsInDom(): void {
  const rows = document.querySelectorAll<HTMLElement>('[data-reviewer-row="1"]')
  for (const row of rows) {
    const chips = Array.from(row.querySelectorAll<HTMLElement>('[data-rchip="1"]'))
    const overflowEl = row.querySelector<HTMLElement>('[data-roverflow="1"]')
    const sepEl = row.querySelector<HTMLElement>('.reviewer-pin-sep')

    for (const chip of chips) chip.hidden = false

    const baseOverflow = Number(row.dataset.baseOverflow || '0')
    const baseLogins = (row.dataset.baseOverflowLogins || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

    if (overflowEl) {
      overflowEl.hidden = baseOverflow <= 0
      overflowEl.textContent = `+${baseOverflow}人`
      overflowEl.title = baseLogins.join(', ')
    }

    if (
      row.clientWidth > 0 &&
      row.scrollWidth > row.clientWidth + 1 &&
      chips.length > 0 &&
      overflowEl
    ) {
      const extraHidden: string[] = []
      overflowEl.hidden = false
      for (let i = chips.length - 1; i >= 0; i--) {
        chips[i].hidden = true
        const login = chips[i].dataset.login || ''
        if (login) extraHidden.unshift(login)
        const total = baseOverflow + extraHidden.length
        overflowEl.textContent = `+${total}人`
        overflowEl.title = [...extraHidden, ...baseLogins].join(', ')
        if (row.scrollWidth <= row.clientWidth + 1) break
      }
    }

    if (sepEl) {
      const anyVisibleChip = chips.some((c) => !c.hidden)
      const hasOverflow = Boolean(overflowEl && !overflowEl.hidden)
      sepEl.hidden = !anyVisibleChip && !hasOverflow
    }
  }
}

// --------------------------------------------------------------------------- Left Column Rendering

function renderCountCircle(count: number, isRed: boolean): string {
  if (count <= 0) return ''
  return `<span class="count-circle ${isRed ? 'red' : 'neutral'}">${count}</span>`
}

function renderPrCardReviewerRowHtml(pr: PrSummaryCard, viewerLogin: string | null): string {
  const model = buildCardReviewerRowModel({
    pr,
    viewerLogin,
    maxVisibleOthers: 14
  })

  if (!model.selfEntry && model.visibleReviewers.length === 0 && model.overflowCount === 0) {
    return ''
  }

  let selfHtml = ''
  if (model.selfEntry) {
    const se = model.selfEntry
    const pinTone = se.isUnreviewedRedRing
      ? 'unreviewed'
      : se.state === 'APPROVED'
        ? 'approved'
        : se.state === 'CHANGES_REQUESTED'
          ? 'changes'
          : 'commented'
    const pinBadge = se.isUnreviewedRedRing
      ? ''
      : se.state === 'APPROVED'
        ? '<span class="self-pin-badge">✓</span>'
        : se.state === 'CHANGES_REQUESTED'
          ? '<span class="self-pin-badge">!</span>'
          : '<span class="self-pin-badge">#</span>'
    const hasOthers = model.visibleReviewers.length > 0 || model.overflowCount > 0
    selfHtml = `
      <span class="self-reviewer-pin ${pinTone}" title="${esc(se.tooltip)}">
        ${renderAvatarImg(se.login)}
        ${pinBadge}
      </span>
      <span class="reviewer-pin-sep" aria-hidden="true" ${hasOthers ? '' : 'hidden'}></span>
    `
  }

  const chipsHtml = model.visibleReviewers
    .map((rs) => {
      const pres = reviewerStatusPresentation(rs)
      return `<span class="reviewer-chip ${pres.tone}" data-rchip="1" data-login="${esc(rs.login)}" title="${esc(rs.login)}: ${esc(pres.statusText)}">${renderAvatarImg(rs.login)}<span>${esc(pres.symbol)} ${esc(rs.login)}</span></span>`
    })
    .join('')

  return `
    <div
      class="reviewer-row-1line"
      data-reviewer-row="1"
      data-base-overflow="${model.overflowCount}"
      data-base-overflow-logins="${esc(model.overflowLogins.join(', '))}"
    >
      ${selfHtml}
      ${chipsHtml}
      <span
        class="reviewer-overflow-pill"
        data-roverflow="1"
        ${model.overflowCount > 0 ? '' : 'hidden'}
        title="${esc(model.overflowLogins.join(', '))}"
      >+${model.overflowCount}人</span>
    </div>
  `
}

/**
 * 左カラムで実際に表示するタブを返す。
 * 「リリース申請中」を選んだままリリース申請中の PR が 0 件になると、タブ自体を出さなくなる。
 * そのとき左カラムが空にならないよう「自分の PR」を表示する。
 * 保存している選択（state.prefs.activeTab）は書き換えないので、申請中の PR が戻れば元のタブに戻る。
 */
function getEffectiveLeftTab(snap: DashboardSnapshot | null): LeftTab {
  return resolveEffectiveLeftTab(state.prefs.activeTab, snap?.prs ?? [])
}

function getVisibleLeftPrList(snap: DashboardSnapshot): PrSummaryCard[] {
  const activeTab = getEffectiveLeftTab(snap)
  if (activeTab === 'inbox') {
    return filterInboxPrs(snap.prs, {
      query: state.searchQuery,
      includeApprovedByMe: state.prefs.includeApprovedByMe,
      includeDrafts: state.prefs.includeDrafts
    })
  }
  if (activeTab === 'mine') {
    return filterMyPrs(snap.prs, state.searchQuery)
  }
  if (activeTab === 'release') {
    return filterReleaseRequestedPrs(snap.prs, state.searchQuery)
  }
  return []
}

function getVisibleStackGroups(snap: DashboardSnapshot): StackedPrGroup[] {
  // openPrBranches は前回の同期の内容のまま残ることがあるので、snap.prs を優先する
  return groupPrsByStack(getVisibleLeftPrList(snap), [...snap.prs, ...snap.openPrBranches])
}

/** グループに含まれる PR を、上から表示する順に返す。state.kbdPrIndex はこの配列の添字を指す。 */
function toDisplayOrder(groups: StackedPrGroup[]): PrSummaryCard[] {
  return groups.flatMap(({ lead, followers }) => [lead, ...followers].map(({ pr }) => pr))
}

/**
 * リリース申請のスレッドを開くリンクのピルを返す。リリース申請がない PR では空文字を返す。
 * カードのタイトルボタンの外に置くので、押しても PR は開かない。
 */
function renderReleaseRequestPillHtml(pr: PrSummaryCard): string {
  const url = pr.releaseRequest?.url
  if (!url) return ''
  return `<a href="#" role="link" tabindex="0" class="pill accent ext-link" data-external-url="${esc(url)}" title="リリース申請スレッドを開く">リリース申請 ↗</a>`
}

function isAiRunningForCard(pr: PrSummaryCard): boolean {
  return pr.aiStatus === 'running' || pr.aiStatus === 'queued'
}

// GitHub の PR 一覧と同じ、Open と Draft のアイコン（Octicons の git-pull-request と git-pull-request-draft）
const PR_OPEN_ICON_PATH =
  'M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z'
const PR_DRAFT_ICON_PATH =
  'M3.25 1A2.25 2.25 0 0 1 4 5.372v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 3.25 1Zm9.5 14a2.25 2.25 0 1 1 0-4.5 2.25 2.25 0 0 1 0 4.5ZM2.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0ZM3.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm9.5 0a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM14 7.5a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Zm0-4.25a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Z'

function renderPrTimesHtml(pr: PrSummaryCard): string {
  const timeHtml = (label: string, iso: string): string =>
    `<time datetime="${esc(iso)}" title="${label}: ${esc(formatDateTime(iso))}">${label} ${esc(formatRelativeTime(iso))}</time>`
  return `<span class="pr-times">${timeHtml('作成', pr.createdAt)}${timeHtml('更新', pr.updatedAt)}</span>`
}

function renderPrStateIconHtml(pr: PrSummaryCard): string {
  const label = pr.isDraft ? 'Draft' : 'Open'
  return `<span class="pr-state-icon ${pr.isDraft ? 'draft' : 'open'}" role="img" aria-label="${label}" title="${label}"><svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="${pr.isDraft ? PR_DRAFT_ICON_PATH : PR_OPEN_ICON_PATH}"/></svg></span>`
}

function reviewerSetupAttrs(pr: PrSummaryCard, action: ReviewerSetupAction): string {
  return `data-action="reviewer-setup" data-pr="${esc(pr.key)}" data-setup-kind="${action.kind}" title="${esc(action.tooltip)}"`
}

/** 主ボタンを返す。個別の操作があるときは、右に「…」を付ける。「…」のメニューは openSetupMenu が追加する。 */
function renderReviewerSetupHtml(pr: PrSummaryCard, actions: ReviewerSetupAction[]): string {
  const [main, ...others] = actions
  if (!main) return ''
  const key = `reviewer-setup:${pr.key}`
  const mainHtml = `<button type="button" class="btn xs" ${reviewerSetupAttrs(pr, main)}${actionBusyAttrs(key)}>${actionLabelHtml(key, main.label)}</button>`
  if (others.length === 0) return mainHtml
  return `<div class="btn-group">${mainHtml}<button type="button" class="btn xs" data-action="toggle-setup-menu" data-pr="${esc(pr.key)}" aria-haspopup="menu" aria-expanded="false" aria-label="個別の操作を選ぶ" title="個別の操作を選ぶ"${isActionPending(key) ? ' disabled' : ''}>…</button></div>`
}

/** カードの 1 行目で、PR 番号の右に並べるピルを返す。 */
function renderPrCardTopPillsHtml(pr: PrSummaryCard): string {
  const verdictBadge = pr.aiVerdict ? verdictBadgeInfo(pr.aiVerdict) : null
  const pendingCommentCount = getStackForPr(pr.key).length

  const unreadBadges: string[] = []
  if (pr.unread.neverViewed) unreadBadges.push(`<span class="pill unread-label">未読</span>`)
  if (pr.unread.hasNewApproval) unreadBadges.push(`<span class="pill success">新着承認</span>`)
  if (pr.unread.hasNewChangesRequested) unreadBadges.push(`<span class="pill danger">変更要求</span>`)
  if (pr.unread.hasNewComment) unreadBadges.push(`<span class="pill accent">新着コメント</span>`)
  if (!pr.unread.neverViewed && pr.unread.hasNewReviewRequest) {
    unreadBadges.push(`<span class="pill warning">新規依頼</span>`)
  }
  if (pendingCommentCount > 0) {
    unreadBadges.push(`<span class="pill warning">送信待ち ${pendingCommentCount}</span>`)
  }

  return `
    ${unreadBadges.join('')}
    ${pr.isDraft ? `<span class="pill draft-label">Draft</span>` : ''}
    ${verdictBadge ? `<span class="pill ${verdictBadge.tone}">${esc(verdictBadge.label)}</span>` : ''}
    ${isAiRunningForCard(pr) ? `<span class="pill accent">AI解析中...</span>` : ''}
  `
}

function prCardStateClass(pr: PrSummaryCard, isKbdFocused: boolean): string {
  return [
    pr.isDraft ? 'draft' : '',
    pr.unread.isUnread ? 'unread' : '',
    state.selectedPrKey === pr.key ? 'selected' : '',
    isKbdFocused ? 'kbd-focus' : ''
  ]
    .filter(Boolean)
    .join(' ')
}

function stackTooltip({ position, lineage }: PrStackPlacement): string {
  if (position === 1) return 'スタックド PR の 1 番目'
  return `スタックド PR の ${position} 番目（下から順に ${lineage.map((n) => `#${n}`).join('、')}）`
}

/** 自分の PR に自分がアサインされていないときだけ、「自分アサイン」のボタンを返す。 */
function renderAssignSelfButtonHtml(pr: PrSummaryCard): string {
  const viewer = (state.snapshot?.viewerLogin ?? '').toLowerCase()
  const isSelfAssigned =
    Boolean(viewer) && pr.assignees.some((login) => login.toLowerCase() === viewer)
  if (!pr.roles.isAuthor || isSelfAssigned) return ''
  const assignKey = `assign-self:${pr.key}`
  return `<button type="button" class="btn xs" data-action="assign-self" data-pr="${esc(pr.key)}"${actionBusyAttrs(assignKey)}>${actionLabelHtml(assignKey, '自分アサイン')}</button>`
}

function renderPrCardHtml(
  { pr, placement }: StackedPrGroup['lead'],
  setupActions: ReviewerSetupAction[],
  isKbdFocused: boolean
): string {
  const decisionBadge = reviewDecisionBadgeInfo(pr.reviewDecision)
  const ciBadge = ciBadgeInfo(pr.ciState)
  const viewer = state.snapshot?.viewerLogin ?? null
  const runAiKey = `run-ai:${pr.key}`
  const aiBusy = isAiRunningForCard(pr) || isActionPending(runAiKey)

  const setupHtml = renderReviewerSetupHtml(pr, setupActions)
  const assignSelfButtonHtml = renderAssignSelfButtonHtml(pr)
  // 右側に出すボタンがないときは、空の行をカードに残さない
  const cardRightActionsHtml =
    assignSelfButtonHtml || setupHtml
      ? `<div class="badges-row card-actions">${assignSelfButtonHtml}${setupHtml}</div>`
      : ''

  return `
    <article class="pr-card ${prCardStateClass(pr, isKbdFocused)}" data-card-pr="${esc(pr.key)}">
      <div class="pr-card-top pr-card-head">
        <div class="badges-row">
          ${renderPrStateIconHtml(pr)}
          <span class="pr-repo-num">${esc(pr.repo)} #${pr.number}</span>
          ${placement ? `<span class="pill neutral" title="${esc(stackTooltip(placement))}">スタックドPR ${placement.position}/${placement.size}</span>` : ''}
          ${renderPrCardTopPillsHtml(pr)}
        </div>
        ${renderPrTimesHtml(pr)}
      </div>

      <button type="button" class="pr-title-btn" data-action="open-pr" data-pr="${esc(pr.key)}">${esc(pr.title)}</button>

      <div class="pr-meta-line">
        <span class="author-inline">${renderAvatarImg(pr.authorLogin)}<span>${esc(pr.authorLogin)}</span></span>
        <span>+${pr.additions} / -${pr.deletions} (${pr.changedFiles})</span>
        ${pr.unresolvedThreadCount > 0 ? `<span class="pill warning">未解決 ${pr.unresolvedThreadCount}</span>` : ''}
        ${decisionBadge ? `<span class="pill ${decisionBadge.tone}">${esc(decisionBadge.label)}</span>` : ''}
        ${ciBadge ? `<span class="pill ${ciBadge.tone}">${esc(ciBadge.label)}</span>` : ''}
        ${renderReleaseRequestPillHtml(pr)}
      </div>

      ${renderPrCardReviewerRowHtml(pr, viewer)}

      <div class="pr-card-top">
        <div class="badges-row">
          <button type="button" class="btn xs ghost" data-action="run-ai" data-pr="${esc(pr.key)}" ${aiBusy ? 'disabled aria-busy="true"' : ''}>${aiBusy ? spinnerLabelHtml('AI解析中...') : 'AIチェック'}</button>
        </div>
        ${cardRightActionsHtml}
      </div>
    </article>
  `
}

/**
 * スタックの 2 番目以降の PR を、番号とスリムなカードで返す。
 *
 * レビューするのは基本的に 1 番目だけなので、レビュアーの行と、AI チェック・レビュアーのセット・PR のオープンのボタンは表示しない。
 * AI チェックとレビュアーの設定は PR の詳細からも行える。PR のオープンのボタンは、前の PR がマージされて 1 番目になると表示される。
 * 「自分アサイン」は詳細になく、順番に関係なく使うので、ここに残す。
 * 作成者は lead と違うときだけ、CI は失敗したときだけ表示する。
 */
function renderStackFollowerHtml(
  { pr, placement }: StackedPrGroup['followers'][number],
  lead: PrSummaryCard,
  isKbdFocused: boolean
): string {
  const ciBadge = ciBadgeInfo(pr.ciState)
  const decisionBadge = reviewDecisionBadgeInfo(pr.reviewDecision)
  const assignSelfButtonHtml = renderAssignSelfButtonHtml(pr)
  return `
    <div class="pr-stack-row">
      <span class="pr-stack-node" role="img" aria-label="スタックド PR の ${placement.position} 番目" title="${esc(stackTooltip(placement))}">${placement.position}</span>
      <article class="pr-card slim ${prCardStateClass(pr, isKbdFocused)}" data-card-pr="${esc(pr.key)}">
        <div class="pr-card-top pr-card-head">
          <div class="badges-row">
            ${renderPrStateIconHtml(pr)}
            <span class="pr-repo-num">#${pr.number}</span>
            ${pr.authorLogin !== lead.authorLogin ? `<span class="author-inline">${renderAvatarImg(pr.authorLogin)}<span>${esc(pr.authorLogin)}</span></span>` : ''}
            ${renderPrCardTopPillsHtml(pr)}
            ${pr.unresolvedThreadCount > 0 ? `<span class="pill warning">未解決 ${pr.unresolvedThreadCount}</span>` : ''}
            ${decisionBadge && pr.reviewDecision !== 'REVIEW_REQUIRED' ? `<span class="pill ${decisionBadge.tone}">${esc(decisionBadge.label)}</span>` : ''}
            ${ciBadge?.tone === 'danger' ? `<span class="pill danger">${esc(ciBadge.label)}</span>` : ''}
            ${renderReleaseRequestPillHtml(pr)}
          </div>
          ${renderPrTimesHtml(pr)}
        </div>
        <button type="button" class="pr-title-btn" data-action="open-pr" data-pr="${esc(pr.key)}" title="${esc(pr.title)}">${esc(pr.title)}</button>
        ${assignSelfButtonHtml ? `<div class="badges-row">${assignSelfButtonHtml}</div>` : ''}
      </article>
    </div>
  `
}

function renderPrListHtml(snap: DashboardSnapshot, groups: StackedPrGroup[]): string {
  const kbdPrKey = toDisplayOrder(groups)[state.kbdPrIndex]?.key
  return groups
    .map(({ lead, followers }) => {
      const leadHtml = renderPrCardHtml(
        lead,
        getReviewerSetupActions(snap, lead.pr),
        lead.pr.key === kbdPrKey
      )
      if (followers.length === 0) return leadHtml
      const followersHtml = followers
        .map((item) => renderStackFollowerHtml(item, lead.pr, item.pr.key === kbdPrKey))
        .join('')
      return `<div class="pr-stack" role="group" aria-label="#${lead.pr.number} からのスタックド PR">${leadHtml}${followersHtml}</div>`
    })
    .join('')
}

function buildLeftListContentHtml(snap: DashboardSnapshot): string {
  const activeTab = getEffectiveLeftTab(snap)

  if (activeTab === 'inbox') {
    const groups = getVisibleStackGroups(snap)
    const toggleCounts = countInboxTogglePrs(snap.prs, state.prefs)
    return groups.length === 0
      ? `<div class="empty-box">
          <div>表示対象のレビュー依頼 PR はありません</div>
          <div class="pr-repo-num">承認済み (${toggleCounts.approvedByMeCount}件) や下書き (${toggleCounts.draftCount}件) は上のトグルから表示できます。</div>
        </div>`
      : renderPrListHtml(snap, groups)
  }

  if (activeTab === 'mine') {
    const groups = getVisibleStackGroups(snap)
    if (groups.length === 0) {
      // リリース申請中の PR は「リリース申請中」タブに分けたので、ここが空でも自分の PR が残っていることがある
      const releaseCount = filterReleaseRequestedPrs(snap.prs, '').length
      return `<div class="empty-box">
          <div>${releaseCount > 0 ? 'リリース申請していない自分の Open PR はありません' : '自分が作成した Open PR はありません'}</div>
          ${releaseCount > 0 ? `<div class="pr-repo-num">リリース申請中の ${releaseCount}件は「リリース申請中」タブにあります。</div>` : ''}
        </div>`
    }
    return renderPrListHtml(snap, groups)
  }

  if (activeTab === 'release') {
    const groups = getVisibleStackGroups(snap)
    // このタブは申請中の PR が 1 件以上あるときだけ出るので、空になるのは検索で絞り込んだときだけ
    return groups.length === 0
      ? `<div class="empty-box"><div>検索条件に合うリリース申請中の PR はありません</div></div>`
      : renderPrListHtml(snap, groups)
  }

  return renderPresetsAndNotificationsHtml(snap)
}

function renderPresetsAndNotificationsHtml(snap: DashboardSnapshot): string {
  const repoOptions = snap.monitoredRepos
    .map(
      (r) =>
        `<option value="${esc(r)}" ${state.presetRepo === r ? 'selected' : ''}>${esc(r)}</option>`
    )
    .join('')

  const presetRows = snap.presets
    .map(
      (p) => `
      <div class="pr-card">
        <div class="pr-card-top">
          <div class="badges-row">
            <span class="pill accent">${esc(p.repo)}</span>
            <strong>${esc(p.label)}</strong>
          </div>
          <div class="badges-row">
            <button
              type="button"
              class="btn xs"
              data-action="open-preset-member-picker"
              data-preset="${esc(p.id)}"
              ${actionBusyAttrs(presetSaveActionKey(p.id))}
            >${actionLabelHtml(presetSaveActionKey(p.id), 'メンバー検索で編集')}</button>
            <button type="button" class="btn xs ghost" data-action="delete-preset" data-preset="${esc(p.id)}"${actionBusyAttrs(`delete-preset:${p.id}`)}>${actionLabelHtml(`delete-preset:${p.id}`, '削除')}</button>
          </div>
        </div>
        <div class="badges-row">
          ${p.reviewers.map((r) => `<span class="reviewer-chip">${renderAvatarImg(r)}<span>${esc(r)}</span></span>`).join('')}
        </div>
      </div>
    `
    )
    .join('')

  const notifRows =
    snap.notifications.length === 0
      ? `<div class="pr-repo-num">通知履歴はまだありません。</div>`
      : snap.notifications
          .slice(0, 30)
          .map(
            (n) => `
          <div class="pr-card notification-card ${!n.read ? 'unread' : ''} ${state.openedNotification?.item.id === n.id ? 'selected' : ''}" data-action="open-notification" data-notification="${esc(n.id)}">
            <div class="pr-card-top">
              <div class="badges-row">
                ${!n.read ? `<span class="pill unread-label">新着</span>` : ''}
                <span class="pr-repo-num">${esc(n.repo)} #${n.prNumber}</span>
              </div>
              <span class="pr-repo-num">${esc(formatRelativeTime(n.createdAt))}</span>
            </div>
            <div>${esc(n.summary)}</div>
            ${
              n.preview
                ? `<div class="notification-preview">${esc(n.preview.text)}${n.preview.location ? ` <span class="pr-repo-num">${esc(n.preview.location)}</span>` : ''}</div>`
                : ''
            }
            <button type="button" class="pr-title-btn" data-action="open-notification" data-notification="${esc(n.id)}">${esc(n.prTitle)}</button>
          </div>
        `
          )
          .join('')

  return `
    <div class="section-card">
      <h3 class="section-card-title">リポジトリ別デフォルトレビュアー設定</h3>
      <div class="pr-repo-num">GitHub と同じメンバー検索 UI（キーボード ↑↓ / Enter / Esc 対応）でリポジトリのデフォルトレビュアーを設定できます。</div>
      <div class="form-field">
        <label class="form-label">対象リポジトリ</label>
        <select id="preset-repo-select" class="select-input">
          ${repoOptions}
          <option value="*" ${state.presetRepo === '*' ? 'selected' : ''}>* (全リポジトリ共通)</option>
        </select>
      </div>
      <div class="form-field">
        <label class="form-label">プリセット名</label>
        <input id="preset-label-input" class="text-input" type="text" value="${esc(state.presetLabel)}" placeholder="デフォルトレビュアー" />
      </div>
      <div class="badges-row">
        <button
          type="button"
          class="btn primary"
          data-action="open-new-preset-picker"
          ${actionBusyAttrs(presetSaveActionKey(null))}
        >${actionLabelHtml(presetSaveActionKey(null), 'メンバーを検索して設定 ⚙')}</button>
      </div>
      ${presetRows}
    </div>

    <div class="section-card">
      <div class="pr-card-top">
        <h3 class="section-card-title">通知・アクティビティ履歴</h3>
        ${snap.unreadTotal > 0 || isActionPending('mark-all-read') ? `<button type="button" class="btn xs" data-action="mark-all-read"${actionBusyAttrs('mark-all-read')}>${actionLabelHtml('mark-all-read', 'すべて既読にする')}</button>` : ''}
      </div>
      ${notifRows}
    </div>
  `
}

// 「設定・通知」タブの歯車アイコン。タブの文字色に合わせるため currentColor で描く。
// ラベルは button の aria-label と title に持たせるので、アイコン自体は読み上げの対象から外す。
const SETTINGS_GEAR_ICON_SVG = `<svg class="nav-tab-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>`

/** タブと、「レビュー依頼」タブのトグルを返す。どちらも件数を含むので、一覧と一緒に更新する。 */
function renderLeftListHeadHtml(snap: DashboardSnapshot): string {
  const badges = computeTabBadges(snap.prs, state.prefs)
  const toggleCounts = countInboxTogglePrs(snap.prs, state.prefs)
  const renderBadge = (badge: TabBadge): string => renderCountCircle(badge.count, badge.hasUnread)
  const notifBadgeHtml = snap.unreadTotal > 0 ? renderCountCircle(snap.unreadTotal, true) : ''

  const activeTab = getEffectiveLeftTab(snap)
  // 「リリース申請中」タブは、申請中の PR が 1 件以上あるときだけ DOM に出す。
  // 検索の絞り込みでは判定しないので、検索中にタブが消えることはない。
  const showReleaseTab = hasReleaseRequestedPrs(snap.prs)
  // 幅が狭いときは CSS のコンテナクエリで短いラベル（申請中）に切り替える。
  // 読み上げとツールチップには、常に正式な名前を出す。
  const releaseTabHtml = showReleaseTab
    ? `
        <button type="button" class="nav-tab ${activeTab === 'release' ? 'active' : ''}" data-action="switch-tab" data-tab="release" aria-label="リリース申請中" title="リリース申請中">
          <span class="nav-tab-label"><span class="label-long">リリース申請中</span><span class="label-short">申請中</span></span>${renderBadge(badges.release)}
        </button>`
    : ''

  const filterBar =
    activeTab === 'inbox'
      ? `
      <div class="filter-bar">
        <button type="button" class="filter-toggle ${state.prefs.includeApprovedByMe ? 'active' : ''}" data-action="toggle-approved">
          ${state.prefs.includeApprovedByMe ? '✓ 承認済' : '承認済'} (${toggleCounts.approvedByMeCount})
        </button>
        <button type="button" class="filter-toggle ${state.prefs.includeDrafts ? 'active' : ''}" data-action="toggle-drafts">
          ${state.prefs.includeDrafts ? '✓ 下書き' : '下書き'} (${toggleCounts.draftCount})
        </button>
      </div>
    `
      : ''

  return `
      <nav class="nav-tabs" aria-label="PR メニュー">
        <button type="button" class="nav-tab ${activeTab === 'inbox' ? 'active' : ''}" data-action="switch-tab" data-tab="inbox">
          <span class="nav-tab-label">レビュー依頼</span>${renderBadge(badges.inbox)}
        </button>
        <button type="button" class="nav-tab ${activeTab === 'mine' ? 'active' : ''}" data-action="switch-tab" data-tab="mine">
          <span class="nav-tab-label">自分の PR</span>${renderBadge(badges.mine)}
        </button>${releaseTabHtml}
        <button type="button" class="nav-tab icon-tab ${activeTab === 'presets' ? 'active' : ''}" data-action="switch-tab" data-tab="presets" aria-label="設定・通知" title="設定・通知">
          ${SETTINGS_GEAR_ICON_SVG}${notifBadgeHtml}
        </button>
      </nav>

      ${filterBar}

  `
}

function renderLeftColumnHtml(snap: DashboardSnapshot): string {
  const inboxBadge = computeTabBadges(snap.prs, state.prefs).inbox
  const pollMin = Math.round((snap.settings.pollIntervalSeconds || 180) / 60)
  const rateText =
    typeof snap.rateLimitRemaining === 'number' ? ` · API残 ${snap.rateLimitRemaining}` : ''

  return `
    <aside class="col-left" id="left-pane">
      <div class="rail-bar">
        <button type="button" class="btn xs" data-action="toggle-left-rail" title="PR 一覧を展開">»</button>
        ${renderCountCircle(inboxBadge.count, inboxBadge.hasUnread)}
      </div>

      <div class="left-controls">
        <input
          id="search-input"
          class="search-input"
          type="search"
          placeholder="絞り込み... (↑↓ / Enter で選択)"
          value="${esc(state.searchQuery)}"
        />
        ${
          state.layoutMode !== 'xs'
            ? `<button type="button" class="btn xs ghost" data-action="toggle-left-rail" title="左リストを折りたたむ">«</button>`
            : ''
        }
      </div>

      <div class="left-list-head" id="left-list-head">
        ${renderLeftListHeadHtml(snap)}
      </div>

      <div class="left-scroll" id="left-scroll">
        ${buildLeftListContentHtml(snap)}
      </div>

      <footer class="left-footer">
        <div>監視 ${pollMin}分間隔 · ${snap.monitoredRepos.length} repos${rateText}${snap.lastSyncedAt ? ` · ${esc(formatRelativeTime(snap.lastSyncedAt))}` : ''}</div>
      </footer>
    </aside>
  `
}

// --------------------------------------------------------------------------- Center Column (Tree + Continuous Syntax-Highlighted Diff)

function flattenFilesInTreeOrder(nodes: FileTreeNode[], out: PrChangedFile[] = []): PrChangedFile[] {
  for (const n of nodes) {
    if (n.kind === 'file') out.push(n.file)
    else flattenFilesInTreeOrder(n.children, out)
  }
  return out
}

function collectAllDirPaths(nodes: FileTreeNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (node.kind === 'dir') {
      out.push(node.fullPath)
      collectAllDirPaths(node.children, out)
    }
  }
  return out
}

function renderFileStatusMiniTag(status: string): string {
  const lower = status.toLowerCase()
  if (lower === 'added') return `<span class="ft-status-tag added">A</span>`
  if (lower === 'removed') return `<span class="ft-status-tag removed">D</span>`
  if (lower === 'renamed') return `<span class="ft-status-tag">R</span>`
  return ''
}

function renderDiffTreeNodesHtml(
  nodes: FileTreeNode[],
  activeFilename: string,
  depth = 0
): string {
  return nodes
    .map((node) => {
      if (node.kind === 'dir') {
        const isCollapsed = state.collapsedDiffDirs.has(node.fullPath)
        const padLeft = 6 + depth * 11
        return `
          <button
            type="button"
            class="ft-dir-btn"
            style="padding-left: ${padLeft}px"
            data-action="toggle-diff-dir"
            data-dir="${esc(node.fullPath)}"
            title="${esc(node.fullPath)}"
          >
            <span class="ft-chevron">${isCollapsed ? '▸' : '▾'}</span>
            ${renderFolderIconSvg(!isCollapsed)}
            <span class="ft-dir-name">${esc(node.name)}</span>
            <span class="ft-dir-count">${node.fileCount}</span>
          </button>
          ${isCollapsed ? '' : renderDiffTreeNodesHtml(node.children, activeFilename, depth + 1)}
        `
      }

      const f = node.file
      const isActive = f.filename === activeFilename
      const padLeft = 14 + depth * 11
      return `
        <button
          type="button"
          class="ft-file-btn ${isActive ? 'active' : ''}"
          style="padding-left: ${padLeft}px"
          data-action="jump-diff-file"
          data-file="${esc(f.filename)}"
          title="${esc(f.filename)} (+${f.additions} / -${f.deletions})"
        >
          ${renderFileIconByKindSvg(node.iconKind)}
          <span class="ft-file-name">${esc(node.name)}</span>
          <span class="ft-file-stat">
            ${renderFileStatusMiniTag(f.status)}
            <span class="ft-add">+${f.additions}</span>
            <span class="ft-del">-${f.deletions}</span>
          </span>
        </button>
      `
    })
    .join('')
}

function renderInlineThreadHtml(
  thread: PrReviewThread,
  adviceViews: Map<string, AdviceView>,
  lang: SyntaxLanguage
): string {
  const adviceView = adviceViews.get(thread.id)
  const draft = state.threadReplyDrafts[thread.id] ?? ''
  const resolveChecked = Boolean(state.threadResolveFlags[thread.id])
  const resolveKey = `resolve-thread:${thread.id}`
  const replyKey = `reply-thread:${thread.id}`
  const isOverviewExpanded = state.expandedOverviewKeys.has(`thread:${thread.id}`)
  const isCollapsedResolved = thread.isResolved && !isOverviewExpanded
  // 自分の PR に自分が書いた解説は読み返す必要がないため、解決済みと同じく 1 行に畳んでおく
  const isSelfNote =
    !thread.isResolved && state.detail !== null && isAuthorSelfExplanatoryThread(thread, state.detail)

  if (isSelfNote && !isOverviewExpanded) {
    const firstAuthor = thread.comments[0]?.authorLogin || 'author'
    return `
      <div class="d-inter">
        <div class="pr-card-top">
          <span class="pr-repo-num">📝 自分の解説コメント (@${esc(firstAuthor)}${
            thread.comments.length > 1 ? ` · ${thread.comments.length}件` : ''
          })</span>
          <div class="badges-row">
            <button type="button" class="btn xs ghost" data-action="toggle-ov-expand" data-ov-key="thread:${esc(thread.id)}">開く</button>
          </div>
        </div>
      </div>
    `
  }

  if (isCollapsedResolved) {
    const firstAuthor = thread.comments[0]?.authorLogin || 'reviewer'
    return `
      <div class="d-inter">
        <div class="pr-card-top">
          <span class="pr-repo-num">✓ 解決済みスレッド (@${esc(firstAuthor)} ほか ${thread.comments.length}件)</span>
          <div class="badges-row">
            <button type="button" class="btn xs ghost" data-action="toggle-ov-expand" data-ov-key="thread:${esc(thread.id)}">開く</button>
            ${
              thread.viewerCanUnresolve !== false
                ? `<button type="button" class="btn xs ghost" data-action="set-thread-resolved" data-thread="${esc(thread.id)}" data-resolved="0"${actionBusyAttrs(resolveKey)}>${actionLabelHtml(resolveKey, 'Unresolve')}</button>`
                : ''
            }
          </div>
        </div>
      </div>
    `
  }

  const commentsHtml = thread.comments
    .map(
      (c) => `
        <div style="display:flex;flex-direction:column;gap:5px;padding-bottom:6px;border-bottom:1px solid var(--border-subtle)">
          <div class="pr-card-top">
            <span class="author-inline">${renderAvatarImg(c.authorLogin)}<span>${esc(c.authorLogin)}</span></span>
            <span class="pr-repo-num">${esc(formatRelativeTime(c.createdAt))}</span>
          </div>
          <div class="md-prose">${renderSafeMarkdownHtml(c.body, lang)}</div>
        </div>
      `
    )
    .join('')

  return `
    <div class="d-inter thread-box">
      <div class="pr-card-top">
        <span class="pill ${thread.isResolved ? 'success' : isSelfNote ? 'neutral' : 'warning'}">${thread.isResolved ? 'Resolved' : isSelfNote ? '解説メモ（自分）' : '未解決スレッド'}${thread.isOutdated ? ' (旧コード行)' : ''}</span>
        <div class="badges-row">
          ${
            isSelfNote
              ? `<button type="button" class="btn xs ghost" data-action="toggle-ov-expand" data-ov-key="thread:${esc(thread.id)}">閉じる</button>`
              : ''
          }
          ${
            thread.isResolved
              ? thread.viewerCanUnresolve !== false
                ? `<button type="button" class="btn xs ghost" data-action="set-thread-resolved" data-thread="${esc(thread.id)}" data-resolved="0"${actionBusyAttrs(resolveKey)}>${actionLabelHtml(resolveKey, 'Unresolve')}</button>`
                : ''
              : thread.viewerCanResolve !== false
                ? `<button type="button" class="btn xs ghost" data-action="set-thread-resolved" data-thread="${esc(thread.id)}" data-resolved="1"${actionBusyAttrs(resolveKey)}>${actionLabelHtml(resolveKey, 'Resolve のみ実行')}</button>`
                : ''
          }
        </div>
      </div>
      ${commentsHtml}
      ${renderAdviceBriefHtml(thread.id, adviceView, lang)}
      ${
        thread.viewerCanReply !== false && !isReplyOnlyInAdvice(thread.id, adviceView)
          ? `
            <textarea class="textarea-input" rows="2" data-thread-input="${esc(thread.id)}" placeholder="スレッドへ返信...">${esc(draft)}</textarea>
            <div class="pr-card-top">
              ${
                !thread.isResolved && thread.viewerCanResolve !== false
                  ? `<label class="author-inline">
                      <input type="checkbox" data-thread-resolve="${esc(thread.id)}" ${resolveChecked ? 'checked' : ''} />
                      <span class="pr-repo-num">返信と同時に Resolve</span>
                    </label>`
                  : `<span></span>`
              }
              <div class="badges-row">
                ${flashPillHtml(`format-thread:${thread.id}`, '整形しました')}
                <button type="button" class="btn xs ghost" data-action="format-thread-draft" data-thread="${esc(thread.id)}">句点整形</button>
                <button type="button" class="btn xs primary" data-action="send-thread-reply" data-thread="${esc(thread.id)}"${actionBusyAttrs(replyKey)}>${actionLabelHtml(replyKey, '返信')}</button>
              </div>
            </div>
          `
          : ''
      }
    </div>
  `
}

function renderCenterDiffColumnHtml(
  detail: PrDetailData,
  analysis: AiPrAnalysisResult | null,
  inlineNotes: AiInlineNote[]
): string {
  const treeNodes = buildCompactedFileTree(detail.files)
  const orderedFiles = flattenFilesInTreeOrder(treeNodes)
  const allDirs = collectAllDirPaths(treeNodes)
  const allDirsCollapsed =
    allDirs.length > 0 && allDirs.every((d) => state.collapsedDiffDirs.has(d))

  const activeFile =
    orderedFiles.find((f) => f.filename === state.activeDiffFile) ?? orderedFiles[0]

  const prKey = detail.summary.key
  const stackItems = getStackForPr(prKey)
  const adviceViews = getAdviceViews(detail)

  const notesByRowKey = new Map<string, AiInlineNote[]>()
  for (const n of inlineNotes) {
    if (n.anchor.status === 'unresolved' || n.anchor.line <= 0) continue
    const side: 'LEFT' | 'RIGHT' = n.anchor.side === 'old' ? 'LEFT' : 'RIGHT'
    const rk = `${n.file}::${side}::${n.anchor.line}`
    const arr = notesByRowKey.get(rk) ?? []
    arr.push(n)
    notesByRowKey.set(rk, arr)
  }

  const knownFileSet = new Set(detail.files.map((f) => f.filename))
  const threadsByRowKey = new Map<string, PrReviewThread[]>()
  const outdatedThreadsByFile = new Map<string, PrReviewThread[]>()
  const allThreadsByFile = new Map<string, PrReviewThread[]>()
  const orphanThreads: PrReviewThread[] = []

  // AI レビューのトリガーコメント（`!ai review` など）は読む内容がないため、コメント履歴と同じく差分ペインにも出さない。
  // トリガーしかないスレッドはスレッドごと外し、ほかのコメントと混ざっているスレッドはトリガーだけを取り除く
  const diffThreads: PrReviewThread[] = []
  for (const rawThread of detail.reviewThreads) {
    const stripped = stripCiAiTriggerComments(rawThread)
    if (rawThread.comments.length > 0 && stripped.comments.length === 0) continue
    diffThreads.push(stripped)
  }

  // 自分の解説スレッドは GitHub 上では未解決でも、対応が要る指摘ではないので「未解決のみ」から外す
  const selfNoteThreadIds = new Set<string>()
  for (const t of diffThreads) {
    if (!t.isResolved && isAuthorSelfExplanatoryThread(t, detail)) selfNoteThreadIds.add(t.id)
  }
  const actionableUnresolvedCount = diffThreads.filter(
    (t) => !t.isResolved && !selfNoteThreadIds.has(t.id)
  ).length

  for (const t of diffThreads) {
    if (state.unresolvedOnly && (t.isResolved || selfNoteThreadIds.has(t.id))) continue
    if (!t.path || !knownFileSet.has(t.path)) {
      orphanThreads.push(t)
      continue
    }
    const perFile = allThreadsByFile.get(t.path) ?? []
    perFile.push(t)
    allThreadsByFile.set(t.path, perFile)

    if (!t.line || t.line <= 0 || t.isOutdated) {
      const arr = outdatedThreadsByFile.get(t.path) ?? []
      arr.push(t)
      outdatedThreadsByFile.set(t.path, arr)
      continue
    }
    const side: 'LEFT' | 'RIGHT' = t.diffSide === 'LEFT' ? 'LEFT' : 'RIGHT'
    const rk = `${t.path}::${side}::${t.line}`
    const arr = threadsByRowKey.get(rk) ?? []
    arr.push(t)
    threadsByRowKey.set(rk, arr)
  }

  const stackByRowKey = new Map<string, PendingReviewCommentItem[]>()
  for (const s of stackItems) {
    if (!s.path || !s.line || s.line <= 0) continue
    const rk = `${s.path}::${s.side}::${s.line}`
    const arr = stackByRowKey.get(rk) ?? []
    arr.push(s)
    stackByRowKey.set(rk, arr)
  }

  const fileExplainByPath = new Map<string, string>()
  for (const fe of analysis?.summary.fileExplanations ?? []) {
    const matched = resolveChangedFileByAiPath(detail.files, fe.path)
    if (matched) fileExplainByPath.set(matched.filename, fe.changeSummary)
  }

  const fileCardsHtml = orderedFiles
    .map((file) => {
      const realFileIdx = detail.files.indexOf(file)
      const isCollapsed = state.collapsedDiffFiles.has(file.filename)
      const lang = detectSyntaxLanguage(file.filename)
      const dir = dirNameOf(file.filename)
      const base = baseNameOf(file.filename)
      const aiOneLiner = fileExplainByPath.get(file.filename) || ''

      const fileThreads = allThreadsByFile.get(file.filename) ?? []
      let bodyHtml = ''
      if (isCollapsed) {
        const unresolvedHere = fileThreads.filter(
          (t) => !t.isResolved && !selfNoteThreadIds.has(t.id)
        )
        if (unresolvedHere.length > 0) {
          bodyHtml = `<div class="d-table">${unresolvedHere.map((t) => renderInlineThreadHtml(t, adviceViews, lang)).join('')}</div>`
        }
      } else {
        if (file.patchDeferred) {
          const threadsOnDeferred = fileThreads
            .map((t) => renderInlineThreadHtml(t, adviceViews, lang))
            .join('')
          bodyHtml = `
            <div style="padding:14px">
              <button type="button" class="btn xs" data-action="load-deferred-patch" data-file="${esc(file.filename)}"${actionBusyAttrs(`load-patch:${file.filename}`)}>${actionLabelHtml(`load-patch:${file.filename}`, `差分を読み込む (+${file.additions} / -${file.deletions})`)}</button>
            </div>
            ${threadsOnDeferred ? `<div class="d-table">${threadsOnDeferred}</div>` : ''}
          `
        } else if (file.patchChunks.length === 0) {
          const threadsOnBinary = fileThreads
            .map((t) => renderInlineThreadHtml(t, adviceViews, lang))
            .join('')
          bodyHtml = `
            <div style="padding:12px 14px" class="pr-repo-num">バイナリファイルまたは差分表示なしのファイルです。</div>
            ${threadsOnBinary ? `<div class="d-table">${threadsOnBinary}</div>` : ''}
          `
        } else {
          const displayItems = parseUnifiedPatchDisplayItems(file.patchChunks.join('\n'))
          const placedThreadIds = new Set<string>()

          const rowsHtml = displayItems
            .map((item) => {
              if (item.itemKind === 'hunk') {
                return `<div class="d-hunk-row">${esc(item.header)}</div>`
              }

              const side: 'LEFT' | 'RIGHT' = item.kind === 'del' ? 'LEFT' : 'RIGHT'
              const lineNo = side === 'LEFT' ? item.oldLine : item.newLine
              const rowLookupKey = `${file.filename}::${side}::${lineNo ?? 0}`
              const rowDomId =
                lineNo && lineNo > 0 ? `drow-${realFileIdx}-${side}-${lineNo}` : ''

              const isLinked = Boolean(
                state.linkedTarget &&
                  state.linkedTarget.file === file.filename &&
                  state.linkedTarget.side === side &&
                  state.linkedTarget.line === lineNo
              )

              // 1. コード行の直前に出す AI インラインロジック解説
              const notesHere = notesByRowKey.get(rowLookupKey) ?? []
              const notesHtml = notesHere
                .map(
                  (n) => `
                  <div class="d-inter ai-note">
                    <div class="d-note-title">
                      <span class="pill accent">AI解説</span>
                      <span>${esc(n.title)}</span>
                    </div>
                    <div class="md-prose">${renderRichAiProseHtml(n.explanation, lang)}</div>
                  </div>
                `
                )
                .join('')

              // 2. シンタックスハイライト済みコード行本体
              const sign = item.kind === 'add' ? '+' : item.kind === 'del' ? '-' : ' '
              const kindCls = item.kind === 'add' ? 'add' : item.kind === 'del' ? 'del' : ''
              const addCommentBtn =
                lineNo && lineNo > 0
                  ? `<button
                      type="button"
                      class="d-add-btn"
                      data-action="open-line-comment"
                      data-file="${esc(file.filename)}"
                      data-side="${side}"
                      data-line="${lineNo}"
                      title="この行へのレビューコメントをスタックに追加"
                    >+</button>`
                  : ''

              const codeRowHtml = `
                <div
                  class="d-row ${kindCls} ${isLinked ? 'is-linked' : ''}"
                  ${rowDomId ? `id="${rowDomId}"` : ''}
                >
                  <span class="d-ln">${item.oldLine ?? ''}</span>
                  <span class="d-ln">${addCommentBtn}${item.newLine ?? ''}</span>
                  <span class="d-sign">${sign}</span>
                  <span class="d-code">${highlightCodeLineHtml(item.content, lang)}</span>
                </div>
              `

              // 3. 既存スレッド（重複配置防止）
              const threadsHere = (threadsByRowKey.get(rowLookupKey) ?? []).filter((t) => {
                if (placedThreadIds.has(t.id)) return false
                placedThreadIds.add(t.id)
                return true
              })
              const threadsHtml = threadsHere
                .map((t) => renderInlineThreadHtml(t, adviceViews, lang))
                .join('')

              // 4. 送信待ちスタックコメント
              const stackedHere = stackByRowKey.get(rowLookupKey) ?? []
              const stackedHtml = stackedHere
                .map((st) => {
                  const isEditing = state.editingStackId === st.id
                  return `
                    <div class="d-inter pending-stack">
                      <div class="pr-card-top">
                        <span class="pill warning">送信待ち（スタック中）</span>
                        <div class="badges-row">
                          <button type="button" class="btn xs ghost" data-action="edit-stack-item" data-stack-id="${esc(st.id)}">編集</button>
                          <button type="button" class="btn xs ghost" data-action="remove-stack-item" data-stack-id="${esc(st.id)}">取り消す</button>
                        </div>
                      </div>
                      ${
                        isEditing
                          ? `
                            <textarea class="textarea-input" rows="3" data-stack-edit="${esc(st.id)}">${esc(state.editingStackDraft)}</textarea>
                            <div class="badges-row" style="margin-top:6px;justify-content:flex-end">
                              <button type="button" class="btn xs ghost" data-action="cancel-stack-edit">キャンセル</button>
                              <button type="button" class="btn xs primary" data-action="save-stack-edit" data-stack-id="${esc(st.id)}">更新</button>
                            </div>
                          `
                          : `<div class="md-prose" style="margin-top:4px">${renderSafeMarkdownHtml(st.body, lang)}</div>`
                      }
                    </div>
                  `
                })
                .join('')

              // 5. 新規インラインコメント入力フォーム
              const draftKey =
                lineNo && lineNo > 0
                  ? lineDraftStateKey(prKey, file.filename, side, lineNo)
                  : ''
              const draftHtml =
                draftKey && state.openLineDraftKey === draftKey
                  ? `
                    <div class="d-inter pending-stack">
                      <div class="pr-card-top" style="margin-bottom:6px">
                        <strong>${esc(base)} : L${lineNo} (${side === 'LEFT' ? '削除行' : '変更後'}) へのコメント</strong>
                        <span class="pr-repo-num">※即時送信されず送信スタックに入ります</span>
                      </div>
                      <textarea
                        class="textarea-input"
                        rows="3"
                        data-line-draft="${esc(draftKey)}"
                        placeholder="指摘や質問を入力... (⌘Enter でスタックに追加 / Esc で閉じる)"
                      >${esc(state.lineCommentDrafts[draftKey] || '')}</textarea>
                      <div class="pr-card-top" style="margin-top:6px">
                        <span class="badges-row">
                          <button type="button" class="btn xs ghost" data-action="format-line-draft" data-draft-key="${esc(draftKey)}">句点ごとに空行整形</button>
                          ${flashPillHtml(`format-line:${draftKey}`, '整形しました')}
                        </span>
                        <div class="badges-row">
                          <button type="button" class="btn xs ghost" data-action="close-line-comment">キャンセル</button>
                          <button
                            type="button"
                            class="btn xs primary"
                            data-action="stack-line-comment"
                            data-file="${esc(file.filename)}"
                            data-side="${side}"
                            data-line="${lineNo}"
                          >＋ レビュー送信スタックに追加</button>
                        </div>
                      </div>
                    </div>
                  `
                  : ''

              return `${notesHtml}${codeRowHtml}${threadsHtml}${stackedHtml}${draftHtml}`
            })
            .join('')

          // パッチ内に行一致しなかったスレッド（旧コミット行・ハンク外行）も漏れなくファイル末尾に表示する
          const unplacedList = fileThreads.filter((t) => !placedThreadIds.has(t.id))
          const outdatedHtml =
            unplacedList.length > 0
              ? unplacedList.map((t) => renderInlineThreadHtml(t, adviceViews, lang)).join('')
              : ''

          bodyHtml = `<div class="d-table">${rowsHtml}${outdatedHtml}</div>`
        }
      }

      return `
        <section class="d-file-card" id="dfile-${realFileIdx}">
          <header class="d-file-head ${isCollapsed ? 'collapsed' : ''}">
            <div class="d-file-head-left" data-action="toggle-diff-file" data-file="${esc(file.filename)}">
              <span class="ft-chevron">${isCollapsed ? '▸' : '▾'}</span>
              ${renderFileTypeIconSvg(file.filename)}
              <span class="d-file-path">
                ${dir ? `<span style="color:var(--fg-faint)">${esc(dir)}/</span>` : ''}<strong style="color:var(--fg-strong)">${esc(base)}</strong>
              </span>
              ${renderFileStatusMiniTag(file.status)}
              <span class="ft-file-stat">
                <span class="ft-add">+${file.additions}</span>
                <span class="ft-del">-${file.deletions}</span>
              </span>
            </div>
            <div class="badges-row">
              ${aiOneLiner ? `<span class="d-file-ai-summary" title="${esc(aiOneLiner)}">${esc(aiOneLiner)}</span>` : ''}
              ${
                isCollapsed
                  ? `<button type="button" class="btn xs" data-action="toggle-diff-file" data-file="${esc(file.filename)}">差分を展開</button>`
                  : ''
              }
            </div>
          </header>
          ${bodyHtml}
        </section>
      `
    })
    .join('')

  return `
    <section class="pane-upper-code">
      <div class="center-toolbar">
        <div class="center-toolbar-left">
          <button type="button" class="btn xs" data-action="toggle-tree-popover">
            ☰ ファイル (${detail.files.length}) ${state.treeOpen ? '▴' : '▾'}
          </button>
          <button type="button" class="filter-toggle ${state.unresolvedOnly ? 'active' : ''}" data-action="toggle-unresolved">
            ${state.unresolvedOnly ? '✓ 未解決スレッドのみ' : '未解決のみ'} (${actionableUnresolvedCount})
          </button>
        </div>
        <div class="center-toolbar-right">
          <button type="button" class="filter-toggle ${state.prefs.showAiNotes ? 'active' : ''}" data-action="toggle-ai-notes">
            ${state.prefs.showAiNotes ? '✓ AIインライン解説' : 'AIインライン解説'}
          </button>
          <button type="button" class="filter-toggle ${state.prefs.wrapDiff ? 'active' : ''}" data-action="toggle-diff-wrap">
            ${state.prefs.wrapDiff ? '✓ 折り返し' : '折り返し'}
          </button>
        </div>
      </div>

      <div class="center-body">
        <nav class="center-tree-pane">
          <div class="ft-header">
            <span>ディレクトリ構造</span>
            ${
              allDirs.length > 0
                ? `<button type="button" class="btn xs ghost" data-action="toggle-all-diff-dirs">${allDirsCollapsed ? '展開' : '折りたたむ'}</button>`
                : ''
            }
          </div>
          <div class="center-tree-scroll" id="center-tree-scroll">
            ${renderDiffTreeNodesHtml(treeNodes, activeFile?.filename || '')}
          </div>
        </nav>

        <div class="center-diff-scroll" id="center-diff-scroll">
          ${
            orphanThreads.length > 0
              ? `<section class="d-file-card">
                  <header class="d-file-head"><strong>旧ファイルパス・差分外のスレッド (${orphanThreads.length}件)</strong></header>
                  <div class="d-table">${orphanThreads.map((t) => renderInlineThreadHtml(t, adviceViews, 'ruby')).join('')}</div>
                </section>`
              : ''
          }
          ${fileCardsHtml || `<div class="empty-box">変更ファイルがありません</div>`}
        </div>
      </div>
    </section>
  `
}

// --------------------------------------------------------------------------- Right Column (2-Min Summary + Verdict/5-Axes/Findings + Stack Submit)

function renderDiffSnippetHtml(snippet: DiffSnippetWindow, lang: SyntaxLanguage): string {
  const rowsHtml = snippet.rows
    .map((r) => {
      const lineNo = r.newLine ?? r.oldLine ?? ''
      const sign = r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' '
      const kindCls = r.kind === 'add' ? 'add' : r.kind === 'del' ? 'del' : ''
      const focusCls = r.isFocus ? 'is-focus' : ''
      return `<div class="ov-snippet-row ${kindCls} ${focusCls}"><span class="ov-snippet-gutter">${lineNo}</span><span class="ov-snippet-sign">${sign}</span><span>${highlightCodeLineHtml(r.content, lang)}</span></div>`
    })
    .join('')
  return `<div class="ov-snippet-box">${rowsHtml}</div>`
}

function renderRightSummaryTabHtml(
  detail: PrDetailData,
  analysis: AiPrAnalysisResult | null,
  dominantLang: SyntaxLanguage
): string {
  const prKey = detail.summary.key
  const renderedPrBody = renderSafeMarkdownHtml(detail.body, dominantLang)

  if (!analysis) {
    const runAiKey = `run-ai:${prKey}`
    const activeJob =
      state.job && state.job.prKey === prKey
        ? state.job
        : state.snapshot?.activeJobs.find((j) => j.prKey === prKey) ?? null
    const isJobActive = Boolean(
      activeJob && activeJob.stage !== 'completed' && activeJob.stage !== 'failed'
    )
    const isAiRunning =
      isJobActive ||
      detail.summary.aiStatus === 'running' ||
      detail.summary.aiStatus === 'queued' ||
      isActionPending(runAiKey)
    // 未実行の案内のすぐ下に実行ボタンを置く。ヘッダーのボタンを探させると、どこから始めるのかが伝わらない
    const aiCtaHtml = isAiRunning
      ? `<div class="ai-cta running" role="status">
          <div class="ai-cta-text">
            <strong class="ai-cta-title">${spinnerLabelHtml(
              `AI レビュー実行中: ${(isJobActive && activeJob?.stageLabel) || '差分と仕様を解析しています...'}`
            )}</strong>
            <div class="ai-cta-desc">完了すると、この欄に要約と 5 観点チェックの結果が表示されます。</div>
          </div>
          <button type="button" class="btn primary ai-cta-btn" disabled aria-busy="true">AI 解析中...</button>
        </div>`
      : `<div class="ai-cta">
          <div class="ai-cta-text">
            <strong class="ai-cta-title">AI 自動チェック未実行</strong>
            <div class="ai-cta-desc">2分で読める要約・5観点チェック・見るべき指摘（返信案つき）・コード上のインライン解説を生成します。</div>
          </div>
          <button type="button" class="btn primary ai-cta-btn" data-action="run-ai" data-pr="${esc(prKey)}" data-refresh-notion="1"${actionBusyAttrs(runAiKey)}>${actionLabelHtml(runAiKey, '✦ AI レビューを実行')}</button>
        </div>`
    return `
      <div class="rbox">
        <div class="rbox-eyebrow"><span>この PR で何をやったのか</span></div>
        <h3 class="what-lead">${esc(detail.summary.title)}</h3>
        ${aiCtaHtml}
      </div>
      <div class="rbox">
        <div class="rbox-eyebrow"><span>PR 本文 (Description)</span></div>
        ${renderedPrBody ? `<div class="md-prose pr-body-prose">${renderedPrBody}</div>` : '<div class="pr-repo-num">(本文なし)</div>'}
      </div>
    `
  }

  const vm = toAnalysisViewModel(analysis, detail.summary, detail.files)
  const stack = getStackForPr(prKey)

  const mustLookFindings = analysis.overallVerdict.findings.filter(
    (f) => f.severity === 'critical' || f.severity === 'warning'
  )
  const infoFindings = analysis.overallVerdict.findings.filter((f) => f.severity === 'info')

  // how の各ステップに対応するインラインノートがあれば「コードで見る →」リンクを添える
  const noteByHowIdx = new Map<number, AiInlineNote>()
  for (const n of vm.inlineNotes) {
    if (n.howIndex >= 0 && n.anchor.status !== 'unresolved' && !noteByHowIdx.has(n.howIndex)) {
      noteByHowIdx.set(n.howIndex, n)
    }
  }

  // 枠1（最上部）: この PR でそもそも何をやったのか
  const whatBoxHtml = `
    <section class="rbox">
      <div class="rbox-eyebrow">
        <span>この PR でそもそも何をやったのか</span>
        ${
          vm.format === 'legacy'
            ? `<button type="button" class="btn xs ghost" data-action="run-ai" data-pr="${esc(prKey)}" title="新しい簡潔形式と5観点チェックで再生成"${actionBusyAttrs(`run-ai:${prKey}`)}>${actionLabelHtml(`run-ai:${prKey}`, '新形式で再生成 ↻')}</button>`
            : ''
        }
      </div>
      <h3 class="what-lead">${esc(vm.plain.what)}</h3>

      ${
        vm.plain.why.length > 0
          ? `
            <div class="what-sec">
              <span class="what-sec-label">背景・なぜやるのか</span>
              <ul class="what-sentences plain-ul ${vm.clampProse ? 'is-clamped' : ''}">
                ${vm.plain.why.map((s) => `<li>${renderRichAiProseHtml(s, dominantLang)}</li>`).join('')}
              </ul>
            </div>
          `
          : ''
      }

      ${
        vm.plain.how.length > 0
          ? `
            <div class="what-sec">
              <span class="what-sec-label">やったこと（仕組みの流れ）</span>
              <ol class="what-sentences ${vm.clampProse ? 'is-clamped' : ''}">
                ${vm.plain.how
                  .map((s, idx) => {
                    const linkedNote = noteByHowIdx.get(idx)
                    const jumpBtn = linkedNote
                      ? ` <button type="button" class="btn xs ghost" data-action="reveal-diff-line" data-file="${esc(linkedNote.file)}" data-side="${linkedNote.anchor.side === 'old' ? 'LEFT' : 'RIGHT'}" data-line="${linkedNote.anchor.line}">コードで見る →</button>`
                      : ''
                    return `<li>${renderRichAiProseHtml(s, dominantLang)}${jumpBtn}</li>`
                  })
                  .join('')}
              </ol>
            </div>
          `
          : ''
      }

      ${
        vm.plain.impact.length > 0
          ? `
            <div class="what-sec">
              <span class="what-sec-label">影響範囲</span>
              <ul class="what-sentences plain-ul ${vm.clampProse ? 'is-clamped' : ''}">
                ${vm.plain.impact.map((s) => `<li>${renderRichAiProseHtml(s, dominantLang)}</li>`).join('')}
              </ul>
            </div>
          `
          : ''
      }
    </section>
  `

  // 5観点マトリクス
  const perspectivesHtml = vm.perspectives
    ? `
      <div class="persp-table">
        ${PERSPECTIVE_ORDER.map(({ key, shortLabel, label }) => {
          const check = vm.perspectives![key]
          const pres = perspectiveStatusPresentation(check)
          const pKey = `persp:${key}`
          const isOpen = state.expandedOverviewKeys.has(pKey)
          return `
            <div class="persp-row-wrap">
              <button type="button" class="persp-row" data-action="toggle-ov-expand" data-ov-key="${pKey}" title="${esc(label)}">
                <span class="persp-name">
                  <span class="ft-chevron">${isOpen ? '▾' : '▸'}</span>
                  <span>${esc(shortLabel)}</span>
                </span>
                <span class="pill ${pres.tone}">${esc(pres.icon)} ${esc(pres.badgeText)}</span>
              </button>
              ${
                isOpen
                  ? `<div class="persp-detail">
                      <div>${renderRichAiProseHtml(check.summary, dominantLang)}</div>
                      ${
                        check.checked.length > 0
                          ? `<div><strong>確認済:</strong> ${esc(check.checked.join(' / '))}</div>`
                          : ''
                      }
                      ${
                        check.notChecked.length > 0
                          ? `<div><strong>人間が要確認（差分外）:</strong> ${esc(check.notChecked.join(' / '))}</div>`
                          : ''
                      }
                    </div>`
                  : ''
              }
            </div>
          `
        }).join('')}
      </div>
    `
    : `<div class="pr-repo-num">※ 5観点チェック（実装場所・セキュリティ・パフォーマンス・既存準拠・仕様整合）は「AI 再チェック」を実行すると表示されます。</div>`

  // 見るべき指摘カード（AI自動生成コメント欄 ＋ スタック追加ボタンつき）
  // 760px 以上では上段のコード差分が同時に見えているため、指摘カード内の抜粋は 1 ペインの xs だけで出す
  const showInlineSnippetInRight = state.layoutMode === 'xs' 

  const renderRightFindingCard = (f: AiFinding, findingKey: string) => {
    const isCrit = f.severity === 'critical'
    const { matchedFile, snippet } = resolveFindingSnippet(detail.files, f)
    const fileLang = detectSyntaxLanguage(matchedFile?.filename ?? f.file) || dominantLang
    const digest = extractFindingDigest(f)
    const focusRow = snippet?.rows.find((r) => r.isFocus) ?? snippet?.rows[0] ?? null
    const jumpSide: 'LEFT' | 'RIGHT' = focusRow?.kind === 'del' ? 'LEFT' : 'RIGHT'
    const jumpLine =
      focusRow
        ? jumpSide === 'LEFT'
          ? focusRow.oldLine
          : focusRow.newLine
        : snippet?.startLine ?? null

    const isExactAnchor = snippet?.source === 'exact'
    const locText = matchedFile
      ? `${baseNameOf(matchedFile.filename)}${jumpLine ? `:L${jumpLine}${isExactAnchor ? '' : ' (推定箇所)'}` : ''}`
      : f.file || ''
    const sendDestLabel =
      matchedFile && isExactAnchor && jumpLine
        ? `送信先: ${baseNameOf(matchedFile.filename)}:L${jumpLine}（インライン）`
        : matchedFile
          ? `送信先: レビュー総評（${baseNameOf(matchedFile.filename)} 言及）`
          : '送信先: レビュー総評'

    const draftText = getFindingDraftText(prKey, findingKey, f)
    const stackedEntry = stack.find(
      (s) => s.sourceKind === 'finding' && s.findingKey === findingKey
    )

    return `
      <article class="finding-card-v5 ${isCrit ? 'danger' : ''}">
        <button
          type="button"
          class="finding-jump-head"
          ${
            matchedFile
              ? `data-action="reveal-diff-line" data-file="${esc(matchedFile.filename)}" data-side="${jumpSide}" data-line="${jumpLine ?? ''}"`
              : ''
          }
          title="クリックして中央の該当差分コードへジャンプ"
        >
          <div class="badges-row">
            <span class="pill ${isCrit ? 'danger' : 'warning'}">${isCrit ? '重大' : '要確認'}</span>
            <span class="finding-v5-title">${esc(f.title)}</span>
          </div>
          ${
            locText
              ? `<span class="finding-v5-loc">${renderFileTypeIconSvg(matchedFile?.filename ?? f.file ?? '')}<span>${esc(locText)} を差分で表示 →</span></span>`
              : ''
          }
        </button>

        ${showInlineSnippetInRight && snippet ? renderDiffSnippetHtml(snippet, fileLang) : ''}

        <div class="finding-mini-digest">
          ${
            digest.problem
              ? `<div class="finding-digest-line">
                  <span class="finding-tag prob">問題</span>
                  <div>${renderRichAiProseHtml(digest.problem, fileLang)}</div>
                </div>`
              : ''
          }
          ${
            digest.action
              ? `<div class="finding-digest-line">
                  <span class="finding-tag act">対応</span>
                  <div>${renderRichAiProseHtml(digest.action, fileLang)}</div>
                </div>`
              : ''
          }
        </div>

        <div class="finding-reply-box">
          <div class="finding-reply-head">
            <span>AI 自動生成レビューコメント案（編集可・即送信されません）</span>
            <span class="badges-row">
              ${flashPillHtml(`format-finding:${findingKey}`, '整形しました')}
              <button type="button" class="btn xs ghost" data-action="format-finding-draft" data-finding-key="${esc(findingKey)}">句点整形</button>
            </span>
          </div>
          <textarea
            class="textarea-input"
            rows="3"
            data-finding-draft="${esc(findingKey)}"
          >${esc(draftText)}</textarea>
          <div class="pr-card-top">
            ${
              stackedEntry
                ? `
                  <span class="badges-row">
                    <span class="pill warning">✓ スタック追加済</span>
                    ${flashPillHtml(`stack-finding-added:${findingKey}`, '追加しました')}
                    ${flashPillHtml(`stack-finding-updated:${findingKey}`, '更新しました')}
                  </span>
                  <div class="badges-row">
                    <button type="button" class="btn xs ghost" data-action="remove-stack-item" data-stack-id="${esc(stackedEntry.id)}">外す</button>
                    <button type="button" class="btn xs" data-action="stack-finding-comment" data-finding-key="${esc(findingKey)}">文面を更新</button>
                  </div>
                `
                : `
                  <span class="pr-repo-num">${esc(sendDestLabel)}</span>
                  <button type="button" class="btn xs primary" data-action="stack-finding-comment" data-finding-key="${esc(findingKey)}">＋ スタックに追加</button>
                `
            }
          </div>
        </div>
      </article>
    `
  }

  // 枠2（別枠）: 承認可否ステータス ＋ 5観点 ＋ 見るべき指摘
  const verdictBoxHtml = `
    <section class="rbox verdict ${vm.approval.tone}">
      <div class="rbox-eyebrow">
        <span>承認可否の結論・レビュー観点</span>
        <span>${esc(vm.specNote)}</span>
      </div>

      <div class="verdict-status-banner">
        <span class="verdict-big-pill ${vm.approval.tone}">${esc(vm.approval.label)}</span>
        <span class="pr-repo-num">${esc(vm.approval.subLabel)}</span>
      </div>

      <h3 class="verdict-headline">${esc(analysis.overallVerdict.headline)}</h3>

      ${perspectivesHtml}
      ${
        vm.otherFindingCount > 0
          ? `<div class="pr-repo-num">※ 5観点以外の運用・デプロイ順序等に関する指摘が ${vm.otherFindingCount} 件あります。</div>`
          : ''
      }

      ${
        mustLookFindings.length > 0
          ? `
            <div style="display:flex;flex-direction:column;gap:8px;padding-top:4px">
              <div class="rbox-eyebrow">
                <span>見るべき指摘 (${mustLookFindings.length}件)</span>
                <span>クリックで中央コードへ移動</span>
              </div>
              <div class="finding-stack-list">
                ${mustLookFindings.map((f) => renderRightFindingCard(f, computeFindingStableKey(f))).join('')}
              </div>
            </div>
          `
          : vm.approval.tone === 'success'
            ? `<div class="callout-box success"><strong>✓ ブロッカーや要修正の指摘は見当たりません</strong></div>`
            : `<div class="callout-box accent"><strong>ブロッカー指摘はありません（未確認の観点を確認してください）</strong></div>`
      }
    </section>
  `

  // 折りたたみ補足（参考メモ・Notion・PR本文）
  const isInfoOpen = state.expandedOverviewKeys.has('tier3-info')
  const isNotionOpen = state.expandedOverviewKeys.has('tier3-notion')
  const isPrBodyOpen = state.expandedOverviewKeys.has('tier3-prbody')

  return `
    ${whatBoxHtml}
    ${verdictBoxHtml}

    ${
      infoFindings.length > 0
        ? `
          <div>
            <button type="button" class="ov-disclosure-bar" data-action="toggle-ov-expand" data-ov-key="tier3-info">
              <span>${isInfoOpen ? '▾' : '▸'} 参考メモ・軽微な確認事項 (${infoFindings.length}件)</span>
            </button>
            ${
              isInfoOpen
                ? `<div class="ov-disclosure-body">
                    ${infoFindings.map((f) => renderRightFindingCard(f, computeFindingStableKey(f))).join('')}
                  </div>`
                : ''
            }
          </div>
        `
        : ''
    }

    ${
      analysis.notionTickets.length > 0
        ? `
          <div>
            <button type="button" class="ov-disclosure-bar" data-action="toggle-ov-expand" data-ov-key="tier3-notion">
              <span>${isNotionOpen ? '▾' : '▸'} 関連 Notion チケット (${analysis.notionTickets.length}件)</span>
            </button>
            ${
              isNotionOpen
                ? `<div class="ov-disclosure-body">
                    ${analysis.notionTickets
                      .map(
                        (t) => `
                        <div style="display:flex;flex-direction:column;gap:5px">
                          <div class="pr-card-top">
                            <strong>${esc(t.title)}</strong>
                            <a href="#" role="link" tabindex="0" class="ext-link" data-external-url="${esc(t.url)}">開く ↗</a>
                          </div>
                          ${t.summary ? `<div class="md-prose muted">${renderSafeMarkdownHtml(t.summary, dominantLang)}</div>` : ''}
                        </div>
                      `
                      )
                      .join('')}
                  </div>`
                : ''
            }
          </div>
        `
        : ''
    }

    <div>
      <button type="button" class="ov-disclosure-bar" data-action="toggle-ov-expand" data-ov-key="tier3-prbody">
        <span>${isPrBodyOpen ? '▾' : '▸'} PR 本文 (Description)</span>
      </button>
      ${
        isPrBodyOpen
          ? `<div class="ov-disclosure-body">
              ${renderedPrBody ? `<div class="md-prose pr-body-prose">${renderedPrBody}</div>` : '<div class="pr-repo-num">(本文なし)</div>'}
            </div>`
          : ''
      }
    </div>
  `
}

function getAdviceViews(detail: PrDetailData): Map<string, AdviceView> {
  return state.advice ? buildAdviceViews(detail, state.advice) : new Map()
}

/**
 * スレッドの返信欄を、分析の枠の中だけに表示するかを判定する。
 * 分析が終わる前に通常の返信欄へ入力していたときは、その内容が消えたように見えないように、通常の返信欄も残す。
 */
function isReplyOnlyInAdvice(threadId: string, view: AdviceView | undefined): boolean {
  return view?.status === 'analyzed' && !state.threadReplyDrafts[threadId]?.trim()
}

const ADVICE_BUSY_HTML = `<div class="adv-row" role="status"><span class="adv-busy">${spinnerLabelHtml('コメントを分析しています')}</span></div>`

/** 差分ペインのスレッドに表示する要約。対応は、コメント履歴のカードでだけ決める。 */
function renderAdviceBriefHtml(
  threadId: string,
  view: AdviceView | undefined,
  lang: SyntaxLanguage
): string {
  if (view?.status === 'analyzing') {
    return `<section class="advice brief">${ADVICE_BUSY_HTML}</section>`
  }
  if (view?.status !== 'analyzed' && view?.status !== 'replied') return ''
  const isReplied = view.status === 'replied'
  const badge = isReplied
    ? { label: '返信済み', tone: 'success' }
    : adviceKindInfo(view.advice.kind)
  return `
    <section class="advice brief">
      <div class="adv-row">
        <span class="pill ${badge.tone}">${esc(badge.label)}</span>
        ${
          isReplied
            ? ''
            : `<button type="button" class="btn" id="adv-jump-${esc(threadId)}" data-action="adv-jump" data-thread="${esc(threadId)}">対応を決める</button>`
        }
      </div>
      <div class="sum">${renderRichAiProseHtml(view.advice.summary, lang)}</div>
    </section>
  `
}

/** コメント履歴のカードに表示する、分析の枠。thread は、全体コメントとレビューの総評のときは渡さない。 */
function renderAdviceHtml(
  targetId: string,
  view: AdviceView | undefined,
  lang: SyntaxLanguage,
  thread?: PrTimelineItem
): string {
  if (!view) return ''
  const id = esc(targetId)
  const analyzeKey = `analyze-comment:${targetId}`
  const analyzeButtonHtml = (label: string): string =>
    `<button type="button" class="btn" id="adv-analyze-${id}" data-action="adv-analyze" data-target="${id}"${actionBusyAttrs(analyzeKey)}>${actionLabelHtml(analyzeKey, label)}</button>`

  switch (view.status) {
    case 'unanalyzed':
      return `<div class="adv-row">${analyzeButtonHtml('コメントを分析する')}</div>`
    case 'analyzing':
      return `<section class="advice">${ADVICE_BUSY_HTML}</section>`
    case 'failed':
      return `
        <section class="advice">
          <div class="adv-row"><strong>分析に失敗しました</strong>${analyzeButtonHtml('もう一度分析する')}</div>
          <div class="why">${esc(view.reason)}</div>
        </section>
      `
    case 'replied':
      return ''
  }

  const { advice, roundId } = view
  if (state.repliedRoundIds.has(roundId)) {
    return `<section class="advice"><div class="why">返信しました。</div></section>`
  }
  const kind = adviceKindInfo(advice.kind)
  const edit = state.adviceEdits[roundId]
  const isQuestion = advice.kind === 'question'
  // 書き換えている間に分析し直して質問に変わったときは、選んだ対応を使わない
  const choice = isQuestion ? kind.defaultChoice : (edit?.choice ?? kind.defaultChoice)
  const replyField = choice === 'fix' ? 'replyWhenFixed' : 'replyWhenNotFixed'
  const sendKey = thread ? `reply-thread:${targetId}` : `reply-comment:${targetId}`
  const isSending = isActionPending(sendKey)

  const choiceButtonHtml = (value: AdviceChoice, label: string): string =>
    `<button type="button" id="adv-${value}-${id}" data-action="adv-choice" data-round="${esc(roundId)}" data-choice="${value}" aria-pressed="${choice === value}"${isSending ? ' disabled' : ''}>${label}</button>`
  const fieldHtml = (field: 'plan' | typeof replyField, label: string): string => `
    <label class="fld">
      <span>${label}</span>
      <textarea class="textarea-input" id="adv-${field}-${id}" data-adv-field="${field}" data-round="${esc(roundId)}"${isSending ? ' disabled' : ''}>${esc(edit?.[field] ?? advice[field])}</textarea>
    </label>
  `
  const isReplyEmpty = !(edit?.[replyField] ?? advice[replyField]).trim()

  return `
    <section class="advice">
      <span class="pill ${kind.tone}">${esc(kind.label)}</span>
      <div class="sum">${renderRichAiProseHtml(advice.summary, lang)}</div>
      <div class="why">${renderRichAiProseHtml(advice.reason, lang)}</div>
      ${
        advice.isDiffOnly
          ? `<div class="why">PR のコード全体を読めなかったため、差分だけで判断しています。</div>`
          : ''
      }
      ${
        thread?.viewerCanReply === false
          ? ''
          : `
            <div class="act">
              ${
                isQuestion
                  ? ''
                  : `<div class="seg" role="group" aria-label="対応">${choiceButtonHtml('fix', '修正する')}${choiceButtonHtml('no_fix', '修正しない')}</div>`
              }
              ${
                choice === 'fix'
                  ? fieldHtml('plan', '対応方針') +
                    fieldHtml(replyField, '修正をプッシュしたあとに送る返信')
                  : fieldHtml(replyField, '返信')
              }
              <div class="go">
                ${
                  thread && !thread.isResolved && thread.viewerCanResolve !== false
                    ? `<label class="author-inline">
                        <input type="checkbox" id="adv-resolve-${id}" data-thread-resolve="${id}" ${state.threadResolveFlags[targetId] ? 'checked' : ''}${isSending ? ' disabled' : ''} />
                        <span class="pr-repo-num">返信と同時に Resolve</span>
                      </label>`
                    : ''
                }
                <button type="button" class="btn primary" id="adv-reply-${id}" data-action="adv-reply" ${thread ? 'data-thread' : 'data-comment'}="${id}" data-round="${esc(roundId)}"${isReplyEmpty ? ' disabled' : actionBusyAttrs(sendKey)}>${actionLabelHtml(sendKey, 'この内容で返信する')}</button>
              </div>
            </div>
          `
      }
    </section>
  `
}

/** タイムラインのスレッドカード内に出す返信欄。差分ペインの同じスレッドの入力欄と区別するため data-thread-scope を付ける。 */
function renderTimelineThreadComposerHtml(item: PrTimelineItem): string {
  const threadId = item.threadId || ''
  if (!threadId || item.viewerCanReply === false) return ''
  const threadDraft = state.threadReplyDrafts[threadId] ?? ''
  const resolveChecked = Boolean(state.threadResolveFlags[threadId])
  const replyKey = `reply-thread:${threadId}`
  return `
    <div class="tl-thread-composer">
      <textarea class="textarea-input" rows="2" data-thread-input="${esc(threadId)}" data-thread-scope="tl" placeholder="このスレッドへ返信...">${esc(threadDraft)}</textarea>
      <div class="pr-card-top">
        ${
          !item.isResolved && item.viewerCanResolve !== false
            ? `<label class="author-inline">
                <input type="checkbox" data-thread-resolve="${esc(threadId)}" ${resolveChecked ? 'checked' : ''} />
                <span class="pr-repo-num">返信と同時に Resolve</span>
              </label>`
            : `<span></span>`
        }
        <div class="badges-row">
          ${flashPillHtml(`format-thread-tl:${threadId}`, '整形しました')}
          <button type="button" class="btn xs ghost" data-action="format-thread-draft" data-thread="${esc(threadId)}" data-thread-scope="tl">句点整形</button>
          <button type="button" class="btn xs primary" data-action="send-thread-reply" data-thread="${esc(threadId)}"${actionBusyAttrs(replyKey)}>${actionLabelHtml(replyKey, '返信')}</button>
        </div>
      </div>
    </div>
  `
}

/** 発言者の立場（PR 作成者・Bot）を示すピル。誰の発言かを本文を読む前に見分けられるようにする。 */
function renderTimelineRolePillHtml(login: string, prAuthorLogin: string): string {
  if (prAuthorLogin && login.toLowerCase() === prAuthorLogin.toLowerCase()) {
    return `<span class="pill accent">PR作成者</span>`
  }
  if (isAutomatedBotLogin(login)) return `<span class="pill neutral">Bot</span>`
  return ''
}

/** カードのヘッダーに置く発言者ボタン。押すとその発言者で絞り込む。 */
function renderTimelineAuthorButtonHtml(login: string): string {
  return `
    <button
      type="button"
      class="tl-author-btn"
      data-action="filter-timeline-author"
      data-author="${esc(login)}"
      title="@${esc(login)} で絞り込む"
    >
      ${renderAvatarImg(login, 'tl')}
      <strong class="tl-author">${esc(login)}</strong>
    </button>
  `
}

const REPLIED_PILL_HTML = `<span class="pill success">返信済み</span>`

/** コメント履歴で、返信や返信済みのコメントを開閉する行。id は、スレッドの ID か全体コメントの ID。 */
function renderTimelineToggleBarHtml(params: {
  id: string
  isExpanded: boolean
  avatarsHtml?: string
  label: string
  pillHtml?: string
  latestIso?: string
}): string {
  const { id, isExpanded } = params
  return `
    <button
      type="button"
      class="tl-thread-expand-bar ${isExpanded ? 'expanded' : ''}"
      id="tl-toggle-${esc(id)}"
      data-action="toggle-tl-expand"
      data-target="${esc(id)}"
      aria-expanded="${isExpanded ? 'true' : 'false'}"
    >
      ${params.avatarsHtml ? `<span class="tl-mini-avatars">${params.avatarsHtml}</span>` : ''}
      <span class="tl-expand-label">${isExpanded ? '▾' : '▸'} ${esc(params.label)}</span>
      ${params.pillHtml ?? ''}
      ${params.latestIso ? `<span class="tl-expand-time">最新 ${esc(formatRelativeTime(params.latestIso))}</span>` : ''}
    </button>
  `
}

/** 返信済みのコメントを、開くまで 1 行だけで表示するカード。 */
function renderRepliedRowHtml(item: PrTimelineItem, id: string, latestIso: string): string {
  return `
    <article class="tl-card">
      ${renderTimelineToggleBarHtml({
        id,
        isExpanded: false,
        avatarsHtml: renderAvatarImg(item.authorLogin),
        label: `${item.authorLogin}: ${buildCommentExcerpt(item.body)}`,
        pillHtml: item.isResolved ? `<span class="pill success">✓ 解決済み</span>` : REPLIED_PILL_HTML,
        latestIso
      })}
    </article>
  `
}

/**
 * タイムラインのスレッドカード。
 * ヘッダー（誰が・いつ・どの行に・状態）、起票コメントの本文、返信の 3 つの帯に分け、
 * 起票コメントと返信の境目、返信どうしの境目を背景色と罫線で見分けられるようにする。
 */
function renderTimelineThreadItemHtml(
  item: PrTimelineItem,
  adviceView: AdviceView | undefined,
  dominantLang: SyntaxLanguage,
  activeAuthorFilter: string | null,
  prAuthorLogin: string
): string {
  const threadId = item.threadId || ''
  const root = item.rootComment
  if (!threadId || !root) return ''
  const replies = item.replies ?? []
  const commentCount = item.commentCount ?? replies.length + 1
  const itemLang = item.path ? detectSyntaxLanguage(item.path) || dominantLang : dominantLang
  const filterLower = (activeAuthorFilter || '').toLowerCase()
  const isExpanded = state.expandedTimelineIds.has(threadId)
  if (item.isRepliedByViewer && !isExpanded) {
    return renderRepliedRowHtml(item, threadId, item.latestReplyIso ?? item.timestampIso)
  }
  const canUseComposer = !isReplyOnlyInAdvice(threadId, adviceView)
  const isComposerOpen =
    canUseComposer && (isExpanded || state.openTimelineReplyThreadId === threadId)
  const resolveKey = `resolve-thread:${threadId}`

  const locLabel = item.path ? formatCodeLocation(item.path, item.line) : ''

  const resolveButtonHtml = item.isResolved
    ? item.viewerCanUnresolve !== false
      ? `<button type="button" class="btn xs ghost" data-action="set-thread-resolved" data-thread="${esc(threadId)}" data-resolved="0"${actionBusyAttrs(resolveKey)}>${actionLabelHtml(resolveKey, '↺ Unresolve')}</button>`
      : ''
    : item.viewerCanResolve !== false
      ? `<button type="button" class="btn xs" data-action="set-thread-resolved" data-thread="${esc(threadId)}" data-resolved="1"${actionBusyAttrs(resolveKey)}>${actionLabelHtml(resolveKey, '✓ Resolve')}</button>`
      : ''

  const jumpButtonHtml = item.path
    ? `<button
        type="button"
        class="tl-loc-btn"
        data-action="reveal-diff-line"
        data-file="${esc(item.path)}"
        data-side="${item.side ?? 'RIGHT'}"
        data-line="${item.line ?? ''}"
        title="${esc(item.path)} の該当コード行を上段のコード差分で開く"
      >
        ${renderFileTypeIconSvg(item.path)}
        <span class="tl-loc-path">${esc(locLabel)}</span>
        <span class="tl-loc-jump">· コードへ →</span>
      </button>`
    : ''

  const statusPillHtml = item.isSelfExplanatoryNote
    ? `<span class="pill neutral">解説メモ（自分）${item.isOutdated ? ' (旧行)' : ''}</span>`
    : `<span class="pill ${item.isResolved ? 'success' : 'warning'}">${
        item.isResolved ? '✓ 解決済み' : '未解決'
      }${item.isOutdated ? ' (旧行)' : ''}</span>`

  const adviceHtml = renderAdviceHtml(threadId, adviceView, itemLang, item)
  const rootBodyHtml =
    root.body.trim() || adviceHtml
      ? `<div class="tl-root-body">
          ${
            root.body.trim()
              ? `<div class="md-prose">${renderSafeMarkdownHtml(root.body, itemLang)}</div>`
              : ''
          }
          ${adviceHtml}
        </div>`
      : ''

  let repliesZoneHtml = ''
  if (replies.length > 0) {
    const replyAuthors: string[] = []
    for (const reply of replies) {
      if (!replyAuthors.some((login) => login.toLowerCase() === reply.authorLogin.toLowerCase())) {
        replyAuthors.push(reply.authorLogin)
      }
    }
    const miniAvatarsHtml = replyAuthors
      .slice(0, 4)
      .map((login) => renderAvatarImg(login))
      .join('')
    const latestReply = replies[replies.length - 1]

    const foldLabel = item.isRepliedByViewer ? 'スレッドを折りたたむ' : '返信を折りたたむ'
    const expandBarHtml = renderTimelineToggleBarHtml({
      id: threadId,
      isExpanded,
      avatarsHtml: miniAvatarsHtml,
      label: isExpanded
        ? `${foldLabel}（全${commentCount}件）`
        : `${replies.length}件の返信を表示（全${commentCount}件のコメント）`,
      latestIso: latestReply.createdAt
    })

    const repliesHtml = isExpanded
      ? replies
          .map((reply) => {
            const isMatch = Boolean(filterLower) && reply.authorLogin.toLowerCase() === filterLower
            return `
              <div class="tl-reply ${isMatch ? 'is-match' : ''}" ${notificationTargetAttr(reply.id)}>
                <div class="tl-reply-head">
                  ${renderAvatarImg(reply.authorLogin, 'tl-sm')}
                  <strong class="tl-reply-author">${esc(reply.authorLogin)}</strong>
                  ${renderTimelineRolePillHtml(reply.authorLogin, prAuthorLogin)}
                  <span class="tl-time">${esc(formatRelativeTime(reply.createdAt))}</span>
                  ${renderNotificationTargetPillHtml(reply.id)}
                </div>
                ${
                  reply.body.trim()
                    ? `<div class="tl-reply-body"><div class="md-prose">${renderSafeMarkdownHtml(reply.body, itemLang)}</div></div>`
                    : ''
                }
              </div>
            `
          })
          .join('')
      : ''

    repliesZoneHtml = `
      <div class="tl-replies-zone">
        ${expandBarHtml}
        ${repliesHtml}
        ${isComposerOpen ? renderTimelineThreadComposerHtml(item) : ''}
      </div>
    `
  } else if (item.viewerCanReply !== false && canUseComposer) {
    repliesZoneHtml = `
      <div class="tl-replies-zone">
        <div class="tl-thread-footer">
          <button type="button" class="btn xs ghost" data-action="toggle-tl-thread-reply" data-thread="${esc(threadId)}">${isComposerOpen ? '返信欄を閉じる' : '↩ 返信する'}</button>
        </div>
        ${isComposerOpen ? renderTimelineThreadComposerHtml(item) : ''}
      </div>
    `
  }

  return `
    <article class="tl-card tl-thread ${item.tone}" data-tl-thread="${esc(threadId)}" ${notificationTargetAttr(root.id)}>
      <div class="tl-card-head">
        <div class="tl-head-main">
          ${renderTimelineAuthorButtonHtml(root.authorLogin)}
          ${renderTimelineRolePillHtml(root.authorLogin, prAuthorLogin)}
          <span class="tl-time">${esc(formatRelativeTime(root.createdAt))}</span>
          ${statusPillHtml}
          ${item.isRepliedByViewer ? REPLIED_PILL_HTML : ''}
          ${renderNotificationTargetPillHtml(root.id)}
          ${
            item.matchedByReplyOnly && activeAuthorFilter
              ? `<span class="pill accent">@${esc(activeAuthorFilter)} が返信</span>`
              : ''
          }
        </div>
        ${
          jumpButtonHtml || resolveButtonHtml
            ? `<div class="tl-head-actions">${jumpButtonHtml}${resolveButtonHtml}</div>`
            : ''
        }
      </div>
      ${rootBodyHtml}
      ${repliesZoneHtml}
    </article>
  `
}

function renderRightConversationTabHtml(
  detail: PrDetailData,
  dominantLang: SyntaxLanguage
): string {
  const prKey = detail.summary.key
  const adviceViews = getAdviceViews(detail)
  const draft = state.generalCommentDraftsByPr[prKey] || ''
  const postKey = `post-comment:${prKey}`

  const timeline = buildPrActivityTimeline(detail, {
    authorFilter: state.timelineAuthorFilter,
    sortOrder: state.timelineSortOrder,
    includeResolved: state.showResolvedInTimeline,
    alwaysShowIds: state.openedNotification?.commentIds,
    viewerLogin: state.snapshot?.viewerLogin
  })

  const participantChipsHtml = timeline.participants
    .map((p) => {
      const isAct =
        Boolean(timeline.activeAuthorFilter) &&
        timeline.activeAuthorFilter!.toLowerCase() === p.login.toLowerCase()
      const stMark =
        p.reviewState === 'APPROVED'
          ? `<span class="tl-actor-status approved" title="承認済み">✓</span>`
          : p.reviewState === 'CHANGES_REQUESTED'
            ? `<span class="tl-actor-status changes" title="変更要求">!</span>`
            : ''
      return `
        <button
          type="button"
          class="tl-actor-btn ${isAct ? 'active' : ''}"
          data-action="filter-timeline-author"
          data-author="${esc(p.login)}"
          title="@${esc(p.login)} のレビュー・コメント・返信に絞り込む (${p.eventCount}件)"
        >
          ${renderAvatarImg(p.login)}
          <span>${esc(p.login)}</span>
          ${stMark}
          <span class="tl-actor-count">${p.eventCount}</span>
        </button>
      `
    })
    .join('')

  // 自分の解説スレッドは解決済みと同じトグルで出し入れする。件数は両方を足した「既定で隠しているスレッド」の数にする
  const hasSelfNotes = timeline.selfExplanatoryThreadCount > 0
  const hiddenByDefaultCount = timeline.resolvedThreadCount + timeline.selfExplanatoryThreadCount
  const resolvedToggleIdleLabel = hasSelfNotes
    ? `解決済み・自分の解説を表示 (${hiddenByDefaultCount})`
    : `解決済みを表示 (${timeline.resolvedThreadCount})`
  const resolvedToggleActiveLabel = hasSelfNotes
    ? `✓ 解決済み・自分の解説も表示中 (${hiddenByDefaultCount})`
    : `✓ 解決済みも表示中 (${timeline.resolvedThreadCount})`
  const resolvedToggleHtml =
    hiddenByDefaultCount > 0 || state.showResolvedInTimeline
      ? `<button
          type="button"
          class="filter-toggle ${state.showResolvedInTimeline ? 'active' : ''}"
          data-action="toggle-timeline-resolved"
          title="${
            hasSelfNotes
              ? '解決済み (Resolved) のスレッドと、自分の PR に自分が書いた解説コメントを表示するか切り替え'
              : '解決済み (Resolved) のスレッドを表示するか切り替え'
          }"
        >${state.showResolvedInTimeline ? resolvedToggleActiveLabel : resolvedToggleIdleLabel}</button>`
      : ''
  const prAuthorLogin = detail.summary.authorLogin || ''

  const filterBarHtml = `
    <section class="tl-filter-card">
      <div class="tl-filter-head">
        <span>参加者（アイコンをクリックして絞り込み）</span>
        <div class="badges-row">
          ${resolvedToggleHtml}
          <button
            type="button"
            class="btn xs ghost"
            data-action="toggle-timeline-sort"
            title="時系列の並び順を切り替え"
          >${state.timelineSortOrder === 'asc' ? '古い順 ↑' : '新しい順 ↓'}</button>
        </div>
      </div>
      ${
        timeline.participants.length > 0
          ? `
            <div class="tl-participants">
              <button
                type="button"
                class="tl-actor-btn all-btn ${!timeline.activeAuthorFilter ? 'active' : ''}"
                data-action="filter-timeline-author"
                data-author=""
              >
                <span>すべて</span>
                <span class="tl-actor-count">${timeline.totalCount}</span>
              </button>
              ${participantChipsHtml}
            </div>
          `
          : `<div class="pr-repo-num">${
              hiddenByDefaultCount > 0 && !state.showResolvedInTimeline
                ? '未解決のコメントやレビューはありません。'
                : 'まだコメントやレビューはありません。'
            }</div>`
      }
      ${
        timeline.activeAuthorFilter
          ? `<div class="pr-card-top" style="padding-top:4px;border-top:1px solid var(--border-subtle)">
              <span class="pr-repo-num"><strong>@${esc(timeline.activeAuthorFilter)}</strong> が発言したレビュー・スレッドを表示中 (${timeline.items.length} / ${timeline.totalCount}件)</span>
              <button type="button" class="btn xs ghost" data-action="filter-timeline-author" data-author="">絞り込み解除</button>
            </div>`
          : ''
      }
    </section>
  `

  const feedItemsHtml = timeline.items
    .map((item) => {
      if (item.kind === 'thread') {
        return renderTimelineThreadItemHtml(
          item,
          adviceViews.get(item.threadId ?? ''),
          dominantLang,
          timeline.activeAuthorFilter,
          prAuthorLogin
        )
      }

      const statusPill =
        item.kind === 'review'
          ? `<span class="pill ${item.tone}">${
              item.reviewState === 'APPROVED'
                ? '✓ Approved'
                : item.reviewState === 'CHANGES_REQUESTED'
                  ? '! Changes Requested'
                  : 'Review'
            }</span>`
          : `<span class="pill neutral">全体</span>`

      const commentId = item.commentId ?? ''
      const adviceView = adviceViews.get(commentId)
      const isReplied = adviceView?.status === 'replied'
      if (isReplied && !state.expandedTimelineIds.has(commentId)) {
        return renderRepliedRowHtml(item, commentId, item.timestampIso)
      }
      const adviceHtml = renderAdviceHtml(commentId, adviceView, dominantLang)
      return `
        <article class="tl-card ${item.tone}" ${notificationTargetAttr(item.commentId)}>
          <div class="tl-card-head">
            <div class="tl-head-main">
              ${renderTimelineAuthorButtonHtml(item.authorLogin)}
              ${renderTimelineRolePillHtml(item.authorLogin, prAuthorLogin)}
              <span class="tl-time">${esc(item.actionLabel)} · ${esc(formatRelativeTime(item.timestampIso))}</span>
              ${statusPill}
              ${isReplied ? REPLIED_PILL_HTML : ''}
              ${renderNotificationTargetPillHtml(item.commentId)}
            </div>
          </div>
          ${
            item.body.trim() || adviceHtml
              ? `<div class="tl-root-body">
                  ${
                    item.body.trim()
                      ? `<div class="md-prose">${renderSafeMarkdownHtml(item.body, dominantLang)}</div>`
                      : ''
                  }
                  ${adviceHtml}
                </div>`
              : ''
          }
          ${isReplied ? renderTimelineToggleBarHtml({ id: commentId, isExpanded: true, label: 'コメントを折りたたむ' }) : ''}
        </article>
      `
    })
    .join('')

  const hiddenSummaryParts: string[] = []
  if (timeline.resolvedThreadCount > 0) {
    hiddenSummaryParts.push(`解決済みのスレッド ${timeline.resolvedThreadCount}件`)
  }
  if (hasSelfNotes) {
    hiddenSummaryParts.push(`自分の解説コメント ${timeline.selfExplanatoryThreadCount}件`)
  }
  const emptyFeedHtml =
    hiddenByDefaultCount > 0 && !state.showResolvedInTimeline
      ? `<div class="empty-box">
          <div>未解決のコメントやレビューはありません</div>
          <div class="pr-repo-num">${hiddenSummaryParts.join('と')}は「${
            hasSelfNotes ? '解決済み・自分の解説を表示' : '解決済みを表示'
          }」で確認できます。</div>
        </div>`
      : `<div class="empty-box">表示対象のコメントやレビューはありません</div>`

  return `
    ${filterBarHtml}
    ${timeline.items.length > 0 ? `<div class="tl-feed">${feedItemsHtml}</div>` : emptyFeedHtml}
    <section class="section-card">
      <h3 class="section-card-title">単発の全体コメントを投稿</h3>
      <textarea id="general-comment-input" class="textarea-input" rows="3" placeholder="PR 全体へのコメントを入力...">${esc(draft)}</textarea>
      <div class="pr-card-top">
        <span class="badges-row">
          <button type="button" class="btn xs ghost" data-action="format-general-draft">句点整形</button>
          ${flashPillHtml('format-general', '整形しました')}
        </span>
        <button type="button" class="btn primary" data-action="send-general-comment"${actionBusyAttrs(postKey)}>${actionLabelHtml(postKey, 'コメントのみ投稿')}</button>
      </div>
    </section>
  `
}

function renderReviewStackDockHtml(
  detail: PrDetailData,
  analysis: AiPrAnalysisResult | null
): string {
  const prKey = detail.summary.key
  const isAuthor = detail.summary.roles.isAuthor
  const ev = getReviewEventForPr(detail.summary, analysis)
  const stack = getStackForPr(prKey)
  const reviewDraft = state.reviewDraftsByPr[prKey] || ''
  const isOpen = state.stackDockExpanded
  const submitKey = `submit-review:${prKey}`
  const evLabel = ev === 'APPROVE' ? '承認' : ev === 'REQUEST_CHANGES' ? '修正依頼' : 'コメント'

  const stackedCards = stack
    .map((item) => {
      const locLabel = item.path
        ? formatCodeLocation(item.path, item.line)
        : '総評への追加項目'
      return `
        <div class="stacked-item-card">
          <div class="pr-card-top">
            ${
              item.path
                ? `<button type="button" class="btn xs ghost" data-action="reveal-diff-line" data-file="${esc(item.path)}" data-side="${item.side}" data-line="${item.line ?? ''}">${esc(locLabel)} →</button>`
                : `<strong>${esc(locLabel)}</strong>`
            }
            <button type="button" class="btn xs ghost" data-action="remove-stack-item" data-stack-id="${esc(item.id)}">✕ 外す</button>
          </div>
          <div style="white-space:pre-wrap;color:var(--fg);line-height:1.5">${esc(item.body)}</div>
        </div>
      `
    })
    .join('')

  return `
    <footer class="review-stack-dock" id="review-stack-dock">
      <div class="stack-dock-bar" data-action="toggle-stack-dock">
        <div class="badges-row">
          <span class="ft-chevron">${isOpen ? '▾' : '▸'}</span>
          <strong class="stack-dock-title">まとめてレビュー送信</strong>
          ${
            stack.length > 0
              ? `<span class="count-circle red">${stack.length}</span><span class="pill warning">スタック中 ${stack.length}件</span>`
              : `<span class="pr-repo-num">スタック 0件</span>`
          }
          ${flashPillHtml('stack-added', '追加しました')}
        </div>
        <span class="btn xs ${stack.length > 0 ? 'primary' : ''}">${isOpen ? '閉じる' : '開いて送信'}</span>
      </div>

      ${
        isOpen
          ? `
            <div class="stack-dock-body">
              ${
                stack.length > 0
                  ? `<div style="display:flex;flex-direction:column;gap:6px">${stackedCards}</div>`
                  : `<div class="pr-repo-num">「見るべき指摘」や差分コード行の「＋」から追加したコメントがここにスタックされ、下のボタンで一度にまとめて送信されます。</div>`
              }

              <div class="badges-row">
                <button type="button" class="filter-toggle ${ev === 'APPROVE' ? 'active' : ''}" data-action="pick-review-event" data-event="APPROVE" ${isAuthor ? 'disabled' : ''}>承認 (Approve)</button>
                <button type="button" class="filter-toggle ${ev === 'REQUEST_CHANGES' ? 'active' : ''}" data-action="pick-review-event" data-event="REQUEST_CHANGES" ${isAuthor ? 'disabled' : ''}>修正依頼</button>
                <button type="button" class="filter-toggle ${ev === 'COMMENT' ? 'active' : ''}" data-action="pick-review-event" data-event="COMMENT">コメント</button>
              </div>

              <textarea
                id="review-body-input"
                class="textarea-input"
                rows="3"
                placeholder="全体の総評コメント（任意・承認のみの場合は空欄可）..."
              >${esc(reviewDraft)}</textarea>

              <div class="pr-card-top">
                <div class="badges-row">
                  ${
                    analysis?.overallVerdict.suggestedReviewBody
                      ? `<button type="button" class="btn xs" data-action="insert-ai-review">AI 総評案を挿入</button>`
                      : ''
                  }
                  <button type="button" class="btn xs ghost" data-action="format-review-draft">句点整形</button>
                  ${flashPillHtml('insert-ai-review', 'セットしました')}
                  ${flashPillHtml('format-review', '整形しました')}
                </div>
                <button
                  type="button"
                  class="btn ${ev === 'APPROVE' ? 'success' : ev === 'REQUEST_CHANGES' ? 'danger' : 'primary'}"
                  data-action="submit-batch-review"
                  ${actionBusyAttrs(submitKey)}
                >
                  ${actionLabelHtml(
                    submitKey,
                    stack.length > 0
                      ? `まとめて送信（スタック${stack.length}件＋${evLabel}）`
                      : `レビューを送信 (${evLabel})`
                  )}
                </button>
              </div>
            </div>
          `
          : ''
      }
    </footer>
  `
}

function renderPrMainShellHtml(snap: DashboardSnapshot): string {
  if (!state.selectedPrKey) {
    return `
      <main class="pr-main-shell">
        <div class="detail-empty">
          <strong>PR が選択されていません</strong>
          <div>左のリストから PR タイトルをクリック（または ↑↓ キーと Enter）すると、上段にコード差分、下段の左に2分サマリー・承認判定・コメントスタック、右にコメント履歴が表示されます。</div>
        </div>
      </main>
    `
  }

  const summary =
    state.detail?.summary ?? snap.prs.find((p) => p.key === state.selectedPrKey) ?? null
  if (!summary) {
    return `<main class="pr-main-shell"><div class="detail-empty">PR を読み込んでいます...</div></main>`
  }

  const detail = state.detail
  const ciBadge = ciBadgeInfo(summary.ciState)
  // 詳細はキャッシュされるので、取得後に書かれたリリース申請は一覧のカードにしかないことがある。
  // どちらかで検出できていればリンクを出す。
  const releasePillPr = summary.releaseRequest?.url
    ? summary
    : (snap.prs.find((p) => p.key === summary.key) ?? summary)
  const activeJobForPr =
    state.job && state.job.prKey === summary.key
      ? state.job
      : snap.activeJobs.find((j) => j.prKey === summary.key) ?? null
  const aiRunningHere = Boolean(
    (activeJobForPr && activeJobForPr.stage !== 'completed' && activeJobForPr.stage !== 'failed') ||
      summary.aiStatus === 'running' ||
      summary.aiStatus === 'queued' ||
      isActionPending(`run-ai:${summary.key}`)
  )
  const updateReviewersKey = `update-reviewers:${summary.key}`
  // 件数は解決済みの表示設定に合わせる。隠しているスレッドを数に含めると、開いたときの件数と食い違う
  const timelineCounts = detail
    ? buildPrActivityTimeline(detail, {
        includeResolved: state.showResolvedInTimeline,
        alwaysShowIds: state.openedNotification?.commentIds
      })
    : null

  const stackCount = getStackForPr(summary.key).length
  const headerReviewerModel = buildCardReviewerRowModel({
    pr: summary,
    viewerLogin: snap.viewerLogin,
    maxVisibleOthers: 14
  })
  const headerSelfHtml = headerReviewerModel.selfEntry
    ? (() => {
        const se = headerReviewerModel.selfEntry
        const pinTone = se.isUnreviewedRedRing
          ? 'unreviewed'
          : se.state === 'APPROVED'
            ? 'approved'
            : se.state === 'CHANGES_REQUESTED'
              ? 'changes'
              : 'commented'
        const pinBadge = se.isUnreviewedRedRing
          ? ''
          : se.state === 'APPROVED'
            ? '<span class="self-pin-badge">✓</span>'
            : se.state === 'CHANGES_REQUESTED'
              ? '<span class="self-pin-badge">!</span>'
              : '<span class="self-pin-badge">#</span>'
        const hasOthers =
          headerReviewerModel.visibleReviewers.length > 0 ||
          headerReviewerModel.overflowCount > 0
        return `
          <span class="self-reviewer-pin ${pinTone}" title="${esc(se.tooltip)}">
            ${renderAvatarImg(se.login)}
            ${pinBadge}
          </span>
          <span class="reviewer-pin-sep" aria-hidden="true" ${hasOthers ? '' : 'hidden'}></span>
        `
      })()
    : ''
  const reviewerChips = headerReviewerModel.visibleReviewers
    .filter((rs) => !isAutomatedBotReviewer(rs))
    .map((rs) => {
      const pres = reviewerStatusPresentation(rs)
      return `<span class="reviewer-chip ${pres.tone}" data-rchip="1" data-login="${esc(rs.login)}" title="${esc(rs.login)}: ${esc(pres.statusText)}">${renderAvatarImg(rs.login)}<span>${esc(pres.symbol)} ${esc(rs.login)}</span></span>`
    })
    .join('')

  const emptyReviewerText = summary.roles.isAuthor ? '承認者まだなし' : '承認者なし'

  const headerHtml = `
    <header class="pr-top-header">
      <div class="pr-top-title-row">
        <div class="pr-top-title-left">
          ${state.layoutMode === 'xs' ? `<button type="button" class="btn xs" data-action="back-to-list">← 一覧</button>` : ''}
          <span class="pr-repo-num" style="flex-shrink:0">${esc(summary.repo)} #${summary.number}</span>
          ${state.layoutMode === 'xs' ? `<a href="#" role="link" tabindex="0" class="ext-link" style="margin-left:auto" data-external-url="${esc(summary.url)}">GitHub ↗</a>` : ''}
          <h2 class="pr-top-title" title="${esc(summary.title)}">${esc(summary.title)}</h2>
        </div>
        <div class="pr-top-actions">
          <div class="pane-mode-switch">
            <button type="button" class="filter-toggle ${state.mediumPane === 'summary' ? 'active' : ''}" data-action="set-mpane" data-mpane="summary">サマリー・判定${stackCount > 0 ? ` (${stackCount})` : ''}</button>
            <button type="button" class="filter-toggle ${state.mediumPane === 'diff' ? 'active' : ''}" data-action="set-mpane" data-mpane="diff">差分 (${detail ? detail.files.length : summary.changedFiles})</button>
            <button type="button" class="filter-toggle ${state.mediumPane === 'comments' ? 'active' : ''}" data-action="set-mpane" data-mpane="comments">コメント (${timelineCounts ? timelineCounts.totalCount : summary.commentCount})</button>
          </div>
          <button
            type="button"
            class="btn xs"
            data-action="open-pr-reviewer-picker"
            data-pr="${esc(summary.key)}"
            title="リポジトリメンバーを検索してレビュアーを設定 (ショートカット: q)"
            ${actionBusyAttrs(updateReviewersKey)}
          >${actionLabelHtml(updateReviewersKey, 'レビュアー ⚙')}</button>
          <button
            type="button"
            class="btn xs"
            data-action="run-ai"
            data-pr="${esc(summary.key)}"
            data-refresh-notion="1"
            ${aiRunningHere ? 'disabled aria-busy="true"' : ''}
            title="${esc(activeJobForPr?.stageLabel || '')}"
          >${aiRunningHere ? spinnerLabelHtml('AI解析中...') : state.analysis ? 'AI 再チェック' : 'AI チェック実行'}</button>
          ${state.layoutMode !== 'xs' ? `<a href="#" role="link" tabindex="0" class="ext-link" data-external-url="${esc(summary.url)}">GitHub ↗</a>` : ''}
        </div>
      </div>

      <div class="pr-top-meta-row">
        <div class="pr-meta-line">
          <span class="author-inline">${renderAvatarImg(summary.authorLogin)}<span>${esc(summary.authorLogin)}</span></span>
          <span>${esc(summary.headRefName)} → ${esc(summary.baseRefName)}</span>
          <span>+${summary.additions} / -${summary.deletions}</span>
          ${ciBadge ? `<span class="pill ${ciBadge.tone}">${esc(ciBadge.label)}</span>` : ''}
          ${renderReleaseRequestPillHtml(releasePillPr)}
        </div>
        <div class="pr-top-reviewers">
          <div
            class="reviewer-row-1line"
            style="justify-content:flex-end;width:auto;max-width:100%"
            data-reviewer-row="1"
            data-base-overflow="${headerReviewerModel.overflowCount}"
            data-base-overflow-logins="${esc(headerReviewerModel.overflowLogins.join(', '))}"
          >
            ${headerSelfHtml}
            ${reviewerChips || (!headerSelfHtml ? `<span class="pr-repo-num">${emptyReviewerText}</span>` : '')}
            <span class="reviewer-overflow-pill" data-roverflow="1" ${headerReviewerModel.overflowCount > 0 ? '' : 'hidden'}>+${headerReviewerModel.overflowCount}人</span>
          </div>
        </div>
      </div>
    </header>
  `

  if (state.detailLoading && !detail) {
    return `
      <main class="pr-main-shell">
        ${headerHtml}
        <div class="detail-empty">詳細・差分・コメントを取得しています...</div>
      </main>
    `
  }
  if (!detail) {
    return `<main class="pr-main-shell">${headerHtml}</main>`
  }

  const dominantLang = dominantPrLanguage(detail.files)
  const vm = state.analysis ? toAnalysisViewModel(state.analysis, detail.summary, detail.files) : null
  const inlineNotes = vm?.inlineNotes ?? []
  const visibleTimelineCount = timelineCounts?.totalCount ?? 0
  const unresolvedThreadCount = timelineCounts?.unresolvedThreadCount ?? 0
  const timelineCountPillsHtml = `
    ${unresolvedThreadCount > 0 ? `<span class="pill warning">未解決 ${unresolvedThreadCount}</span>` : ''}
    <span class="pill neutral">表示 ${visibleTimelineCount}件</span>
  `

  // 横 3 列だとコードもサマリーも幅が足りなくなるため、上段をコード確認、下段をサマリー（左）とコメント履歴（右）に分ける。
  // 3 つのペインは常に DOM に置き、幅に応じた出し分け（2 列・タブ・xs の 1 ペイン）は CSS の data 属性で切り替える。
  return `
    <main class="pr-main-shell">
      ${headerHtml}
      ${
        state.job && state.job.stage === 'failed'
          ? `<div class="status-strip danger"><span>AI チェックエラー: ${esc(state.job.stageLabel)}</span></div>`
          : ''
      }
      <div class="pr-workbench-vsplit" id="pr-workbench">
        ${renderCenterDiffColumnHtml(detail, state.analysis, inlineNotes)}
        <div class="splitter-h" data-splitter="upper-h" title="ドラッグして上段（コード）と下段の高さを調整"></div>
        <div class="pane-lower-split" id="pane-lower-split">
          <nav class="nav-tabs lower-tabs">
            <button type="button" class="nav-tab ${state.lowerTab === 'summary' ? 'active' : ''}" data-action="set-lower-tab" data-ltab="summary">サマリー・判定</button>
            <button type="button" class="nav-tab ${state.lowerTab === 'conversation' ? 'active' : ''}" data-action="set-lower-tab" data-ltab="conversation">
              コメント・履歴 (${visibleTimelineCount})
              ${unresolvedThreadCount > 0 ? `<span class="count-circle red" title="未解決スレッド">${unresolvedThreadCount}</span>` : ''}
            </button>
          </nav>
          <section class="lower-pane-summary">
            <header class="lower-pane-head">
              <span class="lower-pane-title">サマリー・AI判定</span>
            </header>
            <div class="right-scroll" id="right-summary-scroll">
              ${renderRightSummaryTabHtml(detail, state.analysis, dominantLang)}
            </div>
            ${renderReviewStackDockHtml(detail, state.analysis)}
          </section>
          <div class="splitter-lower-v" data-splitter="lower-v" title="ドラッグしてサマリーとコメント履歴の幅を調整"></div>
          <section class="lower-pane-timeline">
            <header class="lower-pane-head">
              <span class="lower-pane-title">コメント・履歴</span>
              <span class="badges-row">${timelineCountPillsHtml}</span>
            </header>
            <div class="right-scroll" id="lower-timeline-scroll">
              ${renderRightConversationTabHtml(detail, dominantLang)}
            </div>
          </section>
        </div>
      </div>
    </main>
  `
}

// --------------------------------------------------------------------------- Root Render with Scroll & Focus Preservation

type FocusedInputSnapshot = {
  selector: string
  selStart: number | null
  selEnd: number | null
  scrollTop: number
}

function captureFocusedInput(): FocusedInputSnapshot | null {
  const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null
  if (!active || !document.getElementById('app')?.contains(active)) return null

  let selector = ''
  if (active.id) selector = `#${CSS.escape(active.id)}`
  else if (active.dataset.findingDraft) {
    selector = `[data-finding-draft="${CSS.escape(active.dataset.findingDraft)}"]`
  } else if (active.dataset.lineDraft) {
    selector = `[data-line-draft="${CSS.escape(active.dataset.lineDraft)}"]`
  } else if (active.dataset.threadInput) {
    // 同じスレッドの返信欄が差分ペインとタイムラインの両方にあるため、入力していた側へフォーカスを戻す
    selector = active.dataset.threadScope
      ? `[data-thread-input="${CSS.escape(active.dataset.threadInput)}"][data-thread-scope="${CSS.escape(active.dataset.threadScope)}"]`
      : `[data-thread-input="${CSS.escape(active.dataset.threadInput)}"]:not([data-thread-scope])`
  } else if (active.dataset.stackEdit) {
    selector = `[data-stack-edit="${CSS.escape(active.dataset.stackEdit)}"]`
  }
  if (!selector) return null

  let selStart: number | null = null
  let selEnd: number | null = null
  try {
    selStart = active.selectionStart
    selEnd = active.selectionEnd
  } catch {
    // selection 非対応型は無視
  }
  return { selector, selStart, selEnd, scrollTop: active.scrollTop }
}

function restoreFocusedInput(snap: FocusedInputSnapshot | null): void {
  if (!snap) return
  const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(snap.selector)
  if (!el) return
  // ボタンを押したあとに別の場所を読んでいるとき、バックグラウンドの再描画でボタンの位置へスクロールさせない
  el.focus({ preventScroll: true })
  if (snap.selStart !== null && snap.selEnd !== null) {
    try {
      el.setSelectionRange(snap.selStart, snap.selEnd)
    } catch {
      // 無視
    }
  }
  el.scrollTop = snap.scrollTop
}

/**
 * 「…」のメニューを開き、先頭の項目にフォーカスを移す。
 * 一覧を再描画すると、押した「…」が差し替わってフォーカスが外れるので、メニューの要素だけを追加する。
 */
function openSetupMenu(toggleEl: HTMLElement): void {
  closeSetupMenu()
  const snap = state.snapshot
  const pr = snap?.prs.find((p) => p.key === toggleEl.dataset.pr)
  const others = snap && pr ? getReviewerSetupActions(snap, pr).slice(1) : []
  if (!pr || others.length === 0) {
    // 一覧を表示したあとに PR の状態が変わり、個別の操作がなくなった場合
    render()
    return
  }
  toggleEl.insertAdjacentHTML(
    'afterend',
    `<div class="btn-menu" role="menu" aria-label="個別の操作">${others
      .map(
        (action) =>
          `<button type="button" class="btn-menu-item" role="menuitem" ${reviewerSetupAttrs(pr, action)}>${esc(action.label)}</button>`
      )
      .join('')}</div>`
  )
  toggleEl.setAttribute('aria-expanded', 'true')
  const menuEl = getOpenSetupMenu()
  if (!menuEl) return
  // 一覧をスクロールしてメニューを表示すると、項目がカーソルの下に来て、続けて押したときに実行される。
  // 下側に収まらないときは「…」の上側に表示し、上側にも収まらないときもスクロールしない
  const listBottom = document.getElementById('left-scroll')?.getBoundingClientRect().bottom ?? 0
  menuEl.classList.toggle('above', menuEl.getBoundingClientRect().bottom > listBottom)
  menuEl.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true })
}

function getOpenSetupMenu(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.btn-menu')
}

/**
 * 「…」のメニューを閉じる。
 * メニューの外のボタンを押したときは、mousedown でフォーカスが移った時点で呼ばれる。
 * ここで一覧を再描画すると、押したボタンが差し替わって click が発生しないので、メニューの要素だけを削除する。
 */
function closeSetupMenu(): void {
  const menuEl = getOpenSetupMenu()
  if (!menuEl) return
  const toggleEl = menuEl.previousElementSibling as HTMLElement | null
  toggleEl?.setAttribute('aria-expanded', 'false')
  // フォーカスのある要素を削除すると focusout が発生し、この関数が再度呼ばれるので、先にフォーカスを「…」へ移す
  if (menuEl.contains(document.activeElement)) toggleEl?.focus()
  menuEl.remove()
}

function renderListSlotOnly(): void {
  if (!state.snapshot) return
  const scrollEl = document.getElementById('left-scroll')
  if (!scrollEl) {
    render()
    return
  }
  // 検索欄の入力中は、同期の結果を state.snapshot にだけ反映し、画面全体の再描画を保留している。
  // 一覧だけを再描画すると同期前の件数がタブに残るので、件数も同じ snapshot で更新する
  const headEl = document.getElementById('left-list-head')
  if (headEl) headEl.innerHTML = renderLeftListHeadHtml(state.snapshot)
  scrollEl.innerHTML = buildLeftListContentHtml(state.snapshot)
  fitReviewerRowsInDom()
  hydrateMissingAvatarsInDom()
  hydrateRemoteImagesInDom()
}

// スクロール位置を覚えておく領域。id → scrollMemory のキー接頭辞
const SCROLL_REGIONS: { id: string; prefix: string }[] = [
  { id: 'center-diff-scroll', prefix: 'diff' },
  { id: 'center-tree-scroll', prefix: 'tree' },
  { id: 'right-summary-scroll', prefix: 'summary' },
  { id: 'lower-timeline-scroll', prefix: 'timeline' }
]

/**
 * 各スクロール領域の位置を記録する。
 * display:none のペインは scrollTop が 0 として読めてしまうため、表示中の領域だけを記録して覚えた位置を潰さない。
 */
function saveScrollPositions(): void {
  const leftEl = document.getElementById('left-scroll')
  if (leftEl && leftEl.clientHeight > 0) {
    scrollMemory.set(`left:${getEffectiveLeftTab(state.snapshot)}`, leftEl.scrollTop)
  }
  for (const region of SCROLL_REGIONS) {
    const el = document.getElementById(region.id)
    if (el && el.dataset.prScope && el.clientHeight > 0) {
      scrollMemory.set(`${region.prefix}:${el.dataset.prScope}`, el.scrollTop)
    }
  }
}

function restoreScrollPositions(prScope: string): void {
  const leftEl = document.getElementById('left-scroll')
  if (leftEl) leftEl.scrollTop = scrollMemory.get(`left:${getEffectiveLeftTab(state.snapshot)}`) ?? 0
  for (const region of SCROLL_REGIONS) {
    const el = document.getElementById(region.id)
    if (!el) continue
    el.dataset.prScope = prScope
    el.scrollTop = scrollMemory.get(`${region.prefix}:${prScope}`) ?? 0
  }
}

function render(): void {
  const root = document.getElementById('app')
  if (!root) return
  pendingBackgroundRender = false

  const snap = state.snapshot
  if (state.loading && !snap) {
    root.innerHTML = `<div class="detail-empty">PR 監視データを読み込んでいます...</div>`
    return
  }
  if (!snap) return

  const prScope = state.selectedPrKey || '__none__'
  saveScrollPositions()

  const focusSnap = captureFocusedInput()
  // 入力欄を差し替えると focusout が発生し、宛先の入力が終わった扱いになるので、差し替えたあとに元の状態に戻す
  const mentionSnap = { ...mentionState }
  const isMentionMenuOpen = Boolean(getMentionMenu())

  const isSyncBusy = snap.isSyncing || isActionPending('refresh')
  // 個々のボタンが画面外にあっても何かが進行中だと分かるよう、トップバーの下端に不定進捗バーを出す
  const showTopProgress = hasPendingActions() || state.detailLoading || snap.isSyncing

  root.innerHTML = `
    <header class="topbar">
      <div class="topbar-left">
        <span class="brand-title">PR Reviews</span>
        ${
          snap.viewerLogin
            ? `<span class="viewer-chip">${renderAvatarImg(snap.viewerLogin)}<span>${esc(snap.viewerLogin)}</span></span>`
            : ''
        }
      </div>
      <div class="topbar-right">
        <button type="button" class="btn xs ghost" data-action="cycle-font-scale" title="文字サイズを切り替え">${esc(fontScaleButtonLabel(currentEffectiveFontScale()))}</button>
        ${
          snap.unreadTotal > 0 || isActionPending('mark-all-read')
            ? `<button type="button" class="btn xs ghost" data-action="mark-all-read"${actionBusyAttrs('mark-all-read')}>${actionLabelHtml('mark-all-read', '未読クリア')}</button>`
            : ''
        }
        <button type="button" class="btn xs" data-action="refresh" ${state.busy || isSyncBusy ? 'disabled' : ''} ${isSyncBusy ? 'aria-busy="true"' : ''}>
          ${isSyncBusy ? spinnerLabelHtml('同期中...') : '同期'}
        </button>
      </div>
      ${showTopProgress ? `<div class="topbar-progress" role="progressbar" aria-label="処理中"></div>` : ''}
    </header>

    ${
      snap.syncError
        ? `<div class="status-strip danger"><span>同期エラー: ${esc(snap.syncError)}</span></div>`
        : ''
    }

    ${
      state.banner
        ? `<div class="status-strip ${state.banner.tone}" role="status">
            <span>${esc(state.banner.message)}</span>
            <button type="button" class="btn xs ghost" data-action="close-banner">閉じる</button>
          </div>`
        : ''
    }

    <div class="workspace-3col">
      ${renderLeftColumnHtml(snap)}
      <div class="splitter-v splitter-left" data-splitter="left" title="ドラッグして左カラム幅を調整"></div>
      ${renderPrMainShellHtml(snap)}
    </div>
  `

  applyLayoutSolver()
  restoreMarkdownDetailsOpenState()
  hydrateRemoteImagesInDom()
  // <details> の開閉と画像の表示で高さが変わるため、スクロール位置はそのあとに決める
  restoreScrollPositions(prScope)
  restoreFocusedInput(focusSnap)
  // 送信の完了などで入力欄が消えたときは、次の入力欄に前の状態が残らないように、戻さない
  if (getFocusedCommentInput()) {
    Object.assign(mentionState, mentionSnap)
    if (isMentionMenuOpen) updateMentionMenu()
  }
  fitReviewerRowsInDom()
  hydrateMissingAvatarsInDom()
  applyNotificationEffects()
}

// --------------------------------------------------------------------------- Event Delegation & Full Keyboard Handling

function wireDomEvents(): void {
  const root = document.getElementById('app')
  const overlay = document.getElementById('overlay-root')
  if (!root || !overlay) return

  // load はバブリングしないため、キャプチャで受け取る
  document.addEventListener('load', scrollToNotificationTarget, true)
  // Tab キーでペインの外から移動したときの keydown は、移動する前の要素で発生するため、focusin も監視する
  for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown', 'focusin']) {
    document.addEventListener(type, stopFollowingNotificationTarget, { capture: true, passive: true })
  }

  document.addEventListener('compositionstart', () => {
    isImeComposing = true
  })

  document.addEventListener('compositionend', (ev) => {
    isImeComposing = false
    const el = ev.target as HTMLInputElement | null
    if (el?.id === 'search-input') {
      state.searchQuery = el.value
      state.kbdPrIndex = 0
      renderListSlotOnly()
    } else if (el?.id === 'picker-search-input') {
      pickerState.query = el.value
      renderPickerListOnly()
    } else {
      updateMentionMenu()
    }
    flushPendingBackgroundRender()
  })

  // カーソルを「@」から離れた位置に移したときや、テキストを選択したときに、候補を閉じる。
  // 閉じているときは、「@」の直後に移しただけでは表示しない
  document.addEventListener('selectionchange', () => {
    if (!mentionState.input || isImeComposing) return
    if (readMentionInput()?.start !== mentionState.input.start) closeMentionMenu()
    else if (getMentionMenu()) updateMentionMenu()
  })

  document.addEventListener(
    'scroll',
    (ev) => {
      if (ev.target instanceof Element) followMentionScroll(ev.target)
    },
    { capture: true, passive: true }
  )

  document.addEventListener('mousedown', (ev) => {
    if (ev.button === 0) isMouseDown = true
  })
  // 選択したテキストをドラッグしたときや、Ctrl+クリックでコンテキストメニューを開いたときは、mouseup が発生しないことがある
  for (const type of ['mouseup', 'dragend', 'contextmenu']) {
    document.addEventListener(type, () => {
      isMouseDown = false
      // click は mouseup の直後に発生するので、click の処理が終わってから再描画する
      window.setTimeout(flushPendingBackgroundRender, 0)
    })
  }

  document.addEventListener('focusout', (ev) => {
    isImeComposing = false
    const menuGroupEl = getOpenSetupMenu()?.parentElement
    if (menuGroupEl && !menuGroupEl.contains(ev.relatedTarget as Node | null)) closeSetupMenu()
    closeMentionMenu()
    mentionState.dismissedStart = null
    window.setTimeout(flushPendingBackgroundRender, 0)
  })

  // レビュアー検索ポップオーバーのイベント（キーボード完結＋マウス操作）
  overlay.addEventListener('input', (ev) => {
    const el = ev.target as HTMLInputElement | null
    if (el?.id === 'picker-search-input') {
      pickerState.query = el.value
      if (!isImeComposing) {
        renderPickerListOnly()
      }
    }
  })

  overlay.addEventListener('mousedown', (ev) => {
    const target = ev.target as HTMLElement | null
    if (target?.closest('[data-picker-key], [data-picker-manual], .mention-menu')) {
      // リスト項目クリック時に検索 input やコメントの入力欄からフォーカスを奪わない
      ev.preventDefault()
    }
  })

  overlay.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement | null
    if (!target) return

    const mentionEl = target.closest<HTMLElement>('[data-mention]')
    if (mentionEl?.dataset.mention) {
      insertMention(mentionEl.dataset.mention)
      return
    }

    const actBtn = target.closest<HTMLElement>('[data-picker-action]')
    if (actBtn) {
      const act = actBtn.dataset.pickerAction
      if (act === 'cancel') closeReviewerPicker(true)
      else if (act === 'confirm') void confirmReviewerPicker(false)
      else if (act === 'confirm-and-save-default') void confirmReviewerPicker(true)
      return
    }

    const manualEl = target.closest<HTMLElement>('[data-picker-manual]')
    if (manualEl?.dataset.pickerManual) {
      const login = manualEl.dataset.pickerManual
      pickerState.users.push({ login, name: null, avatarUrl: '' })
      pickerState.stagedSet.add(login.toLowerCase())
      pickerState.query = ''
      const searchInp = document.getElementById('picker-search-input') as HTMLInputElement | null
      if (searchInp) searchInp.value = ''
      renderPickerListOnly()
      return
    }

    const rowEl = target.closest<HTMLElement>('[data-picker-key]')
    if (rowEl?.dataset.pickerKey) {
      togglePickerEntryByKey(rowEl.dataset.pickerKey)
    }
  })

  // グローバルキーボード操作（IME 安全ガード付き）
  document.addEventListener('keydown', (ev) => {
    if (isImeKeyEvent(ev)) return

    // 1. レビュアー検索ポップオーバーが開いているとき
    if (pickerState.open) {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        closeReviewerPicker(true)
        return
      }
      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
        ev.preventDefault()
        void confirmReviewerPicker(false)
        return
      }
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault()
        const entries = getFilteredPickerEntries()
        if (entries.length === 0) return
        const curIdx = entries.findIndex((e) => e.key === pickerState.activeKey)
        const delta = ev.key === 'ArrowDown' ? 1 : -1
        const nextIdx =
          curIdx < 0 ? 0 : (curIdx + delta + entries.length) % entries.length
        pickerState.activeKey = entries[nextIdx].key
        renderPickerListOnly()
        return
      }
      if (ev.key === 'Enter') {
        const activeTag = (document.activeElement as HTMLElement | null)?.dataset?.pickerAction
        if (activeTag === 'confirm') {
          ev.preventDefault()
          void confirmReviewerPicker(false)
          return
        }
        if (activeTag === 'confirm-and-save-default') {
          ev.preventDefault()
          void confirmReviewerPicker(true)
          return
        }
        if (activeTag === 'cancel') {
          ev.preventDefault()
          closeReviewerPicker(true)
          return
        }
        ev.preventDefault()
        const entries = getFilteredPickerEntries()
        if (entries.length > 0) {
          togglePickerEntryByKey(pickerState.activeKey || entries[0].key)
        } else {
          const manualLogin = pickerState.query.trim().replace(/^@/, '')
          if (/^[A-Za-z0-9-]+$/.test(manualLogin)) {
            pickerState.users.push({ login: manualLogin, name: null, avatarUrl: '' })
            pickerState.stagedSet.add(manualLogin.toLowerCase())
            pickerState.query = ''
            const inp = document.getElementById('picker-search-input') as HTMLInputElement | null
            if (inp) inp.value = ''
            renderPickerListOnly()
          }
        }
        return
      }
      return
    }

    if (handleMentionMenuKey(ev)) {
      ev.preventDefault()
      return
    }

    const activeEl = document.activeElement as HTMLElement | null

    // 2. インラインコメント欄 / 指摘コメント欄での ⌘Enter（スタック追加）＆ Esc
    if (activeEl?.tagName === 'TEXTAREA') {
      const ta = activeEl as HTMLTextAreaElement
      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
        if (ev.repeat) {
          ev.preventDefault()
          return
        }
        if (ta.dataset.lineDraft && state.openLineDraftKey === ta.dataset.lineDraft) {
          ev.preventDefault()
          const btn = document.querySelector<HTMLElement>('[data-action="stack-line-comment"]')
          btn?.click()
          return
        }
        if (ta.dataset.findingDraft) {
          ev.preventDefault()
          const fKey = ta.dataset.findingDraft
          const hit = findAnalysisFindingByKey(state.analysis, fKey)
          if (hit) upsertFindingToStack(fKey, hit)
          return
        }
        if (ta.id === 'review-body-input') {
          ev.preventDefault()
          void handleSubmitBatchReview()
          return
        }
      }
      if (ev.key === 'Escape' && ta.dataset.lineDraft) {
        ev.preventDefault()
        state.openLineDraftKey = null
        render()
        return
      }
    }

    // 3. 検索欄フォーカス中または非入力時の PR リスト ↑↓ 移動 ＆ Enter 決定
    const inSearch = activeEl?.id === 'search-input'
    const inOtherInput =
      !inSearch &&
      Boolean(
        activeEl &&
          (activeEl.tagName === 'INPUT' ||
            activeEl.tagName === 'TEXTAREA' ||
            activeEl.tagName === 'SELECT')
      )

    const setupMenuEl = getOpenSetupMenu()
    if (setupMenuEl && ev.key === 'Escape') {
      ev.preventDefault()
      closeSetupMenu()
      flushPendingBackgroundRender()
      return
    }
    if (setupMenuEl?.contains(activeEl)) {
      // 「…」で Enter を長押しすると、開いたメニューの先頭の項目がキーリピートで実行される
      if (ev.key === 'Enter' && ev.repeat) {
        ev.preventDefault()
        return
      }
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault()
        const items = Array.from(setupMenuEl.querySelectorAll<HTMLElement>('[role="menuitem"]'))
        const delta = ev.key === 'ArrowDown' ? 1 : -1
        const current = items.findIndex((item) => item === activeEl)
        items[(current + delta + items.length) % items.length]?.focus()
        return
      }
    }

    if (ev.key === 'Escape') {
      if (state.treeOpen) {
        ev.preventDefault()
        state.treeOpen = false
        applyLayoutSolver()
        return
      }
      if (state.openLineDraftKey) {
        ev.preventDefault()
        state.openLineDraftKey = null
        render()
        return
      }
    }

    if (!inOtherInput && state.snapshot) {
      if (ev.key === 'q' && !inSearch && state.selectedPrKey && !ev.metaKey && !ev.ctrlKey) {
        const trigger = document.querySelector<HTMLElement>('[data-action="open-pr-reviewer-picker"]')
        if (trigger) {
          ev.preventDefault()
          trigger.click()
          return
        }
      }

      if (
        (inSearch || !activeEl || activeEl === document.body) &&
        (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')
      ) {
        const list = toDisplayOrder(getVisibleStackGroups(state.snapshot))
        if (list.length > 0) {
          ev.preventDefault()
          const cur =
            state.kbdPrIndex >= 0
              ? state.kbdPrIndex
              : Math.max(
                  0,
                  list.findIndex((p) => p.key === state.selectedPrKey)
                )
          const delta = ev.key === 'ArrowDown' ? 1 : -1
          state.kbdPrIndex = (cur + delta + list.length) % list.length
          renderListSlotOnly()
          const cardEl = document.querySelector<HTMLElement>(
            `[data-card-pr="${CSS.escape(list[state.kbdPrIndex].key)}"]`
          )
          cardEl?.scrollIntoView({ block: 'nearest' })
          return
        }
      }

      if (inSearch && ev.key === 'Enter') {
        const list = toDisplayOrder(getVisibleStackGroups(state.snapshot))
        const pick = list[Math.max(0, state.kbdPrIndex)]
        if (pick) {
          ev.preventDefault()
          void openPrDetail(pick.key)
          return
        }
      }
    }

    if (ev.key === 'Enter' && !ev.repeat) {
      const extLink = (ev.target as HTMLElement | null)?.closest<HTMLElement>('[data-external-url]')
      if (extLink?.dataset.externalUrl) {
        ev.preventDefault()
        openSafeExternalUrl(extLink.dataset.externalUrl)
      }
    }
  })

  // メイン画面クリックイベント委譲
  root.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement | null
    if (!target) return

    const extLink = target.closest<HTMLElement>('[data-external-url]')
    if (extLink) {
      ev.preventDefault()
      openSafeExternalUrl(extLink.dataset.externalUrl)
      return
    }

    // リンクで包まれていない画像は、クリックで元の URL をブラウザで開く（パネル内では縮小表示のため）
    const mdImg = target.closest<HTMLImageElement>('img.md-img.is-loaded')
    if (mdImg?.dataset.remoteSrc) {
      ev.preventDefault()
      openSafeExternalUrl(mdImg.dataset.remoteSrc)
      return
    }

    const btn = target.closest<HTMLElement>('[data-action]')
    if (!btn) return
    const action = btn.dataset.action

    switch (action) {
      case 'refresh':
        void handleRefresh()
        break
      case 'close-banner':
        state.banner = null
        render()
        break
      case 'mark-all-read':
        void handleMarkAllRead()
        break
      case 'cycle-font-scale': {
        const cur = currentEffectiveFontScale()
        const next: FontScale =
          cur === 'standard' ? 'large' : cur === 'large' ? 'xlarge' : 'standard'
        state.prefs.fontScale = next
        applyFontScaleToDocument()
        void savePrefs()
        render()
        break
      }
      case 'toggle-left-rail': {
        const rootEl = document.getElementById('app')
        const currentlyRail = rootEl?.dataset.leftRail === '1'
        state.leftRailForced = !currentlyRail
        applyLayoutSolver()
        fitReviewerRowsInDom()
        break
      }
      case 'switch-tab': {
        const tab = btn.dataset.tab as LeftTab
        if (tab) {
          state.prefs.activeTab = tab
          state.kbdPrIndex = -1
          void savePrefs()
          render()
        }
        break
      }
      case 'toggle-approved':
        state.prefs.includeApprovedByMe = !state.prefs.includeApprovedByMe
        void savePrefs()
        render()
        break
      case 'toggle-drafts':
        state.prefs.includeDrafts = !state.prefs.includeDrafts
        void savePrefs()
        render()
        break
      case 'open-pr': {
        const prKey = btn.dataset.pr
        if (prKey) void openPrDetail(prKey)
        break
      }
      case 'open-notification': {
        const notificationId = btn.dataset.notification
        // カードの文章をドラッグして選択しただけのときは、通知を開かない
        const selection = window.getSelection()
        if (selection && !selection.isCollapsed && btn.contains(selection.anchorNode)) break
        if (notificationId) openNotification(notificationId)
        break
      }
      case 'back-to-list':
        state.selectedPrKey = null
        if (state.openedNotification) state.banner = null
        state.openedNotification = null
        render()
        break
      case 'set-mpane': {
        const mp = btn.dataset.mpane as MediumPaneMode
        if (mp) {
          state.mediumPane = mp
          render()
          flushPendingDiffReveal()
        }
        break
      }
      case 'set-lower-tab': {
        const lt = btn.dataset.ltab as LowerSubTab
        if (lt === 'summary' || lt === 'conversation') {
          state.lowerTab = lt
          render()
        }
        break
      }
      case 'toggle-tree-popover':
        state.treeOpen = !state.treeOpen
        applyLayoutSolver()
        break
      case 'toggle-ai-notes':
        state.prefs.showAiNotes = !state.prefs.showAiNotes
        void savePrefs()
        applyLayoutSolver()
        render()
        break
      case 'toggle-diff-wrap':
        state.prefs.wrapDiff = !state.prefs.wrapDiff
        void savePrefs()
        applyLayoutSolver()
        render()
        break
      case 'toggle-unresolved':
        state.unresolvedOnly = !state.unresolvedOnly
        render()
        break
      case 'run-ai': {
        const prKey = btn.dataset.pr
        if (prKey) void handleRunAiCheck(prKey, btn.dataset.refreshNotion === '1')
        break
      }
      case 'assign-self': {
        const prKey = btn.dataset.pr
        if (prKey) void handleAssignSelf(prKey)
        break
      }
      case 'reviewer-setup': {
        const prKey = btn.dataset.pr
        closeSetupMenu()
        if (prKey) {
          void handleReviewerSetup(prKey, btn.dataset.setupKind as ReviewerSetupAction['kind'])
        }
        break
      }
      case 'toggle-setup-menu': {
        if (btn.getAttribute('aria-expanded') === 'true') {
          closeSetupMenu()
          flushPendingBackgroundRender()
        } else {
          openSetupMenu(btn)
        }
        break
      }
      case 'open-pr-reviewer-picker': {
        const prKey = btn.dataset.pr
        const summary =
          state.detail?.summary ?? state.snapshot?.prs.find((p) => p.key === prKey)
        if (summary) {
          openReviewerPicker({
            mode: 'pr',
            repo: summary.repo,
            prKey: summary.key,
            initialLogins: summary.requestedReviewers,
            triggerEl: btn,
            triggerSelector: '[data-action="open-pr-reviewer-picker"]'
          })
        }
        break
      }
      case 'open-new-preset-picker': {
        const repo = state.presetRepo || state.snapshot?.monitoredRepos[0] || '*'
        const existing = state.snapshot?.presets.find(
          (p) =>
            p.repo.toLowerCase() === repo.toLowerCase() &&
            p.label === state.presetLabel.trim()
        )
        openReviewerPicker({
          mode: 'preset',
          repo,
          presetId: existing?.id || '',
          presetLabel: state.presetLabel.trim() || 'デフォルトレビュアー',
          initialLogins: existing?.reviewers ?? [],
          triggerEl: btn,
          triggerSelector: '[data-action="open-new-preset-picker"]'
        })
        break
      }
      case 'open-preset-member-picker': {
        const preset = state.snapshot?.presets.find((p) => p.id === btn.dataset.preset)
        if (preset) {
          openReviewerPicker({
            mode: 'preset',
            repo: preset.repo,
            presetId: preset.id,
            presetLabel: preset.label,
            initialLogins: preset.reviewers,
            triggerEl: btn,
            triggerSelector: `[data-action="open-preset-member-picker"][data-preset="${CSS.escape(preset.id)}"]`
          })
        }
        break
      }
      case 'delete-preset': {
        const id = btn.dataset.preset
        if (id) void handleDeletePreset(id)
        break
      }
      case 'jump-diff-file': {
        const filename = btn.dataset.file
        if (filename) revealInCenterDiff({ file: filename, line: null })
        break
      }
      case 'reveal-diff-line': {
        const filename = btn.dataset.file
        const side = (btn.dataset.side === 'LEFT' ? 'LEFT' : 'RIGHT') as 'LEFT' | 'RIGHT'
        const lineNum = btn.dataset.line ? Number(btn.dataset.line) : null
        if (filename) {
          revealInCenterDiff({
            file: filename,
            side,
            line: lineNum && Number.isFinite(lineNum) ? lineNum : null
          })
        }
        break
      }
      case 'toggle-diff-file': {
        const filename = btn.dataset.file
        if (filename) {
          if (state.collapsedDiffFiles.has(filename)) {
            state.collapsedDiffFiles.delete(filename)
            state.forceExpandedDiffFiles.add(filename)
          } else {
            state.collapsedDiffFiles.add(filename)
          }
          render()
        }
        break
      }
      case 'load-deferred-patch': {
        const filename = btn.dataset.file
        if (filename && state.detail) {
          const fileObj = state.detail.files.find((f) => f.filename === filename)
          if (fileObj) void loadDeferredFilePatch(state.detail.summary.key, fileObj)
        }
        break
      }
      case 'toggle-diff-dir': {
        const dirPath = btn.dataset.dir
        if (dirPath) {
          if (state.collapsedDiffDirs.has(dirPath)) state.collapsedDiffDirs.delete(dirPath)
          else state.collapsedDiffDirs.add(dirPath)
          render()
        }
        break
      }
      case 'toggle-all-diff-dirs': {
        if (state.detail) {
          const allDirs = collectAllDirPaths(buildCompactedFileTree(state.detail.files))
          const allCollapsed =
            allDirs.length > 0 && allDirs.every((d) => state.collapsedDiffDirs.has(d))
          if (allCollapsed) state.collapsedDiffDirs.clear()
          else for (const d of allDirs) state.collapsedDiffDirs.add(d)
          render()
        }
        break
      }
      case 'toggle-ov-expand': {
        const ovKey = btn.dataset.ovKey
        if (ovKey) {
          if (state.expandedOverviewKeys.has(ovKey)) state.expandedOverviewKeys.delete(ovKey)
          else state.expandedOverviewKeys.add(ovKey)
          render()
        }
        break
      }
      case 'open-line-comment': {
        const file = btn.dataset.file
        const side = (btn.dataset.side === 'LEFT' ? 'LEFT' : 'RIGHT') as 'LEFT' | 'RIGHT'
        const line = Number(btn.dataset.line || '0')
        if (file && line > 0 && state.detail) {
          const dKey = lineDraftStateKey(state.detail.summary.key, file, side, line)
          state.openLineDraftKey = dKey
          render()
          const ta = document.querySelector<HTMLTextAreaElement>(
            `[data-line-draft="${CSS.escape(dKey)}"]`
          )
          ta?.focus()
        }
        break
      }
      case 'close-line-comment':
        state.openLineDraftKey = null
        render()
        break
      case 'format-line-draft': {
        const dKey = btn.dataset.draftKey
        if (dKey) {
          state.lineCommentDrafts[dKey] = formatJapanesePrComment(
            state.lineCommentDrafts[dKey] || ''
          )
          flashFeedback(`format-line:${dKey}`)
          render()
        }
        break
      }
      case 'stack-line-comment': {
        const file = btn.dataset.file
        const side = (btn.dataset.side === 'LEFT' ? 'LEFT' : 'RIGHT') as 'LEFT' | 'RIGHT'
        const line = Number(btn.dataset.line || '0')
        if (file && line > 0) addDiffLineCommentToStack(file, side, line)
        break
      }
      case 'format-finding-draft': {
        const fKey = btn.dataset.findingKey
        if (fKey && state.detail && state.analysis) {
          const prKey = state.detail.summary.key
          const hit = findAnalysisFindingByKey(state.analysis, fKey)
          if (hit) {
            const cur = getFindingDraftText(prKey, fKey, hit)
            state.findingReplyDrafts[findingDraftStateKey(prKey, fKey)] =
              formatJapanesePrComment(cur)
            flashFeedback(`format-finding:${fKey}`)
            render()
          }
        }
        break
      }
      case 'stack-finding-comment': {
        const fKey = btn.dataset.findingKey
        if (fKey && state.analysis) {
          const hit = findAnalysisFindingByKey(state.analysis, fKey)
          if (hit) upsertFindingToStack(fKey, hit)
        }
        break
      }
      case 'remove-stack-item': {
        const stackId = btn.dataset.stackId
        if (stackId && state.detail) removeStackItem(state.detail.summary.key, stackId)
        break
      }
      case 'edit-stack-item': {
        const stackId = btn.dataset.stackId
        if (stackId && state.detail) {
          const found = getStackForPr(state.detail.summary.key).find((s) => s.id === stackId)
          if (found) {
            state.editingStackId = stackId
            state.editingStackDraft = found.body
            render()
          }
        }
        break
      }
      case 'cancel-stack-edit':
        state.editingStackId = null
        state.editingStackDraft = ''
        render()
        break
      case 'save-stack-edit': {
        const stackId = btn.dataset.stackId
        if (stackId && state.detail) saveEditedStackItem(state.detail.summary.key, stackId)
        break
      }
      case 'toggle-stack-dock':
        state.stackDockExpanded = !state.stackDockExpanded
        render()
        break
      case 'pick-review-event': {
        const evName = btn.dataset.event as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'
        if (evName && state.detail && !state.detail.summary.roles.isAuthor) {
          const prKey = state.detail.summary.key
          state.reviewEventsByPr[prKey] = evName
          state.reviewEventTouchedByPr[prKey] = true
          render()
        }
        break
      }
      case 'insert-ai-review':
        if (state.analysis && state.detail) {
          const prKey = state.detail.summary.key
          state.reviewDraftsByPr[prKey] = state.analysis.overallVerdict.suggestedReviewBody
          syncPrStackToWorker(prKey, true)
          flashFeedback('insert-ai-review')
          render()
        }
        break
      case 'format-review-draft':
        if (state.detail) {
          const prKey = state.detail.summary.key
          state.reviewDraftsByPr[prKey] = formatJapanesePrComment(
            state.reviewDraftsByPr[prKey] || ''
          )
          syncPrStackToWorker(prKey, true)
          flashFeedback('format-review')
          render()
        }
        break
      case 'submit-batch-review':
        void handleSubmitBatchReview()
        break
      case 'filter-timeline-author': {
        const author = (btn.dataset.author || '').trim()
        if (!author) {
          state.timelineAuthorFilter = null
        } else if (
          state.timelineAuthorFilter &&
          state.timelineAuthorFilter.toLowerCase() === author.toLowerCase()
        ) {
          state.timelineAuthorFilter = null
        } else {
          state.timelineAuthorFilter = author
        }
        // 返信だけが一致したスレッドは、畳んだままだと一致した発言が見えないため開いておく
        if (state.timelineAuthorFilter && state.detail) {
          const filtered = buildPrActivityTimeline(state.detail, {
            authorFilter: state.timelineAuthorFilter,
            includeResolved: state.showResolvedInTimeline,
            alwaysShowIds: state.openedNotification?.commentIds
          })
          for (const item of filtered.items) {
            if (item.matchedByReplyOnly && item.threadId) {
              state.expandedTimelineIds.add(item.threadId)
            }
          }
        }
        render()
        break
      }
      case 'toggle-timeline-sort':
        state.timelineSortOrder = state.timelineSortOrder === 'asc' ? 'desc' : 'asc'
        render()
        break
      case 'toggle-timeline-resolved':
        state.showResolvedInTimeline = !state.showResolvedInTimeline
        render()
        break
      case 'toggle-tl-expand': {
        const id = btn.dataset.target
        if (id) {
          if (state.expandedTimelineIds.has(id)) {
            state.expandedTimelineIds.delete(id)
            // 折りたたんだあとに返信欄だけが残らないよう、開いていた返信欄も閉じる
            if (state.openTimelineReplyThreadId === id) state.openTimelineReplyThreadId = null
          } else {
            state.expandedTimelineIds.add(id)
          }
          render()
        }
        break
      }
      case 'toggle-tl-thread-reply': {
        const tid = btn.dataset.thread || null
        state.openTimelineReplyThreadId = state.openTimelineReplyThreadId === tid ? null : tid
        render()
        break
      }
      case 'adv-analyze':
        if (btn.dataset.target) void handleAnalyzeComment(btn.dataset.target)
        break
      case 'adv-choice': {
        const roundId = btn.dataset.round
        if (roundId) {
          state.adviceEdits[roundId] = {
            ...state.adviceEdits[roundId],
            choice: btn.dataset.choice as AdviceChoice
          }
          render()
        }
        break
      }
      case 'adv-reply': {
        // 入力中は再描画を保留しているので、state には、まだ表示していない新しい分析の返信案が入っていることがある。
        // 画面で確認した内容を送信するために、入力欄の値を使う
        const body = btn
          .closest('.advice')
          ?.querySelector<HTMLTextAreaElement>('[data-adv-field^="reply"]')?.value
        const { thread, comment, round: roundId } = btn.dataset
        if (!body || !roundId) break
        if (thread) void handleReplyThread(thread, { targetId: thread, roundId, body })
        else if (comment) void handlePostGeneralComment({ targetId: comment, roundId, body })
        break
      }
      case 'adv-jump':
        if (btn.dataset.thread) jumpToThreadAdvice(btn.dataset.thread)
        break
      case 'format-thread-draft': {
        const threadId = btn.dataset.thread
        if (threadId) {
          state.threadReplyDrafts[threadId] = formatJapanesePrComment(
            state.threadReplyDrafts[threadId] || ''
          )
          // 同じスレッドの返信欄が差分とタイムラインの両方にあるため、押した側にだけ結果を出す
          flashFeedback(
            btn.dataset.threadScope === 'tl'
              ? `format-thread-tl:${threadId}`
              : `format-thread:${threadId}`
          )
          render()
        }
        break
      }
      case 'send-thread-reply': {
        const threadId = btn.dataset.thread
        if (threadId) void handleReplyThread(threadId)
        break
      }
      case 'set-thread-resolved': {
        const threadId = btn.dataset.thread
        const resolved = btn.dataset.resolved === '1'
        if (threadId) void handleToggleThreadResolved(threadId, resolved)
        break
      }
      case 'format-general-draft':
        if (state.detail) {
          const prKey = state.detail.summary.key
          state.generalCommentDraftsByPr[prKey] = formatJapanesePrComment(
            state.generalCommentDraftsByPr[prKey] || ''
          )
          flashFeedback('format-general')
          render()
        }
        break
      case 'send-general-comment':
        void handlePostGeneralComment()
        break
    }
  })

  root.addEventListener('input', (ev) => {
    const el = ev.target as HTMLInputElement | HTMLTextAreaElement | null
    if (!el) return

    if (el.id === 'search-input') {
      state.searchQuery = el.value
      state.kbdPrIndex = 0
      if (!isImeComposing) renderListSlotOnly()
      return
    }
    if (el.id === 'preset-label-input') state.presetLabel = el.value
    else if (el.id === 'general-comment-input' && state.detail) {
      state.generalCommentDraftsByPr[state.detail.summary.key] = el.value
      forgetUnconfirmedPostIfEmpty(`post-comment:${state.detail.summary.key}`, el.value)
    } else if (el.id === 'review-body-input' && state.detail) {
      state.reviewDraftsByPr[state.detail.summary.key] = el.value
      syncPrStackToWorker(state.detail.summary.key, false)
    } else if (el.dataset.findingDraft && state.detail) {
      state.findingReplyDrafts[findingDraftStateKey(state.detail.summary.key, el.dataset.findingDraft)] =
        el.value
    } else if (el.dataset.lineDraft) {
      state.lineCommentDrafts[el.dataset.lineDraft] = el.value
    } else if (el.dataset.stackEdit) {
      state.editingStackDraft = el.value
    } else if (el.dataset.threadInput) {
      state.threadReplyDrafts[el.dataset.threadInput] = el.value
      forgetUnconfirmedPostIfEmpty(`reply-thread:${el.dataset.threadInput}`, el.value)
    } else if (el.dataset.advField && el.dataset.round) {
      state.adviceEdits[el.dataset.round] = {
        ...state.adviceEdits[el.dataset.round],
        [el.dataset.advField]: el.value
      }
      const sendBtn = el.closest('.advice')?.querySelector<HTMLButtonElement>('.go > .btn')
      if (sendBtn && el.dataset.advField !== 'plan') sendBtn.disabled = !el.value.trim()
    }
    if (!isImeComposing) updateMentionMenu()
  })

  root.addEventListener('change', (ev) => {
    const el = ev.target as HTMLInputElement | HTMLSelectElement | null
    if (!el) return
    if (el.id === 'preset-repo-select') {
      state.presetRepo = el.value
    } else if (el.dataset.threadResolve) {
      state.threadResolveFlags[el.dataset.threadResolve] = (el as HTMLInputElement).checked
    }
  })

  // <details> の開閉を覚えて再描画後に復元する。toggle はバブリングしないためキャプチャで拾う
  root.addEventListener(
    'toggle',
    (ev) => {
      const el = ev.target as HTMLElement | null
      if (el instanceof HTMLDetailsElement && el.classList.contains('md-details')) {
        rememberMarkdownDetailsToggle(el)
      }
    },
    true
  )

  // スプリッターのリサイズドラッグ（左カラム幅・上下の高さ・下段の左右幅）
  let fitRafId = 0
  const scheduleFitReviewerRows = () => {
    if (fitRafId) return
    fitRafId = window.requestAnimationFrame(() => {
      fitRafId = 0
      fitReviewerRowsInDom()
    })
  }

  const handleViewportChange = (explicitW?: number) => {
    const w = explicitW ?? (root.clientWidth || window.innerWidth || 0)
    if (w <= 0) return
    const prevMode = state.layoutMode
    const prevFullList = root.dataset.fullList
    applyLayoutSolver(w)
    if (state.layoutMode !== prevMode || root.dataset.fullList !== prevFullList) {
      render()
    } else {
      scheduleFitReviewerRows()
    }
  }

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width ?? root.clientWidth
      handleViewportChange(w)
    })
    ro.observe(root)
  }

  window.addEventListener('resize', () => handleViewportChange())
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) handleViewportChange()
  })

  root.addEventListener('mousedown', (ev) => {
    const target = ev.target as HTMLElement | null
    const splitterKind = target?.dataset?.splitter
    if (
      !target ||
      (splitterKind !== 'left' && splitterKind !== 'upper-h' && splitterKind !== 'lower-v')
    ) {
      return
    }
    ev.preventDefault()
    target.classList.add('dragging')

    const onMove = (moveEv: MouseEvent) => {
      if (splitterKind === 'left') {
        const rect = root.getBoundingClientRect()
        state.prefs.wantLeftWidth = clampNumber(
          moveEv.clientX - rect.left,
          LEFT_MIN_WIDTH,
          LEFT_MAX_WIDTH
        )
      } else if (splitterKind === 'upper-h') {
        const rect = document.getElementById('pr-workbench')?.getBoundingClientRect()
        if (!rect || rect.height <= 0) return
        state.prefs.upperCodeHeightPct = clampNumber(
          Math.round(((moveEv.clientY - rect.top) / rect.height) * 1000) / 10,
          UPPER_HEIGHT_PCT_MIN,
          UPPER_HEIGHT_PCT_MAX
        )
      } else {
        const rect = document.getElementById('pane-lower-split')?.getBoundingClientRect()
        if (!rect || rect.width <= 0) return
        state.prefs.lowerLeftWidthPct = clampNumber(
          Math.round(((moveEv.clientX - rect.left) / rect.width) * 1000) / 10,
          LOWER_LEFT_PCT_MIN,
          LOWER_LEFT_PCT_MAX
        )
      }
      applyLayoutSolver()
      scheduleFitReviewerRows()
    }
    const onUp = () => {
      target.classList.remove('dragging')
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      fitReviewerRowsInDom()
      void savePrefs()
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  })
}

function parseInitialPrKeyFromDocumentText(rawText: string): {
  prKey: string | null
  reveal?: { file: string; side?: 'LEFT' | 'RIGHT'; line?: number }
} {
  const trimmed = rawText.trim()
  if (!trimmed) return { prKey: null }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      const prKey = typeof parsed?.prKey === 'string' ? parsed.prKey.trim() : null
      return {
        prKey,
        ...(parsed?.reveal && typeof parsed.reveal.file === 'string'
          ? { reveal: parsed.reveal }
          : {})
      }
    } catch {
      return { prKey: null }
    }
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/.test(trimmed)) {
    return { prKey: trimmed }
  }
  return { prKey: null }
}

async function boot(): Promise<void> {
  // パネル表示時は orca.document.get() が解決しないため絶対に await しない
  let pendingDocInitial: {
    prKey: string | null
    reveal?: { file: string; side?: 'LEFT' | 'RIGHT'; line?: number }
  } | null = null
  let snapshotLoaded = false

  if (orca.document) {
    void orca.document
      .get()
      .then((doc) => {
        if (doc.content.kind !== 'text') return
        const parsed = parseInitialPrKeyFromDocumentText(doc.content.text)
        if (!parsed.prKey) return
        if (snapshotLoaded && !state.selectedPrKey) {
          void openPrDetail(parsed.prKey, {
            broadcast: false,
            ...(parsed.reveal ? { reveal: parsed.reveal } : {})
          })
        } else {
          pendingDocInitial = parsed
        }
      })
      .catch(() => undefined)
  }

  await Promise.race([
    Promise.all([loadPrefs(), loadStacks()]),
    new Promise<void>((resolve) => window.setTimeout(resolve, 1_500))
  ])
  applyFontScaleToDocument()
  wireDomEvents()

  orca.on('theme', () => {
    requestRenderFromBackground()
  })

  orca.plugin.on('dashboard.updated', ({ snapshot }) => {
    applySnapshot(snapshot)
    requestRenderFromBackground()
  })

  orca.plugin.on('stack.updated', ({ prKey, items, reviewDraft }) => {
    if (items.length > 0) state.pendingStacksByPr[prKey] = items
    else delete state.pendingStacksByPr[prKey]

    const activeEl = document.activeElement as HTMLElement | null
    const typingReviewBodyHere =
      activeEl?.id === 'review-body-input' && state.selectedPrKey === prKey
    if (!typingReviewBodyHere) {
      if (reviewDraft) state.reviewDraftsByPr[prKey] = reviewDraft
      else delete state.reviewDraftsByPr[prKey]
    }
    forgetUnconfirmedReviewIfEmpty(prKey)
    requestRenderFromBackground()
  })

  orca.plugin.on('ui.prSelected', ({ prKey, reveal, notificationId, sourceViewId }) => {
    if (sourceViewId === VIEW_ID || pickerState.open || isUserTypingInField()) return
    const notification = state.snapshot?.notifications.find((n) => n.id === notificationId)
    if (
      state.layoutMode !== 'xs' &&
      prKey &&
      (state.selectedPrKey !== prKey || reveal || notification)
    ) {
      void openPrDetail(prKey, {
        broadcast: false,
        ...(reveal ? { reveal } : {}),
        ...(notification ? { notification } : {})
      })
    }
  })

  orca.plugin.on('ai.jobUpdated', ({ job, analysis, snapshot }) => {
    applySnapshot(snapshot)
    if (state.selectedPrKey === job.prKey) {
      state.job = job.stage === 'completed' ? null : job
      if (analysis) {
        state.analysis = analysis
      }
    }
    requestRenderFromBackground()
  })

  orca.plugin.on('advice.updated', ({ prKey }) => {
    void refreshCommentAdvice(prKey)
  })

  try {
    const { snapshot } = await orca.plugin.request('dashboard.getState')
    snapshotLoaded = true
    applySnapshot(snapshot)
    render()
    if (pendingDocInitial?.prKey && !state.selectedPrKey) {
      void openPrDetail(pendingDocInitial.prKey, {
        broadcast: false,
        ...(pendingDocInitial.reveal ? { reveal: pendingDocInitial.reveal } : {})
      })
    }
  } catch (err) {
    state.loading = false
    state.banner = {
      tone: 'danger',
      message: `初期化失敗: ${err instanceof Error ? err.message : String(err)}`
    }
    render()
  }
}

void boot()
