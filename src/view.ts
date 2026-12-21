import type { OrcaFrameApi } from 'orca/frame'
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
  ciBadgeInfo,
  commentValidityBadgeInfo,
  computeTabBadgeStats,
  countHiddenInboxPrs,
  filterInboxPrs,
  filterMyPrs,
  matchingPresetsForRepo,
  reviewDecisionBadgeInfo,
  reviewerStatusPresentation,
  verdictBadgeInfo
} from './panel-helpers'
import {
  autoBacktickBareCodeIdentifiers,
  extractFindingDigest,
  extractPrimaryFileSnippet,
  resolveFindingSnippet,
  type DiffSnippetWindow
} from './snippet-anchor'
import './protocol'
import type {
  AiCommentEvaluation,
  AiFileExplanation,
  AiFinding,
  AiJobState,
  AiPrAnalysisResult,
  DashboardSnapshot,
  PrChangedFile,
  PrDetailData,
  PrReviewThread,
  PrSummaryCard,
  RepoReviewerPreset
} from './types'

const orca = (window as unknown as { orca: OrcaFrameApi }).orca

const COMPACT_BREAKPOINT = 760
const PREFS_STORAGE_KEY = 'prReviews.uiPrefs.v2'

type LeftTab = 'inbox' | 'mine' | 'presets'
type DetailTab = 'overview' | 'diff' | 'comments' | 'review'
type FontScale = 'standard' | 'large' | 'xlarge'

type UiPrefs = {
  leftWidth: number
  activeTab: LeftTab
  includeApprovedByMe: boolean
  includeDrafts: boolean
  fontScale?: FontScale
}

const avatarMemoryCache: Record<string, string> = {}
const requestedAvatars = new Set<string>()
let isImeComposing = false
let pendingBackgroundRender = false

const state = {
  prefs: {
    leftWidth: 390,
    activeTab: 'inbox' as LeftTab,
    includeApprovedByMe: false,
    includeDrafts: false
  } as UiPrefs,
  compact: window.innerWidth < COMPACT_BREAKPOINT,
  snapshot: null as DashboardSnapshot | null,
  loading: true,
  busy: false,
  banner: null as { tone: 'accent' | 'success' | 'warning' | 'danger'; message: string } | null,
  searchQuery: '',

  selectedPrKey: null as string | null,
  detailTab: 'overview' as DetailTab,
  detailLoading: false,
  detail: null as PrDetailData | null,
  analysis: null as AiPrAnalysisResult | null,
  job: null as AiJobState | null,

  selectedDiffFile: '',
  selectedDiffChunk: 0,
  loadingPatchFile: null as string | null,
  collapsedDiffDirs: new Set<string>(),
  expandedOverviewKeys: new Set<string>(),
  unresolvedOnly: false,

  reviewEvent: 'APPROVE' as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
  reviewDraft: '',
  generalCommentDraft: '',
  threadReplyDrafts: {} as Record<string, string>,
  threadResolveFlags: {} as Record<string, boolean>,

  presetEditId: '',
  presetRepo: '',
  presetLabel: '標準レビュアー',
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
        for (const [login, uri] of Object.entries(avatars)) {
          if (!uri) continue
          avatarMemoryCache[login] = uri
          for (const el of document.querySelectorAll<HTMLImageElement>(
            `img[data-avatar-login="${CSS.escape(login)}"]`
          )) {
            el.src = uri
          }
        }
      })
      .catch(() => {})
  }
}

