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
  buildCardReviewerRowModel,
  buildFallbackAvatarDataUri,
  buildPrActivityTimeline,
  ciBadgeInfo,
  commentValidityBadgeInfo,
  computeTabBadgeStats,
  countHiddenInboxPrs,
  filterInboxPrs,
  filterMyPrs,
  isAutomatedBotReviewer,
  matchingPresetsForRepo,
  reviewDecisionBadgeInfo,
  reviewerStatusPresentation,
  verdictBadgeInfo
} from './panel-helpers'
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
  AiCommentEvaluation,
  AiFinding,
  AiInlineNote,
  AiJobState,
  AiPrAnalysisResult,
  DashboardSnapshot,
  PendingReviewCommentItem,
  PrChangedFile,
  PrDetailData,
  PrReviewThread,
  PrSummaryCard,
  RepoCollaboratorEntry,
  RepoReviewerPreset
} from './types'

const orca = (window as unknown as { orca: OrcaFrameApi }).orca

const PREFS_STORAGE_KEY = 'prReviews.uiPrefs.v3'
const STACK_STORAGE_KEY = 'prReviews.pendingStacks.v1'

type LeftTab = 'inbox' | 'mine' | 'presets'
type RightSubTab = 'summary' | 'conversation'
type MediumPaneMode = 'summary' | 'diff'
type LayoutMode = 'xs' | 'm' | 'l' | 'xl' | 'xxl'
type FontScale = 'standard' | 'large' | 'xlarge'

