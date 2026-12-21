import type { OrcaWorkerApi } from 'orca/worker'
import { AiOrchestrator } from './ai-orchestrator'
import {
  defaultCommandRunner,
  parseRepositorySettingList,
  parseReviewerList,
  type CommandRunner
} from './exec'
import { GitHubClient } from './github'
import { formatJapanesePrComment, safeShortText, utf8ByteLength } from './japanese-format'
import './protocol'
import {
  buildAiSignature,
  computeStatusBarState,
  decoratePrCardsWithState,
  evaluatePrStateTransitions,
  type PersistedTrackerState
} from './state-diff'
import type {
  AiJobStage,
  AiJobState,
  AiPrAnalysisResult,
  DashboardSnapshot,
  NotionTicketSummary,
  NotificationItem,
  PluginSettingsValues,
  PrChangedFile,
  PrDetailData,
  PrSummaryCard,
  RepoReviewerPreset,
  WorktreeBranchCandidate
} from './types'

const STORAGE_KEYS = {
  VIEWER: 'prReviews.viewerLogin',
  REPOS: 'prReviews.monitoredRepos',
  PRS: 'prReviews.prs',
  PRESETS: 'prReviews.presets',
  NOTIFICATIONS: 'prReviews.notifications',
  ANALYSES: 'prReviews.analyses',
  NOTION_CACHE: 'prReviews.notionCache',
  TRACKER: 'prReviews.tracker',
  LAST_SYNCED_AT: 'prReviews.lastSyncedAt'
} as const

// IPC 応答 1 MiB 上限に対して余裕を持たせるパッチ同梱予算
const DETAIL_PATCH_BUDGET_BYTES = 420_000
const MAX_CACHED_DETAILS = 25
const MAX_STORED_ANALYSES = 80
const MAX_NOTION_CACHE_ENTRIES = 120

let injectedTestRunner: CommandRunner | null = null
let disableBackgroundTimersForTest = false

export function __setWorkerTestConfig(options: {
  runner?: CommandRunner | null
  disableTimers?: boolean
}): void {
  injectedTestRunner = options.runner ?? null
  disableBackgroundTimersForTest = options.disableTimers ?? false
}

let activeTeardown: (() => void) | null = null

export function deactivate(): void {
  activeTeardown?.()
  activeTeardown = null
}