function isUserTypingInField(): boolean {
  if (isImeComposing) return true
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

async function savePrefs(): Promise<void> {
  try {
    await orca.storage.set(PREFS_STORAGE_KEY, state.prefs)
  } catch {
    // ストレージ保存失敗時はメモリ状態で継続する
  }
}

async function loadPrefs(): Promise<void> {
  try {
    const raw = (await orca.storage.get(PREFS_STORAGE_KEY)) as Partial<UiPrefs> | null
    if (raw && typeof raw === 'object') {
      if (typeof raw.leftWidth === 'number' && raw.leftWidth >= 260 && raw.leftWidth <= 680) {
        state.prefs.leftWidth = raw.leftWidth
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
      if (
        raw.fontScale === 'standard' ||
        raw.fontScale === 'large' ||
        raw.fontScale === 'xlarge'
      ) {
        state.prefs.fontScale = raw.fontScale
      }
    }
  } catch {
    // デフォルト設定を使用する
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

function applySnapshot(snap: DashboardSnapshot): void {
  state.snapshot = snap
  state.loading = false
  applyFontScaleToDocument()
  if (!state.presetRepo && snap.monitoredRepos.length > 0) {
    state.presetRepo = snap.monitoredRepos[0]
  }
}

async function openPrDetail(
  prKey: string,
  options?: { tab?: DetailTab; broadcast?: boolean }
): Promise<void> {
  const changedPr = state.selectedPrKey !== prKey
  state.selectedPrKey = prKey
  if (options?.tab) {
    state.detailTab = options.tab
  } else if (changedPr) {
    state.detailTab = 'overview'
  }
  state.detailLoading = true
  if (changedPr) {
    state.detail = null
    state.analysis = null
    state.job = null
    state.selectedDiffFile = ''
    state.selectedDiffChunk = 0
    state.collapsedDiffDirs.clear()
    state.expandedOverviewKeys.clear()
    state.reviewDraft = ''
    state.generalCommentDraft = ''
  }
  render()

  if (options?.broadcast !== false) {
    void orca.plugin.request('pr.selectInViews', { prKey }).catch(() => {})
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

    if (res.detail.files.length > 0 && !state.selectedDiffFile) {
      const first = res.detail.files[0]
      state.selectedDiffFile = first.filename
      if (first.patchDeferred) {
        void loadDeferredFilePatch(prKey, first)
      }
    }

    if (res.detail.summary.roles.isAuthor) {
      state.reviewEvent = 'COMMENT'
    } else if (res.analysis) {
      state.reviewEvent = res.analysis.overallVerdict.suggestedReviewEvent
    } else {
      state.reviewEvent = 'APPROVE'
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
  }
}

async function handleRefresh(): Promise<void> {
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
      if (state.selectedPrKey === prKey) {
        state.detail = det.detail
      }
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

async function handleSubmitReview(): Promise<void> {
  const det = state.detail
  if (!det) return
  const targetKey = det.summary.key
  const isAuthor = det.summary.roles.isAuthor
  const event = isAuthor ? 'COMMENT' : state.reviewEvent
  const body = state.reviewDraft
  if (event !== 'APPROVE' && !body.trim()) {
    state.banner = { tone: 'warning', message: 'コメント本文を入力してください' }
    render()
    return
  }

  state.busy = true
  render()
  try {
    const res = await orca.plugin.request(
      'pr.submitReview',
      { prKey: targetKey, event, body },
      { timeoutMs: 90_000 }
    )
    applySnapshot(res.snapshot)
    if (state.selectedPrKey === targetKey) {
      state.detail = res.detail
      state.reviewDraft = ''
    }
    state.banner = { tone: 'success', message: `レビュー (${event}) を送信しました` }
  } catch (err) {
    state.banner = {
      tone: 'danger',
      message: `レビュー送信失敗: ${err instanceof Error ? err.message : String(err)}`
    }
  } finally {
    state.busy = false
    render()
  }
}

async function handlePostGeneralComment(): Promise<void> {
  const det = state.detail
  const body = state.generalCommentDraft.trim()
  if (!det || !body) return
  const targetKey = det.summary.key

  state.busy = true
  render()
  try {
    const res = await orca.plugin.request(
      'pr.postComment',
      { prKey: targetKey, body },
      { timeoutMs: 90_000 }
    )
    applySnapshot(res.snapshot)
    if (state.selectedPrKey === targetKey) {
      state.detail = res.detail
      state.generalCommentDraft = ''
    }
    state.banner = { tone: 'success', message: 'コメントを投稿しました' }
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
    if (state.selectedPrKey === targetKey) {
      state.detail = res.detail
    }
    state.threadReplyDrafts[threadId] = ''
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

async function handleSavePreset(): Promise<void> {
  const repo = state.presetRepo.trim() || '*'
  const label = state.presetLabel.trim() || '標準レビュアー'
  const reviewers = state.presetReviewers
    .split(/[\n,\s]+/)
    .map((s) => s.trim().replace(/^@/, ''))
    .filter(Boolean)

  if (reviewers.length === 0) {
    state.banner = { tone: 'warning', message: 'レビュアーを 1 名以上入力してください' }
    render()
    return
  }

  state.busy = true
  render()
  try {
    const res = await orca.plugin.request('presets.save', {
      preset: {
        ...(state.presetEditId ? { id: state.presetEditId } : {}),
        repo,
        label,
        reviewers
      }
    })
    applySnapshot(res.snapshot)
    state.presetEditId = ''
    state.presetReviewers = ''
    state.banner = { tone: 'success', message: `プリセット「${label}」を保存しました` }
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

// --------------------------------------------------------------------------- HTML Rendering

function renderCountCircle(count: number, isRed: boolean): string {
  if (count <= 0) return ''
  return `<span class="count-circle ${isRed ? 'red' : 'neutral'}">${count}</span>`
}

function fitReviewerRowsInDom(): void {
  const rows = document.querySelectorAll<HTMLElement>('[data-reviewer-row="1"]')
  for (const row of rows) {
    const chips = Array.from(row.querySelectorAll<HTMLElement>('[data-rchip="1"]'))
    const overflowEl = row.querySelector<HTMLElement>('[data-roverflow="1"]')
    const sepEl = row.querySelector<HTMLElement>('.reviewer-pin-sep')

    for (const chip of chips) {
      chip.hidden = false
    }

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

    if (row.clientWidth > 0 && row.scrollWidth > row.clientWidth + 1 && chips.length > 0 && overflowEl) {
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

function renderPrCardHtml(pr: PrSummaryCard, presets: RepoReviewerPreset[]): string {
  const isSelected = state.selectedPrKey === pr.key
  const verdictBadge = pr.aiVerdict ? verdictBadgeInfo(pr.aiVerdict) : null
  const decisionBadge = reviewDecisionBadgeInfo(pr.reviewDecision)
  const ciBadge = ciBadgeInfo(pr.ciState)
  const viewer = state.snapshot?.viewerLogin ?? null
  const isSelfAssigned =
    Boolean(viewer) && pr.assignees.some((a) => a.toLowerCase() === viewer!.toLowerCase())
  const aiRunning = pr.aiStatus === 'running' || pr.aiStatus === 'queued'

  const unreadBadges: string[] = []
  if (pr.unread.neverViewed) {
    unreadBadges.push(`<span class="pill unread-label">未読</span>`)
  }
  if (pr.unread.hasNewApproval) {
    unreadBadges.push(`<span class="pill success">新着承認</span>`)
  }
  if (pr.unread.hasNewChangesRequested) {
    unreadBadges.push(`<span class="pill danger">変更要求</span>`)
  }
  if (pr.unread.hasNewComment) {
    unreadBadges.push(`<span class="pill accent">新着コメント</span>`)
  }
  if (!pr.unread.neverViewed && pr.unread.hasNewReviewRequest) {
    unreadBadges.push(`<span class="pill warning">新規依頼</span>`)
  }

  const reviewerRowHtml = renderPrCardReviewerRowHtml(pr, viewer)

  const presetButtons =
    pr.roles.isAuthor && presets.length > 0
      ? presets
          .slice(0, 2)
          .map(
            (p) =>
              `<button type="button" class="btn xs" data-action="apply-preset" data-pr="${esc(pr.key)}" data-preset="${esc(p.id)}" title="${esc(p.reviewers.join(', '))}">${esc(p.label)}を一発セット</button>`
          )
          .join('')
      : ''

  return `
    <article class="pr-card ${pr.unread.isUnread ? 'unread' : ''} ${isSelected ? 'selected' : ''}">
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

      ${pr.aiVerdictHeadline ? `<div class="pr-repo-num">AI: ${esc(pr.aiVerdictHeadline)}</div>` : ''}

      <div class="pr-meta-line">
        <span class="author-inline">${renderAvatarImg(pr.authorLogin)}<span>${esc(pr.authorLogin)}</span></span>
        <span>${esc(pr.headRefName)} → ${esc(pr.baseRefName)}</span>
        <span>+${pr.additions} / -${pr.deletions} (${pr.changedFiles} files)</span>
        ${pr.unresolvedThreadCount > 0 ? `<span class="pill warning">未解決 ${pr.unresolvedThreadCount}</span>` : ''}
        ${pr.notionUrls.length > 0 ? `<span class="pill accent">Notion連携</span>` : ''}
        ${decisionBadge ? `<span class="pill ${decisionBadge.tone}">${esc(decisionBadge.label)}</span>` : ''}
        ${ciBadge ? `<span class="pill ${ciBadge.tone}">${esc(ciBadge.label)}</span>` : ''}
      </div>

      ${reviewerRowHtml}

      <div class="pr-card-top">
        <div class="badges-row">
          <button type="button" class="btn xs ghost" data-action="run-ai" data-pr="${esc(pr.key)}" ${aiRunning ? 'disabled' : ''}>${aiRunning ? 'AI実行中' : 'AIチェック'}</button>
          ${
            pr.roles.isAuthor && pr.unresolvedThreadCount > 0
              ? `<button type="button" class="btn xs" data-action="open-pr-comments" data-pr="${esc(pr.key)}">コメント妥当性 (${pr.unresolvedThreadCount})</button>`
              : ''
          }
        </div>
        <div class="badges-row">
          ${
            pr.roles.isAuthor && !isSelfAssigned
              ? `<button type="button" class="btn xs" data-action="assign-self" data-pr="${esc(pr.key)}">自分をアサイン</button>`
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
    const inboxList = filterInboxPrs(snap.prs, {
      query: state.searchQuery,
      includeApprovedByMe: state.prefs.includeApprovedByMe,
      includeDrafts: state.prefs.includeDrafts
    })
    return inboxList.length === 0
      ? `<div class="empty-box">
          <div>表示対象のレビュー依頼 PR はありません</div>
          <div class="pr-repo-num">承認済み (${hiddenCounts.approvedByMeCount}件) や下書き (${hiddenCounts.draftCount}件) は上のトグルから表示できます。</div>
        </div>`
      : inboxList
          .map((pr) => renderPrCardHtml(pr, matchingPresetsForRepo(snap.presets, pr.repo)))
          .join('')
  }

  if (state.prefs.activeTab === 'mine') {
    const myPrs = filterMyPrs(snap.prs, state.searchQuery)
    return myPrs.length === 0
      ? `<div class="empty-box"><div>自分が作成した Open PR はありません</div></div>`
      : myPrs
          .map((pr) => renderPrCardHtml(pr, matchingPresetsForRepo(snap.presets, pr.repo)))
          .join('')
  }

  return renderPresetsAndNotificationsHtml(snap)
}

function renderLeftPaneHtml(snap: DashboardSnapshot): string {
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

  const notifBadgeHtml =
    snap.unreadTotal > 0 ? renderCountCircle(snap.unreadTotal, true) : ''

  const filterBar =
    state.prefs.activeTab === 'inbox'
      ? `
      <div class="filter-bar">
        <button type="button" class="filter-toggle ${state.prefs.includeApprovedByMe ? 'active' : ''}" data-action="toggle-approved">
          ${state.prefs.includeApprovedByMe ? '✓ 承認済みを含める' : '承認済みを含める'} (${hiddenCounts.approvedByMeCount})
        </button>
        <button type="button" class="filter-toggle ${state.prefs.includeDrafts ? 'active' : ''}" data-action="toggle-drafts">
          ${state.prefs.includeDrafts ? '✓ 下書きを含める' : '下書きを含める'} (${hiddenCounts.draftCount})
        </button>
      </div>
    `
      : ''

  const listContent = buildLeftListContentHtml(snap)
  const pollMin = Math.round((snap.settings.pollIntervalSeconds || 180) / 60)
  const rateText =
    typeof snap.rateLimitRemaining === 'number' ? ` · API残枠 ${snap.rateLimitRemaining}` : ''

  return `
    <aside class="left-pane" id="left-pane" style="width: ${state.prefs.leftWidth}px">
      <div class="left-controls">
        <input
          id="search-input"
          class="search-input"
          type="search"
          placeholder="タイトル・リポジトリ・#番号・ブランチ名で絞り込み..."
          value="${esc(state.searchQuery)}"
        />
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
        ${listContent}
      </div>

      <footer class="left-footer">
        <div>自動監視: ${pollMin}分間隔 · リポジトリ ${snap.monitoredRepos.length}件${rateText}${snap.lastSyncedAt ? ` · 更新 ${esc(formatRelativeTime(snap.lastSyncedAt))}` : ''}</div>
        ${state.compact ? `<div>ヒント: 中央タブバーの「＋ → PR Reviews」で左一覧＋中央詳細の2ペインで開けます</div>` : ''}
      </footer>
    </aside>
  `
}

function renderPresetsAndNotificationsHtml(snap: DashboardSnapshot): string {
  const repoChips = snap.monitoredRepos
    .slice(0, 8)
    .map(
      (r) =>
        `<button type="button" class="btn xs ghost" data-action="pick-preset-repo" data-repo="${esc(r)}">${esc(r)}</button>`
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
            <button type="button" class="btn xs ghost" data-action="edit-preset" data-preset="${esc(p.id)}">編集</button>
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
          .slice(0, 35)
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
      <h3 class="section-card-title">リポジトリ別ワンクリック・レビュアー登録</h3>
      <div class="pr-repo-num">自分の PR で複数メンバーをワンクリック設定するボタンを追加します。</div>
      ${repoChips ? `<div class="badges-row">${repoChips}<button type="button" class="btn xs ghost" data-action="pick-preset-repo" data-repo="*">* (共通)</button></div>` : ''}
      <div class="form-field">
        <label class="form-label">対象リポジトリ (owner/repo または *)</label>
        <input id="preset-repo-input" class="text-input" type="text" value="${esc(state.presetRepo)}" placeholder="owner/repo" />
      </div>
      <div class="form-field">
        <label class="form-label">ボタン名</label>
        <input id="preset-label-input" class="text-input" type="text" value="${esc(state.presetLabel)}" placeholder="チーム標準レビュアー" />
      </div>
      <div class="form-field">
        <label class="form-label">レビュアー（カンマ区切りの GitHub ID）</label>
        <input id="preset-reviewers-input" class="text-input" type="text" value="${esc(state.presetReviewers)}" placeholder="alice, bob, charlie" />
      </div>
      <div class="badges-row">
        <button type="button" class="btn primary" data-action="save-preset" ${state.busy ? 'disabled' : ''}>${state.presetEditId ? 'プリセットを更新' : 'プリセットを登録'}</button>
        ${state.presetEditId ? `<button type="button" class="btn ghost" data-action="cancel-preset-edit">キャンセル</button>` : ''}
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

function renderDetailPaneHtml(snap: DashboardSnapshot): string {
  if (!state.selectedPrKey) {
    return `
      <main class="detail-pane">
        <div class="detail-empty">
          <strong>PR が選択されていません</strong>
          <div>左の一覧から PR のタイトルをクリックすると、ここに詳細・差分・AI 要約解説が表示されます。</div>
        </div>
      </main>
    `
  }

  const summary =
    state.detail?.summary ?? snap.prs.find((p) => p.key === state.selectedPrKey) ?? null

  if (!summary) {
    return `
      <main class="detail-pane">
        <div class="detail-empty"><div>PR 情報を読み込んでいます...</div></div>
      </main>
    `
  }

  const repoPresets = matchingPresetsForRepo(snap.presets, summary.repo)
  const isSelfAssigned =
    Boolean(snap.viewerLogin) &&
    summary.assignees.some((a) => a.toLowerCase() === snap.viewerLogin!.toLowerCase())
  const ciBadge = ciBadgeInfo(summary.ciState)

  const reviewerChips = summary.reviewerStatuses
    .filter((rs) => !rs.isBot && rs.login.toLowerCase() !== 'github-actions')
    .map((rs) => {
      const pres = reviewerStatusPresentation(rs)
      return `<span class="reviewer-chip ${pres.tone}" data-rchip="1" data-login="${esc(rs.login)}" title="${esc(rs.login)}: ${esc(pres.statusText)}">${renderAvatarImg(rs.login)}<span>${esc(pres.symbol)} ${esc(rs.login)}</span></span>`
    })
    .join('')

  const detail = state.detail
  const commentTotal = detail ? detail.reviewThreads.length + detail.issueComments.length : 0

  const activeJobForPr =
    state.job && state.job.prKey === summary.key
      ? state.job
      : snap.activeJobs.find((j) => j.prKey === summary.key) ?? null
  const aiRunningHere = Boolean(
    (activeJobForPr && activeJobForPr.stage !== 'completed' && activeJobForPr.stage !== 'failed') ||
      summary.aiStatus === 'running' ||
      summary.aiStatus === 'queued'
  )

  let bodyHtml = ''
  if (state.detailLoading && !detail) {
    bodyHtml = `<div class="empty-box"><div>詳細・ファイル差分・スレッドを取得しています...</div></div>`
  } else if (detail) {
    if (state.detailTab === 'overview')
      bodyHtml = renderDetailOverviewHtml(detail, state.analysis)
    else if (state.detailTab === 'diff') bodyHtml = renderDetailDiffHtml(detail, state.analysis)
    else if (state.detailTab === 'comments')
      bodyHtml = renderDetailCommentsHtml(detail, state.analysis)
    else bodyHtml = renderDetailReviewHtml(detail, state.analysis)
  }

  const errorBanner =
    state.job && state.job.stage === 'failed'
      ? `<div class="callout-box danger">
          <strong>AI チェックエラー</strong>
          <div>${esc(state.job.stageLabel)}</div>
        </div>`
      : ''

  return `
    <main class="detail-pane">
      <header class="detail-header">
        <div class="pr-card-top">
          <div class="badges-row">
            ${state.compact ? `<button type="button" class="btn xs" data-action="back-to-list">← 一覧へ戻る</button>` : ''}
            <span class="pr-repo-num">${esc(summary.repo)} #${summary.number}</span>
            ${summary.isDraft ? `<span class="pill neutral">Draft</span>` : ''}
            ${summary.mergeable ? `<span class="pill neutral">${esc(summary.mergeable)}</span>` : ''}
            ${ciBadge ? `<span class="pill ${ciBadge.tone}">${esc(ciBadge.label)}</span>` : ''}
          </div>
          <div class="badges-row">
            <button
              type="button"
              class="btn xs"
              data-action="run-ai"
              data-pr="${esc(summary.key)}"
              data-refresh-notion="1"
              ${aiRunningHere ? 'disabled' : ''}
              title="${esc(activeJobForPr?.stageLabel || '')}"
            >
              ${aiRunningHere ? 'AI 解析中...' : state.analysis ? 'AI 再チェック' : 'AI チェック実行'}
            </button>
            <a href="#" role="link" tabindex="0" class="ext-link" data-external-url="${esc(summary.url)}">GitHub で開く ↗</a>
          </div>
        </div>

        <h2 class="detail-title">${esc(summary.title)}</h2>

        <div class="pr-meta-line">
          <span class="author-inline">${renderAvatarImg(summary.authorLogin, 'md')}<span>${esc(summary.authorLogin)}</span></span>
          <span>${esc(summary.headRefName)} → ${esc(summary.baseRefName)}</span>
          <span>+${summary.additions} / -${summary.deletions} (${summary.changedFiles} files)</span>
        </div>

        <div class="reviewer-row-1line" data-reviewer-row="1" data-base-overflow="0" data-base-overflow-logins="">
          ${reviewerChips || `<span class="pr-repo-num">レビュアー未設定</span>`}
          <span class="reviewer-overflow-pill" data-roverflow="1" hidden>+0人</span>
        </div>

        ${
          summary.roles.isAuthor
            ? `<div class="badges-row">
                ${
                  !isSelfAssigned
                    ? `<button type="button" class="btn xs" data-action="assign-self" data-pr="${esc(summary.key)}">自分をアサイン</button>`
                    : `<span class="pill neutral">自分アサイン済</span>`
                }
                ${repoPresets
                  .map(
                    (p) =>
                      `<button type="button" class="btn xs primary" data-action="apply-preset" data-pr="${esc(summary.key)}" data-preset="${esc(p.id)}">${esc(p.label)}を一発セット (${p.reviewers.length}名)</button>`
                  )
                  .join('')}
                ${
                  repoPresets.length === 0
                    ? `<button type="button" class="btn xs" data-action="jump-preset-setup" data-repo="${esc(summary.repo)}">＋ 指定レビュアーを登録</button>`
                    : ''
                }
              </div>`
            : ''
        }

        <div class="detail-subtabs">
          <button type="button" class="nav-tab ${state.detailTab === 'overview' ? 'active' : ''}" data-action="switch-detail-tab" data-dtab="overview">要約・AI判定</button>
          <button type="button" class="nav-tab ${state.detailTab === 'diff' ? 'active' : ''}" data-action="switch-detail-tab" data-dtab="diff">差分 (${detail ? detail.files.length : summary.changedFiles})</button>
          <button type="button" class="nav-tab ${state.detailTab === 'comments' ? 'active' : ''}" data-action="switch-detail-tab" data-dtab="comments">コメント (${commentTotal})</button>
          <button type="button" class="nav-tab ${state.detailTab === 'review' ? 'active' : ''}" data-action="switch-detail-tab" data-dtab="review">レビュー送信</button>
        </div>
      </header>

      <div class="detail-body" id="detail-body">
        ${errorBanner}
        ${bodyHtml}
      </div>
    </main>
  `
}

function riskBadgePresentation(risk: 'low' | 'medium' | 'high'): {
  label: string
  tone: 'danger' | 'warning' | 'neutral'
} {
  if (risk === 'high') return { label: '高リスク', tone: 'danger' }
  if (risk === 'medium') return { label: '中リスク', tone: 'warning' }
  return { label: '低リスク', tone: 'neutral' }
}

function findingSeverityPresentation(severity: 'critical' | 'warning' | 'info'): {
  label: string
  tone: 'danger' | 'warning' | 'neutral'
} {
  if (severity === 'critical') return { label: '重大', tone: 'danger' }
  if (severity === 'warning') return { label: '要確認', tone: 'warning' }
  return { label: '参考', tone: 'neutral' }
}

function renderRichAiProseHtml(text: string): string {
  return renderSafeMarkdownHtml(autoBacktickBareCodeIdentifiers(text))
}

function renderDiffSnippetHtml(snippet: DiffSnippetWindow): string {
  const rowsHtml = snippet.rows
    .map((r) => {
      const lineNo = r.newLine ?? r.oldLine ?? ''
      const sign = r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' '
      const kindCls = r.kind === 'add' ? 'add' : r.kind === 'del' ? 'del' : ''
      const focusCls = r.isFocus ? 'is-focus' : ''
      return `<div class="ov-snippet-row ${kindCls} ${focusCls}"><span class="ov-snippet-gutter">${lineNo}</span><span class="ov-snippet-sign">${sign}</span><span>${esc(r.content)}</span></div>`
    })
    .join('')
  return `<div class="ov-snippet-box">${rowsHtml}</div>`
}

function renderFindingCardHtml(params: {
  finding: AiFinding
  indexKey: string
  domId?: string
  files: PrChangedFile[]
  loadingPatchFile: string | null
}): string {
  const { finding: f, indexKey, domId, files, loadingPatchFile } = params
  const sev = findingSeverityPresentation(f.severity)
  const { matchedFile, snippet } = resolveFindingSnippet(files, f)
  const digest = extractFindingDigest(f)
  const extraKey = `finding-extra:${indexKey}`
  const isExtraOpen = state.expandedOverviewKeys.has(extraKey)

  const lineBadge = snippet
    ? `<span class="ov-loc-lines">L${snippet.startLine}${snippet.endLine > snippet.startLine ? `–${snippet.endLine}` : ''}</span>${
        snippet.source === 'estimated'
          ? `<span class="ov-loc-est">周辺コード（自動抽出）</span>`
          : ''
      }`
    : ''

  const locationBar =
    matchedFile || f.file
      ? `<div class="ov-loc-bar">
          <span class="ov-loc-file" title="${esc(matchedFile?.filename ?? f.file)}">
            ${renderFileTypeIconSvg(matchedFile?.filename ?? f.file ?? '')}
            <span class="ov-loc-path-text">${esc(matchedFile?.filename ?? f.file)}</span>
            ${lineBadge}
          </span>
          ${
            matchedFile
              ? `<button type="button" class="btn xs" style="flex-shrink:0" data-action="jump-diff-file" data-file="${esc(matchedFile.filename)}">差分タブで開く →</button>`
              : ''
          }
        </div>`
      : ''

  let snippetBlock = ''
  if (snippet) {
    snippetBlock = renderDiffSnippetHtml(snippet)
  } else if (matchedFile?.patchDeferred) {
    snippetBlock = `<div>${
      loadingPatchFile === matchedFile.filename
        ? `<span class="pr-repo-num">周辺コードを読み込んでいます...</span>`
        : `<button type="button" class="btn xs" data-action="load-deferred-patch" data-file="${esc(matchedFile.filename)}">周辺コードを読み込む</button>`
    }</div>`
  }

  const extraToggle = digest.extraDetail
    ? `
      <button type="button" class="ov-inline-toggle" data-action="toggle-ov-expand" data-ov-key="${esc(extraKey)}">
        <span>${isExtraOpen ? '▾ 補足説明を閉じる' : '▸ 補足説明を読む'}</span>
      </button>
      ${
        isExtraOpen
          ? `<div class="ov-inline-drawer"><div class="md-prose muted">${renderRichAiProseHtml(digest.extraDetail)}</div></div>`
          : ''
      }
    `
    : ''

  return `
    <article class="ov-finding-card ${sev.tone}" ${domId ? `id="${esc(domId)}"` : ''}>
      <div class="ov-finding-head">
        <div class="badges-row">
          <span class="pill ${sev.tone}">${esc(sev.label)}</span>
          <h4 class="ov-finding-title">${esc(f.title)}</h4>
        </div>
      </div>
      ${locationBar}
      ${snippetBlock}
      <div class="ov-digest-rows">
        ${
          digest.problem
            ? `<div class="ov-digest-row">
                <span class="ov-digest-tag problem">問題</span>
                <div class="ov-digest-text">${renderRichAiProseHtml(digest.problem)}</div>
              </div>`
            : ''
        }
        ${
          digest.action
            ? `<div class="ov-digest-row">
                <span class="ov-digest-tag action">対応</span>
                <div class="ov-digest-text">${renderRichAiProseHtml(digest.action)}</div>
              </div>`
            : ''
        }
      </div>
      ${extraToggle}
    </article>
  `
}

function renderFileTableRowHtml(
  fe: AiFileExplanation,
  allFiles: PrChangedFile[],
  loadingPatchFile: string | null
): string {
  const risk = riskBadgePresentation(fe.riskLevel)
  const matchedFile = resolveChangedFileByAiPath(allFiles, fe.path)
  const displayPath = matchedFile?.filename ?? fe.path
  const dir = dirNameOf(displayPath)
  const base = baseNameOf(displayPath)
  const rowKey = `file-row:${displayPath}`
  const isOpen = state.expandedOverviewKeys.has(rowKey)

  let expandedHtml = ''
  if (isOpen) {
    const snippet = matchedFile
      ? extractPrimaryFileSnippet(
          allFiles,
          matchedFile,
          `${fe.changeSummary}\n${fe.technicalDetail}`,
          fe.codeQuote
        )
      : null
    expandedHtml = `
      <div class="ov-file-expanded">
        <div class="md-prose">${renderRichAiProseHtml(fe.changeSummary)}</div>
        ${
          fe.technicalDetail
            ? `<div class="md-prose muted">${renderRichAiProseHtml(fe.technicalDetail)}</div>`
            : ''
        }
        ${
          snippet
            ? renderDiffSnippetHtml(snippet)
            : matchedFile?.patchDeferred
              ? `<div>${
                  loadingPatchFile === matchedFile.filename
                    ? `<span class="pr-repo-num">コードを読み込み中...</span>`
                    : `<button type="button" class="btn xs" data-action="load-deferred-patch" data-file="${esc(matchedFile.filename)}">変更コードを表示</button>`
                }</div>`
              : ''
        }
      </div>
    `
  }

  return `
    <div class="ov-file-row-wrap">
      <div class="ov-file-row" data-action="toggle-ov-expand" data-ov-key="${esc(rowKey)}" title="クリックして詳細と周辺コードを開閉">
        <span class="ft-chevron">${isOpen ? '▾' : '▸'}</span>
        <div class="ov-file-row-main" title="${esc(displayPath)}">
          ${renderFileTypeIconSvg(displayPath)}
          <span class="ov-file-base">${esc(base)}</span>
          ${dir ? `<span class="ov-file-dir">${esc(dir)}</span>` : ''}
        </div>
        <div class="ov-file-row-summary">${esc(fe.changeSummary)}</div>
        <div class="ov-file-row-right">
          ${
            matchedFile
              ? `<span class="ft-file-stat"><span class="ft-add">+${matchedFile.additions}</span><span class="ft-del">-${matchedFile.deletions}</span></span>`
              : ''
          }
          <span class="pill ${risk.tone}">${esc(risk.label)}</span>
          ${
            matchedFile
              ? `<button type="button" class="btn xs" data-action="jump-diff-file" data-file="${esc(matchedFile.filename)}">差分 →</button>`
              : ''
          }
        </div>
      </div>
      ${expandedHtml}
    </div>
  `
}

function buildPlainTextPreview(markdown: string, maxLen = 70): string {
  const plain = (markdown || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/[#*`>\-[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!plain) return '本文なし'
  return plain.length > maxLen ? `${plain.slice(0, maxLen)}…` : plain
}

function renderDetailOverviewHtml(
  detail: PrDetailData,
  analysis: AiPrAnalysisResult | null
): string {
  const renderedBody = renderSafeMarkdownHtml(detail.body)

  if (!analysis) {
    return `
      <div class="ov-container">
        <div class="callout-box accent">
          <strong>AI 自動チェック未実行</strong>
          <div>右上の「AI チェック実行」を押すと、Gemini ドライバーと Claude（Notion MCP 連携）が関連チケットとコード差分を分析し、判定・周辺コード付き指摘・要約を表示します。</div>
        </div>
        <section class="ov-summary-card">
          <h3 class="ov-section-title">PR 本文 (Description)</h3>
          ${renderedBody ? `<div class="md-prose">${renderedBody}</div>` : '<div class="pr-repo-num">(本文なし)</div>'}
        </section>
      </div>
    `
  }

  const vb = verdictBadgeInfo(analysis.overallVerdict.verdict)
  const analystName = analysis.analystEngine === 'codex' ? 'Codex' : 'Claude'
  const shortSha = analysis.analyzedHeadOid ? analysis.analyzedHeadOid.slice(0, 7) : ''
  const analyzedAgo = analysis.analyzedAt ? formatRelativeTime(analysis.analyzedAt) : ''

  const mustLookFindings = analysis.overallVerdict.findings.filter(
    (f) => f.severity === 'critical' || f.severity === 'warning'
  )
  const infoFindings = analysis.overallVerdict.findings.filter((f) => f.severity === 'info')

  const allExplains = analysis.summary.fileExplanations
  const highMedFiles = allExplains.filter(
    (f) => f.riskLevel === 'high' || f.riskLevel === 'medium'
  )
  const lowFiles = allExplains.filter((f) => f.riskLevel === 'low')
  const showAllFilesDirectly = highMedFiles.length === 0 && lowFiles.length <= 4
  const primaryTableFiles = showAllFilesDirectly ? lowFiles : highMedFiles
  const collapsedLowFiles = showAllFilesDirectly ? [] : lowFiles

  const mustLookIndexHtml =
    mustLookFindings.length > 0
      ? `
        <div class="ov-mustlook-index">
          ${mustLookFindings
            .map((f, idx) => {
              const { matchedFile, snippet } = resolveFindingSnippet(detail.files, f)
              const base = baseNameOf(matchedFile?.filename ?? f.file ?? '')
              const locLabel = snippet ? `${base}:L${snippet.startLine}` : base || ''
              const dotTone = f.severity === 'critical' ? 'danger' : 'warning'
              return `
                <button
                  type="button"
                  class="ov-mustlook-row"
                  data-action="scroll-to-finding"
                  data-target-id="ov-must-finding-${idx}"
                >
                  <span class="ov-mustlook-left">
                    <span class="ov-sev-dot ${dotTone}">▲</span>
                    <span class="ov-mustlook-title">${esc(f.title)}</span>
                  </span>
                  ${locLabel ? `<span class="ov-mustlook-loc">${esc(locLabel)}</span>` : ''}
                </button>
              `
            })
            .join('')}
        </div>
      `
      : ''

  const keyPointsHtml =
    analysis.overallVerdict.keyPoints && analysis.overallVerdict.keyPoints.length > 0
      ? `<ul class="md-list">${analysis.overallVerdict.keyPoints.map((kp) => `<li>${renderRichAiProseHtml(kp)}</li>`).join('')}</ul>`
      : ''

  const isRationaleOpen = state.expandedOverviewKeys.has('rationale')
  const rationaleToggleHtml = analysis.overallVerdict.rationale
    ? `
      <button type="button" class="ov-inline-toggle" data-action="toggle-ov-expand" data-ov-key="rationale">
        <span>${isRationaleOpen ? '▾ 判定の詳しい根拠を閉じる' : '▸ 判定の詳しい根拠を読む'}</span>
      </button>
      ${
        isRationaleOpen
          ? `<div class="ov-inline-drawer"><div class="md-prose">${renderRichAiProseHtml(analysis.overallVerdict.rationale)}</div></div>`
          : ''
      }
    `
    : ''

  const hasCritical = mustLookFindings.some((f) => f.severity === 'critical')

  const mustLookSectionHtml =
    mustLookFindings.length > 0
      ? `
        <section class="ov-section">
          <div class="ov-section-head">
            <h3 class="ov-section-title">
              <span>見るべき指摘</span>
              <span class="pill ${hasCritical ? 'danger' : 'warning'}">${mustLookFindings.length}件</span>
            </h3>
          </div>
          <div class="ov-finding-list">
            ${mustLookFindings
              .map((f, idx) =>
                renderFindingCardHtml({
                  finding: f,
                  indexKey: `must-${idx}`,
                  domId: `ov-must-finding-${idx}`,
                  files: detail.files,
                  loadingPatchFile: state.loadingPatchFile
                })
              )
              .join('')}
          </div>
        </section>
      `
      : ''

  const isBgOpen = state.expandedOverviewKeys.has('intent-bg')
  const summarySectionHtml = `
    <section class="ov-section">
      <div class="ov-section-head">
        <h3 class="ov-section-title">この PR がやること</h3>
      </div>
      <div class="ov-summary-card">
        <div class="ov-lead md-prose">${renderRichAiProseHtml(analysis.summary.overview)}</div>
        ${
          analysis.summary.walkthrough.length > 0
            ? `<ol class="ov-steps">
                ${analysis.summary.walkthrough
                  .map(
                    (s, i) => `
                  <li class="ov-step">
                    <span class="ov-step-num">${i + 1}</span>
                    <div class="ov-step-body md-prose">${renderRichAiProseHtml(s)}</div>
                  </li>
                `
                  )
                  .join('')}
              </ol>`
            : ''
        }
        ${
          analysis.summary.intentAndBackground
            ? `
              <button type="button" class="ov-inline-toggle" data-action="toggle-ov-expand" data-ov-key="intent-bg">
                <span>${isBgOpen ? '▾ 背景・設計意図を閉じる' : '▸ 背景・設計意図を表示'}</span>
              </button>
              ${
                isBgOpen
                  ? `<div class="ov-inline-drawer"><div class="md-prose muted">${renderRichAiProseHtml(analysis.summary.intentAndBackground)}</div></div>`
                  : ''
              }
            `
            : ''
        }
      </div>
    </section>
  `

  const notionSectionHtml =
    analysis.notionTickets.length > 0
      ? `
        <section class="ov-section">
          <div class="ov-section-head">
            <h3 class="ov-section-title">
              <span>関連 Notion チケット</span>
              <span class="pill accent">${analysis.notionTickets.length}件</span>
            </h3>
          </div>
          ${
            analysis.overallVerdict.ticketAlignment
              ? `<div class="ov-inline-drawer"><div class="md-prose">${renderRichAiProseHtml(analysis.overallVerdict.ticketAlignment)}</div></div>`
              : ''
          }
          ${analysis.notionTickets
            .map((t) => {
              const criteriaHtml =
                t.acceptanceCriteria.length > 0
                  ? `<ul class="md-list">${t.acceptanceCriteria.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>`
                  : ''
              return `
                <div class="ov-ticket-item">
                  <div class="pr-card-top">
                    <div class="badges-row">
                      <span class="pill ${t.status === 'fetched' ? 'success' : 'warning'}">${t.status === 'fetched' ? 'Notion取得済' : '未取得'}</span>
                      <strong>${esc(t.title)}</strong>
                    </div>
                    <a href="#" role="link" tabindex="0" class="ext-link" data-external-url="${esc(t.url)}">Notion で開く ↗</a>
                  </div>
                  ${t.summary ? `<div class="md-prose muted">${renderSafeMarkdownHtml(t.summary)}</div>` : ''}
                  ${criteriaHtml ? `<div class="md-prose muted">${criteriaHtml}</div>` : ''}
                </div>
              `
            })
            .join('')}
        </section>
      `
      : ''

  const isLowFilesOpen = state.expandedOverviewKeys.has('low-risk-files')
  const filesSectionHtml =
    allExplains.length > 0
      ? `
        <section class="ov-section">
          <div class="ov-section-head">
            <h3 class="ov-section-title">
              <span>ファイルの変更要点</span>
              <span class="pill neutral">${allExplains.length} files</span>
            </h3>
          </div>
          <div class="ov-files-table">
            ${primaryTableFiles
              .map((fe) => renderFileTableRowHtml(fe, detail.files, state.loadingPatchFile))
              .join('')}
            ${
              collapsedLowFiles.length > 0
                ? `
                  <div class="ov-file-row-wrap">
                    <div class="ov-file-row" data-action="toggle-ov-expand" data-ov-key="low-risk-files">
                      <span class="ft-chevron">${isLowFilesOpen ? '▾' : '▸'}</span>
                      <span class="pr-repo-num" style="font-weight:600">
                        ${isLowFilesOpen ? '低リスク・定型変更のファイルを隠す' : `低リスク・定型変更のファイルを表示 (${collapsedLowFiles.length} files)`}
                      </span>
                    </div>
                  </div>
                  ${
                    isLowFilesOpen
                      ? collapsedLowFiles
                          .map((fe) =>
                            renderFileTableRowHtml(fe, detail.files, state.loadingPatchFile)
                          )
                          .join('')
                      : ''
                  }
                `
                : ''
            }
          </div>
        </section>
      `
      : ''

  const isInfoOpen = state.expandedOverviewKeys.has('info-findings')
  const isPrBodyOpen = state.expandedOverviewKeys.has('pr-body')

  return `
    <div class="ov-container">
      <section class="ov-cockpit ${vb.tone}">
        <div class="ov-cockpit-top">
          <span class="ov-verdict-badge ${vb.tone}">${esc(vb.label)}</span>
          <div class="badges-row">
            <button type="button" class="btn xs primary" data-action="jump-write-review">レビューを書く →</button>
            <button type="button" class="btn xs" data-action="switch-detail-tab" data-dtab="diff">全差分を見る</button>
          </div>
        </div>

        <h3 class="ov-verdict-headline">${esc(analysis.overallVerdict.headline)}</h3>

        <div class="ov-kpi-bar">
          <div class="ov-kpi-chips">
            ${
              mustLookFindings.length > 0
                ? `<span class="ov-kpi-chip ${hasCritical ? 'danger' : 'warning'}">▲ 見るべき指摘 ${mustLookFindings.length}件</span>`
                : `<span class="ov-kpi-chip success">✓ 要修正の指摘なし</span>`
            }
            ${
              infoFindings.length > 0
                ? `<span class="ov-kpi-chip">参考メモ ${infoFindings.length}件</span>`
                : ''
            }
            ${
              highMedFiles.length > 0
                ? `<span class="ov-kpi-chip">注目ファイル ${highMedFiles.length}件</span>`
                : ''
            }
          </div>
          <span class="ov-verdict-meta">
            <span>Gemini × ${esc(analystName)}</span>
            ${shortSha ? `<span>· ${esc(shortSha)}</span>` : ''}
            ${analyzedAgo ? `<span>· ${esc(analyzedAgo)}</span>` : ''}
          </span>
        </div>

        ${keyPointsHtml}
        ${mustLookIndexHtml}
        ${rationaleToggleHtml}
      </section>

      ${mustLookSectionHtml}
      ${summarySectionHtml}
      ${notionSectionHtml}
      ${filesSectionHtml}

      <section class="ov-tier3-stack">
        ${
          infoFindings.length > 0
            ? `
              <div>
                <button type="button" class="ov-disclosure-bar" data-action="toggle-ov-expand" data-ov-key="info-findings">
                  <span>${isInfoOpen ? '▾' : '▸'} 参考メモ・軽微な確認事項 (${infoFindings.length}件)</span>
                  <span class="ov-disclosure-preview">${esc(infoFindings.map((f) => f.title).join(' / '))}</span>
                </button>
                ${
                  isInfoOpen
                    ? `<div class="ov-disclosure-body">
                        ${infoFindings
                          .map((f, idx) =>
                            renderFindingCardHtml({
                              finding: f,
                              indexKey: `info-${idx}`,
                              files: detail.files,
                              loadingPatchFile: state.loadingPatchFile
                            })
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
          <button type="button" class="ov-disclosure-bar" data-action="toggle-ov-expand" data-ov-key="pr-body">
            <span>${isPrBodyOpen ? '▾' : '▸'} PR 本文 (Description)</span>
            <span class="ov-disclosure-preview">${esc(buildPlainTextPreview(detail.body))}</span>
          </button>
          ${
            isPrBodyOpen
              ? `<div class="ov-disclosure-body">
                  ${renderedBody ? `<div class="md-prose">${renderedBody}</div>` : '<div class="pr-repo-num">(本文なし)</div>'}
                </div>`
              : ''
          }
        </div>
      </section>
    </div>
  `
}

function renderUnifiedDiffLinesHtml(patch: string): string {
  const lines = patch.split('\n')
  return lines
    .map((line, idx) => {
      let cls = ''
      if (line.startsWith('@@')) cls = 'hunk'
      else if (line.startsWith('+') && !line.startsWith('+++')) cls = 'add'
      else if (line.startsWith('-') && !line.startsWith('---')) cls = 'del'
      return `<div class="diff-line ${cls}"><span class="diff-lineno">${idx + 1}</span><span>${esc(line)}</span></div>`
    })
    .join('')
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
        const padLeft = 6 + depth * 12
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
      const padLeft = 16 + depth * 12
      return `
        <button
          type="button"
          class="ft-file-btn ${isActive ? 'active' : ''}"
          style="padding-left: ${padLeft}px"
          data-action="select-diff-file"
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

function renderDetailDiffHtml(
  detail: PrDetailData,
  analysis: AiPrAnalysisResult | null
): string {
  if (detail.files.length === 0) {
    return `<div class="empty-box"><div>変更ファイルがありません</div></div>`
  }

  const activeFile =
    detail.files.find((f) => f.filename === state.selectedDiffFile) ?? detail.files[0]
  const safeChunk = Math.min(
    Math.max(0, state.selectedDiffChunk),
    Math.max(0, activeFile.patchChunks.length - 1)
  )
  const fileExplain = analysis?.summary.fileExplanations.find(
    (e) => e.path === activeFile.filename
  )

  const treeNodes = buildCompactedFileTree(detail.files)
  const allDirs = collectAllDirPaths(treeNodes)
  const allCollapsed =
    allDirs.length > 0 && allDirs.every((d) => state.collapsedDiffDirs.has(d))

  const treeHtml = `
    <div class="ft-header">
      <span>ファイル (${detail.files.length})</span>
      ${
        allDirs.length > 0
          ? `<button type="button" class="btn xs ghost" data-action="toggle-all-diff-dirs">${allCollapsed ? '展開' : '折りたたむ'}</button>`
          : ''
      }
    </div>
    ${renderDiffTreeNodesHtml(treeNodes, activeFile.filename)}
  `

  let patchBody = ''
  if (activeFile.patchDeferred) {
    patchBody = `<div class="section-card"><div>${state.loadingPatchFile === activeFile.filename ? '差分を読み込んでいます...' : `<button type="button" class="btn xs" data-action="load-deferred-patch" data-file="${esc(activeFile.filename)}">差分を読み込む</button>`}</div></div>`
  } else if (activeFile.patchChunks.length > 0) {
    const pager =
      activeFile.patchChunks.length > 1
        ? `<div class="pr-card-top">
            <span class="pr-repo-num">パート ${safeChunk + 1} / ${activeFile.patchChunks.length}</span>
            <div class="badges-row">
              <button type="button" class="btn xs" data-action="diff-chunk-prev" ${safeChunk <= 0 ? 'disabled' : ''}>← 前パート</button>
              <button type="button" class="btn xs" data-action="diff-chunk-next" ${safeChunk >= activeFile.patchChunks.length - 1 ? 'disabled' : ''}>次パート →</button>
            </div>
          </div>`
        : ''
    patchBody = `
      ${pager}
      <div class="diff-code-box">${renderUnifiedDiffLinesHtml(activeFile.patchChunks[safeChunk])}</div>
    `
  } else {
    patchBody = `<div class="section-card"><div class="pr-repo-num">バイナリファイルまたは差分なしのファイルです。</div></div>`
  }

  const activeDir = dirNameOf(activeFile.filename)
  const activeBase = baseNameOf(activeFile.filename)

  return `
    <div class="diff-layout">
      <div class="diff-file-list" id="diff-file-list">${treeHtml}</div>
      <div class="diff-viewer">
        <div class="pr-card-top">
          <div class="badges-row">
            ${renderFileTypeIconSvg(activeFile.filename)}
            <span class="ov-file-path-wrap">
              ${activeDir ? `<span class="ov-file-dir">${esc(activeDir)}/</span>` : ''}
              <span class="ov-file-base">${esc(activeBase)}</span>
            </span>
            <span class="pill neutral">${esc(activeFile.status)}</span>
            <span class="ft-file-stat">
              <span class="ft-add">+${activeFile.additions}</span>
              <span class="ft-del">-${activeFile.deletions}</span>
            </span>
          </div>
        </div>
        ${
          fileExplain
            ? `<div class="callout-box accent">
                <strong>AI コード解説: ${esc(fileExplain.changeSummary)}</strong>
                <div class="md-prose">${renderSafeMarkdownHtml(fileExplain.technicalDetail)}</div>
              </div>`
            : ''
        }
        ${patchBody}
      </div>
    </div>
  `
}

function renderAiCommentEvalHtml(ev: AiCommentEvaluation, targetAttr: string): string {
  const badge = commentValidityBadgeInfo(ev.validity)
  return `
    <div class="callout-box ${badge.tone}">
      <div class="pr-card-top">
        <span class="pill ${badge.tone}">AI妥当性: ${esc(badge.label)}</span>
        ${
          ev.draftReply
            ? `<button type="button" class="btn xs" data-action="insert-comment-reply" ${targetAttr} data-comment-id="${esc(ev.commentId)}">AI 返信案をセット</button>`
            : ''
        }
      </div>
      <div class="md-prose">${renderSafeMarkdownHtml(ev.rationale)}</div>
      ${ev.suggestedAction ? `<div class="pr-repo-num">推奨対応: ${esc(ev.suggestedAction)}</div>` : ''}
    </div>
  `
}

function renderDetailCommentsHtml(
  detail: PrDetailData,
  analysis: AiPrAnalysisResult | null
): string {
  const evalMap = new Map<string, AiCommentEvaluation>(
    (analysis?.commentEvaluations ?? []).map((e) => [e.commentId, e])
  )

  const threads = state.unresolvedOnly
    ? detail.reviewThreads.filter((t) => !t.isResolved)
    : detail.reviewThreads

  const threadsHtml =
    threads.length === 0
      ? `<div class="pr-repo-num">該当するインラインスレッドはありません。</div>`
      : threads
          .map((thread: PrReviewThread) => {
            const draft = state.threadReplyDrafts[thread.id] ?? ''
            const resolveChecked = Boolean(state.threadResolveFlags[thread.id])
            const lineNo = thread.line ?? thread.originalLine
            const hunk = thread.comments[0]?.diffHunk || ''

            const commentsHtml = thread.comments
              .map((c) => {
                const ev = evalMap.get(c.id)
                return `
                  <div class="pr-card">
                    <div class="pr-card-top">
                      <span class="author-inline">${renderAvatarImg(c.authorLogin)}<span>${esc(c.authorLogin)}</span></span>
                      <span class="pr-repo-num">${esc(formatRelativeTime(c.createdAt))}</span>
                    </div>
                    <div class="md-prose">${renderSafeMarkdownHtml(c.body)}</div>
                    ${ev ? renderAiCommentEvalHtml(ev, `data-thread="${esc(thread.id)}"`) : ''}
                  </div>
                `
              })
              .join('')

            return `
              <section class="section-card">
                <div class="pr-card-top">
                  <span class="ov-file-path-wrap">
                    ${renderFileTypeIconSvg(thread.path)}
                    <strong>${esc(thread.path)}${lineNo ? ` : L${lineNo}` : ''}</strong>
                  </span>
                  <span class="pill ${thread.isResolved ? 'success' : 'warning'}">${thread.isResolved ? 'Resolved' : '未解決'}</span>
                </div>
                ${hunk ? `<div class="diff-code-box">${renderUnifiedDiffLinesHtml(hunk)}</div>` : ''}
                ${commentsHtml}
                <textarea class="textarea-input" rows="3" data-thread-input="${esc(thread.id)}" placeholder="スレッドへの返信を入力...">${esc(draft)}</textarea>
                <div class="pr-card-top">
                  <label class="author-inline">
                    <input type="checkbox" data-thread-resolve="${esc(thread.id)}" ${resolveChecked ? 'checked' : ''} />
                    <span class="pr-repo-num">返信と同時に Resolve する</span>
                  </label>
                  <div class="badges-row">
                    <button type="button" class="btn xs ghost" data-action="format-thread-draft" data-thread="${esc(thread.id)}">句点ごとに空行整形</button>
                    <button type="button" class="btn xs primary" data-action="send-thread-reply" data-thread="${esc(thread.id)}" ${state.busy ? 'disabled' : ''}>返信を送信</button>
                  </div>
                </div>
              </section>
            `
          })
          .join('')

  const generalHtml = detail.issueComments
    .map((c) => {
      const ev = evalMap.get(c.id)
      return `
        <div class="section-card">
          <div class="pr-card-top">
            <span class="author-inline">${renderAvatarImg(c.authorLogin)}<span>${esc(c.authorLogin)}</span></span>
            <span class="pr-repo-num">${esc(formatRelativeTime(c.createdAt))}</span>
          </div>
          <div class="md-prose">${renderSafeMarkdownHtml(c.body)}</div>
          ${ev ? renderAiCommentEvalHtml(ev, `data-general="1"`) : ''}
        </div>
      `
    })
    .join('')

  return `
    <div class="pr-card-top">
      <button type="button" class="filter-toggle ${state.unresolvedOnly ? 'active' : ''}" data-action="toggle-unresolved">
        ${state.unresolvedOnly ? '✓ 未解決スレッドのみ表示中' : '未解決スレッドのみに絞る'} (${detail.summary.unresolvedThreadCount}/${detail.reviewThreads.length})
      </button>
    </div>
    ${threadsHtml}
    <section class="section-card">
      <h3 class="section-card-title">全体コメント (${detail.issueComments.length})</h3>
      ${generalHtml || `<div class="pr-repo-num">全体コメントはありません。</div>`}
      <textarea id="general-comment-input" class="textarea-input" rows="4" placeholder="PR 全体へのコメントを入力...">${esc(state.generalCommentDraft)}</textarea>
      <div class="pr-card-top">
        <button type="button" class="btn xs ghost" data-action="format-general-draft">句点ごとに空行整形</button>
        <button type="button" class="btn primary" data-action="send-general-comment" ${state.busy ? 'disabled' : ''}>コメントを投稿</button>
      </div>
    </section>
  `
}

function renderDetailReviewHtml(
  detail: PrDetailData,
  analysis: AiPrAnalysisResult | null
): string {
  const isAuthor = detail.summary.roles.isAuthor
  const ev = isAuthor ? 'COMMENT' : state.reviewEvent

  return `
    ${
      isAuthor
        ? `<div class="callout-box warning"><div>自分が作成した PR のため、送信可能な種別は Comment のみです。</div></div>`
        : ''
    }
    ${
      analysis?.overallVerdict.suggestedReviewBody
        ? `<div class="callout-box ${verdictBadgeInfo(analysis.overallVerdict.verdict).tone}">
            <div class="pr-card-top">
              <strong>AI 推奨: ${esc(verdictBadgeInfo(analysis.overallVerdict.verdict).label)}</strong>
              <button type="button" class="btn xs" data-action="insert-ai-review">AI 下書きを挿入</button>
            </div>
            <div>${esc(analysis.overallVerdict.headline)}</div>
          </div>`
        : ''
    }
    <section class="section-card">
      <h3 class="section-card-title">GitHub レビューを送信</h3>
      <div class="badges-row">
        <button type="button" class="filter-toggle ${ev === 'APPROVE' ? 'active' : ''}" data-action="pick-review-event" data-event="APPROVE" ${isAuthor ? 'disabled' : ''}>Approve (承認)</button>
        <button type="button" class="filter-toggle ${ev === 'REQUEST_CHANGES' ? 'active' : ''}" data-action="pick-review-event" data-event="REQUEST_CHANGES" ${isAuthor ? 'disabled' : ''}>Request Changes (修正依頼)</button>
        <button type="button" class="filter-toggle ${ev === 'COMMENT' ? 'active' : ''}" data-action="pick-review-event" data-event="COMMENT">Comment (コメント)</button>
      </div>
      <textarea id="review-body-input" class="textarea-input" rows="6" placeholder="レビューコメントを入力（送信時に日本語複数文は句点ごとに空行が入ります）...">${esc(state.reviewDraft)}</textarea>
      <div class="pr-card-top">
        <button type="button" class="btn xs ghost" data-action="format-review-draft">整形プレビュー</button>
        <button type="button" class="btn ${ev === 'APPROVE' ? 'success' : ev === 'REQUEST_CHANGES' ? 'danger' : 'primary'}" data-action="submit-review" ${state.busy ? 'disabled' : ''}>レビューを送信 (${ev})</button>
      </div>
    </section>
  `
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
    root.innerHTML = `<div class="detail-empty"><div>PR 監視データを読み込んでいます...</div></div>`
    return
  }
  if (!snap) return

  // 再描画前後でスクロール位置を退避・復元する
  const prevLeftScroll = document.getElementById('left-scroll')?.scrollTop ?? 0
  const prevDetailScroll = document.getElementById('detail-body')?.scrollTop ?? 0
  const prevDiffFileScroll = document.getElementById('diff-file-list')?.scrollTop ?? 0

  const compactClass = state.compact
    ? `compact ${state.selectedPrKey ? 'showing-detail' : 'showing-list'}`
    : ''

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

    <div class="workspace-split ${compactClass}">
      ${renderLeftPaneHtml(snap)}
      <div class="splitter-v" id="splitter-v" title="ドラッグして幅を調整"></div>
      ${renderDetailPaneHtml(snap)}
    </div>
  `

  const nextLeftScroll = document.getElementById('left-scroll')
  if (nextLeftScroll) nextLeftScroll.scrollTop = prevLeftScroll
  const nextDetailScroll = document.getElementById('detail-body')
  if (nextDetailScroll) nextDetailScroll.scrollTop = prevDetailScroll
  const nextDiffFileScroll = document.getElementById('diff-file-list')
  if (nextDiffFileScroll) nextDiffFileScroll.scrollTop = prevDiffFileScroll

  fitReviewerRowsInDom()
  hydrateMissingAvatarsInDom()
}

// --------------------------------------------------------------------------- Event Delegation

function wireDomEvents(): void {
  const root = document.getElementById('app')
  if (!root) return

  root.addEventListener('compositionstart', () => {
    isImeComposing = true
  })

  root.addEventListener('compositionend', (ev) => {
    isImeComposing = false
    const el = ev.target as HTMLInputElement | null
    if (el && el.id === 'search-input') {
      state.searchQuery = el.value
      renderListSlotOnly()
    }
    if (pendingBackgroundRender && !isUserTypingInField()) {
      render()
    }
  })

  root.addEventListener('focusout', () => {
    setTimeout(() => {
      if (pendingBackgroundRender && !isUserTypingInField()) {
        render()
      }
    }, 0)
  })

  root.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      const target = ev.target as HTMLElement | null
      const extLink = target?.closest<HTMLElement>('[data-external-url]')
      if (extLink) {
        ev.preventDefault()
        const url = extLink.dataset.externalUrl
        if (url && orca.shell) {
          void orca.shell.openExternal(url)
        }
      }
    }
  })

  root.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement | null
    if (!target) return

    const extLink = target.closest<HTMLElement>('[data-external-url]')
    if (extLink) {
      ev.preventDefault()
      const url = extLink.dataset.externalUrl
      if (url && orca.shell) {
        void orca.shell.openExternal(url)
      }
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
      case 'toggle-ov-expand': {
        const ovKey = btn.dataset.ovKey
        if (ovKey) {
          if (state.expandedOverviewKeys.has(ovKey)) {
            state.expandedOverviewKeys.delete(ovKey)
          } else {
            state.expandedOverviewKeys.add(ovKey)
          }
          render()
        }
        break
      }
      case 'scroll-to-finding': {
        const targetId = btn.dataset.targetId
        if (targetId) {
          const el = document.getElementById(targetId)
          el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        }
        break
      }
      case 'jump-write-review': {
        state.detailTab = 'review'
        if (state.analysis && !state.reviewDraft.trim()) {
          if (!state.detail?.summary.roles.isAuthor) {
            state.reviewEvent = state.analysis.overallVerdict.suggestedReviewEvent
          }
          state.reviewDraft = state.analysis.overallVerdict.suggestedReviewBody
        }
        render()
        break
      }
      case 'switch-tab': {
        const tab = btn.dataset.tab as LeftTab
        if (tab) {
          state.prefs.activeTab = tab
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
      case 'open-pr-comments': {
        const prKey = btn.dataset.pr
        if (prKey) void openPrDetail(prKey, { tab: 'comments' })
        break
      }
      case 'back-to-list':
        state.selectedPrKey = null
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
      case 'jump-preset-setup': {
        state.presetRepo = btn.dataset.repo || ''
        state.prefs.activeTab = 'presets'
        if (state.compact) state.selectedPrKey = null
        render()
        break
      }
      case 'switch-detail-tab': {
        const dtab = btn.dataset.dtab as DetailTab
        if (dtab) {
          state.detailTab = dtab
          render()
        }
        break
      }
      case 'jump-diff-file':
      case 'select-diff-file': {
        const filename = btn.dataset.file
        if (filename && state.detail) {
          const fileObj = resolveChangedFileByAiPath(state.detail.files, filename)
          if (!fileObj) break
          // 対象ファイルの親フォルダが折りたたまれていれば展開する
          for (const dir of Array.from(state.collapsedDiffDirs)) {
            if (fileObj.filename.startsWith(`${dir}/`)) {
              state.collapsedDiffDirs.delete(dir)
            }
          }
          state.selectedDiffFile = fileObj.filename
          state.selectedDiffChunk = 0
          state.detailTab = 'diff'
          if (fileObj.patchDeferred) {
            void loadDeferredFilePatch(state.detail.summary.key, fileObj)
          } else {
            render()
          }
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
          if (state.collapsedDiffDirs.has(dirPath)) {
            state.collapsedDiffDirs.delete(dirPath)
          } else {
            state.collapsedDiffDirs.add(dirPath)
          }
          render()
        }
        break
      }
      case 'toggle-all-diff-dirs': {
        if (state.detail) {
          const allDirs = collectAllDirPaths(buildCompactedFileTree(state.detail.files))
          const allCollapsed =
            allDirs.length > 0 && allDirs.every((d) => state.collapsedDiffDirs.has(d))
          if (allCollapsed) {
            state.collapsedDiffDirs.clear()
          } else {
            for (const d of allDirs) state.collapsedDiffDirs.add(d)
          }
          render()
        }
        break
      }
      case 'diff-chunk-prev':
        state.selectedDiffChunk = Math.max(0, state.selectedDiffChunk - 1)
        render()
        break
      case 'diff-chunk-next':
        state.selectedDiffChunk += 1
        render()
        break
      case 'toggle-unresolved':
        state.unresolvedOnly = !state.unresolvedOnly
        render()
        break
      case 'insert-comment-reply': {
        const commentId = btn.dataset.commentId
        const evObj = state.analysis?.commentEvaluations.find((c) => c.commentId === commentId)
        if (evObj?.draftReply) {
          const threadId = btn.dataset.thread
          if (threadId) {
            state.threadReplyDrafts[threadId] = evObj.draftReply
          } else if (btn.dataset.general === '1') {
            state.generalCommentDraft = evObj.draftReply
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
      case 'format-general-draft':
        state.generalCommentDraft = formatJapanesePrComment(state.generalCommentDraft)
        render()
        break
      case 'send-general-comment':
        void handlePostGeneralComment()
        break
      case 'pick-review-event': {
        const evName = btn.dataset.event as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'
        if (evName && !state.detail?.summary.roles.isAuthor) {
          state.reviewEvent = evName
          render()
        }
        break
      }
      case 'insert-ai-review':
        if (state.analysis) {
          if (!state.detail?.summary.roles.isAuthor) {
            state.reviewEvent = state.analysis.overallVerdict.suggestedReviewEvent
          }
          state.reviewDraft = state.analysis.overallVerdict.suggestedReviewBody
          render()
        }
        break
      case 'format-review-draft':
        state.reviewDraft = formatJapanesePrComment(state.reviewDraft)
        render()
        break
      case 'submit-review':
        void handleSubmitReview()
        break
      case 'pick-preset-repo':
        state.presetRepo = btn.dataset.repo || ''
        render()
        break
      case 'save-preset':
        void handleSavePreset()
        break
      case 'cancel-preset-edit':
        state.presetEditId = ''
        state.presetReviewers = ''
        render()
        break
      case 'edit-preset': {
        const preset = state.snapshot?.presets.find((p) => p.id === btn.dataset.preset)
        if (preset) {
          state.presetEditId = preset.id
          state.presetRepo = preset.repo
          state.presetLabel = preset.label
          state.presetReviewers = preset.reviewers.join(', ')
          render()
        }
        break
      }
      case 'delete-preset': {
        const id = btn.dataset.preset
        if (id) void handleDeletePreset(id)
        break
      }
    }
  })

  root.addEventListener('input', (ev) => {
    const el = ev.target as HTMLInputElement | HTMLTextAreaElement | null
    if (!el) return

    // 検索欄は IME 変換を壊さないよう input 自身は再生成せずリスト部分のみ差し替える
    if (el.id === 'search-input') {
      state.searchQuery = el.value
      if (!isImeComposing) {
        renderListSlotOnly()
      }
      return
    }
    if (el.id === 'preset-repo-input') state.presetRepo = el.value
    else if (el.id === 'preset-label-input') state.presetLabel = el.value
    else if (el.id === 'preset-reviewers-input') state.presetReviewers = el.value
    else if (el.id === 'general-comment-input') state.generalCommentDraft = el.value
    else if (el.id === 'review-body-input') state.reviewDraft = el.value
    else if (el.dataset.threadInput) {
      state.threadReplyDrafts[el.dataset.threadInput] = el.value
    }
  })

  root.addEventListener('change', (ev) => {
    const el = ev.target as HTMLInputElement | null
    if (!el) return
    if (el.dataset.threadResolve) {
      state.threadResolveFlags[el.dataset.threadResolve] = el.checked
    }
  })

  let fitRafId = 0
  const scheduleFitReviewerRows = () => {
    if (fitRafId) return
    fitRafId = window.requestAnimationFrame(() => {
      fitRafId = 0
      fitReviewerRowsInDom()
    })
  }

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      scheduleFitReviewerRows()
    })
    ro.observe(root)
  }

  root.addEventListener('mousedown', (ev) => {
    const target = ev.target as HTMLElement | null
    if (!target || target.id !== 'splitter-v') return
    ev.preventDefault()
    target.classList.add('dragging')

    const onMove = (moveEv: MouseEvent) => {
      const nextW = Math.min(680, Math.max(270, moveEv.clientX))
      state.prefs.leftWidth = nextW
      const leftEl = document.getElementById('left-pane')
      if (leftEl) leftEl.style.width = `${nextW}px`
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

  window.addEventListener('resize', () => {
    const nextCompact = window.innerWidth < COMPACT_BREAKPOINT
    if (nextCompact !== state.compact) {
      state.compact = nextCompact
      render()
    } else {
      fitReviewerRowsInDom()
    }
  })
}

function parseInitialPrKeyFromDocumentText(rawText: string): {
  prKey: string | null
  tab?: DetailTab
} {
  const trimmed = rawText.trim()
  if (!trimmed) return { prKey: null }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      const prKey = typeof parsed?.prKey === 'string' ? parsed.prKey.trim() : null
      const tab =
        parsed?.tab === 'overview' ||
        parsed?.tab === 'diff' ||
        parsed?.tab === 'comments' ||
        parsed?.tab === 'review'
          ? (parsed.tab as DetailTab)
          : undefined
      return { prKey, ...(tab ? { tab } : {}) }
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
  // パネル表示時は orca.document.get() が解決しないため絶対に await せず非同期で受け取る
  let pendingDocInitial: { prKey: string | null; tab?: DetailTab } | null = null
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
            ...(parsed.tab ? { tab: parsed.tab } : {}),
            broadcast: false
          })
        } else {
          pendingDocInitial = parsed
        }
      })
      .catch(() => undefined)
  }

  await loadPrefs()
  applyFontScaleToDocument()
  wireDomEvents()

  orca.on('theme', () => {
    requestRenderFromBackground()
  })

  orca.plugin.on('dashboard.updated', ({ snapshot }) => {
    applySnapshot(snapshot)
    requestRenderFromBackground()
  })

  orca.plugin.on('ui.prSelected', ({ prKey }) => {
    if (!state.compact && prKey && state.selectedPrKey !== prKey) {
      void openPrDetail(prKey, { broadcast: false })
    }
  })

  orca.plugin.on('ai.jobUpdated', ({ job, analysis, snapshot }) => {
    applySnapshot(snapshot)
    if (state.selectedPrKey === job.prKey) {
      state.job = job.stage === 'completed' ? null : job
      if (analysis) {
        state.analysis = analysis
        if (!state.detail?.summary.roles.isAuthor) {
          state.reviewEvent = analysis.overallVerdict.suggestedReviewEvent
        }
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
        ...(pendingDocInitial.tab ? { tab: pendingDocInitial.tab } : {}),
        broadcast: false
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