type UiPrefs = {
  wantLeftWidth: number
  wantRightWidth: number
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

const state = {
  prefs: {
    wantLeftWidth: 340,
    wantRightWidth: 425,
    activeTab: 'inbox' as LeftTab,
    includeApprovedByMe: false,
    includeDrafts: false,
    showAiNotes: true,
    wrapDiff: true
  } as UiPrefs,
  layoutMode: 'xs' as LayoutMode,
  leftRailForced: null as boolean | null,
  treeOpen: false,
  mediumPane: 'summary' as MediumPaneMode,
  rightTab: 'summary' as RightSubTab,
  stackDockExpanded: false,
  kbdPrIndex: -1,

  snapshot: null as DashboardSnapshot | null,
  loading: true,
  busy: false,
  banner: null as { tone: 'accent' | 'success' | 'warning' | 'danger'; message: string } | null,
  searchQuery: '',

  selectedPrKey: null as string | null,
  detailLoading: false,
  detail: null as PrDetailData | null,
  analysis: null as AiPrAnalysisResult | null,
  job: null as AiJobState | null,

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

  timelineAuthorFilter: null as string | null,
  timelineSortOrder: 'asc' as 'asc' | 'desc',
  openTimelineReplyThreadId: null as string | null,
  pendingSubmitRequestIdByPr: {} as Record<string, string>,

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

function isUserTypingInField(): boolean {
  if (isImeComposing || pickerState.open) return true
  const active = document.activeElement as HTMLElement | null
  if (!active) return false
  if (active.tagName === 'TEXTAREA') return true
  if (active.tagName === 'INPUT') {
    const input = active as HTMLInputElement
    return input.type === 'text' || input.type === 'search' || input.type === 'password'
  }
  return false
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
      if (typeof raw.wantRightWidth === 'number' && raw.wantRightWidth >= 330 && raw.wantRightWidth <= 600) {
        state.prefs.wantRightWidth = raw.wantRightWidth
      }
      if (raw.activeTab === 'inbox' || raw.activeTab === 'mine' || raw.activeTab === 'presets') {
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

// --------------------------------------------------------------------------- 3-Column Width Solver

const LEFT_MIN_WIDTH = 328
const LEFT_MAX_WIDTH = 480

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

  // 非表示タブでの初期化時 (measuredW <= 0) も dataset 未設定のまま放置せず安全に xs として初期化する
  if (measuredW <= 0) {
    state.layoutMode = 'xs'
    root.dataset.layout = 'xs'
    root.dataset.fullList = hasPr ? '0' : '1'
    root.dataset.leftRail = '0'
    root.dataset.treeMode = 'popover'
    root.dataset.treeOpen = state.treeOpen ? '1' : '0'
    root.dataset.mpane = state.mediumPane
    root.dataset.xspane = hasPr ? 'detail' : 'list'
    root.dataset.notes = state.prefs.showAiNotes ? 'on' : 'off'
    root.dataset.wrap = state.prefs.wrapDiff ? 'on' : 'off'
    return
  }

  const W = measuredW
  const mode: LayoutMode =
    W < 760 ? 'xs' : W < 1100 ? 'm' : W < 1380 ? 'l' : W < 1720 ? 'xl' : 'xxl'
  state.layoutMode = mode

  // PR 未選択かつ 1040px 未満（右サイドバーを広げた状態など）では右に黒い空白を作らず一覧を全幅表示する
  const fullListWithoutPr = !hasPr && W < 1040

  let useRail =
    !fullListWithoutPr &&
    mode !== 'xs' &&
    (state.leftRailForced === true ||
      (state.leftRailForced === null && mode === 'l' && hasPr))

  let leftW = useRail
    ? 44
    : Math.min(LEFT_MAX_WIDTH, Math.max(LEFT_MIN_WIDTH, state.prefs.wantLeftWidth))
  let rightW =
    mode === 'xs' || mode === 'm'
      ? 0
      : Math.min(540, Math.max(350, state.prefs.wantRightWidth))
  let treePinned = mode === 'xxl' && hasPr
  let treeW = treePinned ? 220 : 0

  const CODE_FLOOR = 520
  const OVERHEAD = 128

  const calcCodeW = () =>
    W - leftW - rightW - treeW - (useRail ? 0 : 5) - (rightW > 0 ? 5 : 0) - OVERHEAD

  // PR 詳細表示中のみ中央コード幅確保の自動圧縮を行う（PR 未選択時に左カラムを無意味に縮めない）
  if (hasPr && mode !== 'xs' && mode !== 'm') {
    if (calcCodeW() < CODE_FLOOR && treePinned) {
      treePinned = false
      treeW = 0
    }
    if (calcCodeW() < CODE_FLOOR && rightW > 350) {
      rightW = Math.max(350, rightW - (CODE_FLOOR - calcCodeW()))
    }
    if (calcCodeW() < CODE_FLOOR && !useRail && leftW > LEFT_MIN_WIDTH) {
      leftW = Math.max(LEFT_MIN_WIDTH, leftW - (CODE_FLOOR - calcCodeW()))
    }
    if (calcCodeW() < CODE_FLOOR && !useRail && state.leftRailForced !== false) {
      useRail = true
      leftW = 44
    }
  }

  root.dataset.layout = mode
  root.dataset.fullList = fullListWithoutPr ? '1' : '0'
  root.dataset.leftRail = useRail ? '1' : '0'
  root.dataset.treeMode = treePinned ? 'pinned' : 'popover'
  root.dataset.treeOpen = state.treeOpen ? '1' : '0'
  root.dataset.mpane = state.mediumPane
  root.dataset.xspane = hasPr ? 'detail' : 'list'
  root.dataset.notes = state.prefs.showAiNotes ? 'on' : 'off'
  root.dataset.wrap = state.prefs.wrapDiff ? 'on' : 'off'

  root.style.setProperty('--w-left', `${leftW}px`)
  root.style.setProperty('--w-right', `${rightW}px`)
  root.style.setProperty('--w-tree', `${treeW}px`)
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

async function openPrDetail(
  prKey: string,
  options?: {
    broadcast?: boolean
    reveal?: { file: string; side?: 'LEFT' | 'RIGHT'; line?: number }
  }
): Promise<void> {
  const changedPr = state.selectedPrKey !== prKey
  state.selectedPrKey = prKey
  state.detailLoading = true

  if (changedPr) {
    state.detail = null
    state.analysis = null
    state.job = null
    state.activeDiffFile = ''
    state.collapsedDiffDirs.clear()
    state.collapsedDiffFiles.clear()
    state.forceExpandedDiffFiles.clear()
    state.expandedOverviewKeys.clear()
    state.openLineDraftKey = null
    state.linkedTarget = null
    state.rightTab = 'summary'
    state.timelineAuthorFilter = null
    state.openTimelineReplyThreadId = null
    state.mediumPane = options?.reveal ? 'diff' : 'summary'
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
        ...(options?.reveal ? { reveal: options.reveal } : {})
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

    if (res.detail.files.length > 0 && !state.activeDiffFile) {
      state.activeDiffFile = res.detail.files[0].filename
    }

    // 超大規模ファイルや大量ファイル PR では初期描画負荷を抑えるため自動折りたたみする（未解決スレッドがあるファイルは隠さない）
    const filesWithUnresolved = new Set(
      res.detail.reviewThreads.filter((t) => !t.isResolved && t.path).map((t) => t.path)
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

  if (state.layoutMode === 'm' || state.layoutMode === 'xs') {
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

// --------------------------------------------------------------------------- GitHub RPC Handlers

async function handleRefresh(): Promise<void> {
  if (state.busy) return
  state.busy = true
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
      }
    }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `同期エラー: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    state.busy = false
    render()
  }
}

async function handleRunAiCheck(prKey: string, refreshNotion = false): Promise<void> {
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
    render()
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `AI チェック起動失敗: ${err instanceof Error ? err.message : String(err)}`
    }
    render()
  }
}

async function handleAssignSelf(prKey: string): Promise<void> {
  if (state.busy) return
  state.busy = true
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
    state.busy = false
    render()
  }
}

async function handleApplyPreset(prKey: string, presetId: string): Promise<void> {
  if (state.busy) return
  state.busy = true
  render()
  try {
    const res = await orca.plugin.request(
      'pr.applyReviewerPreset',
      { prKey, presetId },
      { timeoutMs: 90_000 }
    )
    applySnapshot(res.snapshot)
    if (res.detail && state.selectedPrKey === prKey) {
      state.detail = res.detail
    }
    state.banner = {
      tone: 'success',
      message:
        res.appliedReviewers.length > 0
          ? `@${res.appliedReviewers.join(', @')} にレビュー依頼をセットしました`
          : '対象メンバーは既に承認済みまたは作成者自身のみでした'
    }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `レビュアー設定失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    state.busy = false
    render()
  }
}

async function handleSubmitBatchReview(): Promise<void> {
  if (state.busy) return
  const det = state.detail
  if (!det) return
  const prKey = det.summary.key
  const isAuthor = det.summary.roles.isAuthor
  const event = isAuthor ? 'COMMENT' : getReviewEventForPr(det.summary, state.analysis)
  const rawReviewDraft = state.reviewDraftsByPr[prKey] || ''
  const body = rawReviewDraft.trim()
  const stackSnapshot = [...getStackForPr(prKey)]
  const sentStackIds = new Set(stackSnapshot.map((s) => s.id))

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

  const clientRequestId =
    state.pendingSubmitRequestIdByPr[prKey] ||
    `sub:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
  state.pendingSubmitRequestIdByPr[prKey] = clientRequestId

  state.busy = true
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

    delete state.pendingSubmitRequestIdByPr[prKey]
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

    // 送信リクエスト中に追加された新しいスタック項目は消さず、送信完了分のみ除去する
    const remaining = getStackForPr(prKey).filter((s) => !sentStackIds.has(s.id))
    state.pendingStacksByPr[prKey] = remaining
    if ((state.reviewDraftsByPr[prKey] || '') === rawReviewDraft) {
      state.reviewDraftsByPr[prKey] = ''
    }
    syncPrStackToWorker(prKey, true)

    if (state.selectedPrKey === prKey && remaining.length === 0) {
      state.stackDockExpanded = false
    }
    const baseMsg =
      stackSnapshot.length > 0
        ? `スタック ${stackSnapshot.length} 件を含むレビュー (${event}) をまとめて送信しました`
        : `レビュー (${event}) を送信しました`
    state.banner = {
      tone: 'success',
      message: res.refreshWarning
        ? `${baseMsg}（GitHubへの投稿は完了・最新状態の再取得のみ遅延: ${res.refreshWarning}）`
        : baseMsg
    }
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err)
    // タイムアウト以外（バリデーションエラー・GraphQLエラー）の場合は次回再送用に新しいリクエスト ID に戻す
    if (!/timeout|タイムアウト/i.test(errText)) {
      delete state.pendingSubmitRequestIdByPr[prKey]
    }
    state.banner = {
      tone: 'danger',
      message: `レビュー一括送信失敗: ${errText}`
    }
  } finally {
    state.busy = false
    render()
  }
}

async function handlePostGeneralComment(): Promise<void> {
  if (state.busy) return
  const det = state.detail
  if (!det) return
  const prKey = det.summary.key
  const body = (state.generalCommentDraftsByPr[prKey] || '').trim()
  if (!body) return

  state.busy = true
  render()
  try {
    const res = await orca.plugin.request(
      'pr.postComment',
      { prKey, body },
      { timeoutMs: 90_000 }
    )
    applySnapshot(res.snapshot)
    state.generalCommentDraftsByPr[prKey] = ''
    if (state.selectedPrKey === prKey) {
      state.detail = res.detail
    }
    state.banner = { tone: 'success', message: '全体コメントを投稿しました' }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `コメント投稿失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    state.busy = false
    render()
  }
}

async function handleReplyThread(threadId: string): Promise<void> {
  if (state.busy) return
  const det = state.detail
  const body = (state.threadReplyDrafts[threadId] || '').trim()
  if (!det || !body) return
  const targetKey = det.summary.key
  const resolveThread = Boolean(state.threadResolveFlags[threadId])

  state.busy = true
  render()
  try {
    const res = await orca.plugin.request(
      'pr.replyToThread',
      { prKey: targetKey, threadId, body, resolveThread },
      { timeoutMs: 90_000 }
    )
    applySnapshot(res.snapshot)
    if (state.selectedPrKey === targetKey) state.detail = res.detail
    state.threadReplyDrafts[threadId] = ''
    if (state.openTimelineReplyThreadId === threadId) {
      state.openTimelineReplyThreadId = null
    }
    state.banner = {
      tone: 'success',
      message: resolveThread ? 'スレッドに返信し Resolve しました' : 'スレッドに返信しました'
    }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `返信失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    state.busy = false
    render()
  }
}

async function handleToggleThreadResolved(threadId: string, resolved: boolean): Promise<void> {
  if (state.busy) return
  const det = state.detail
  if (!det) return
  const targetKey = det.summary.key
  state.busy = true
  render()
  try {
    const res = await orca.plugin.request(
      'pr.setThreadResolved',
      { prKey: targetKey, threadId, resolved },
      { timeoutMs: 60_000 }
    )
    applySnapshot(res.snapshot)
    if (state.selectedPrKey === targetKey) state.detail = res.detail
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `スレッド状態更新失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    state.busy = false
    render()
  }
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

  state.busy = true
  render()
  try {
    const editId = params ? params.id : state.presetEditId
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
    state.busy = false
    render()
  }
}

async function handleDeletePreset(presetId: string): Promise<void> {
  state.busy = true
  render()
  try {
    const res = await orca.plugin.request('presets.delete', { presetId })
    applySnapshot(res.snapshot)
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `削除失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    state.busy = false
    render()
  }
}

async function handleMarkAllRead(): Promise<void> {
  try {
    const res = await orca.plugin.request('notifications.markRead', { all: true })
    applySnapshot(res.snapshot)
    render()
  } catch {
    // 次回同期に委ねる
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

  if (alsoSaveDefault && selectedLogins.length > 0) {
    // ユーザーが独自名で作成した別プリセット（「backend」等）を勝手に上書きせず、デフォルトプリセットのみ更新する
    const defaultPresetId = `preset:default:${repo.toLowerCase()}`
    const existingDefault = state.snapshot?.presets.find(
      (p) =>
        p.id === defaultPresetId ||
        (p.repo.toLowerCase() === repo.toLowerCase() && p.label === 'デフォルトレビュアー')
    )
    await handleSavePresetDirect({
      id: existingDefault?.id || defaultPresetId,
      repo,
      label: 'デフォルトレビュアー',
      reviewers: selectedLogins
    })
  }

  const add = selectedLogins.filter((l) => !baseline.has(l.toLowerCase()))
  const remove = Array.from(baseline).filter((l) => !stagedSnapshot.has(l))
  if (add.length === 0 && remove.length === 0) return

  state.busy = true
  render()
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
    state.banner = {
      tone: 'success',
      message: `レビュアーを更新しました${res.added.length > 0 ? ` (+${res.added.join(', ')})` : ''}${res.removed.length > 0 ? ` (-${res.removed.join(', ')})` : ''}`
    }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `レビュアー更新失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    state.busy = false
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

function getVisibleLeftPrList(snap: DashboardSnapshot): PrSummaryCard[] {
  if (state.prefs.activeTab === 'inbox') {
    return filterInboxPrs(snap.prs, {
      query: state.searchQuery,
      includeApprovedByMe: state.prefs.includeApprovedByMe,
      includeDrafts: state.prefs.includeDrafts
    })
  }
  if (state.prefs.activeTab === 'mine') {
    return filterMyPrs(snap.prs, state.searchQuery)
  }
  return []
}

function renderPrCardHtml(
  pr: PrSummaryCard,
  presets: RepoReviewerPreset[],
  isKbdFocused: boolean
): string {
  const isSelected = state.selectedPrKey === pr.key
  const verdictBadge = pr.aiVerdict ? verdictBadgeInfo(pr.aiVerdict) : null
  const decisionBadge = reviewDecisionBadgeInfo(pr.reviewDecision)
  const ciBadge = ciBadgeInfo(pr.ciState)
  const viewer = state.snapshot?.viewerLogin ?? null
  const isSelfAssigned =
    Boolean(viewer) && pr.assignees.some((a) => a.toLowerCase() === viewer!.toLowerCase())
  const aiRunning = pr.aiStatus === 'running' || pr.aiStatus === 'queued'
  const stackedCount = getStackForPr(pr.key).length

  const unreadBadges: string[] = []
  if (pr.unread.neverViewed) unreadBadges.push(`<span class="pill unread-label">未読</span>`)
  if (pr.unread.hasNewApproval) unreadBadges.push(`<span class="pill success">新着承認</span>`)
  if (pr.unread.hasNewChangesRequested) unreadBadges.push(`<span class="pill danger">変更要求</span>`)
  if (pr.unread.hasNewComment) unreadBadges.push(`<span class="pill accent">新着コメント</span>`)
  if (!pr.unread.neverViewed && pr.unread.hasNewReviewRequest) {
    unreadBadges.push(`<span class="pill warning">新規依頼</span>`)
  }
  if (stackedCount > 0) {
    unreadBadges.push(`<span class="pill warning">送信待ち ${stackedCount}</span>`)
  }

  const presetButtons =
    pr.roles.isAuthor && presets.length > 0
      ? presets
          .slice(0, 1)
          .map(
            (p) =>
              `<button type="button" class="btn xs" data-action="apply-preset" data-pr="${esc(pr.key)}" data-preset="${esc(p.id)}" title="${esc(p.reviewers.join(', '))}">${esc(p.label)}をセット</button>`
          )
          .join('')
      : ''

  return `
    <article class="pr-card ${pr.unread.isUnread ? 'unread' : ''} ${isSelected ? 'selected' : ''} ${isKbdFocused ? 'kbd-focus' : ''}" data-card-pr="${esc(pr.key)}">
      <div class="pr-card-top">
        <div class="badges-row">
          <span class="pr-repo-num">${esc(pr.repo)} #${pr.number}</span>
          ${unreadBadges.join('')}
          ${pr.isDraft ? `<span class="pill neutral">Draft</span>` : ''}
          ${verdictBadge ? `<span class="pill ${verdictBadge.tone}">${esc(verdictBadge.label)}</span>` : ''}
          ${aiRunning ? `<span class="pill accent">AI解析中...</span>` : ''}
        </div>
        <span class="pr-repo-num">${esc(formatRelativeTime(pr.updatedAt))}</span>
      </div>

      <button type="button" class="pr-title-btn" data-action="open-pr" data-pr="${esc(pr.key)}">${esc(pr.title)}</button>

      <div class="pr-meta-line">
        <span class="author-inline">${renderAvatarImg(pr.authorLogin)}<span>${esc(pr.authorLogin)}</span></span>
        <span>+${pr.additions} / -${pr.deletions} (${pr.changedFiles})</span>
        ${pr.unresolvedThreadCount > 0 ? `<span class="pill warning">未解決 ${pr.unresolvedThreadCount}</span>` : ''}
        ${decisionBadge ? `<span class="pill ${decisionBadge.tone}">${esc(decisionBadge.label)}</span>` : ''}
        ${ciBadge ? `<span class="pill ${ciBadge.tone}">${esc(ciBadge.label)}</span>` : ''}
      </div>

      ${renderPrCardReviewerRowHtml(pr, viewer)}

      <div class="pr-card-top">
        <div class="badges-row">
          <button type="button" class="btn xs ghost" data-action="run-ai" data-pr="${esc(pr.key)}" ${aiRunning ? 'disabled' : ''}>${aiRunning ? 'AI実行中' : 'AIチェック'}</button>
        </div>
        <div class="badges-row">
          ${
            pr.roles.isAuthor && !isSelfAssigned
              ? `<button type="button" class="btn xs" data-action="assign-self" data-pr="${esc(pr.key)}">自分アサイン</button>`
              : ''
          }
          ${presetButtons}
        </div>
      </div>
    </article>
  `
}

function buildLeftListContentHtml(snap: DashboardSnapshot): string {
  const hiddenCounts = countHiddenInboxPrs(snap.prs)

  if (state.prefs.activeTab === 'inbox') {
    const inboxList = getVisibleLeftPrList(snap)
    return inboxList.length === 0
      ? `<div class="empty-box">
          <div>表示対象のレビュー依頼 PR はありません</div>
          <div class="pr-repo-num">承認済み (${hiddenCounts.approvedByMeCount}件) や下書き (${hiddenCounts.draftCount}件) は上のトグルから表示できます。</div>
        </div>`
      : inboxList
          .map((pr, idx) =>
            renderPrCardHtml(
              pr,
              matchingPresetsForRepo(snap.presets, pr.repo),
              idx === state.kbdPrIndex
            )
          )
          .join('')
  }

  if (state.prefs.activeTab === 'mine') {
    const myPrs = getVisibleLeftPrList(snap)
    return myPrs.length === 0
      ? `<div class="empty-box"><div>自分が作成した Open PR はありません</div></div>`
      : myPrs
          .map((pr, idx) =>
            renderPrCardHtml(
              pr,
              matchingPresetsForRepo(snap.presets, pr.repo),
              idx === state.kbdPrIndex
            )
          )
          .join('')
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
            >メンバー検索で編集</button>
            <button type="button" class="btn xs ghost" data-action="delete-preset" data-preset="${esc(p.id)}">削除</button>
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
          <div class="pr-card ${!n.read ? 'unread' : ''}">
            <div class="pr-card-top">
              <div class="badges-row">
                ${!n.read ? `<span class="pill unread-label">新着</span>` : ''}
                <span class="pr-repo-num">${esc(n.repo)} #${n.prNumber}</span>
              </div>
              <span class="pr-repo-num">${esc(formatRelativeTime(n.createdAt))}</span>
            </div>
            <div>${esc(n.summary)}</div>
            <button type="button" class="pr-title-btn" data-action="open-pr" data-pr="${esc(n.prKey)}">${esc(n.prTitle)}</button>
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
        >メンバーを検索して設定 ⚙</button>
      </div>
      ${presetRows}
    </div>

    <div class="section-card">
      <div class="pr-card-top">
        <h3 class="section-card-title">通知・アクティビティ履歴</h3>
        ${snap.unreadTotal > 0 ? `<button type="button" class="btn xs" data-action="mark-all-read">すべて既読にする</button>` : ''}
      </div>
      ${notifRows}
    </div>
  `
}

function renderLeftColumnHtml(snap: DashboardSnapshot): string {
  const badgeStats = computeTabBadgeStats(snap.prs)
  const hiddenCounts = countHiddenInboxPrs(snap.prs)

  const inboxBadgeHtml = renderCountCircle(
    badgeStats.inboxUnapprovedCount,
    badgeStats.inboxHasUnread && badgeStats.inboxUnapprovedCount > 0
  )
  const myBadgeHtml =
    badgeStats.myUnreadOrNewCount > 0
      ? renderCountCircle(badgeStats.myUnreadOrNewCount, true)
      : badgeStats.myTotalCount > 0
        ? renderCountCircle(badgeStats.myTotalCount, false)
        : ''
  const notifBadgeHtml = snap.unreadTotal > 0 ? renderCountCircle(snap.unreadTotal, true) : ''

  const filterBar =
    state.prefs.activeTab === 'inbox'
      ? `
      <div class="filter-bar">
        <button type="button" class="filter-toggle ${state.prefs.includeApprovedByMe ? 'active' : ''}" data-action="toggle-approved">
          ${state.prefs.includeApprovedByMe ? '✓ 承認済' : '承認済'} (${hiddenCounts.approvedByMeCount})
        </button>
        <button type="button" class="filter-toggle ${state.prefs.includeDrafts ? 'active' : ''}" data-action="toggle-drafts">
          ${state.prefs.includeDrafts ? '✓ 下書き' : '下書き'} (${hiddenCounts.draftCount})
        </button>
      </div>
    `
      : ''

  const pollMin = Math.round((snap.settings.pollIntervalSeconds || 180) / 60)
  const rateText =
    typeof snap.rateLimitRemaining === 'number' ? ` · API残 ${snap.rateLimitRemaining}` : ''

  return `
    <aside class="col-left" id="left-pane">
      <div class="rail-bar">
        <button type="button" class="btn xs" data-action="toggle-left-rail" title="PR 一覧を展開">»</button>
        ${inboxBadgeHtml}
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

      <nav class="nav-tabs" aria-label="PR メニュー">
        <button type="button" class="nav-tab ${state.prefs.activeTab === 'inbox' ? 'active' : ''}" data-action="switch-tab" data-tab="inbox">
          <span>レビュー依頼</span>${inboxBadgeHtml}
        </button>
        <button type="button" class="nav-tab ${state.prefs.activeTab === 'mine' ? 'active' : ''}" data-action="switch-tab" data-tab="mine">
          <span>自分の PR</span>${myBadgeHtml}
        </button>
        <button type="button" class="nav-tab ${state.prefs.activeTab === 'presets' ? 'active' : ''}" data-action="switch-tab" data-tab="presets">
          <span>設定・通知</span>${notifBadgeHtml}
        </button>
      </nav>

      ${filterBar}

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
  evalMap: Map<string, AiCommentEvaluation>,
  lang: SyntaxLanguage
): string {
  const draft = state.threadReplyDrafts[thread.id] ?? ''
  const resolveChecked = Boolean(state.threadResolveFlags[thread.id])
  const isCollapsedResolved =
    thread.isResolved && !state.expandedOverviewKeys.has(`thread:${thread.id}`)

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
                ? `<button type="button" class="btn xs ghost" data-action="set-thread-resolved" data-thread="${esc(thread.id)}" data-resolved="0">Unresolve</button>`
                : ''
            }
          </div>
        </div>
      </div>
    `
  }

  const commentsHtml = thread.comments
    .map((c) => {
      const ev = evalMap.get(c.id)
      const validityBadge = ev ? commentValidityBadgeInfo(ev.validity) : null
      return `
        <div style="display:flex;flex-direction:column;gap:5px;padding-bottom:6px;border-bottom:1px solid var(--border-subtle)">
          <div class="pr-card-top">
            <span class="author-inline">${renderAvatarImg(c.authorLogin)}<span>${esc(c.authorLogin)}</span></span>
            <span class="pr-repo-num">${esc(formatRelativeTime(c.createdAt))}</span>
          </div>
          <div class="md-prose">${renderSafeMarkdownHtml(c.body, lang)}</div>
          ${
            ev && validityBadge
              ? `<div class="callout-box ${validityBadge.tone}">
                  <div class="pr-card-top">
                    <span class="pill ${validityBadge.tone}">AI妥当性: ${esc(validityBadge.label)}</span>
                    ${
                      ev.draftReply
                        ? `<button type="button" class="btn xs" data-action="insert-comment-reply" data-thread="${esc(thread.id)}" data-comment-id="${esc(ev.commentId)}">AI 返信案をセット</button>`
                        : ''
                    }
                  </div>
                  <div class="md-prose muted">${renderRichAiProseHtml(ev.rationale, lang)}</div>
                </div>`
              : ''
          }
        </div>
      `
    })
    .join('')

  return `
    <div class="d-inter thread-box">
      <div class="pr-card-top">
        <span class="pill ${thread.isResolved ? 'success' : 'warning'}">${thread.isResolved ? 'Resolved' : '未解決スレッド'}${thread.isOutdated ? ' (旧コード行)' : ''}</span>
        <div class="badges-row">
          ${
            thread.isResolved
              ? thread.viewerCanUnresolve !== false
                ? `<button type="button" class="btn xs ghost" data-action="set-thread-resolved" data-thread="${esc(thread.id)}" data-resolved="0">Unresolve</button>`
                : ''
              : thread.viewerCanResolve !== false
                ? `<button type="button" class="btn xs ghost" data-action="set-thread-resolved" data-thread="${esc(thread.id)}" data-resolved="1">Resolve のみ実行</button>`
                : ''
          }
        </div>
      </div>
      ${commentsHtml}
      ${
        thread.viewerCanReply !== false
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
                <button type="button" class="btn xs ghost" data-action="format-thread-draft" data-thread="${esc(thread.id)}">句点整形</button>
                <button type="button" class="btn xs primary" data-action="send-thread-reply" data-thread="${esc(thread.id)}" ${state.busy ? 'disabled' : ''}>返信</button>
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
  const evalMap = new Map<string, AiCommentEvaluation>(
    (analysis?.commentEvaluations ?? []).map((e) => [e.commentId, e])
  )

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

  for (const t of detail.reviewThreads) {
    if (state.unresolvedOnly && t.isResolved) continue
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
        const unresolvedHere = fileThreads.filter((t) => !t.isResolved)
        if (unresolvedHere.length > 0) {
          bodyHtml = `<div class="d-table">${unresolvedHere.map((t) => renderInlineThreadHtml(t, evalMap, lang)).join('')}</div>`
        }
      } else {
        if (file.patchDeferred) {
          const threadsOnDeferred = fileThreads
            .map((t) => renderInlineThreadHtml(t, evalMap, lang))
            .join('')
          bodyHtml = `
            <div style="padding:14px">
              ${
                state.loadingPatchFile === file.filename
                  ? `<span class="pr-repo-num">差分を読み込んでいます...</span>`
                  : `<button type="button" class="btn xs" data-action="load-deferred-patch" data-file="${esc(file.filename)}">差分を読み込む (+${file.additions} / -${file.deletions})</button>`
              }
            </div>
            ${threadsOnDeferred ? `<div class="d-table">${threadsOnDeferred}</div>` : ''}
          `
        } else if (file.patchChunks.length === 0) {
          const threadsOnBinary = fileThreads
            .map((t) => renderInlineThreadHtml(t, evalMap, lang))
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
                .map((t) => renderInlineThreadHtml(t, evalMap, lang))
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
                        <button type="button" class="btn xs ghost" data-action="format-line-draft" data-draft-key="${esc(draftKey)}">句点ごとに空行整形</button>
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
              ? unplacedList.map((t) => renderInlineThreadHtml(t, evalMap, lang)).join('')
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
              <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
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
    <section class="col-center">
      <div class="center-toolbar">
        <div class="center-toolbar-left">
          <button type="button" class="btn xs" data-action="toggle-tree-popover">
            ☰ ファイル (${detail.files.length}) ${state.treeOpen ? '▴' : '▾'}
          </button>
          <button type="button" class="filter-toggle ${state.unresolvedOnly ? 'active' : ''}" data-action="toggle-unresolved">
            ${state.unresolvedOnly ? '✓ 未解決スレッドのみ' : '未解決のみ'} (${detail.summary.unresolvedThreadCount})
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
                  <div class="d-table">${orphanThreads.map((t) => renderInlineThreadHtml(t, evalMap, 'ruby')).join('')}</div>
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
    return `
      <div class="rbox">
        <div class="rbox-eyebrow"><span>この PR で何をやったのか</span></div>
        <h3 class="what-lead">${esc(detail.summary.title)}</h3>
        <div class="callout-box accent">
          <strong>AI 自動チェック未実行</strong>
          <div>上の「AI チェック実行」を押すと、2分で読める要約・5観点チェック・見るべき指摘（返信文自動生成つき）・コード上のインライン解説を生成します。</div>
        </div>
      </div>
      <div class="rbox">
        <div class="rbox-eyebrow"><span>PR 本文 (Description)</span></div>
        ${renderedPrBody ? `<div class="md-prose">${renderedPrBody}</div>` : '<div class="pr-repo-num">(本文なし)</div>'}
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
            ? `<button type="button" class="btn xs ghost" data-action="run-ai" data-pr="${esc(prKey)}" title="新しい簡潔形式と5観点チェックで再生成">新形式で再生成 ↻</button>`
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
  const showInlineSnippetInRight =
    state.layoutMode === 'xs' || (state.layoutMode === 'm' && state.mediumPane === 'summary')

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
            <button type="button" class="btn xs ghost" data-action="format-finding-draft" data-finding-key="${esc(findingKey)}">句点整形</button>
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
                  <span class="pill warning">✓ スタック追加済</span>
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
              ${renderedPrBody ? `<div class="md-prose">${renderedPrBody}</div>` : '<div class="pr-repo-num">(本文なし)</div>'}
            </div>`
          : ''
      }
    </div>
  `
}

function renderRightConversationTabHtml(
  detail: PrDetailData,
  analysis: AiPrAnalysisResult | null,
  dominantLang: SyntaxLanguage
): string {
  const prKey = detail.summary.key
  const evalMap = new Map<string, AiCommentEvaluation>(
    (analysis?.commentEvaluations ?? []).map((e) => [e.commentId, e])
  )
  const draft = state.generalCommentDraftsByPr[prKey] || ''

  const timeline = buildPrActivityTimeline(detail, {
    authorFilter: state.timelineAuthorFilter,
    sortOrder: state.timelineSortOrder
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
          title="@${esc(p.login)} のレビュー・コメントに絞り込む (${p.eventCount}件)"
        >
          ${renderAvatarImg(p.login)}
          <span>${esc(p.login)}</span>
          ${stMark}
          <span class="tl-actor-count">${p.eventCount}</span>
        </button>
      `
    })
    .join('')

  const filterBarHtml = `
    <section class="tl-filter-card">
      <div class="tl-filter-head">
        <span>コメント・レビュー参加者（アイコンクリックで絞り込み）</span>
        <button
          type="button"
          class="btn xs ghost"
          data-action="toggle-timeline-sort"
          title="時系列の並び順を切り替え"
        >${state.timelineSortOrder === 'asc' ? '古い順 ↑' : '新しい順 ↓'}</button>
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
          : `<div class="pr-repo-num">まだコメントやレビューはありません。</div>`
      }
      ${
        timeline.activeAuthorFilter
          ? `<div class="pr-card-top" style="padding-top:4px;border-top:1px solid var(--border-subtle)">
              <span class="pr-repo-num"><strong>@${esc(timeline.activeAuthorFilter)}</strong> のアクティビティを表示中 (${timeline.items.length} / ${timeline.totalCount}件)</span>
              <button type="button" class="btn xs ghost" data-action="filter-timeline-author" data-author="">絞り込み解除</button>
            </div>`
          : ''
      }
    </section>
  `

  const feedItemsHtml = timeline.items
    .map((item) => {
      const ev = item.commentId ? evalMap.get(item.commentId) : undefined
      const badge = ev ? commentValidityBadgeInfo(ev.validity) : null
      const itemLang = item.path ? detectSyntaxLanguage(item.path) || dominantLang : dominantLang
      const locLabel = item.path
        ? `${baseNameOf(item.path)}${item.line ? `:L${item.line}` : ''}`
        : ''
      const isReplyOpen =
        Boolean(item.threadId) && state.openTimelineReplyThreadId === item.threadId
      const threadDraft = item.threadId ? state.threadReplyDrafts[item.threadId] ?? '' : ''
      const resolveChecked = item.threadId ? Boolean(state.threadResolveFlags[item.threadId]) : false

      const statusPill =
        item.kind === 'review'
          ? `<span class="pill ${item.tone}">${
              item.reviewState === 'APPROVED'
                ? '✓ Approved'
                : item.reviewState === 'CHANGES_REQUESTED'
                  ? '! Changes Requested'
                  : 'Review'
            }</span>`
          : item.kind === 'thread_comment'
            ? `<span class="pill ${item.isResolved ? 'success' : 'warning'}">${
                item.isResolved ? 'Resolved' : '未解決'
              }${item.isOutdated ? ' (旧行)' : ''}</span>`
            : `<span class="pill neutral">全体</span>`

      return `
        <article class="tl-item">
          <button
            type="button"
            class="tl-node ${item.tone}"
            data-action="filter-timeline-author"
            data-author="${esc(item.authorLogin)}"
            title="@${esc(item.authorLogin)} で絞り込む"
          >
            ${renderAvatarImg(item.authorLogin)}
          </button>
          <div class="tl-card ${item.tone}">
            <div class="tl-card-head">
              <div class="badges-row">
                <strong style="color:var(--fg-strong);font-size:12.5px">${esc(item.authorLogin)}</strong>
                <span class="pr-repo-num">${esc(item.actionLabel)}</span>
                ${statusPill}
              </div>
              <span class="pr-repo-num">${esc(formatRelativeTime(item.timestampIso))}</span>
            </div>

            ${
              item.kind === 'thread_comment' && item.path
                ? `<div>
                    <button
                      type="button"
                      class="tl-loc-btn"
                      data-action="reveal-diff-line"
                      data-file="${esc(item.path)}"
                      data-side="${item.side ?? 'RIGHT'}"
                      data-line="${item.line ?? ''}"
                      title="${esc(item.path)} の該当コード行を中央ペインで開く"
                    >
                      ${renderFileTypeIconSvg(item.path)}
                      <span>${esc(locLabel)} をコードで見る →</span>
                    </button>
                  </div>`
                : ''
            }

            ${
              item.body.trim()
                ? `<div class="md-prose">${renderSafeMarkdownHtml(item.body, itemLang)}</div>`
                : ''
            }

            ${
              ev && badge
                ? `<div class="callout-box ${badge.tone}">
                    <div class="pr-card-top">
                      <span class="pill ${badge.tone}">AI妥当性: ${esc(badge.label)}</span>
                      ${
                        ev.draftReply
                          ? item.threadId
                            ? `<button type="button" class="btn xs" data-action="insert-comment-reply" data-thread="${esc(item.threadId)}" data-open-tl-reply="1" data-comment-id="${esc(ev.commentId)}">返信案をセット</button>`
                            : `<button type="button" class="btn xs" data-action="insert-comment-reply" data-general="1" data-comment-id="${esc(ev.commentId)}">返信案をセット</button>`
                          : ''
                      }
                    </div>
                    <div class="md-prose muted">${renderRichAiProseHtml(ev.rationale, itemLang)}</div>
                  </div>`
                : ''
            }

            ${
              item.kind === 'thread_comment' && item.threadId
                ? `
                  <div class="pr-card-top" style="padding-top:2px">
                    <div class="badges-row">
                      ${
                        item.viewerCanReply !== false
                          ? `<button type="button" class="btn xs ghost" data-action="toggle-tl-thread-reply" data-thread="${esc(item.threadId)}">${isReplyOpen ? '返信欄を閉じる' : '↩ スレッドに返信'}</button>`
                          : ''
                      }
                    </div>
                    <div class="badges-row">
                      ${
                        item.isResolved
                          ? item.viewerCanUnresolve !== false
                            ? `<button type="button" class="btn xs ghost" data-action="set-thread-resolved" data-thread="${esc(item.threadId)}" data-resolved="0">Unresolve</button>`
                            : ''
                          : item.viewerCanResolve !== false
                            ? `<button type="button" class="btn xs ghost" data-action="set-thread-resolved" data-thread="${esc(item.threadId)}" data-resolved="1">Resolve</button>`
                            : ''
                      }
                    </div>
                  </div>
                  ${
                    isReplyOpen && item.viewerCanReply !== false
                      ? `
                        <div style="display:flex;flex-direction:column;gap:6px;padding-top:6px;border-top:1px dashed var(--border)">
                          <textarea class="textarea-input" rows="2" data-thread-input="${esc(item.threadId)}" placeholder="このスレッドへ返信...">${esc(threadDraft)}</textarea>
                          <div class="pr-card-top">
                            ${
                              !item.isResolved && item.viewerCanResolve !== false
                                ? `<label class="author-inline">
                                    <input type="checkbox" data-thread-resolve="${esc(item.threadId)}" ${resolveChecked ? 'checked' : ''} />
                                    <span class="pr-repo-num">返信と同時に Resolve</span>
                                  </label>`
                                : `<span></span>`
                            }
                            <div class="badges-row">
                              <button type="button" class="btn xs ghost" data-action="format-thread-draft" data-thread="${esc(item.threadId)}">句点整形</button>
                              <button type="button" class="btn xs primary" data-action="send-thread-reply" data-thread="${esc(item.threadId)}" ${state.busy ? 'disabled' : ''}>返信</button>
                            </div>
                          </div>
                        </div>
                      `
                      : ''
                  }
                `
                : ''
            }
          </div>
        </article>
      `
    })
    .join('')

  return `
    ${filterBarHtml}
    ${
      timeline.items.length > 0
        ? `<div class="tl-feed">${feedItemsHtml}</div>`
        : `<div class="empty-box">表示対象のコメントやレビューはありません</div>`
    }
    <section class="section-card">
      <h3 class="section-card-title">単発の全体コメントを投稿</h3>
      <textarea id="general-comment-input" class="textarea-input" rows="3" placeholder="PR 全体へのコメントを入力...">${esc(draft)}</textarea>
      <div class="pr-card-top">
        <button type="button" class="btn xs ghost" data-action="format-general-draft">句点整形</button>
        <button type="button" class="btn primary" data-action="send-general-comment" ${state.busy ? 'disabled' : ''}>コメントのみ投稿</button>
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

  const stackedCards = stack
    .map((item) => {
      const locLabel = item.path
        ? `${baseNameOf(item.path)}${item.line ? `:L${item.line}` : ''}`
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
          <strong style="color:var(--fg-strong);font-size:12.5px">まとめてレビュー送信</strong>
          ${
            stack.length > 0
              ? `<span class="count-circle red">${stack.length}</span><span class="pill warning">スタック中 ${stack.length}件</span>`
              : `<span class="pr-repo-num">スタック 0件</span>`
          }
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
                </div>
                <button
                  type="button"
                  class="btn ${ev === 'APPROVE' ? 'success' : ev === 'REQUEST_CHANGES' ? 'danger' : 'primary'}"
                  data-action="submit-batch-review"
                  ${state.busy ? 'disabled' : ''}
                >
                  ${
                    stack.length > 0
                      ? `まとめて送信（スタック${stack.length}件＋${ev === 'APPROVE' ? '承認' : ev === 'REQUEST_CHANGES' ? '修正依頼' : 'コメント'}）`
                      : `レビューを送信 (${ev === 'APPROVE' ? '承認' : ev === 'REQUEST_CHANGES' ? '修正依頼' : 'コメント'})`
                  }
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
          <div>左のリストから PR タイトルをクリック（または ↑↓ キーと Enter）すると、中央にコード差分、右に2分サマリー・承認判定・コメントスタックが表示されます。</div>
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
  const activeJobForPr =
    state.job && state.job.prKey === summary.key
      ? state.job
      : snap.activeJobs.find((j) => j.prKey === summary.key) ?? null
  const aiRunningHere = Boolean(
    (activeJobForPr && activeJobForPr.stage !== 'completed' && activeJobForPr.stage !== 'failed') ||
      summary.aiStatus === 'running' ||
      summary.aiStatus === 'queued'
  )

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
          </div>
          <button
            type="button"
            class="btn xs"
            data-action="open-pr-reviewer-picker"
            data-pr="${esc(summary.key)}"
            title="リポジトリメンバーを検索してレビュアーを設定 (ショートカット: q)"
          >レビュアー ⚙</button>
          <button
            type="button"
            class="btn xs"
            data-action="run-ai"
            data-pr="${esc(summary.key)}"
            data-refresh-notion="1"
            ${aiRunningHere ? 'disabled' : ''}
            title="${esc(activeJobForPr?.stageLabel || '')}"
          >${aiRunningHere ? 'AI 解析中...' : state.analysis ? 'AI 再チェック' : 'AI チェック実行'}</button>
          ${state.layoutMode !== 'xs' ? `<a href="#" role="link" tabindex="0" class="ext-link" data-external-url="${esc(summary.url)}">GitHub ↗</a>` : ''}
        </div>
      </div>

      <div class="pr-top-meta-row">
        <div class="pr-meta-line">
          <span class="author-inline">${renderAvatarImg(summary.authorLogin)}<span>${esc(summary.authorLogin)}</span></span>
          <span>${esc(summary.headRefName)} → ${esc(summary.baseRefName)}</span>
          <span>+${summary.additions} / -${summary.deletions}</span>
          ${ciBadge ? `<span class="pill ${ciBadge.tone}">${esc(ciBadge.label)}</span>` : ''}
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
  const timelineCount = buildPrActivityTimeline(detail).totalCount

  return `
    <main class="pr-main-shell">
      ${headerHtml}
      ${
        state.job && state.job.stage === 'failed'
          ? `<div class="status-strip danger"><span>AI チェックエラー: ${esc(state.job.stageLabel)}</span></div>`
          : ''
      }
      <div class="pr-columns-body">
        ${renderCenterDiffColumnHtml(detail, state.analysis, inlineNotes)}
        <div class="splitter-v splitter-right" data-splitter="right" title="ドラッグして右カラム幅を調整"></div>
        <aside class="col-right">
          <nav class="right-tabs">
            <button type="button" class="nav-tab ${state.rightTab === 'summary' ? 'active' : ''}" data-action="set-right-tab" data-rtab="summary">サマリー・判定</button>
            <button type="button" class="nav-tab ${state.rightTab === 'conversation' ? 'active' : ''}" data-action="set-right-tab" data-rtab="conversation">コメント・履歴 (${timelineCount})</button>
          </nav>
          <div class="right-scroll" id="right-summary-scroll">
            ${
              state.rightTab === 'summary'
                ? renderRightSummaryTabHtml(detail, state.analysis, dominantLang)
                : renderRightConversationTabHtml(detail, state.analysis, dominantLang)
            }
          </div>
          ${renderReviewStackDockHtml(detail, state.analysis)}
        </aside>
      </div>
    </main>
  `
}

// --------------------------------------------------------------------------- Root Render with Scroll & Focus Preservation

type FocusedInputSnapshot = {
  selector: string
  selStart: number | null
  selEnd: number | null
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
    selector = `[data-thread-input="${CSS.escape(active.dataset.threadInput)}"]`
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
  return { selector, selStart, selEnd }
}

function restoreFocusedInput(snap: FocusedInputSnapshot | null): void {
  if (!snap) return
  const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(snap.selector)
  if (!el) return
  el.focus()
  if (snap.selStart !== null && snap.selEnd !== null) {
    try {
      el.setSelectionRange(snap.selStart, snap.selEnd)
    } catch {
      // 無視
    }
  }
}

function renderListSlotOnly(): void {
  if (!state.snapshot) return
  const scrollEl = document.getElementById('left-scroll')
  if (!scrollEl) {
    render()
    return
  }
  scrollEl.innerHTML = buildLeftListContentHtml(state.snapshot)
  fitReviewerRowsInDom()
  hydrateMissingAvatarsInDom()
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
  const leftEl = document.getElementById('left-scroll')
  if (leftEl) scrollMemory.set(`left:${state.prefs.activeTab}`, leftEl.scrollTop)
  const diffEl = document.getElementById('center-diff-scroll')
  if (diffEl && diffEl.dataset.prScope) {
    scrollMemory.set(`diff:${diffEl.dataset.prScope}`, diffEl.scrollTop)
  }
  const treeEl = document.getElementById('center-tree-scroll')
  if (treeEl && treeEl.dataset.prScope) {
    scrollMemory.set(`tree:${treeEl.dataset.prScope}`, treeEl.scrollTop)
  }
  const rightEl = document.getElementById('right-summary-scroll')
  if (rightEl && rightEl.dataset.prScope) {
    scrollMemory.set(`right:${rightEl.dataset.prScope}:${state.rightTab}`, rightEl.scrollTop)
  }

  const focusSnap = captureFocusedInput()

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
        ${snap.unreadTotal > 0 ? `<button type="button" class="btn xs ghost" data-action="mark-all-read">未読クリア</button>` : ''}
        <button type="button" class="btn xs" data-action="refresh" ${state.busy || snap.isSyncing ? 'disabled' : ''}>
          ${snap.isSyncing ? '同期中...' : '同期'}
        </button>
      </div>
    </header>

    ${
      snap.syncError
        ? `<div class="status-strip danger"><span>同期エラー: ${esc(snap.syncError)}</span></div>`
        : ''
    }

    ${
      state.banner
        ? `<div class="status-strip ${state.banner.tone}">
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

  const nextLeft = document.getElementById('left-scroll')
  if (nextLeft) nextLeft.scrollTop = scrollMemory.get(`left:${state.prefs.activeTab}`) ?? 0

  const nextDiff = document.getElementById('center-diff-scroll')
  if (nextDiff) {
    nextDiff.dataset.prScope = prScope
    nextDiff.scrollTop = scrollMemory.get(`diff:${prScope}`) ?? 0
  }
  const nextTree = document.getElementById('center-tree-scroll')
  if (nextTree) {
    nextTree.dataset.prScope = prScope
    nextTree.scrollTop = scrollMemory.get(`tree:${prScope}`) ?? 0
  }
  const nextRight = document.getElementById('right-summary-scroll')
  if (nextRight) {
    nextRight.dataset.prScope = prScope
    nextRight.scrollTop = scrollMemory.get(`right:${prScope}:${state.rightTab}`) ?? 0
  }

  restoreFocusedInput(focusSnap)
  fitReviewerRowsInDom()
  hydrateMissingAvatarsInDom()
}

// --------------------------------------------------------------------------- Event Delegation & Full Keyboard Handling

function wireDomEvents(): void {
  const root = document.getElementById('app')
  const overlay = document.getElementById('overlay-root')
  if (!root || !overlay) return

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
    }
    if (pendingBackgroundRender && !isUserTypingInField()) {
      render()
    }
  })

  document.addEventListener('focusout', () => {
    isImeComposing = false
    window.setTimeout(() => {
      if (pendingBackgroundRender && !isUserTypingInField()) {
        render()
      }
    }, 0)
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
    if (target?.closest('[data-picker-key]') || target?.closest('[data-picker-manual]')) {
      // リスト項目クリック時に検索 input からフォーカスを奪わない
      ev.preventDefault()
    }
  })

  overlay.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement | null
    if (!target) return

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
        const list = getVisibleLeftPrList(state.snapshot)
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
        const list = getVisibleLeftPrList(state.snapshot)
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
      case 'back-to-list':
        state.selectedPrKey = null
        render()
        break
      case 'set-mpane': {
        const mp = btn.dataset.mpane as MediumPaneMode
        if (mp) {
          state.mediumPane = mp
          applyLayoutSolver()
        }
        break
      }
      case 'set-right-tab': {
        const rt = btn.dataset.rtab as RightSubTab
        if (rt) {
          state.rightTab = rt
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
      case 'apply-preset': {
        const prKey = btn.dataset.pr
        const presetId = btn.dataset.preset
        if (prKey && presetId) void handleApplyPreset(prKey, presetId)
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
        render()
        break
      }
      case 'toggle-timeline-sort':
        state.timelineSortOrder = state.timelineSortOrder === 'asc' ? 'desc' : 'asc'
        render()
        break
      case 'toggle-tl-thread-reply': {
        const tid = btn.dataset.thread || null
        state.openTimelineReplyThreadId = state.openTimelineReplyThreadId === tid ? null : tid
        render()
        break
      }
      case 'insert-comment-reply': {
        const commentId = btn.dataset.commentId
        const evObj = state.analysis?.commentEvaluations.find((c) => c.commentId === commentId)
        if (evObj?.draftReply && state.detail) {
          const threadId = btn.dataset.thread
          if (threadId) {
            state.threadReplyDrafts[threadId] = evObj.draftReply
            if (btn.dataset.openTlReply === '1') {
              state.openTimelineReplyThreadId = threadId
            }
          } else if (btn.dataset.general === '1') {
            state.generalCommentDraftsByPr[state.detail.summary.key] = evObj.draftReply
          }
          render()
        }
        break
      }
      case 'format-thread-draft': {
        const threadId = btn.dataset.thread
        if (threadId) {
          state.threadReplyDrafts[threadId] = formatJapanesePrComment(
            state.threadReplyDrafts[threadId] || ''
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
    }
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

  // 左右スプリッターのリサイズドラッグ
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
    if (!target || (splitterKind !== 'left' && splitterKind !== 'right')) return
    ev.preventDefault()
    target.classList.add('dragging')

    const onMove = (moveEv: MouseEvent) => {
      const rect = root.getBoundingClientRect()
      if (splitterKind === 'left') {
        state.prefs.wantLeftWidth = Math.min(
          LEFT_MAX_WIDTH,
          Math.max(LEFT_MIN_WIDTH, moveEv.clientX - rect.left)
        )
      } else {
        state.prefs.wantRightWidth = Math.min(540, Math.max(350, rect.right - moveEv.clientX))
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
    requestRenderFromBackground()
  })

  orca.plugin.on('ui.prSelected', ({ prKey, reveal }) => {
    if (pickerState.open || isUserTypingInField()) return
    if (state.layoutMode !== 'xs' && prKey && (state.selectedPrKey !== prKey || reveal)) {
      void openPrDetail(prKey, {
        broadcast: false,
        ...(reveal ? { reveal } : {})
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
