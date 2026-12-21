import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  CodeView,
  Collapsible,
  EmptyState,
  Field,
  Heading,
  Input,
  KeyValue,
  Link,
  Markdown,
  plugin,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Textarea,
  update,
  type PanelContext
} from 'orca'
import {
  formatJapanesePrComment,
  ORCA_SAFE_LABEL_CHARS,
  safeShortText,
  truncateForOrca
} from './japanese-format'
import {
  ciBadgeInfo,
  commentValidityBadgeInfo,
  composePrBodyWithNotionUrl,
  filterInboxPrs,
  filterMyPrs,
  matchingPresetsForRepo,
  reviewDecisionBadgeInfo,
  reviewerStatusBadge,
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

const MUTATION_TIMEOUT_MS = 90_000
const PR_PAGE_STEP = 30
const THREAD_PAGE_STEP = 25

const snapshotAtom = atom<DashboardSnapshot | null>(null)
const loadingDashboardAtom = atom<boolean>(true)
const activeMainTabAtom = atom<'inbox' | 'mine' | 'create' | 'presets'>('mainTab', 'inbox', {
  persist: 'plugin'
})
const searchQueryAtom = atom<string>('')
const visiblePrLimitAtom = atom<number>(PR_PAGE_STEP)
const bannerAtom = atom<{
  tone: 'accent' | 'success' | 'warning' | 'danger'
  message: string
} | null>(null)

const selectedPrKeyAtom = atom<string | null>(null)
const detailTabAtom = atom<'overview' | 'diff' | 'comments' | 'review'>('overview')
const detailLoadingAtom = atom<boolean>(false)
const patchLoadingFileAtom = atom<string | null>(null)
const currentDetailAtom = atom<PrDetailData | null>(null)
const currentAnalysisAtom = atom<AiPrAnalysisResult | null>(null)
const currentJobAtom = atom<AiJobState | null>(null)
const selectedDiffFileAtom = atom<string>('')
const selectedDiffChunkIndexAtom = atom<number>(0)
const unresolvedOnlyAtom = atom<boolean>(false)
const visibleThreadLimitAtom = atom<number>(THREAD_PAGE_STEP)

const reviewEventAtom = atom<'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'>('APPROVE')
const reviewBodyDraftAtom = atom<string>('')
const generalCommentDraftAtom = atom<string>('')
const threadReplyDraftsAtom = atom<Record<string, string>>({})
const threadResolveFlagsAtom = atom<Record<string, boolean>>({})
const actionBusyAtom = atom<boolean>(false)

const didSeedFormDefaultsAtom = atom<boolean>(false)
const createWorktreeIdAtom = atom<string>('manual')
const createRepoAtom = atom<string>('')
const createHeadBranchAtom = atom<string>('')
const createBaseBranchAtom = atom<string>('main')
const createTitleAtom = atom<string>('')
const createNotionUrlAtom = atom<string>('')
const createBodyAtom = atom<string>('')
const createIsDraftAtom = atom<boolean>(false)
const createPushFirstAtom = atom<boolean>(true)
const createPresetIdAtom = atom<string>('none')

const presetEditIdAtom = atom<string>('')
const presetRepoAtom = atom<string>('')
const presetLabelAtom = atom<string>('標準レビュアー')
const presetReviewersAtom = atom<string>('')

function setSafeBanner(
  tone: 'accent' | 'success' | 'warning' | 'danger',
  rawMessage: string
): void {
  set(bannerAtom, {
    tone,
    message: safeShortText(rawMessage, 380)
  })
}

function applySnapshot(snap: DashboardSnapshot): void {
  set(snapshotAtom, snap)
  set(loadingDashboardAtom, false)

  // ユーザーが意図的に空にした入力欄をポーリング更新で上書きしないよう初回のみ初期値を補完する
  if (!read(didSeedFormDefaultsAtom) && (snap.worktrees.length > 0 || snap.monitoredRepos.length > 0)) {
    set(didSeedFormDefaultsAtom, true)
    if (!read(createRepoAtom) && snap.worktrees.length > 0) {
      const preferred =
        snap.worktrees.find((w) => w.workspaceId === snap.focusedWorkspaceId) ?? snap.worktrees[0]
      if (preferred) {
        set(createWorktreeIdAtom, preferred.workspaceId)
        set(createRepoAtom, preferred.repo ?? snap.monitoredRepos[0] ?? '')
        set(createHeadBranchAtom, preferred.branch)
      }
    } else if (!read(createRepoAtom) && snap.monitoredRepos.length > 0) {
      set(createRepoAtom, snap.monitoredRepos[0])
    }

    if (!read(presetRepoAtom) && snap.monitoredRepos.length > 0) {
      set(presetRepoAtom, snap.monitoredRepos[0])
    }
  }
}

async function ensureDeferredPatchLoaded(prKey: string, file: PrChangedFile): Promise<void> {
  if (!file.patchDeferred || read(patchLoadingFileAtom) === file.filename) return
  set(patchLoadingFileAtom, file.filename)
  try {
    const res = await plugin.request(
      'pr.getFilePatch',
      { prKey, filename: file.filename },
      { timeoutMs: 45_000 }
    )
    if (read(selectedPrKeyAtom) !== prKey) return
    const det = read(currentDetailAtom)
    if (!det || det.summary.key !== prKey) return
    const nextFiles = det.files.map((f) =>
      f.filename === file.filename
        ? {
            ...f,
            patchChunks: res.patchChunks,
            patchDeferred: false,
            ...(res.patchMissingReason ? { patchMissingReason: res.patchMissingReason } : {})
          }
        : f
    )
    set(currentDetailAtom, { ...det, files: nextFiles })
  } catch (err) {
    setSafeBanner(
      'danger',
      `ファイル差分の取得に失敗: ${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    if (read(patchLoadingFileAtom) === file.filename) {
      set(patchLoadingFileAtom, null)
    }
  }
}

async function refreshAll(): Promise<void> {
  set(actionBusyAtom, true)
  set(bannerAtom, null)
  try {
    const res = await plugin.request('pr.refresh', undefined, { timeoutMs: MUTATION_TIMEOUT_MS })
    applySnapshot(res.snapshot)
    const openKey = read(selectedPrKeyAtom)
    if (openKey) {
      const det = await plugin.request(
        'pr.getDetail',
        { prKey: openKey, forceRefresh: true },
        { timeoutMs: MUTATION_TIMEOUT_MS }
      )
      if (read(selectedPrKeyAtom) === openKey) {
        set(currentDetailAtom, det.detail)
        set(currentAnalysisAtom, det.analysis)
        set(currentJobAtom, det.job)
      }
    }
  } catch (err) {
    setSafeBanner('danger', `同期エラー: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(actionBusyAtom, false)
  }
}

async function openPrDetail(
  prKey: string,
  initialTab: 'overview' | 'diff' | 'comments' | 'review' = 'overview'
): Promise<void> {
  const previousKey = read(selectedPrKeyAtom)
  set(selectedPrKeyAtom, prKey)
  set(detailTabAtom, initialTab)
  set(detailLoadingAtom, true)
  set(currentDetailAtom, null)
  set(selectedDiffFileAtom, '')
  set(selectedDiffChunkIndexAtom, 0)
  set(visibleThreadLimitAtom, THREAD_PAGE_STEP)
  set(bannerAtom, null)

  if (previousKey !== prKey) {
    set(currentAnalysisAtom, null)
    set(currentJobAtom, null)
    set(reviewBodyDraftAtom, '')
    set(generalCommentDraftAtom, '')
  }

  try {
    const [detailRes, readRes] = await Promise.all([
      plugin.request('pr.getDetail', { prKey }, { timeoutMs: MUTATION_TIMEOUT_MS }),
      plugin.request('notifications.markRead', { prKey })
    ])
    applySnapshot(readRes.snapshot)
    if (read(selectedPrKeyAtom) !== prKey) return

    set(currentDetailAtom, detailRes.detail)
    set(currentAnalysisAtom, detailRes.analysis)
    set(currentJobAtom, detailRes.job)
    if (detailRes.detail.files.length > 0) {
      const firstFile = detailRes.detail.files[0]
      set(selectedDiffFileAtom, firstFile.filename)
      if (firstFile.patchDeferred) {
        void ensureDeferredPatchLoaded(prKey, firstFile)
      }
    }

    if (detailRes.detail.summary.roles.isAuthor) {
      set(reviewEventAtom, 'COMMENT')
    } else if (detailRes.analysis) {
      set(reviewEventAtom, detailRes.analysis.overallVerdict.suggestedReviewEvent)
    } else {
      set(reviewEventAtom, 'APPROVE')
    }
  } catch (err) {
    if (read(selectedPrKeyAtom) === prKey) {
      setSafeBanner(
        'danger',
        `PR 詳細の取得に失敗: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  } finally {
    if (read(selectedPrKeyAtom) === prKey) {
      set(detailLoadingAtom, false)
    }
  }
}

async function triggerAiCheck(prKey: string, refreshNotion = false): Promise<void> {
  set(bannerAtom, null)
  try {
    const res = await plugin.request('pr.runAiCheck', { prKey, refreshNotion })
    if (read(selectedPrKeyAtom) === prKey) {
      set(currentJobAtom, res.job)
    }
    setSafeBanner('accent', `バックグラウンド AI チェックを開始しました (${prKey})`)
  } catch (err) {
    setSafeBanner(
      'danger',
      `AI チェック起動失敗: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

async function handleAssignSelf(prKey: string): Promise<void> {
  set(actionBusyAtom, true)
  try {
    const res = await plugin.request(
      'pr.assignSelf',
      { prKey },
      { timeoutMs: MUTATION_TIMEOUT_MS }
    )
    applySnapshot(res.snapshot)
    if (read(selectedPrKeyAtom) === prKey) {
      const det = await plugin.request(
        'pr.getDetail',
        { prKey, forceRefresh: true },
        { timeoutMs: MUTATION_TIMEOUT_MS }
      )
      if (read(selectedPrKeyAtom) === prKey) {
        set(currentDetailAtom, det.detail)
      }
    }
    setSafeBanner('success', `${prKey} に自分をアサインしました`)
  } catch (err) {
    setSafeBanner(
      'danger',
      `アサイン失敗: ${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    set(actionBusyAtom, false)
  }
}

async function handleApplyPreset(prKey: string, preset: RepoReviewerPreset): Promise<void> {
  set(actionBusyAtom, true)
  try {
    const res = await plugin.request(
      'pr.applyReviewerPreset',
      {
        prKey,
        presetId: preset.id
      },
      { timeoutMs: MUTATION_TIMEOUT_MS }
    )
    applySnapshot(res.snapshot)
    if (res.detail && read(selectedPrKeyAtom) === prKey) {
      set(currentDetailAtom, res.detail)
    }
    const label =
      res.appliedReviewers.length > 0
        ? `@${res.appliedReviewers.join(', @')} にレビュー依頼をセットしました`
        : '対象メンバーは既に承認済みまたは作成者自身のみでした'
    setSafeBanner('success', label)
  } catch (err) {
    setSafeBanner(
      'danger',
      `レビュアー一括セット失敗: ${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    set(actionBusyAtom, false)
  }
}

async function handleSubmitReview(prKey: string, isAuthor: boolean): Promise<void> {
  const event = isAuthor ? 'COMMENT' : read(reviewEventAtom)
  const body = read(reviewBodyDraftAtom)
  if (event !== 'APPROVE' && !body.trim()) {
    setSafeBanner(
      'warning',
      isAuthor
        ? '自分の PR には Comment 本文を入力してください'
        : 'Request Changes または Comment の送信にはコメント本文が必要です'
    )
    return
  }

  set(actionBusyAtom, true)
  try {
    const res = await plugin.request(
      'pr.submitReview',
      { prKey, event, body },
      { timeoutMs: MUTATION_TIMEOUT_MS }
    )
    applySnapshot(res.snapshot)
    if (read(selectedPrKeyAtom) === prKey) {
      set(currentDetailAtom, res.detail)
      set(reviewBodyDraftAtom, '')
    }
    setSafeBanner('success', `レビュー (${event}) を送信しました`)
  } catch (err) {
    setSafeBanner(
      'danger',
      `レビュー送信失敗: ${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    set(actionBusyAtom, false)
  }
}

async function handlePostGeneralComment(prKey: string): Promise<void> {
  const body = read(generalCommentDraftAtom).trim()
  if (!body) return
  set(actionBusyAtom, true)
  try {
    const res = await plugin.request(
      'pr.postComment',
      { prKey, body },
      { timeoutMs: MUTATION_TIMEOUT_MS }
    )
    applySnapshot(res.snapshot)
    if (read(selectedPrKeyAtom) === prKey) {
      set(currentDetailAtom, res.detail)
      set(generalCommentDraftAtom, '')
    }
    setSafeBanner('success', 'PR にコメントを投稿しました')
  } catch (err) {
    setSafeBanner(
      'danger',
      `コメント投稿失敗: ${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    set(actionBusyAtom, false)
  }
}

async function handleReplyThread(prKey: string, threadId: string): Promise<void> {
  const body = (read(threadReplyDraftsAtom)[threadId] || '').trim()
  if (!body) return
  const resolveThread = Boolean(read(threadResolveFlagsAtom)[threadId])

  set(actionBusyAtom, true)
  try {
    const res = await plugin.request(
      'pr.replyToThread',
      {
        prKey,
        threadId,
        body,
        resolveThread
      },
      { timeoutMs: MUTATION_TIMEOUT_MS }
    )
    applySnapshot(res.snapshot)
    if (read(selectedPrKeyAtom) === prKey) {
      set(currentDetailAtom, res.detail)
    }
    update(threadReplyDraftsAtom, (prev) => ({ ...prev, [threadId]: '' }))
    setSafeBanner(
      'success',
      resolveThread ? 'スレッドに返信し Resolve しました' : 'スレッドに返信しました'
    )
  } catch (err) {
    setSafeBanner('danger', `返信失敗: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(actionBusyAtom, false)
  }
}

async function handleCreatePr(): Promise<void> {
  const snap = read(snapshotAtom)
  const repo = read(createRepoAtom).trim()
  const headBranch = read(createHeadBranchAtom).trim()
  const baseBranch = read(createBaseBranchAtom).trim() || 'main'
  const title = read(createTitleAtom).trim()
  const notionUrl = read(createNotionUrlAtom).trim()
  const rawBody = read(createBodyAtom)
  const isDraft = read(createIsDraftAtom)
  const pushFirst = read(createPushFirstAtom)
  const presetId = read(createPresetIdAtom)

  if (!repo || !headBranch || !title) {
    setSafeBanner('warning', 'リポジトリ・ヘッドブランチ・タイトルは必須です')
    return
  }

  const validPresets = snap ? matchingPresetsForRepo(snap.presets, repo) : []
  const effectivePresetId = validPresets.some((p) => p.id === presetId) ? presetId : 'none'

  const selectedWt = snap?.worktrees.find((w) => w.workspaceId === read(createWorktreeIdAtom))
  const finalBody = composePrBodyWithNotionUrl(notionUrl, rawBody)

  set(actionBusyAtom, true)
  try {
    const res = await plugin.request(
      'pr.create',
      {
        workspacePath: selectedWt?.path ?? '',
        repo,
        headBranch,
        baseBranch,
        title,
        body: finalBody,
        isDraft,
        ...(effectivePresetId !== 'none' ? { presetId: effectivePresetId } : {}),
        pushFirst
      },
      { timeoutMs: 110_000 }
    )
    applySnapshot(res.snapshot)
    set(createTitleAtom, '')
    set(createBodyAtom, '')
    set(createNotionUrlAtom, '')
    setSafeBanner('success', `PR を作成し自分を自動アサインしました: ${res.url}`)
    if (res.createdPr) {
      await openPrDetail(res.createdPr.key)
    } else {
      set(activeMainTabAtom, 'mine')
    }
  } catch (err) {
    setSafeBanner('danger', `PR 作成失敗: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(actionBusyAtom, false)
  }
}

async function handleSavePreset(): Promise<void> {
  const repo = read(presetRepoAtom).trim() || '*'
  const label = read(presetLabelAtom).trim() || '標準レビュアー'
  const reviewers = read(presetReviewersAtom)
    .split(/[\n,\s]+/)
    .map((s) => s.trim().replace(/^@/, ''))
    .filter(Boolean)

  if (reviewers.length === 0) {
    setSafeBanner(
      'warning',
      'レビュアーの GitHub ユーザー名（カンマ区切り）を 1 名以上入力してください'
    )
    return
  }

  set(actionBusyAtom, true)
  try {
    const editId = read(presetEditIdAtom)
    const res = await plugin.request('presets.save', {
      preset: {
        ...(editId ? { id: editId } : {}),
        repo,
        label,
        reviewers
      }
    })
    applySnapshot(res.snapshot)
    set(presetEditIdAtom, '')
    set(presetReviewersAtom, '')
    setSafeBanner('success', `レビュアープリセット「${label}」(${repo}) を保存しました`)
  } catch (err) {
    setSafeBanner(
      'danger',
      `プリセット保存失敗: ${err instanceof Error ? err.message : String(err)}`
    )
  } finally {
    set(actionBusyAtom, false)
  }
}

async function handleDeletePreset(presetId: string): Promise<void> {
  set(actionBusyAtom, true)
  try {
    const res = await plugin.request('presets.delete', { presetId })
    applySnapshot(res.snapshot)
    setSafeBanner('accent', 'プリセットを削除しました')
  } catch (err) {
    setSafeBanner('danger', `削除失敗: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    set(actionBusyAtom, false)
  }
}

async function handleMarkAllRead(): Promise<void> {
  try {
    const res = await plugin.request('notifications.markRead', { all: true })
    applySnapshot(res.snapshot)
  } catch {
    // 既読化失敗時は次回同期に委ねる
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('dashboard.updated', ({ snapshot }) => {
      applySnapshot(snapshot)
    })
  )

  ctx.subscriptions.push(
    plugin.on('ai.jobUpdated', ({ job, analysis, snapshot }) => {
      applySnapshot(snapshot)
      if (read(selectedPrKeyAtom) === job.prKey) {
        set(currentJobAtom, job.stage === 'completed' ? null : job)
        if (analysis) {
          set(currentAnalysisAtom, analysis)
          const det = read(currentDetailAtom)
          if (det?.summary.roles.isAuthor) {
            set(reviewEventAtom, 'COMMENT')
          } else {
            set(reviewEventAtom, analysis.overallVerdict.suggestedReviewEvent)
          }
        }
      }
    })
  )

  void plugin
    .request('dashboard.getState')
    .then(({ snapshot }) => {
      applySnapshot(snapshot)
    })
    .catch((err) => {
      set(loadingDashboardAtom, false)
      setSafeBanner('danger', `初期化失敗: ${err instanceof Error ? err.message : String(err)}`)
    })
}

export default function Panel() {
  const snap = read(snapshotAtom)
  const loading = read(loadingDashboardAtom)
  const banner = read(bannerAtom)
  const busy = read(actionBusyAtom)
  const selectedPrKey = read(selectedPrKeyAtom)

  if (loading && !snap) {
    return (
      <Stack gap="md">
        <Row gap="sm" align="center">
          <Spinner label="PR 情報を読み込み中" />
          <Text muted>PR 監視データを読み込んでいます...</Text>
        </Row>
      </Stack>
    )
  }

  const viewerLogin = snap?.viewerLogin
  const unreadTotal = snap?.unreadTotal ?? 0
  const runningJobs = (snap?.activeJobs ?? []).filter(
    (j) => j.stage !== 'completed' && j.stage !== 'failed'
  )

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" align="center" wrap>
          <Heading level={2}>PR Reviews</Heading>
          {viewerLogin ? <Badge tone="neutral">{`@${viewerLogin}`}</Badge> : null}
          {unreadTotal > 0 ? <Badge tone="warning">{`新着 ${unreadTotal}`}</Badge> : null}
        </Row>
        <Row gap="xs" align="center">
          {unreadTotal > 0 ? (
            <Button size="xs" variant="ghost" icon="check" onPress={handleMarkAllRead}>
              すべて既読
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            disabled={busy || Boolean(snap?.isSyncing)}
            onPress={refreshAll}
          >
            {snap?.isSyncing ? '同期中...' : '同期'}
          </Button>
        </Row>
      </Row>

      {snap?.syncError ? (
        <Callout tone="danger" title="GitHub 同期エラー" icon="error">
          <Text size="xs">{safeShortText(snap.syncError, 420)}</Text>
        </Callout>
      ) : null}

      {banner ? (
        <Callout tone={banner.tone} icon="info">
          <Row justify="between" align="center" gap="xs">
            <Text size="xs">{safeShortText(banner.message, 420)}</Text>
            <Button size="xs" variant="ghost" onPress={() => set(bannerAtom, null)}>
              閉じる
            </Button>
          </Row>
        </Callout>
      ) : null}

      {runningJobs.length > 0 ? (
        <Box border="accent" radius="md" padding="xs" background="accent">
          <Row gap="xs" align="center">
            <Spinner label="AI チェック実行中" labelHidden />
            <Text size="xs" weight="medium">
              {`${runningJobs[0].prKey}: ${safeShortText(runningJobs[0].stageLabel, 180)}${
                runningJobs.length > 1 ? `（他 ${runningJobs.length - 1} 件待機中）` : ''
              }`}
            </Text>
          </Row>
        </Box>
      ) : null}

      {selectedPrKey && snap ? (
        <PrDetailScreen prKey={selectedPrKey} snapshot={snap} busy={busy} />
      ) : snap ? (
        <DashboardTabsScreen snapshot={snap} busy={busy} />
      ) : null}
    </Stack>
  )
}

function DashboardTabsScreen({
  snapshot,
  busy
}: {
  snapshot: DashboardSnapshot
  busy: boolean
}) {
  const activeTab = read(activeMainTabAtom)
  const query = read(searchQueryAtom)
  const visibleLimit = read(visiblePrLimitAtom)

  const inboxPrs = filterInboxPrs(snapshot.prs, query)
  const myPrs = filterMyPrs(snapshot.prs, query)
  const inboxUnread = inboxPrs.reduce((acc, p) => acc + p.unread.unreadCount, 0)
  const myUnread = myPrs.reduce((acc, p) => acc + p.unread.unreadCount, 0)

  return (
    <Stack gap="sm">
      <Input
        label="PR を検索"
        labelHidden
        type="search"
        value={query}
        placeholder="タイトル・リポジトリ・#番号・ブランチ名で絞り込み..."
        onChange={(v) => {
          set(searchQueryAtom, v)
          set(visiblePrLimitAtom, PR_PAGE_STEP)
        }}
      />

      {/* 非選択 Tab の子要素も Orca の 5,000 ノード上限に加算されるため選択中タブのみ描画する */}
      <Tabs
        label="PR 管理メニュー"
        value={activeTab}
        onChange={(v) => {
          set(activeMainTabAtom, v as 'inbox' | 'mine' | 'create' | 'presets')
          set(visiblePrLimitAtom, PR_PAGE_STEP)
        }}
      >
        <Tab
          value="inbox"
          label={`レビュー依頼 (${inboxPrs.length})${inboxUnread > 0 ? ` 🔔${inboxUnread}` : ''}`}
          icon="bell"
        >
          {activeTab === 'inbox' ? (
            <Stack gap="sm">
              {inboxPrs.length === 0 ? (
                <EmptyState
                  icon="check"
                  title="レビュー待ちの PR はありません"
                  description={
                    snapshot.lastSyncedAt === null
                      ? '右上の「同期」を押して GitHub から最新の PR を取得してください。'
                      : 'あなたにレビュー依頼またはアサインされている他者の Open PR はすべて処理済みです。'
                  }
                >
                  <Button size="sm" icon="refresh" onPress={refreshAll} disabled={busy}>
                    今すぐ GitHub と同期
                  </Button>
                </EmptyState>
              ) : (
                <>
                  {inboxPrs.slice(0, visibleLimit).map((pr) => (
                    <PrListCard
                      key={pr.key}
                      pr={pr}
                      presets={matchingPresetsForRepo(snapshot.presets, pr.repo)}
                      viewerLogin={snapshot.viewerLogin}
                      busy={busy}
                    />
                  ))}
                  {inboxPrs.length > visibleLimit ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onPress={() => set(visiblePrLimitAtom, visibleLimit + PR_PAGE_STEP)}
                    >
                      {`さらに表示（残り ${inboxPrs.length - visibleLimit} 件）`}
                    </Button>
                  ) : null}
                </>
              )}
            </Stack>
          ) : null}
        </Tab>

        <Tab
          value="mine"
          label={`自分の PR (${myPrs.length})${myUnread > 0 ? ` 🔔${myUnread}` : ''}`}
          icon="branch"
        >
          {activeTab === 'mine' ? (
            <Stack gap="sm">
              {myPrs.length === 0 ? (
                <EmptyState
                  icon="branch"
                  title="自分が作成した Open PR はありません"
                  description="「PR 作成」タブから自分を自動アサイン＆指定レビュアー一括セット付きで新規 PR を作成できます。"
                >
                  <Button size="sm" icon="add" onPress={() => set(activeMainTabAtom, 'create')}>
                    PR 作成タブを開く
                  </Button>
                </EmptyState>
              ) : (
                <>
                  {myPrs.slice(0, visibleLimit).map((pr) => (
                    <PrListCard
                      key={pr.key}
                      pr={pr}
                      presets={matchingPresetsForRepo(snapshot.presets, pr.repo)}
                      viewerLogin={snapshot.viewerLogin}
                      busy={busy}
                    />
                  ))}
                  {myPrs.length > visibleLimit ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onPress={() => set(visiblePrLimitAtom, visibleLimit + PR_PAGE_STEP)}
                    >
                      {`さらに表示（残り ${myPrs.length - visibleLimit} 件）`}
                    </Button>
                  ) : null}
                </>
              )}
            </Stack>
          ) : null}
        </Tab>

        <Tab value="create" label="PR 作成" icon="add">
          {activeTab === 'create' ? <CreatePrForm snapshot={snapshot} busy={busy} /> : null}
        </Tab>

        <Tab
          value="presets"
          label={`設定・通知${snapshot.unreadTotal > 0 ? ` (${snapshot.unreadTotal})` : ''}`}
          icon="settings"
        >
          {activeTab === 'presets' ? (
            <PresetsAndNotificationsScreen snapshot={snapshot} busy={busy} />
          ) : null}
        </Tab>
      </Tabs>

      <Row justify="between" align="center">
        <Text size="xs" muted>
          {`監視リポジトリ: ${
            snapshot.monitoredRepos.length > 0 ? `${snapshot.monitoredRepos.length} 件` : '未指定（閲覧のみ）'
          }`}
        </Text>
        {snapshot.lastSyncedAt ? (
          <Text size="xs" muted>
            最終同期: <RelativeTime at={snapshot.lastSyncedAt} format="short" />
          </Text>
        ) : null}
      </Row>
    </Stack>
  )
}

function PrListCard({
  pr,
  presets,
  viewerLogin,
  busy
}: {
  pr: PrSummaryCard
  presets: RepoReviewerPreset[]
  viewerLogin: string | null
  busy: boolean
}) {
  const verdictBadge = pr.aiVerdict ? verdictBadgeInfo(pr.aiVerdict) : null
  const decisionBadge = reviewDecisionBadgeInfo(pr.reviewDecision)
  const ciBadge = ciBadgeInfo(pr.ciState)
  const isSelfAssigned =
    Boolean(viewerLogin) &&
    pr.assignees.some((a) => a.toLowerCase() === viewerLogin!.toLowerCase())
  const aiRunning = pr.aiStatus === 'running' || pr.aiStatus === 'queued'

  return (
    <Box
      border={pr.unread.unreadCount > 0 ? 'accent' : true}
      radius="md"
      padding="sm"
      background="card"
      gap="xs"
    >
      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" align="center" wrap>
          <Text size="xs" muted weight="medium">
            {`${pr.repo} #${pr.number}`}
          </Text>
          {pr.isDraft ? <Badge tone="neutral">Draft</Badge> : null}
          {pr.unread.hasNewApproval ? <Badge tone="success">新着承認!</Badge> : null}
          {pr.unread.hasNewChangesRequested ? <Badge tone="danger">変更要求あり</Badge> : null}
          {pr.unread.hasNewComment ? <Badge tone="accent">新着コメント</Badge> : null}
          {pr.unread.hasNewReviewRequest ? <Badge tone="warning">新規レビュー依頼</Badge> : null}
          {verdictBadge ? <Badge tone={verdictBadge.tone}>{verdictBadge.label}</Badge> : null}
          {aiRunning ? <Badge tone="accent">AI解析中...</Badge> : null}
        </Row>
        <Text size="xs" muted>
          <RelativeTime at={Date.parse(pr.updatedAt) || Date.now()} format="short" />
        </Text>
      </Row>

      <Text weight="semibold" size="sm">
        {safeShortText(pr.title, 240)}
      </Text>

      {pr.aiVerdictHeadline ? (
        <Text size="xs" muted>
          {`🤖 ${safeShortText(pr.aiVerdictHeadline, 200)}`}
        </Text>
      ) : null}

      <Row gap="xs" align="center" wrap>
        <Badge tone="neutral">{`@${pr.authorLogin}`}</Badge>
        <Text size="xs" muted>
          {`${pr.headRefName} → ${pr.baseRefName}`}
        </Text>
        <Text size="xs" muted>
          {`+${pr.additions} / -${pr.deletions} (${pr.changedFiles} files)`}
        </Text>
        {pr.unresolvedThreadCount > 0 ? (
          <Badge tone="warning">{`未解決 ${pr.unresolvedThreadCount}`}</Badge>
        ) : null}
        {pr.notionUrls.length > 0 ? <Badge tone="accent">Notion連携</Badge> : null}
        {decisionBadge ? <Badge tone={decisionBadge.tone}>{decisionBadge.label}</Badge> : null}
        {ciBadge ? <Badge tone={ciBadge.tone}>{ciBadge.label}</Badge> : null}
      </Row>

      {pr.reviewerStatuses.length > 0 ? (
        <Row gap="xs" align="center" wrap>
          <Text size="xs" muted>
            レビュー状況:
          </Text>
          {pr.reviewerStatuses.map((rs) => {
            const b = reviewerStatusBadge(rs)
            return (
              <Badge key={rs.login} tone={b.tone}>
                {b.label}
              </Badge>
            )
          })}
        </Row>
      ) : null}

      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" wrap>
          <Button size="xs" variant="solid" onPress={() => openPrDetail(pr.key)}>
            詳細・差分を見る
          </Button>
          {pr.roles.isAuthor && pr.unresolvedThreadCount > 0 ? (
            <Button
              size="xs"
              variant="outline"
              icon="bot"
              onPress={() => openPrDetail(pr.key, 'comments')}
            >
              {`コメント妥当性 (${pr.unresolvedThreadCount})`}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            icon="bot"
            disabled={aiRunning}
            onPress={() => triggerAiCheck(pr.key, false)}
          >
            {aiRunning ? 'AI実行中' : 'AIチェック'}
          </Button>
        </Row>

        <Row gap="xs" wrap>
          {pr.roles.isAuthor && !isSelfAssigned ? (
            <Button
              size="xs"
              variant="outline"
              icon="agent"
              disabled={busy}
              onPress={() => handleAssignSelf(pr.key)}
            >
              自分をアサイン
            </Button>
          ) : null}
          {pr.roles.isAuthor &&
            presets.slice(0, 2).map((preset) => (
              <Button
                key={preset.id}
                size="xs"
                variant="outline"
                icon="zap"
                disabled={busy}
                tooltip={`レビュアー: ${preset.reviewers.join(', ')}`}
                onPress={() => handleApplyPreset(pr.key, preset)}
              >
                {`${preset.label}を一発セット`}
              </Button>
            ))}
        </Row>
      </Row>
    </Box>
  )
}

function PrDetailScreen({
  prKey,
  snapshot,
  busy
}: {
  prKey: string
  snapshot: DashboardSnapshot
  busy: boolean
}) {
  const detailLoading = read(detailLoadingAtom)
  const detail = read(currentDetailAtom)
  const analysis = read(currentAnalysisAtom)
  const job = read(currentJobAtom)
  const detailTab = read(detailTabAtom)

  const summary = detail?.summary ?? snapshot.prs.find((p) => p.key === prKey) ?? null
  const repoPresets = summary ? matchingPresetsForRepo(snapshot.presets, summary.repo) : []
  const isSelfAssigned =
    Boolean(snapshot.viewerLogin) &&
    Boolean(
      summary?.assignees.some((a) => a.toLowerCase() === snapshot.viewerLogin!.toLowerCase())
    )
  const analystName = snapshot.settings.analystCli === 'codex' ? 'Codex' : 'Claude'

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" wrap gap="xs">
        <Button
          size="xs"
          variant="ghost"
          onPress={() => {
            set(selectedPrKeyAtom, null)
            set(currentDetailAtom, null)
          }}
        >
          ← 一覧に戻る
        </Button>
        <Row gap="xs" align="center" wrap>
          <Button
            size="xs"
            variant="outline"
            icon="bot"
            disabled={Boolean(job && job.stage !== 'completed' && job.stage !== 'failed')}
            onPress={() => triggerAiCheck(prKey, Boolean(analysis))}
          >
            {analysis ? 'AI 再チェック' : 'AI チェック実行'}
          </Button>
          {summary ? <Link href={summary.url}>GitHub で開く ↗</Link> : null}
        </Row>
      </Row>

      {summary ? (
        <Box border radius="md" padding="sm" background="card" gap="xs">
          <Row gap="xs" align="center" wrap>
            <Text size="xs" muted weight="medium">
              {`${summary.repo} #${summary.number}`}
            </Text>
            {summary.isDraft ? <Badge tone="neutral">Draft</Badge> : null}
            {summary.mergeable ? <Badge tone="neutral">{summary.mergeable}</Badge> : null}
            {ciBadgeInfo(summary.ciState) ? (
              <Badge tone={ciBadgeInfo(summary.ciState)!.tone}>
                {ciBadgeInfo(summary.ciState)!.label}
              </Badge>
            ) : null}
          </Row>

          <Heading level={3}>{safeShortText(summary.title, 240)}</Heading>

          <Text size="xs" muted>
            {`@${summary.authorLogin} · ${summary.headRefName} → ${summary.baseRefName} · +${summary.additions} / -${summary.deletions} (${summary.changedFiles} files)`}
          </Text>

          {summary.reviewerStatuses.length > 0 ? (
            <Row gap="xs" align="center" wrap>
              <Text size="xs" muted>
                レビュアー:
              </Text>
              {summary.reviewerStatuses.map((rs) => {
                const b = reviewerStatusBadge(rs)
                return (
                  <Badge key={rs.login} tone={b.tone}>
                    {b.label}
                  </Badge>
                )
              })}
            </Row>
          ) : (
            <Text size="xs" muted>
              レビュアー未設定
            </Text>
          )}

          {summary.roles.isAuthor ? (
            <Row gap="xs" align="center" wrap>
              {!isSelfAssigned ? (
                <Button
                  size="xs"
                  variant="outline"
                  icon="agent"
                  disabled={busy}
                  onPress={() => handleAssignSelf(prKey)}
                >
                  自分をアサイン
                </Button>
              ) : (
                <Badge tone="neutral">自分アサイン済</Badge>
              )}

              {repoPresets.map((preset) => (
                <Button
                  key={preset.id}
                  size="xs"
                  variant="solid"
                  tone="accent"
                  icon="zap"
                  disabled={busy}
                  tooltip={`メンバー: ${preset.reviewers.join(', ')}`}
                  onPress={() => handleApplyPreset(prKey, preset)}
                >
                  {`⚡ ${preset.label}を一発セット (${preset.reviewers.length}名)`}
                </Button>
              ))}

              {repoPresets.length === 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  icon="settings"
                  onPress={() => {
                    set(presetRepoAtom, summary.repo)
                    set(selectedPrKeyAtom, null)
                    set(activeMainTabAtom, 'presets')
                  }}
                >
                  ＋ このリポジトリの指定レビュアーを登録
                </Button>
              ) : null}
            </Row>
          ) : null}
        </Box>
      ) : null}

      {job && job.stage !== 'completed' ? (
        <Callout
          tone={job.stage === 'failed' ? 'danger' : 'accent'}
          title={
            job.stage === 'failed'
              ? 'AI 自動チェックエラー'
              : `Gemini ドライバー × ${analystName} アナリスト実行中`
          }
          icon="bot"
        >
          <Text size="xs">{safeShortText(job.stageLabel, 400)}</Text>
        </Callout>
      ) : null}

      {detailLoading && !detail ? (
        <Row gap="sm" align="center">
          <Spinner label="差分とスレッドを取得中" />
          <Text size="xs" muted>
            PR の詳細・ファイル差分・レビュースレッドを取得しています...
          </Text>
        </Row>
      ) : detail ? (
        <Tabs
          label="PR 詳細セクション"
          value={detailTab}
          onChange={(v) => set(detailTabAtom, v as 'overview' | 'diff' | 'comments' | 'review')}
        >
          <Tab value="overview" label="要約・AI判定" icon="lightbulb">
            {detailTab === 'overview' ? (
              <DetailOverviewTab detail={detail} analysis={analysis} />
            ) : null}
          </Tab>

          <Tab value="diff" label={`差分 (${detail.files.length})`} icon="code">
            {detailTab === 'diff' ? <DetailDiffTab detail={detail} analysis={analysis} /> : null}
          </Tab>

          <Tab
            value="comments"
            label={`コメント (${detail.reviewThreads.length + detail.issueComments.length})`}
            icon="file-text"
          >
            {detailTab === 'comments' ? (
              <DetailCommentsTab detail={detail} analysis={analysis} busy={busy} />
            ) : null}
          </Tab>

          <Tab value="review" label="レビュー送信" icon="check">
            {detailTab === 'review' ? (
              <DetailSubmitReviewTab detail={detail} analysis={analysis} busy={busy} />
            ) : null}
          </Tab>
        </Tabs>
      ) : null}
    </Stack>
  )
}

function DetailOverviewTab({
  detail,
  analysis
}: {
  detail: PrDetailData
  analysis: AiPrAnalysisResult | null
}) {
  return (
    <Stack gap="sm">
      {analysis ? (
        <>
          <Callout
            tone={verdictBadgeInfo(analysis.overallVerdict.verdict).tone}
            title={safeShortText(
              `[${verdictBadgeInfo(analysis.overallVerdict.verdict).label}] ${analysis.overallVerdict.headline}`,
              ORCA_SAFE_LABEL_CHARS
            )}
            icon="bot"
          >
            <Stack gap="xs">
              <Markdown content={truncateForOrca(analysis.overallVerdict.rationale, 8_000)} />
              <Text size="xs" muted>
                {`ドライバー: Gemini (agy) / 調査・分析委任: ${
                  analysis.analystEngine === 'codex' ? 'Codex' : 'Claude Code'
                }`}
              </Text>
            </Stack>
          </Callout>

          <Card title="何をやっている PR か（AI 要約・変更ウォークスルー）">
            <Stack gap="xs">
              <Text size="sm" weight="medium">
                {truncateForOrca(analysis.summary.overview, 6_000)}
              </Text>
              {analysis.summary.intentAndBackground ? (
                <Text size="xs" muted>
                  {`背景・意図: ${truncateForOrca(analysis.summary.intentAndBackground, 4_000)}`}
                </Text>
              ) : null}
              {analysis.summary.walkthrough.length > 0 ? (
                <Stack gap="xs">
                  <Text size="xs" weight="semibold">
                    変更の流れ:
                  </Text>
                  {analysis.summary.walkthrough.slice(0, 20).map((step, i) => (
                    <Text key={String(i)} size="xs">
                      {`${i + 1}. ${safeShortText(step, 400)}`}
                    </Text>
                  ))}
                </Stack>
              ) : null}
            </Stack>
          </Card>

          {analysis.notionTickets.length > 0 || analysis.overallVerdict.ticketAlignment ? (
            <Card title="Notion チケット整合性チェック">
              <Stack gap="xs">
                {analysis.notionTickets.map((t, idx) => (
                  <Box key={`${t.url}:${idx}`} border radius="sm" padding="xs" gap="xs">
                    <Row justify="between" align="center" wrap gap="xs">
                      <Text size="xs" weight="semibold">
                        {safeShortText(t.title, 180)}
                      </Text>
                      <Badge tone={t.status === 'fetched' ? 'success' : 'warning'}>
                        {t.status === 'fetched' ? 'Notion取得済' : '未取得'}
                      </Badge>
                    </Row>
                    <Link href={t.url}>{t.url}</Link>
                    {t.summary ? <Text size="xs">{truncateForOrca(t.summary, 3_000)}</Text> : null}
                    {t.error ? (
                      <Text size="xs" tone="warning">
                        {safeShortText(t.error, 360)}
                      </Text>
                    ) : null}
                  </Box>
                ))}
                {analysis.overallVerdict.ticketAlignment ? (
                  <Text size="xs">
                    {truncateForOrca(analysis.overallVerdict.ticketAlignment, 4_000)}
                  </Text>
                ) : null}
              </Stack>
            </Card>
          ) : null}

          {analysis.overallVerdict.findings.length > 0 ? (
            <Card title={`AI 検出指摘 (${analysis.overallVerdict.findings.length} 件)`}>
              <Stack gap="xs">
                {analysis.overallVerdict.findings.slice(0, 25).map((f, idx) => (
                  <Callout
                    key={String(idx)}
                    tone={
                      f.severity === 'critical'
                        ? 'danger'
                        : f.severity === 'warning'
                          ? 'warning'
                          : 'neutral'
                    }
                    title={safeShortText(
                      `${f.severity.toUpperCase()}: ${f.title}${f.file ? ` (${f.file})` : ''}`,
                      ORCA_SAFE_LABEL_CHARS
                    )}
                  >
                    <Text size="xs">{truncateForOrca(f.detail, 3_000)}</Text>
                  </Callout>
                ))}
              </Stack>
            </Card>
          ) : null}

          {analysis.summary.fileExplanations.length > 0 ? (
            <Card title="ファイル別のコード変更解説（クリックで差分へ移動）">
              <Stack gap="xs">
                {analysis.summary.fileExplanations.slice(0, 40).map((fe, idx) => (
                  <Box key={`${fe.path}:${idx}`} border radius="sm" padding="xs" gap="xs">
                    <Row justify="between" align="center" wrap gap="xs">
                      <Text size="xs" weight="semibold">
                        {safeShortText(fe.path, 220)}
                      </Text>
                      <Row gap="xs" align="center">
                        <Badge
                          tone={
                            fe.riskLevel === 'high'
                              ? 'danger'
                              : fe.riskLevel === 'medium'
                                ? 'warning'
                                : 'neutral'
                          }
                        >
                          {`リスク: ${fe.riskLevel}`}
                        </Badge>
                        <Button
                          size="xs"
                          variant="ghost"
                          icon="code"
                          onPress={() => {
                            set(selectedDiffFileAtom, fe.path)
                            set(selectedDiffChunkIndexAtom, 0)
                            set(detailTabAtom, 'diff')
                            const target = detail.files.find((df) => df.filename === fe.path)
                            if (target?.patchDeferred) {
                              void ensureDeferredPatchLoaded(detail.summary.key, target)
                            }
                          }}
                        >
                          差分を見る
                        </Button>
                      </Row>
                    </Row>
                    <Text size="xs" weight="medium">
                      {safeShortText(fe.changeSummary, 240)}
                    </Text>
                    <Text size="xs" muted>
                      {truncateForOrca(fe.technicalDetail, 4_000)}
                    </Text>
                  </Box>
                ))}
              </Stack>
            </Card>
          ) : null}
        </>
      ) : (
        <Callout tone="neutral" title="AI 自動チェック未実行" icon="bot">
          <Stack gap="xs">
            <Text size="xs">
              上の「AI チェック実行」ボタンを押すと、Gemini ドライバーが調査計画を立て、Claude（Notion MCP 連携）が関連チケットとコード差分を分析して要約解説・承認可否判定を生成します。
            </Text>
            <Button size="xs" icon="bot" onPress={() => triggerAiCheck(detail.summary.key, false)}>
              今すぐ AI チェックを実行
            </Button>
          </Stack>
        </Callout>
      )}

      <Card title="PR メタ情報">
        <KeyValue
          items={[
            { label: 'リポジトリ', value: detail.summary.repo },
            {
              label: 'ブランチ',
              value: `${detail.summary.headRefName} -> ${detail.summary.baseRefName}`,
              code: true
            },
            { label: '作成者', value: `@${detail.summary.authorLogin}` },
            {
              label: 'Assignees',
              value:
                detail.summary.assignees.length > 0
                  ? detail.summary.assignees.map((a) => `@${a}`).join(', ')
                  : '(未設定)'
            },
            {
              label: 'Notion URL',
              value:
                detail.summary.notionUrls.length > 0
                  ? `${detail.summary.notionUrls.length} 件検出`
                  : 'なし'
            }
          ]}
        />
      </Card>

      <Collapsible title="PR 本文 (Description)" defaultOpen={!analysis}>
        {detail.body.trim() ? (
          <Markdown content={truncateForOrca(detail.body, 10_000)} />
        ) : (
          <Text size="xs" muted>
            (PR 本文の記載なし)
          </Text>
        )}
      </Collapsible>
    </Stack>
  )
}

function DetailDiffTab({
  detail,
  analysis
}: {
  detail: PrDetailData
  analysis: AiPrAnalysisResult | null
}) {
  const selectedPath = read(selectedDiffFileAtom) || detail.files[0]?.filename || ''
  const chunkIndex = read(selectedDiffChunkIndexAtom)
  const loadingPatchFile = read(patchLoadingFileAtom)

  if (detail.files.length === 0) {
    return <EmptyState icon="code" title="変更ファイルがありません" />
  }

  const activeFile: PrChangedFile =
    detail.files.find((f) => f.filename === selectedPath) ?? detail.files[0]
  const safeChunkIdx = Math.min(
    Math.max(0, chunkIndex),
    Math.max(0, activeFile.patchChunks.length - 1)
  )
  const fileExplanation = analysis?.summary.fileExplanations.find(
    (e) => e.path === activeFile.filename
  )

  const selectFile = (file: PrChangedFile) => {
    set(selectedDiffFileAtom, file.filename)
    set(selectedDiffChunkIndexAtom, 0)
    if (file.patchDeferred) {
      void ensureDeferredPatchLoaded(detail.summary.key, file)
    }
  }

  const fileOptions = detail.files
    .filter((f) => f.filename.trim().length > 0)
    .slice(0, 450)
    .map((f) => ({
      value: f.filename,
      label: safeShortText(`${f.filename} (+${f.additions}/-${f.deletions})`, 160)
    }))

  return (
    <Stack gap="sm">
      {fileOptions.length > 0 ? (
        <Select
          label="表示する変更ファイル"
          value={
            fileOptions.some((o) => o.value === activeFile.filename)
              ? activeFile.filename
              : fileOptions[0].value
          }
          options={fileOptions}
          onChange={(v) => {
            const target = detail.files.find((f) => f.filename === v)
            if (target) selectFile(target)
          }}
        />
      ) : null}

      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone="neutral">{activeFile.status}</Badge>
          <Text size="xs" weight="semibold">
            {safeShortText(activeFile.filename, 240)}
          </Text>
          <Text size="xs" muted>
            {`+${activeFile.additions} / -${activeFile.deletions}`}
          </Text>
        </Row>

        <Row gap="xs">
          <Button
            size="xs"
            variant="ghost"
            disabled={detail.files.indexOf(activeFile) <= 0}
            onPress={() => {
              const idx = detail.files.indexOf(activeFile)
              if (idx > 0) selectFile(detail.files[idx - 1])
            }}
          >
            ← 前ファイル
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={detail.files.indexOf(activeFile) >= detail.files.length - 1}
            onPress={() => {
              const idx = detail.files.indexOf(activeFile)
              if (idx < detail.files.length - 1) selectFile(detail.files[idx + 1])
            }}
          >
            次ファイル →
          </Button>
        </Row>
      </Row>

      {fileExplanation ? (
        <Callout
          tone={
            fileExplanation.riskLevel === 'high'
              ? 'danger'
              : fileExplanation.riskLevel === 'medium'
                ? 'warning'
                : 'accent'
          }
          title={safeShortText(
            `AI コード解説: ${fileExplanation.changeSummary}`,
            ORCA_SAFE_LABEL_CHARS
          )}
          icon="lightbulb"
        >
          <Text size="xs">{truncateForOrca(fileExplanation.technicalDetail, 4_000)}</Text>
        </Callout>
      ) : null}

      {activeFile.patchDeferred ? (
        <Box border radius="md" padding="sm" gap="xs">
          {loadingPatchFile === activeFile.filename ? (
            <Row gap="xs" align="center">
              <Spinner label="ファイル差分を取得中" />
              <Text size="xs" muted>
                このファイルの差分パッチを読み込んでいます...
              </Text>
            </Row>
          ) : (
            <Button
              size="xs"
              variant="outline"
              icon="code"
              onPress={() => void ensureDeferredPatchLoaded(detail.summary.key, activeFile)}
            >
              このファイルの差分を読み込む
            </Button>
          )}
        </Box>
      ) : activeFile.patchChunks.length > 0 ? (
        <Stack gap="xs">
          {activeFile.patchChunks.length > 1 ? (
            <Row justify="between" align="center">
              <Text size="xs" muted>
                {`差分チャンク ${safeChunkIdx + 1} / ${activeFile.patchChunks.length}`}
              </Text>
              <Row gap="xs">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={safeChunkIdx <= 0}
                  onPress={() => set(selectedDiffChunkIndexAtom, safeChunkIdx - 1)}
                >
                  前のパート
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={safeChunkIdx >= activeFile.patchChunks.length - 1}
                  onPress={() => set(selectedDiffChunkIndexAtom, safeChunkIdx + 1)}
                >
                  次のパート
                </Button>
              </Row>
            </Row>
          ) : null}

          <CodeView
            code={activeFile.patchChunks[safeChunkIdx]}
            language="diff"
            lineNumbers
            wrap
            maxHeight="lg"
          />
        </Stack>
      ) : (
        <Callout tone="neutral" title="差分パッチなし">
          <Text size="xs">
            {activeFile.patchMissingReason === 'binary_or_large'
              ? 'バイナリファイルまたは差分サイズが非常に大きいため、パッチが省略されています。'
              : '内容の変更がないファイル（リネームのみ等）です。'}
          </Text>
        </Callout>
      )}
    </Stack>
  )
}

function DetailCommentsTab({
  detail,
  analysis,
  busy
}: {
  detail: PrDetailData
  analysis: AiPrAnalysisResult | null
  busy: boolean
}) {
  const unresolvedOnly = read(unresolvedOnlyAtom)
  const generalDraft = read(generalCommentDraftAtom)
  const threadLimit = read(visibleThreadLimitAtom)
  const evalByCommentId = new Map<string, AiCommentEvaluation>(
    (analysis?.commentEvaluations ?? []).map((e) => [e.commentId, e])
  )

  const threads = unresolvedOnly
    ? detail.reviewThreads.filter((t) => !t.isResolved)
    : detail.reviewThreads
  const visibleThreads = threads.slice(0, threadLimit)

  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Switch
          label="未解決スレッドのみ表示"
          checked={unresolvedOnly}
          onChange={(v) => {
            set(unresolvedOnlyAtom, v)
            set(visibleThreadLimitAtom, THREAD_PAGE_STEP)
          }}
        />
        <Text size="xs" muted>
          {`未解決 ${detail.summary.unresolvedThreadCount} / 全 ${detail.reviewThreads.length} スレッド`}
        </Text>
      </Row>

      {visibleThreads.length === 0 ? (
        <Text size="xs" muted>
          該当するインラインレビュースレッドはありません。
        </Text>
      ) : (
        <>
          {visibleThreads.map((thread) => (
            <ReviewThreadCard
              key={thread.id}
              prKey={detail.summary.key}
              thread={thread}
              evalByCommentId={evalByCommentId}
              busy={busy}
            />
          ))}
          {threads.length > threadLimit ? (
            <Button
              size="xs"
              variant="outline"
              onPress={() => set(visibleThreadLimitAtom, threadLimit + THREAD_PAGE_STEP)}
            >
              {`さらにスレッドを表示（残り ${threads.length - threadLimit} 件）`}
            </Button>
          ) : null}
        </>
      )}

      <Separator />

      <Heading level={3}>{`全体コメント (${detail.issueComments.length})`}</Heading>
      {detail.issueComments.slice(-30).map((c) => {
        const ev = evalByCommentId.get(c.id)
        return (
          <Box key={c.id} border radius="md" padding="sm" background="card" gap="xs">
            <Row justify="between" align="center">
              <Badge tone="neutral">{`@${c.authorLogin}`}</Badge>
              <Text size="xs" muted>
                <RelativeTime at={Date.parse(c.createdAt) || Date.now()} format="short" />
              </Text>
            </Row>
            <Markdown content={truncateForOrca(c.body, 6_000)} />
            {ev ? (
              <AiCommentValidityBox
                evaluation={ev}
                onUseDraft={(draft) => set(generalCommentDraftAtom, truncateForOrca(draft, 8_000))}
              />
            ) : null}
          </Box>
        )
      })}

      <Card title="新規コメントを投稿">
        <Stack gap="xs">
          <Textarea
            label="コメント本文"
            labelHidden
            rows={4}
            maxLength={12000}
            value={generalDraft}
            placeholder="PR 全体へのコメントや返信を入力..."
            onChange={(v) => set(generalCommentDraftAtom, v)}
          />
          <Row justify="between" align="center" wrap gap="xs">
            <Button
              size="xs"
              variant="ghost"
              onPress={() => set(generalCommentDraftAtom, formatJapanesePrComment(generalDraft))}
            >
              句点ごとに空行整形
            </Button>
            <Button
              size="xs"
              variant="solid"
              disabled={busy || !generalDraft.trim()}
              onPress={() => handlePostGeneralComment(detail.summary.key)}
            >
              コメントを投稿
            </Button>
          </Row>
        </Stack>
      </Card>
    </Stack>
  )
}

function ReviewThreadCard({
  prKey,
  thread,
  evalByCommentId,
  busy
}: {
  prKey: string
  thread: PrReviewThread
  evalByCommentId: Map<string, AiCommentEvaluation>
  busy: boolean
}) {
  const replyDraft = read(threadReplyDraftsAtom)[thread.id] ?? ''
  const resolveFlag = Boolean(read(threadResolveFlagsAtom)[thread.id])
  const lineNo = thread.line ?? thread.originalLine
  const firstHunk = thread.comments[0]?.diffHunk || ''

  return (
    <Box
      border={thread.isResolved ? true : 'warning'}
      radius="md"
      padding="sm"
      background="card"
      gap="xs"
    >
      <Row justify="between" align="center" wrap gap="xs">
        <Text size="xs" weight="semibold">
          {`${safeShortText(thread.path, 200)}${lineNo ? ` : L${lineNo}` : ''}`}
        </Text>
        <Row gap="xs">
          <Badge tone={thread.isResolved ? 'success' : 'warning'}>
            {thread.isResolved ? 'Resolved' : '未解決'}
          </Badge>
          {thread.isOutdated ? <Badge tone="neutral">Outdated</Badge> : null}
        </Row>
      </Row>

      {firstHunk ? (
        <Collapsible title="対象箇所のコード差分を表示">
          <CodeView code={firstHunk} language="diff" wrap maxHeight="sm" />
        </Collapsible>
      ) : null}

      {thread.comments.slice(-15).map((c) => {
        const ev = evalByCommentId.get(c.id)
        return (
          <Box key={c.id} border radius="sm" padding="xs" gap="xs">
            <Row justify="between" align="center">
              <Badge tone="neutral">{`@${c.authorLogin}`}</Badge>
              <Text size="xs" muted>
                <RelativeTime at={Date.parse(c.createdAt) || Date.now()} format="short" />
              </Text>
            </Row>
            <Markdown content={truncateForOrca(c.body, 6_000)} />
            {ev ? (
              <AiCommentValidityBox
                evaluation={ev}
                onUseDraft={(draft) =>
                  update(threadReplyDraftsAtom, (prev) => ({
                    ...prev,
                    [thread.id]: truncateForOrca(draft, 8_000)
                  }))
                }
              />
            ) : null}
          </Box>
        )
      })}

      <Stack gap="xs">
        <Textarea
          label="スレッドへの返信"
          labelHidden
          rows={3}
          maxLength={12000}
          value={replyDraft}
          placeholder="このスレッドへの返信を入力（送信時に句点ごとの空行ルールで自動整形されます）..."
          onChange={(v) =>
            update(threadReplyDraftsAtom, (prev) => ({
              ...prev,
              [thread.id]: v
            }))
          }
        />
        <Row justify="between" align="center" wrap gap="xs">
          <Checkbox
            label="返信と同時に Resolve する"
            checked={resolveFlag}
            onChange={(checked) =>
              update(threadResolveFlagsAtom, (prev) => ({
                ...prev,
                [thread.id]: checked
              }))
            }
          />
          <Row gap="xs">
            <Button
              size="xs"
              variant="ghost"
              disabled={!replyDraft.trim()}
              onPress={() =>
                update(threadReplyDraftsAtom, (prev) => ({
                  ...prev,
                  [thread.id]: formatJapanesePrComment(replyDraft)
                }))
              }
            >
              整形プレビュー
            </Button>
            <Button
              size="xs"
              variant="solid"
              disabled={busy || !replyDraft.trim()}
              onPress={() => handleReplyThread(prKey, thread.id)}
            >
              返信を送信
            </Button>
          </Row>
        </Row>
      </Stack>
    </Box>
  )
}

function AiCommentValidityBox({
  evaluation,
  onUseDraft
}: {
  evaluation: AiCommentEvaluation
  onUseDraft: (draft: string) => void
}) {
  const badge = commentValidityBadgeInfo(evaluation.validity)
  return (
    <Box border={badge.tone} radius="sm" padding="xs" background="muted" gap="xs">
      <Row justify="between" align="center" wrap gap="xs">
        <Badge tone={badge.tone}>{`🤖 AI妥当性: ${badge.label}`}</Badge>
        {evaluation.draftReply ? (
          <Button
            size="xs"
            variant="outline"
            icon="edit"
            onPress={() => onUseDraft(evaluation.draftReply)}
          >
            AI 返信案をセット
          </Button>
        ) : null}
      </Row>
      <Text size="xs">{truncateForOrca(evaluation.rationale, 4_000)}</Text>
      {evaluation.suggestedAction ? (
        <Text size="xs" weight="medium">
          {`推奨アクション: ${truncateForOrca(evaluation.suggestedAction, 2_000)}`}
        </Text>
      ) : null}
    </Box>
  )
}

function DetailSubmitReviewTab({
  detail,
  analysis,
  busy
}: {
  detail: PrDetailData
  analysis: AiPrAnalysisResult | null
  busy: boolean
}) {
  const isAuthor = detail.summary.roles.isAuthor
  const reviewEvent = isAuthor ? 'COMMENT' : read(reviewEventAtom)
  const reviewBody = read(reviewBodyDraftAtom)

  return (
    <Stack gap="sm">
      {isAuthor ? (
        <Callout tone="warning" title="自分が作成した PR です" icon="info">
          <Text size="xs">
            GitHub の仕様上、自分の PR に対する Approve / Request Changes はできません（Comment のみ送信可能）。
          </Text>
        </Callout>
      ) : null}

      {analysis ? (
        <Callout
          tone={verdictBadgeInfo(analysis.overallVerdict.verdict).tone}
          title={safeShortText(
            `AI 推奨判断: ${verdictBadgeInfo(analysis.overallVerdict.verdict).label}`,
            ORCA_SAFE_LABEL_CHARS
          )}
          icon="bot"
        >
          <Stack gap="xs">
            <Text size="xs">{safeShortText(analysis.overallVerdict.headline, 300)}</Text>
            {analysis.overallVerdict.suggestedReviewBody ? (
              <Button
                size="xs"
                variant="outline"
                icon="edit"
                onPress={() => {
                  set(
                    reviewEventAtom,
                    isAuthor ? 'COMMENT' : analysis.overallVerdict.suggestedReviewEvent
                  )
                  set(
                    reviewBodyDraftAtom,
                    truncateForOrca(analysis.overallVerdict.suggestedReviewBody, 8_000)
                  )
                }}
              >
                AI の推奨判定とレビューコメント下書きを挿入
              </Button>
            ) : null}
          </Stack>
        </Callout>
      ) : null}

      <Card title="GitHub レビューを送信（手動確認後に送信）">
        <Stack gap="sm">
          <RadioGroup
            label="レビュー種別"
            value={reviewEvent}
            options={[
              {
                value: 'APPROVE',
                label: 'Approve (承認)',
                disabled: isAuthor
              },
              {
                value: 'REQUEST_CHANGES',
                label: 'Request Changes (修正依頼)',
                disabled: isAuthor
              },
              {
                value: 'COMMENT',
                label: 'Comment (コメントのみ)'
              }
            ]}
            onChange={(v) => {
              if (!isAuthor) {
                set(reviewEventAtom, v as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT')
              }
            }}
          />

          <Field
            label="レビューコメント"
            description="日本語の複数文は送信時に句点「。」ごとに 1 行の空行が自動挿入されます。"
          >
            <Textarea
              label="レビュー本文"
              labelHidden
              rows={6}
              maxLength={12000}
              value={reviewBody}
              placeholder="レビューコメントを入力（Approve の場合は空欄でも送信可能）..."
              onChange={(v) => set(reviewBodyDraftAtom, v)}
            />
          </Field>

          <Row justify="between" align="center" wrap gap="xs">
            <Button
              size="xs"
              variant="ghost"
              disabled={!reviewBody.trim()}
              onPress={() => set(reviewBodyDraftAtom, formatJapanesePrComment(reviewBody))}
            >
              整形プレビュー
            </Button>
            <Button
              size="sm"
              variant="solid"
              tone={
                reviewEvent === 'APPROVE'
                  ? 'success'
                  : reviewEvent === 'REQUEST_CHANGES'
                    ? 'danger'
                    : 'accent'
              }
              icon="check"
              disabled={busy || (reviewEvent !== 'APPROVE' && !reviewBody.trim())}
              onPress={() => handleSubmitReview(detail.summary.key, isAuthor)}
            >
              {`レビューを送信 (${reviewEvent})`}
            </Button>
          </Row>
        </Stack>
      </Card>
    </Stack>
  )
}

function CreatePrForm({
  snapshot,
  busy
}: {
  snapshot: DashboardSnapshot
  busy: boolean
}) {
  const wtId = read(createWorktreeIdAtom)
  const repo = read(createRepoAtom)
  const headBranch = read(createHeadBranchAtom)
  const baseBranch = read(createBaseBranchAtom)
  const title = read(createTitleAtom)
  const notionUrl = read(createNotionUrlAtom)
  const body = read(createBodyAtom)
  const isDraft = read(createIsDraftAtom)
  const pushFirst = read(createPushFirstAtom)
  const presetId = read(createPresetIdAtom)

  const matchingPresets = matchingPresetsForRepo(snapshot.presets, repo)
  const safePresetValue = matchingPresets.some((p) => p.id === presetId) ? presetId : 'none'
  const presetOptions = [
    { value: 'none', label: '(指定しない — あとからワンクリック設定も可能)' },
    ...matchingPresets.map((p) => ({
      value: p.id,
      label: safeShortText(`${p.label}: ${p.reviewers.join(', ')}`, 140)
    }))
  ]

  const worktreeOptions = [
    { value: 'manual', label: '(手動でブランチ・リポジトリを指定)' },
    ...snapshot.worktrees
      .filter((w) => w.workspaceId.trim().length > 0)
      .slice(0, 200)
      .map((w) => ({
        value: w.workspaceId,
        label: safeShortText(`${w.name} (${w.branch}${w.repo ? ` · ${w.repo}` : ''})`, 140)
      }))
  ]

  return (
    <Stack gap="sm">
      <Callout tone="accent" title="自動アサイン有効" icon="agent">
        <Text size="xs">
          {`作成した PR には自分（${
            snapshot.viewerLogin ? `@${snapshot.viewerLogin}` : '@me'
          }）が自動で Assignee にセットされます。`}
        </Text>
      </Callout>

      <Card title="新規 Pull Request を作成">
        <Stack gap="sm">
          {snapshot.worktrees.length > 0 ? (
            <Select
              label="対象 Orca Worktree"
              value={worktreeOptions.some((o) => o.value === wtId) ? wtId : 'manual'}
              options={worktreeOptions}
              onChange={(v) => {
                set(createWorktreeIdAtom, v)
                const found = snapshot.worktrees.find((w) => w.workspaceId === v)
                if (found) {
                  if (found.repo && found.repo !== repo) {
                    set(createRepoAtom, found.repo)
                    set(createPresetIdAtom, 'none')
                  }
                  set(createHeadBranchAtom, found.branch)
                }
              }}
            />
          ) : null}

          <Input
            label="対象リポジトリ (owner/repo)"
            value={repo}
            placeholder="owner/repo"
            onChange={(v) => {
              set(createRepoAtom, v)
              set(createPresetIdAtom, 'none')
            }}
          />

          <Row gap="xs" wrap>
            <Input
              label="Head ブランチ"
              value={headBranch}
              placeholder="feature/my-branch"
              onChange={(v) => set(createHeadBranchAtom, v)}
            />
            <Input
              label="Base ブランチ"
              value={baseBranch}
              placeholder="main"
              onChange={(v) => set(createBaseBranchAtom, v)}
            />
          </Row>

          <Input
            label="PR タイトル"
            value={title}
            maxLength={256}
            placeholder="変更内容が分かる簡潔なタイトル"
            onChange={(v) => set(createTitleAtom, v)}
          />

          <Input
            label="関連 Notion チケット URL"
            value={notionUrl}
            placeholder="https://www.notion.so/..."
            onChange={(v) => set(createNotionUrlAtom, v)}
          />

          <Textarea
            label="PR 本文"
            rows={5}
            maxLength={12000}
            value={body}
            placeholder="変更の目的・背景・確認手順など..."
            onChange={(v) => set(createBodyAtom, v)}
          />

          <Select
            label="同時にセットする指定レビュアー（任意）"
            value={safePresetValue}
            options={presetOptions}
            onChange={(v) => set(createPresetIdAtom, v)}
          />

          <Switch
            label="作成前に現在の Worktree ブランチを origin へ git push する"
            checked={pushFirst}
            onChange={(v) => set(createPushFirstAtom, v)}
          />

          <Switch
            label="Draft PR として作成する"
            checked={isDraft}
            onChange={(v) => set(createIsDraftAtom, v)}
          />

          <Button
            variant="solid"
            tone="accent"
            icon="rocket"
            disabled={busy || !repo.trim() || !headBranch.trim() || !title.trim()}
            onPress={handleCreatePr}
          >
            PR を作成（自分を自動アサイン）
          </Button>
        </Stack>
      </Card>
    </Stack>
  )
}

function PresetsAndNotificationsScreen({
  snapshot,
  busy
}: {
  snapshot: DashboardSnapshot
  busy: boolean
}) {
  const editId = read(presetEditIdAtom)
  const repo = read(presetRepoAtom)
  const label = read(presetLabelAtom)
  const reviewers = read(presetReviewersAtom)

  return (
    <Stack gap="sm">
      <Card
        title="リポジトリ別ワンクリック・レビュアー設定"
        description="自分の PR で毎回レビュー依頼する複数メンバーをリポジトリ単位で登録しておくと、ボタン1つで一括セットできます。"
      >
        <Stack gap="xs">
          {snapshot.monitoredRepos.length > 0 ? (
            <Row gap="xs" wrap align="center">
              <Text size="xs" muted>
                候補から選択:
              </Text>
              {snapshot.monitoredRepos.slice(0, 8).map((r) => (
                <Button key={r} size="xs" variant="ghost" onPress={() => set(presetRepoAtom, r)}>
                  {r}
                </Button>
              ))}
              <Button size="xs" variant="ghost" onPress={() => set(presetRepoAtom, '*')}>
                * (全リポジトリ共通)
              </Button>
            </Row>
          ) : null}

          <Input
            label="対象リポジトリ (owner/repo または *)"
            value={repo}
            placeholder="owner/repo"
            onChange={(v) => set(presetRepoAtom, v)}
          />

          <Input
            label="ボタン表示名"
            value={label}
            maxLength={80}
            placeholder="例: チーム必須レビュアー / Backend組"
            onChange={(v) => set(presetLabelAtom, v)}
          />

          <Input
            label="レビュアー一覧（カンマ区切りの GitHub ID または org/team）"
            value={reviewers}
            placeholder="alice, bob, charlie"
            onChange={(v) => set(presetReviewersAtom, v)}
          />

          <Row gap="xs">
            <Button size="sm" variant="solid" icon="add" disabled={busy} onPress={handleSavePreset}>
              {editId ? 'プリセットを更新' : 'プリセットを登録'}
            </Button>
            {editId ? (
              <Button
                size="sm"
                variant="ghost"
                onPress={() => {
                  set(presetEditIdAtom, '')
                  set(presetReviewersAtom, '')
                }}
              >
                キャンセル
              </Button>
            ) : null}
          </Row>

          {snapshot.presets.length > 0 ? (
            <Stack gap="xs">
              <Separator />
              <Text size="xs" weight="semibold">
                {`登録済みプリセット (${snapshot.presets.length})`}
              </Text>
              {snapshot.presets.map((p) => (
                <Box key={p.id} border radius="sm" padding="xs" gap="xs">
                  <Row justify="between" align="center" wrap gap="xs">
                    <Row gap="xs" align="center" wrap>
                      <Badge tone="accent">{p.repo}</Badge>
                      <Text size="xs" weight="semibold">
                        {safeShortText(p.label, 80)}
                      </Text>
                    </Row>
                    <Row gap="xs">
                      <Button
                        size="xs"
                        variant="ghost"
                        icon="edit"
                        onPress={() => {
                          set(presetEditIdAtom, p.id)
                          set(presetRepoAtom, p.repo)
                          set(presetLabelAtom, p.label)
                          set(presetReviewersAtom, p.reviewers.join(', '))
                        }}
                      >
                        編集
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        tone="danger"
                        icon="delete"
                        disabled={busy}
                        onPress={() => handleDeletePreset(p.id)}
                      >
                        削除
                      </Button>
                    </Row>
                  </Row>
                  <Text size="xs" muted>
                    {`メンバー: ${p.reviewers.map((r) => `@${r}`).join(', ')}`}
                  </Text>
                </Box>
              ))}
            </Stack>
          ) : null}
        </Stack>
      </Card>

      <Card
        title={`通知・アクティビティ履歴 (未読 ${snapshot.unreadTotal} 件)`}
        description="コメント追加・承認 (Approved)・変更要求・AI 判定アラートの履歴です。"
      >
        <Stack gap="xs">
          {snapshot.notifications.length === 0 ? (
            <Text size="xs" muted>
              まだ通知履歴はありません。
            </Text>
          ) : (
            snapshot.notifications.slice(0, 30).map((n) => (
              <Box
                key={n.id}
                border={n.read ? true : 'accent'}
                radius="sm"
                padding="xs"
                background={n.read ? 'none' : 'card'}
                gap="xs"
              >
                <Row justify="between" align="center" wrap gap="xs">
                  <Row gap="xs" align="center" wrap>
                    {!n.read ? <Badge tone="warning">未読</Badge> : null}
                    <Badge
                      tone={
                        n.kind === 'approved'
                          ? 'success'
                          : n.kind === 'changes_requested'
                            ? 'danger'
                            : 'accent'
                      }
                    >
                      {`${n.repo} #${n.prNumber}`}
                    </Badge>
                  </Row>
                  <Text size="xs" muted>
                    <RelativeTime at={n.createdAt} format="short" />
                  </Text>
                </Row>
                <Text size="xs" weight={n.read ? 'regular' : 'semibold'}>
                  {safeShortText(n.summary, 240)}
                </Text>
                <Row justify="between" align="center">
                  <Text size="xs" muted truncate>
                    {safeShortText(n.prTitle, 160)}
                  </Text>
                  <Button size="xs" variant="ghost" onPress={() => openPrDetail(n.prKey)}>
                    PR を開く
                  </Button>
                </Row>
              </Box>
            ))
          )}
        </Stack>
      </Card>
    </Stack>
  )
}
