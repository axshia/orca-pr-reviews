import type { OrcaFrameApi } from 'orca/frame'
import { formatJapanesePrComment } from './japanese-format'
import {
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
import './protocol'
import type {
  AiCommentEvaluation,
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

type UiPrefs = {
  leftWidth: number
  activeTab: LeftTab
  includeApprovedByMe: boolean
  includeDrafts: boolean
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
    }
  } catch {
    // デフォルト設定を使用する
  }
}

function applySnapshot(snap: DashboardSnapshot): void {
  state.snapshot = snap
  state.loading = false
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
    state.banner = {
      tone: 'accent',
      message: `バックグラウンド AI チェックを開始しました (${prKey})`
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

function renderPrCardHtml(pr: PrSummaryCard, presets: RepoReviewerPreset[]): string {
  const isSelected = state.selectedPrKey === pr.key
  const verdictBadge = pr.aiVerdict ? verdictBadgeInfo(pr.aiVerdict) : null
  const decisionBadge = reviewDecisionBadgeInfo(pr.reviewDecision)
  const ciBadge = ciBadgeInfo(pr.ciState)
  const viewer = state.snapshot?.viewerLogin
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

  const reviewerChips = pr.reviewerStatuses
    .map((rs) => {
      const pres = reviewerStatusPresentation(rs)
      return `<span class="reviewer-chip ${pres.tone}" title="${esc(rs.login)}: ${esc(pres.statusText)}">${renderAvatarImg(rs.login)}<span>${esc(pres.symbol)} ${esc(rs.login)}</span></span>`
    })
    .join('')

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

      ${reviewerChips ? `<div class="badges-row">${reviewerChips}</div>` : ''}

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
    .map((rs) => {
      const pres = reviewerStatusPresentation(rs)
      return `<span class="reviewer-chip ${pres.tone}">${renderAvatarImg(rs.login)}<span>${esc(pres.symbol)} ${esc(rs.login)} (${esc(pres.statusText)})</span></span>`
    })
    .join('')

  const detail = state.detail
  const commentTotal = detail ? detail.reviewThreads.length + detail.issueComments.length : 0

  let bodyHtml = ''
  if (state.detailLoading && !detail) {
    bodyHtml = `<div class="empty-box"><div>詳細・ファイル差分・スレッドを取得しています...</div></div>`
  } else if (detail) {
    if (state.detailTab === 'overview') bodyHtml = renderDetailOverviewHtml(detail, state.analysis)
    else if (state.detailTab === 'diff') bodyHtml = renderDetailDiffHtml(detail, state.analysis)
    else if (state.detailTab === 'comments')
      bodyHtml = renderDetailCommentsHtml(detail, state.analysis)
    else bodyHtml = renderDetailReviewHtml(detail, state.analysis)
  }

  const jobBanner =
    state.job && state.job.stage !== 'completed'
      ? `<div class="callout-box ${state.job.stage === 'failed' ? 'danger' : 'accent'}">
          <strong>${state.job.stage === 'failed' ? 'AI チェックエラー' : 'Gemini ドライバー × Claude 分析 実行中'}</strong>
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
            <button type="button" class="btn xs" data-action="run-ai" data-pr="${esc(summary.key)}" data-refresh-notion="1">
              ${state.analysis ? 'AI 再チェック' : 'AI チェック実行'}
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

        <div class="badges-row">
          ${reviewerChips || `<span class="pr-repo-num">レビュアー未設定</span>`}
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
        ${jobBanner}
        ${bodyHtml}
      </div>
    </main>
  `
}

function renderDetailOverviewHtml(
  detail: PrDetailData,
  analysis: AiPrAnalysisResult | null
): string {
  const aiBlock = analysis
    ? (() => {
        const vb = verdictBadgeInfo(analysis.overallVerdict.verdict)
        const ticketsHtml = analysis.notionTickets
          .map(
            (t) => `
            <div class="pr-card">
              <div class="pr-card-top">
                <strong>${esc(t.title)}</strong>
                <span class="pill ${t.status === 'fetched' ? 'success' : 'warning'}">${t.status === 'fetched' ? 'Notion取得済' : '未取得'}</span>
              </div>
              <a href="#" role="link" tabindex="0" class="ext-link" data-external-url="${esc(t.url)}">${esc(t.url)}</a>
              ${t.summary ? `<div class="prose-text">${esc(t.summary)}</div>` : ''}
            </div>
          `
          )
          .join('')

        const findingsHtml = analysis.overallVerdict.findings
          .map(
            (f) => `
            <div class="callout-box ${f.severity === 'critical' ? 'danger' : f.severity === 'warning' ? 'warning' : 'neutral'}">
              <strong>[${esc(f.severity.toUpperCase())}] ${esc(f.title)}${f.file ? ` (${esc(f.file)})` : ''}</strong>
              <div class="prose-text">${esc(f.detail)}</div>
            </div>
          `
          )
          .join('')

        const filesExplainHtml = analysis.summary.fileExplanations
          .map(
            (fe) => `
            <div class="pr-card">
              <div class="pr-card-top">
                <strong>${esc(fe.path)}</strong>
                <div class="badges-row">
                  <span class="pill ${fe.riskLevel === 'high' ? 'danger' : fe.riskLevel === 'medium' ? 'warning' : 'neutral'}">リスク: ${esc(fe.riskLevel)}</span>
                  <button type="button" class="btn xs" data-action="jump-diff-file" data-file="${esc(fe.path)}">差分を見る →</button>
                </div>
              </div>
              <div><strong>${esc(fe.changeSummary)}</strong></div>
              <div class="prose-text pr-repo-num">${esc(fe.technicalDetail)}</div>
            </div>
          `
          )
          .join('')

        return `
          <div class="callout-box ${vb.tone}">
            <strong>[${esc(vb.label)}] ${esc(analysis.overallVerdict.headline)}</strong>
            <div class="prose-text">${esc(analysis.overallVerdict.rationale)}</div>
            <div class="pr-repo-num">ドライバー: Gemini (agy) / 調査・分析委任: ${analysis.analystEngine === 'codex' ? 'Codex' : 'Claude Code'}</div>
          </div>

          <section class="section-card">
            <h3 class="section-card-title">何をやっている PR か（要約・ウォークスルー）</h3>
            <div class="prose-text"><strong>${esc(analysis.summary.overview)}</strong></div>
            ${analysis.summary.intentAndBackground ? `<div class="prose-text pr-repo-num">背景・意図: ${esc(analysis.summary.intentAndBackground)}</div>` : ''}
            ${
              analysis.summary.walkthrough.length > 0
                ? `<div>${analysis.summary.walkthrough.map((s, i) => `<div>${i + 1}. ${esc(s)}</div>`).join('')}</div>`
                : ''
            }
          </section>

          ${
            ticketsHtml || analysis.overallVerdict.ticketAlignment
              ? `<section class="section-card">
                  <h3 class="section-card-title">Notion チケット整合性チェック</h3>
                  ${ticketsHtml}
                  ${analysis.overallVerdict.ticketAlignment ? `<div class="prose-text">${esc(analysis.overallVerdict.ticketAlignment)}</div>` : ''}
                </section>`
              : ''
          }

          ${findingsHtml ? `<section class="section-card"><h3 class="section-card-title">AI 検出指摘事項</h3>${findingsHtml}</section>` : ''}

          ${filesExplainHtml ? `<section class="section-card"><h3 class="section-card-title">ファイル別のコード変更解説</h3>${filesExplainHtml}</section>` : ''}
        `
      })()
    : `<div class="callout-box accent">
        <strong>AI 自動チェック未実行</strong>
        <div>右上の「AI チェック実行」を押すと、Gemini ドライバーと Claude（Notion MCP 連携）が関連チケットとコード差分を分析し、要約・コード解説・承認可否判定を表示します。</div>
      </div>`

  return `
    ${aiBlock}
    <section class="section-card">
      <h3 class="section-card-title">PR 本文 (Description)</h3>
      <div class="prose-text">${detail.body.trim() ? esc(detail.body) : '<span class="pr-repo-num">(本文なし)</span>'}</div>
    </section>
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

  const fileListButtons = detail.files
    .map(
      (f) => `
      <button type="button" class="diff-file-btn ${f.filename === activeFile.filename ? 'active' : ''}" data-action="select-diff-file" data-file="${esc(f.filename)}" title="${esc(f.filename)}">
        <span class="diff-file-path">${esc(f.filename)}</span>
        <span class="pr-repo-num">+${f.additions}/-${f.deletions}</span>
      </button>
    `
    )
    .join('')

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

  return `
    <div class="diff-layout">
      <div class="diff-file-list" id="diff-file-list">${fileListButtons}</div>
      <div class="diff-viewer">
        <div class="pr-card-top">
          <div class="badges-row">
            <span class="pill neutral">${esc(activeFile.status)}</span>
            <strong>${esc(activeFile.filename)}</strong>
            <span class="pr-repo-num">+${activeFile.additions} / -${activeFile.deletions}</span>
          </div>
        </div>
        ${
          fileExplain
            ? `<div class="callout-box accent">
                <strong>AI コード解説: ${esc(fileExplain.changeSummary)}</strong>
                <div class="prose-text">${esc(fileExplain.technicalDetail)}</div>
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
      <div class="prose-text">${esc(ev.rationale)}</div>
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
                    <div class="prose-text">${esc(c.body)}</div>
                    ${ev ? renderAiCommentEvalHtml(ev, `data-thread="${esc(thread.id)}"`) : ''}
                  </div>
                `
              })
              .join('')

            return `
              <section class="section-card">
                <div class="pr-card-top">
                  <strong>${esc(thread.path)}${lineNo ? ` : L${lineNo}` : ''}</strong>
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
          <div class="prose-text">${esc(c.body)}</div>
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

  const runningJobs = snap.activeJobs.filter(
    (j) => j.stage !== 'completed' && j.stage !== 'failed'
  )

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

    ${
      runningJobs.length > 0
        ? `<div class="status-strip accent">
            <span>AI 自動チェック中 (${esc(runningJobs[0].prKey)}): ${esc(runningJobs[0].stageLabel)}</span>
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
          state.selectedDiffFile = filename
          state.selectedDiffChunk = 0
          state.detailTab = 'diff'
          const fileObj = state.detail.files.find((f) => f.filename === filename)
          if (fileObj?.patchDeferred) {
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
    }
    const onUp = () => {
      target.classList.remove('dragging')
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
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
    }
  })
}

async function boot(): Promise<void> {
  if (orca.document) {
    void orca.document.get().catch(() => undefined)
  }

  await loadPrefs()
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
    applySnapshot(snapshot)
    render()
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