export default function activate(orca: OrcaWorkerApi): void {
  activeTeardown?.()

  const runner: CommandRunner = (spec) => (injectedTestRunner ?? defaultCommandRunner)(spec)
  const gh = new GitHubClient(runner)
  const ai = new AiOrchestrator(runner)

  const abortController = new AbortController()
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let initialTimer: ReturnType<typeof setTimeout> | null = null
  let currentPollIntervalSec = 180

  let isSyncing = false
  let syncError: string | null = null
  let syncInFlight: Promise<DashboardSnapshot> | null = null

  // 長時間ジョブ完了時の stale read-modify-write を防ぐための直列化ロック
  let storageMutex: Promise<void> = Promise.resolve()
  function withStorageLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = storageMutex.then(fn, fn)
    storageMutex = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  let cachedWorktrees: WorktreeBranchCandidate[] = []
  let cachedDiscoveredRepos: string[] = []

  const detailCache = new Map<string, PrDetailData>()
  const activeJobs: Record<string, AiJobState> = {}
  const aiQueue: { prKey: string; refreshNotion: boolean }[] = []
  let isProcessingAiQueue = false

  function putDetailCache(prKey: string, detail: PrDetailData): void {
    detailCache.delete(prKey)
    detailCache.set(prKey, detail)
    while (detailCache.size > MAX_CACHED_DETAILS) {
      const oldest = detailCache.keys().next().value
      if (!oldest) break
      detailCache.delete(oldest)
    }
  }

  async function readSettings(): Promise<PluginSettingsValues> {
    const raw = await orca.settings.get()
    const analyst = raw.analystCli === 'codex' ? 'codex' : 'claude'
    return {
      repositories: typeof raw.repositories === 'string' ? raw.repositories : '',
      autoDiscoverOrcaProjects:
        typeof raw.autoDiscoverOrcaProjects === 'boolean' ? raw.autoDiscoverOrcaProjects : true,
      pollIntervalSeconds:
        typeof raw.pollIntervalSeconds === 'number' && raw.pollIntervalSeconds >= 60
          ? raw.pollIntervalSeconds
          : 180,
      autoAssignSelf: typeof raw.autoAssignSelf === 'boolean' ? raw.autoAssignSelf : true,
      desktopNotifications:
        typeof raw.desktopNotifications === 'boolean' ? raw.desktopNotifications : true,
      autoAiCheck: typeof raw.autoAiCheck === 'boolean' ? raw.autoAiCheck : true,
      analystCli: analyst,
      notionToolPrefix:
        typeof raw.notionToolPrefix === 'string' && raw.notionToolPrefix.trim()
          ? raw.notionToolPrefix.trim()
          : 'mcp__claude_ai_Notion__',
      aiTimeoutSeconds:
        typeof raw.aiTimeoutSeconds === 'number' && raw.aiTimeoutSeconds >= 60
          ? raw.aiTimeoutSeconds
          : 300
    }
  }

  async function readStoredJson<T>(key: string, fallback: T): Promise<T> {
    const val = await orca.storage.get(key)
    return val !== null && val !== undefined ? (val as unknown as T) : fallback
  }

  async function discoverWorktreesAndProjects(settings: PluginSettingsValues): Promise<{
    repos: string[]
    worktrees: WorktreeBranchCandidate[]
    focusedWorkspaceId: string | null
  }> {
    const repoSet = new Map<string, string>()
    for (const r of parseRepositorySettingList(settings.repositories)) {
      repoSet.set(r.toLowerCase(), r)
    }

    const pathToRepo = new Map<string, string | null>()
    const resolveCachedRepo = async (fsPath: string): Promise<string | null> => {
      if (pathToRepo.has(fsPath)) return pathToRepo.get(fsPath) ?? null
      const repo = await gh.resolveRepoFromLocalPath(fsPath)
      pathToRepo.set(fsPath, repo)
      return repo
    }

    if (settings.autoDiscoverOrcaProjects && orca.host.has('project.list')) {
      try {
        const projRes = await orca.host.call('project.list')
        for (const p of projRes.projects) {
          if (p.kind !== 'git' || (p.hostId && p.hostId !== 'local') || !p.path) continue
          const repo = await resolveCachedRepo(p.path)
          if (repo && !repoSet.has(repo.toLowerCase())) {
            repoSet.set(repo.toLowerCase(), repo)
          }
        }
      } catch {
        // プロジェクト一覧取得に失敗しても明示設定リポジトリで動作を継続する
      }
    }

    const worktrees: WorktreeBranchCandidate[] = []
    if (orca.host.has('workspace.list')) {
      try {
        const wsRes = await orca.host.call('workspace.list')
        for (const ws of wsRes.workspaces) {
          if (ws.kind !== 'worktree' || !ws.branch || !ws.path) continue
          if (ws.hostId && ws.hostId !== 'local') continue
          const cleanBranch = ws.branch.replace(/^refs\/heads\//, '')
          const repo = await resolveCachedRepo(ws.path)
          if (settings.autoDiscoverOrcaProjects && repo && !repoSet.has(repo.toLowerCase())) {
            repoSet.set(repo.toLowerCase(), repo)
          }
          worktrees.push({
            workspaceId: ws.id,
            name: ws.name,
            path: ws.path,
            branch: cleanBranch,
            repo
          })
        }
      } catch {
        // Worktree 一覧が取得できない環境でもダッシュボード表示は維持する
      }
    }

    let focusedWorkspaceId: string | null = null
    if (orca.host.has('workspace.readContext')) {
      try {
        const ctx = await orca.host.call('workspace.readContext')
        focusedWorkspaceId = ctx?.workspaceId ?? null
      } catch {
        focusedWorkspaceId = null
      }
    }

    cachedWorktrees = worktrees
    cachedDiscoveredRepos = Array.from(repoSet.values())

    return {
      repos: cachedDiscoveredRepos,
      worktrees,
      focusedWorkspaceId
    }
  }

  async function updateStatusBarFromState(
    prs: PrSummaryCard[],
    notifications: NotificationItem[]
  ): Promise<void> {
    if (!orca.host.has('statusBar.update')) return
    const runningJobsCount = Object.values(activeJobs).filter(
      (j) => j.stage !== 'completed' && j.stage !== 'failed'
    ).length
    const bar = computeStatusBarState({
      prs,
      notifications,
      activeJobsCount: runningJobsCount
    })
    try {
      await orca.host.call('statusBar.update', {
        id: 'pr-status',
        text: bar.text,
        icon: bar.icon,
        tone: bar.tone,
        tooltip: bar.tooltip,
        visible: true
      })
    } catch {
      // ヘッドレス検証時などステータスバー非対応環境では無視する
    }
  }

  async function buildSnapshot(options?: { refreshWorktrees?: boolean }): Promise<DashboardSnapshot> {
    const settings = await readSettings()
    const [
      viewerLogin,
      storedRepos,
      rawPrs,
      presets,
      notifications,
      analyses,
      lastSyncedAt
    ] = await Promise.all([
      readStoredJson<string | null>(STORAGE_KEYS.VIEWER, null),
      readStoredJson<string[]>(STORAGE_KEYS.REPOS, []),
      readStoredJson<PrSummaryCard[]>(STORAGE_KEYS.PRS, []),
      readStoredJson<RepoReviewerPreset[]>(STORAGE_KEYS.PRESETS, []),
      readStoredJson<NotificationItem[]>(STORAGE_KEYS.NOTIFICATIONS, []),
      readStoredJson<Record<string, AiPrAnalysisResult>>(STORAGE_KEYS.ANALYSES, {}),
      readStoredJson<number | null>(STORAGE_KEYS.LAST_SYNCED_AT, null)
    ])

    let worktrees = cachedWorktrees
    let focusedWorkspaceId: string | null = null
    let monitoredRepos = storedRepos.length > 0 ? storedRepos : cachedDiscoveredRepos

    if (options?.refreshWorktrees) {
      const discovered = await discoverWorktreesAndProjects(settings)
      worktrees = discovered.worktrees
      focusedWorkspaceId = discovered.focusedWorkspaceId
      if (discovered.repos.length > 0 || storedRepos.length === 0) {
        monitoredRepos = discovered.repos
      }
    } else if (orca.host.has('workspace.readContext')) {
      try {
        const ctx = await orca.host.call('workspace.readContext')
        focusedWorkspaceId = ctx?.workspaceId ?? null
      } catch {
        focusedWorkspaceId = null
      }
    }

    const prs = decoratePrCardsWithState(rawPrs, notifications, analyses, activeJobs)
    const unreadTotal = notifications.filter((n) => !n.read).length

    await updateStatusBarFromState(prs, notifications)

    return {
      viewerLogin,
      monitoredRepos,
      prs,
      presets,
      notifications,
      unreadTotal,
      activeJobs: Object.values(activeJobs),
      worktrees,
      focusedWorkspaceId,
      lastSyncedAt,
      isSyncing,
      syncError,
      settings
    }
  }

  async function notifyDesktop(
    settings: PluginSettingsValues,
    title: string,
    body: string
  ): Promise<void> {
    if (!settings.desktopNotifications || !orca.host.has('notifications.show')) return
    try {
      await orca.host.call('notifications.show', {
        title: safeShortText(title, 120),
        body: safeShortText(body, 240)
      })
    } catch {
      // 通知権限がない環境でも処理を止めない
    }
  }

  async function syncFromGitHub(options?: { forceFresh?: boolean }): Promise<DashboardSnapshot> {
    if (syncInFlight) {
      if (!options?.forceFresh) return await syncInFlight
      await syncInFlight.catch(() => {})
    }

    syncInFlight = (async () => {
      isSyncing = true
      syncError = null
      try {
        const settings = await readSettings()
        const discovered = await discoverWorktreesAndProjects(settings)
        // リポジトリ未指定のフォールバック全体検索では意図しない外部リポジトリへの自動書き込み・AI 送信を抑止する
        const allowAutoActions = discovered.repos.length > 0
        const { viewerLogin, prs: fetchedPrs } = await gh.fetchPullRequests(discovered.repos)

        // 更新された PR の古い詳細キャッシュを無効化する
        for (const pr of fetchedPrs) {
          const cached = detailCache.get(pr.key)
          if (
            cached &&
            (cached.summary.headRefOid !== pr.headRefOid ||
              cached.summary.updatedAt !== pr.updatedAt)
          ) {
            detailCache.delete(pr.key)
          }
        }

        const preTracker = await readStoredJson<PersistedTrackerState>(STORAGE_KEYS.TRACKER, {
          initialized: false,
          seenByPr: {}
        })
        const preAnalyses = await readStoredJson<Record<string, AiPrAnalysisResult>>(
          STORAGE_KEYS.ANALYSES,
          {}
        )

        const preDiff = evaluatePrStateTransitions({
          previous: preTracker,
          prs: fetchedPrs,
          viewerLogin,
          autoAssignSelf: settings.autoAssignSelf,
          autoAiCheck: settings.autoAiCheck,
          allowAutoActions,
          existingAnalyses: preAnalyses
        })

        const succeededAutoAssignKeys = new Set<string>()
        const autoAssignedNotifications: NotificationItem[] = []
        for (const targetPr of preDiff.prsToAutoAssign) {
          try {
            await gh.assignSelf(targetPr.key)
            succeededAutoAssignKeys.add(targetPr.key)
            if (!targetPr.assignees.includes(viewerLogin)) {
              targetPr.assignees = [...targetPr.assignees, viewerLogin]
              targetPr.roles.isAssigned = true
            }
            autoAssignedNotifications.push({
              id: `notif:${targetPr.key}:auto_assign:${Date.now()}`,
              prKey: targetPr.key,
              repo: targetPr.repo,
              prNumber: targetPr.number,
              prTitle: targetPr.title,
              kind: 'auto_assigned',
              actor: viewerLogin,
              summary: `自分の PR に @${viewerLogin} を自動アサインした`,
              createdAt: Date.now(),
              read: true
            })
          } catch (err) {
            orca.log(
              `自動アサインエラー (${targetPr.key}): ${safeShortText(err instanceof Error ? err.message : String(err))}`
            )
          }
        }

        const committedDiff = await withStorageLock(async () => {
          const [latestTracker, latestNotifications, latestAnalyses] = await Promise.all([
            readStoredJson<PersistedTrackerState>(STORAGE_KEYS.TRACKER, {
              initialized: false,
              seenByPr: {}
            }),
            readStoredJson<NotificationItem[]>(STORAGE_KEYS.NOTIFICATIONS, []),
            readStoredJson<Record<string, AiPrAnalysisResult>>(STORAGE_KEYS.ANALYSES, {})
          ])

          const diff = evaluatePrStateTransitions({
            previous: latestTracker,
            prs: fetchedPrs,
            viewerLogin,
            autoAssignSelf: settings.autoAssignSelf,
            autoAiCheck: settings.autoAiCheck,
            allowAutoActions,
            existingAnalyses: latestAnalyses
          })

          for (const key of succeededAutoAssignKeys) {
            if (diff.nextTracker.seenByPr[key]) {
              diff.nextTracker.seenByPr[key] = {
                ...diff.nextTracker.seenByPr[key],
                autoAssignedAttempted: true
              }
            }
          }

          const mergedNotifications = [
            ...diff.newNotifications,
            ...autoAssignedNotifications,
            ...latestNotifications
          ].slice(0, 120)

          await Promise.all([
            orca.storage.set(STORAGE_KEYS.VIEWER, viewerLogin),
            orca.storage.set(STORAGE_KEYS.REPOS, discovered.repos),
            orca.storage.set(STORAGE_KEYS.PRS, fetchedPrs),
            orca.storage.set(STORAGE_KEYS.TRACKER, diff.nextTracker),
            orca.storage.set(STORAGE_KEYS.NOTIFICATIONS, mergedNotifications),
            orca.storage.set(STORAGE_KEYS.LAST_SYNCED_AT, Date.now())
          ])

          return diff
        })

        for (const notif of committedDiff.newNotifications.slice(0, 5)) {
          await notifyDesktop(
            settings,
            `PR #${notif.prNumber} (${notif.repo})`,
            `${notif.summary}: ${notif.prTitle}`
          )
        }

        for (const pr of committedDiff.prsNeedingAiCheck) {
          enqueueAiCheck(pr.key, false)
        }

        isSyncing = false
        const snapshot = await buildSnapshot({ refreshWorktrees: false })
        orca.panels.post('dashboard.updated', { snapshot })
        return snapshot
      } catch (err) {
        isSyncing = false
        syncError = safeShortText(err instanceof Error ? err.message : String(err), 420)
        orca.log(`GitHub 同期失敗: ${syncError}`)
        const snapshot = await buildSnapshot({ refreshWorktrees: false })
        orca.panels.post('dashboard.updated', { snapshot })
        return snapshot
      } finally {
        syncInFlight = null
      }
    })()

    return await syncInFlight
  }

  function enqueueAiCheck(prKey: string, refreshNotion: boolean): AiJobState {
    const existing = activeJobs[prKey]
    if (existing && existing.stage !== 'completed' && existing.stage !== 'failed') {
      return existing
    }

    const now = Date.now()
    const job: AiJobState = {
      jobId: `ai:${prKey}:${now}`,
      prKey,
      stage: 'queued',
      stageLabel: 'バックグラウンド AI キュー待機中...',
      startedAt: now,
      updatedAt: now
    }
    activeJobs[prKey] = job

    if (!aiQueue.some((q) => q.prKey === prKey)) {
      aiQueue.push({ prKey, refreshNotion })
    }
    void drainAiQueue()
    return job
  }

  async function publishJobProgress(
    prKey: string,
    stage: AiJobStage,
    stageLabel: string,
    extra?: { error?: string; analysis?: AiPrAnalysisResult | null }
  ): Promise<void> {
    const current = activeJobs[prKey]
    if (!current) return
    const safeLabel = safeShortText(stageLabel, 220)
    const safeErr = extra?.error ? safeShortText(extra.error, 400) : undefined
    const updated: AiJobState = {
      ...current,
      stage,
      stageLabel: safeLabel,
      updatedAt: Date.now(),
      ...(safeErr ? { error: safeErr } : {})
    }
    activeJobs[prKey] = updated
    const snapshot = await buildSnapshot({ refreshWorktrees: false })
    orca.panels.post('ai.jobUpdated', {
      job: updated,
      analysis: extra?.analysis ?? null,
      snapshot
    })
  }

  async function drainAiQueue(): Promise<void> {
    if (isProcessingAiQueue) return
    isProcessingAiQueue = true

    try {
      while (aiQueue.length > 0 && !abortController.signal.aborted) {
        const next = aiQueue.shift()
        if (!next) break

        let detailForFailure: PrDetailData | null = null
        try {
          const settings = await readSettings()
          await publishJobProgress(next.prKey, 'fetching_notion', 'PR 詳細と差分を取得中...')
          const detail = await gh.fetchPullRequestDetail(next.prKey)
          detailForFailure = detail
          putDetailCache(next.prKey, detail)

          const [viewerLogin, notionCacheSnapshot] = await Promise.all([
            readStoredJson<string>(STORAGE_KEYS.VIEWER, ''),
            readStoredJson<Record<string, NotionTicketSummary>>(STORAGE_KEYS.NOTION_CACHE, {})
          ])

          const { result, updatedNotionCache } = await ai.analyzePullRequest({
            detail,
            viewerLogin,
            settings,
            cachedNotionByUrl: notionCacheSnapshot,
            refreshNotion: next.refreshNotion,
            signal: abortController.signal,
            onProgress: (stage, label) => {
              void publishJobProgress(next.prKey, stage, label)
            }
          })

          const verdictLabel = formatVerdictBadgeLabel(result.overallVerdict.verdict)
          const shouldAlertUnread =
            result.overallVerdict.verdict === 'critical_defect' ||
            result.overallVerdict.verdict === 'not_approvable' ||
            result.commentEvaluations.some((c) => c.validity === 'valid_must_fix')

          const actorLabel =
            settings.analystCli === 'codex' ? 'Gemini×Codex' : 'Gemini×Claude'

          await withStorageLock(async () => {
            const [latestAnalyses, latestNotion, latestTracker, latestNotifications] =
              await Promise.all([
                readStoredJson<Record<string, AiPrAnalysisResult>>(STORAGE_KEYS.ANALYSES, {}),
                readStoredJson<Record<string, NotionTicketSummary>>(STORAGE_KEYS.NOTION_CACHE, {}),
                readStoredJson<PersistedTrackerState>(STORAGE_KEYS.TRACKER, {
                  initialized: true,
                  seenByPr: {}
                }),
                readStoredJson<NotificationItem[]>(STORAGE_KEYS.NOTIFICATIONS, [])
              ])

            const mergedAnalyses = pruneRecordByTimestamp(
              { ...latestAnalyses, [next.prKey]: result },
              (v) => v.analyzedAt,
              MAX_STORED_ANALYSES
            )

            const mergedNotion = pruneRecordByTimestamp(
              { ...latestNotion, ...updatedNotionCache },
              (v) => v.fetchedAt,
              MAX_NOTION_CACHE_ENTRIES
            )

            if (latestTracker.seenByPr[next.prKey]) {
              latestTracker.seenByPr[next.prKey] = {
                ...latestTracker.seenByPr[next.prKey],
                lastAiSignature: buildAiSignature(detail.summary)
              }
            }

            const aiNotification: NotificationItem = {
              id: `notif:${next.prKey}:ai:${Date.now()}`,
              prKey: next.prKey,
              repo: detail.summary.repo,
              prNumber: detail.summary.number,
              prTitle: detail.summary.title,
              kind: 'ai_verdict',
              actor: actorLabel,
              summary: `AI判定 [${verdictLabel}]: ${result.overallVerdict.headline}`,
              createdAt: Date.now(),
              read: !shouldAlertUnread
            }

            await Promise.all([
              orca.storage.set(STORAGE_KEYS.ANALYSES, mergedAnalyses),
              orca.storage.set(STORAGE_KEYS.NOTION_CACHE, mergedNotion),
              orca.storage.set(STORAGE_KEYS.TRACKER, latestTracker),
              orca.storage.set(
                STORAGE_KEYS.NOTIFICATIONS,
                [aiNotification, ...latestNotifications].slice(0, 120)
              )
            ])
          })

          if (shouldAlertUnread) {
            await notifyDesktop(
              settings,
              `AI チェック要確認: PR #${detail.summary.number}`,
              `[${verdictLabel}] ${result.overallVerdict.headline}`
            )
          }

          delete activeJobs[next.prKey]
          const snapshot = await buildSnapshot({ refreshWorktrees: false })
          orca.panels.post('ai.jobUpdated', {
            job: {
              jobId: `ai:${next.prKey}:done`,
              prKey: next.prKey,
              stage: 'completed',
              stageLabel: `AI 判定完了: ${verdictLabel}`,
              startedAt: Date.now(),
              updatedAt: Date.now()
            },
            analysis: result,
            snapshot
          })
        } catch (err) {
          const msg = safeShortText(err instanceof Error ? err.message : String(err), 380)
          orca.log(`AI 自動チェック失敗 (${next.prKey}): ${msg}`)

          // 同一状態で失敗した PR が毎ポーリング無限リトライしないよう失敗回数を記録する
          if (detailForFailure) {
            const sig = buildAiSignature(detailForFailure.summary)
            await withStorageLock(async () => {
              const latestTracker = await readStoredJson<PersistedTrackerState>(
                STORAGE_KEYS.TRACKER,
                { initialized: true, seenByPr: {} }
              )
              const entry = latestTracker.seenByPr[next.prKey]
              if (entry) {
                const prevFails = entry.failedAiAttempts ?? {}
                latestTracker.seenByPr[next.prKey] = {
                  ...entry,
                  failedAiAttempts: {
                    ...prevFails,
                    [sig]: (prevFails[sig] ?? 0) + 1
                  }
                }
                await orca.storage.set(STORAGE_KEYS.TRACKER, latestTracker)
              }
            })
          }

          await publishJobProgress(next.prKey, 'failed', `AI チェック失敗: ${msg}`, {
            error: msg
          })
        }
      }
    } finally {
      isProcessingAiQueue = false
    }
  }

  function schedulePollingTimer(intervalSeconds: number): void {
    if (pollTimer) clearInterval(pollTimer)
    currentPollIntervalSec = intervalSeconds
    if (disableBackgroundTimersForTest) return
    pollTimer = setInterval(() => {
      void syncFromGitHub()
    }, intervalSeconds * 1000)
    pollTimer.unref?.()
  }

  orca.panels.handle('dashboard.getState', async () => {
    const needDiscovery = !disableBackgroundTimersForTest && cachedWorktrees.length === 0
    const snapshot = await buildSnapshot({ refreshWorktrees: needDiscovery })
    return { snapshot }
  })

  orca.panels.handle('pr.refresh', async () => {
    const snapshot = await syncFromGitHub({ forceFresh: true })
    return { snapshot }
  })

  orca.panels.handle('pr.getDetail', async ({ prKey, forceRefresh }) => {
    let detail = !forceRefresh ? detailCache.get(prKey) : undefined
    if (!detail) {
      detail = await gh.fetchPullRequestDetail(prKey)
      putDetailCache(prKey, detail)
    }

    const analyses = await readStoredJson<Record<string, AiPrAnalysisResult>>(
      STORAGE_KEYS.ANALYSES,
      {}
    )
    return {
      detail: boundDetailPatchesForIpc(detail, DETAIL_PATCH_BUDGET_BYTES),
      analysis: analyses[prKey] ?? null,
      job: activeJobs[prKey] ?? null
    }
  })

  orca.panels.handle('pr.getFilePatch', async ({ prKey, filename }) => {
    let detail = detailCache.get(prKey)
    if (!detail) {
      detail = await gh.fetchPullRequestDetail(prKey)
      putDetailCache(prKey, detail)
    }
    const found = detail.files.find((f) => f.filename === filename)
    if (!found) {
      return { patchChunks: [], patchMissingReason: 'empty' }
    }
    return {
      patchChunks: found.patchChunks,
      ...(found.patchMissingReason ? { patchMissingReason: found.patchMissingReason } : {})
    }
  })

  orca.panels.handle('pr.assignSelf', async ({ prKey }) => {
    await gh.assignSelf(prKey)
    detailCache.delete(prKey)
    const snapshot = await syncFromGitHub({ forceFresh: true })
    return { snapshot }
  })

  orca.panels.handle('pr.applyReviewerPreset', async ({ prKey, presetId, reviewers }) => {
    const [presets, viewerLogin, storedPrs] = await Promise.all([
      readStoredJson<RepoReviewerPreset[]>(STORAGE_KEYS.PRESETS, []),
      readStoredJson<string>(STORAGE_KEYS.VIEWER, ''),
      readStoredJson<PrSummaryCard[]>(STORAGE_KEYS.PRS, [])
    ])

    const targetPr = detailCache.get(prKey)?.summary ?? storedPrs.find((p) => p.key === prKey)

    let targetReviewers = reviewers ?? []
    if (presetId) {
      const found = presets.find((p) => p.id === presetId)
      if (!found) {
        throw new Error(`指定されたレビュアープリセットが見つからない: ${presetId}`)
      }
      if (
        targetPr &&
        found.repo !== '*' &&
        found.repo.toLowerCase() !== targetPr.repo.toLowerCase()
      ) {
        throw new Error(`プリセット (${found.repo}) と PR のリポジトリ (${targetPr.repo}) が一致しない`)
      }
      targetReviewers = found.reviewers
    }

    // 既に Approved 済みのレビュアーを再リクエストで PENDING に戻さないよう除外し、PR 作成者自身も除外する
    const approvedLogins = (targetPr?.reviewerStatuses ?? [])
      .filter((rs) => rs.state === 'APPROVED')
      .map((rs) => rs.login)
    const exclude = [viewerLogin, targetPr?.authorLogin ?? '', ...approvedLogins].filter(Boolean)

    const appliedReviewers = await gh.requestReviewers(prKey, targetReviewers, exclude)

    detailCache.delete(prKey)
    const snapshot = await syncFromGitHub({ forceFresh: true })
    let freshDetail: PrDetailData | null = null
    try {
      const full = await gh.fetchPullRequestDetail(prKey)
      putDetailCache(prKey, full)
      freshDetail = boundDetailPatchesForIpc(full, DETAIL_PATCH_BUDGET_BYTES)
    } catch {
      freshDetail = null
    }

    return { appliedReviewers, snapshot, detail: freshDetail }
  })

  orca.panels.handle('pr.create', async (input) => {
    const [presets, viewerLogin] = await Promise.all([
      readStoredJson<RepoReviewerPreset[]>(STORAGE_KEYS.PRESETS, []),
      readStoredJson<string>(STORAGE_KEYS.VIEWER, '')
    ])
    const preset = input.presetId ? presets.find((p) => p.id === input.presetId) : undefined
    const validPresetReviewers =
      preset && (preset.repo === '*' || preset.repo.toLowerCase() === input.repo.toLowerCase())
        ? preset.reviewers
        : []

    const { url } = await gh.createPullRequest({
      workspacePath: input.workspacePath,
      repo: input.repo,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
      title: input.title,
      body: input.body,
      isDraft: input.isDraft,
      reviewers: validPresetReviewers,
      viewerLogin,
      pushFirst: input.pushFirst
    })

    const snapshot = await syncFromGitHub({ forceFresh: true })
    const createdPr =
      snapshot.prs.find((p) => p.url === url) ??
      snapshot.prs.find((p) => p.repo === input.repo && p.headRefName === input.headBranch) ??
      null

    return { createdPr, url, snapshot }
  })

  orca.panels.handle('pr.submitReview', async ({ prKey, event, body }) => {
    const formattedBody = body.trim() ? formatJapanesePrComment(body) : ''
    await gh.submitReview(prKey, event, formattedBody)
    detailCache.delete(prKey)
    const [fullDetail, snapshot] = await Promise.all([
      gh.fetchPullRequestDetail(prKey),
      syncFromGitHub({ forceFresh: true })
    ])
    putDetailCache(prKey, fullDetail)
    return {
      detail: boundDetailPatchesForIpc(fullDetail, DETAIL_PATCH_BUDGET_BYTES),
      snapshot
    }
  })

  orca.panels.handle('pr.postComment', async ({ prKey, body }) => {
    const formattedBody = formatJapanesePrComment(body)
    await gh.postGeneralComment(prKey, formattedBody)
    detailCache.delete(prKey)
    const [fullDetail, snapshot] = await Promise.all([
      gh.fetchPullRequestDetail(prKey),
      syncFromGitHub({ forceFresh: true })
    ])
    putDetailCache(prKey, fullDetail)
    return {
      detail: boundDetailPatchesForIpc(fullDetail, DETAIL_PATCH_BUDGET_BYTES),
      snapshot
    }
  })

  orca.panels.handle('pr.replyToThread', async ({ prKey, threadId, body, resolveThread }) => {
    const formattedBody = formatJapanesePrComment(body)
    await gh.replyToReviewThread(threadId, formattedBody, resolveThread)
    detailCache.delete(prKey)
    const [fullDetail, snapshot] = await Promise.all([
      gh.fetchPullRequestDetail(prKey),
      syncFromGitHub({ forceFresh: true })
    ])
    putDetailCache(prKey, fullDetail)
    return {
      detail: boundDetailPatchesForIpc(fullDetail, DETAIL_PATCH_BUDGET_BYTES),
      snapshot
    }
  })

  orca.panels.handle('pr.runAiCheck', async ({ prKey, refreshNotion }) => {
    const job = enqueueAiCheck(prKey, Boolean(refreshNotion))
    const snapshot = await buildSnapshot({ refreshWorktrees: false })
    orca.panels.post('dashboard.updated', { snapshot })
    return { job }
  })

  orca.panels.handle('presets.save', async ({ preset }) => {
    const nextPresets = await withStorageLock(async () => {
      const existing = await readStoredJson<RepoReviewerPreset[]>(STORAGE_KEYS.PRESETS, [])
      const cleanedReviewers = parseReviewerList(preset.reviewers)
      const repo = preset.repo.trim() || '*'
      const label = safeShortText(preset.label.trim() || `${repo} 標準レビュアー`, 80)
      const id = preset.id?.trim() || `preset:${repo}:${Date.now()}`

      const nextEntry: RepoReviewerPreset = {
        id,
        repo,
        label,
        reviewers: cleanedReviewers
      }

      const idx = existing.findIndex((p) => p.id === id)
      const updated =
        idx >= 0 ? existing.map((p, i) => (i === idx ? nextEntry : p)) : [...existing, nextEntry]
      await orca.storage.set(STORAGE_KEYS.PRESETS, updated)
      return updated
    })

    const snapshot = await buildSnapshot({ refreshWorktrees: false })
    orca.panels.post('dashboard.updated', { snapshot })
    return { presets: nextPresets, snapshot }
  })

  orca.panels.handle('presets.delete', async ({ presetId }) => {
    const nextPresets = await withStorageLock(async () => {
      const existing = await readStoredJson<RepoReviewerPreset[]>(STORAGE_KEYS.PRESETS, [])
      const updated = existing.filter((p) => p.id !== presetId)
      await orca.storage.set(STORAGE_KEYS.PRESETS, updated)
      return updated
    })
    const snapshot = await buildSnapshot({ refreshWorktrees: false })
    orca.panels.post('dashboard.updated', { snapshot })
    return { presets: nextPresets, snapshot }
  })

  orca.panels.handle('notifications.markRead', async ({ prKey, notificationId, all }) => {
    await withStorageLock(async () => {
      const existing = await readStoredJson<NotificationItem[]>(STORAGE_KEYS.NOTIFICATIONS, [])
      const next = existing.map((n) => {
        if (all) return { ...n, read: true }
        if (notificationId && n.id === notificationId) return { ...n, read: true }
        if (prKey && n.prKey === prKey) return { ...n, read: true }
        return n
      })
      await orca.storage.set(STORAGE_KEYS.NOTIFICATIONS, next)
    })
    const snapshot = await buildSnapshot({ refreshWorktrees: false })
    orca.panels.post('dashboard.updated', { snapshot })
    return { snapshot }
  })

  orca.commands.register('prReviews.refresh', async () => {
    const snap = await syncFromGitHub({ forceFresh: true })
    return `PR 同期完了: ${snap.prs.length} 件（未読 ${snap.unreadTotal} 件）`
  })

  orca.commands.register('prReviews.runAiPending', async () => {
    const snap = await buildSnapshot({ refreshWorktrees: false })
    let queued = 0
    for (const pr of snap.prs) {
      if (!pr.isDraft && pr.aiAnalyzedHeadOid !== pr.headRefOid) {
        enqueueAiCheck(pr.key, false)
        queued++
      }
    }
    return queued > 0
      ? `${queued} 件の PR をバックグラウンド AI チェックキューに追加した`
      : '未解析の Open PR はない'
  })

  const sendUpdatedWorktrees = async () => {
    const snapshot = await buildSnapshot({ refreshWorktrees: true })
    orca.panels.post('dashboard.updated', { snapshot })
  }
  orca.events.on('workspace.changed', () => {
    void sendUpdatedWorktrees()
  })
  orca.events.on('workspace.created', () => {
    void sendUpdatedWorktrees()
  })
  orca.events.on('workspace.removed', () => {
    void sendUpdatedWorktrees()
  })

  const settingsSub = orca.settings.onDidChange(({ key }) => {
    void (async () => {
      const s = await readSettings()
      if (s.pollIntervalSeconds !== currentPollIntervalSec) {
        schedulePollingTimer(s.pollIntervalSeconds)
      }
      if (key === 'repositories' || key === 'autoDiscoverOrcaProjects') {
        void syncFromGitHub({ forceFresh: true })
      }
    })()
  })

  // check / test 実行時に即座に外部プロセスを叩かないよう遅延起動し unref する
  if (!disableBackgroundTimersForTest) {
    initialTimer = setTimeout(() => {
      void (async () => {
        const s = await readSettings()
        schedulePollingTimer(s.pollIntervalSeconds)
        await syncFromGitHub()
      })()
    }, 2_000)
    initialTimer.unref?.()
  }

  activeTeardown = () => {
    abortController.abort()
    settingsSub.dispose()
    if (initialTimer) clearTimeout(initialTimer)
    if (pollTimer) clearInterval(pollTimer)
  }
}

function boundDetailPatchesForIpc(detail: PrDetailData, budgetBytes: number): PrDetailData {
  let usedBytes = 0
  const boundedFiles: PrChangedFile[] = detail.files.map((f) => {
    if (f.patchChunks.length === 0) return f
    const patchBytes = f.patchChunks.reduce((sum, c) => sum + utf8ByteLength(c), 0)
    if (usedBytes + patchBytes <= budgetBytes || usedBytes === 0) {
      usedBytes += patchBytes
      return f
    }
    return {
      ...f,
      patchChunks: [],
      patchDeferred: true
    }
  })

  return {
    ...detail,
    files: boundedFiles
  }
}

function pruneRecordByTimestamp<T>(
  record: Record<string, T>,
  getTime: (val: T) => number,
  maxEntries: number
): Record<string, T> {
  const entries = Object.entries(record)
  if (entries.length <= maxEntries) return record
  entries.sort((a, b) => getTime(b[1]) - getTime(a[1]))
  return Object.fromEntries(entries.slice(0, maxEntries))
}

function formatVerdictBadgeLabel(
  verdict: AiPrAnalysisResult['overallVerdict']['verdict']
): string {
  switch (verdict) {
    case 'approvable':
      return '承認可能'
    case 'needs_changes':
      return '修正すべき'
    case 'not_approvable':
      return '承認不可'
    case 'critical_defect':
      return '致命的な欠陥あり'
  }
}
