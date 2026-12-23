import type { OrcaWorkerApi } from 'orca/worker'
import { AiOrchestrator } from './ai-orchestrator'
import { analyzeComments } from './comment-advice'
import {
  resolveAvatarDataUris,
  type AvatarCacheEntry,
  type AvatarFetcher
} from './avatars'
import {
  defaultCommandRunner,
  parseRepositorySettingList,
  parseReviewerList,
  type CommandRunner
} from './exec'
import { GitHubClient } from './github'
import { formatJapanesePrComment, safeShortText, utf8ByteLength } from './japanese-format'
import { createImageResolver, type ImageTransport } from './media'
import { listAdviceTargets, toDetectedId } from './panel-helpers'
import { pickStackedPrs } from './pr-stack'
import './protocol'
import { parseUnifiedPatchLines } from './snippet-anchor'
import {
  attachCommentPreviews,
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
  CommentAdvice,
  DashboardSnapshot,
  FetchedCommentPreview,
  NotionTicketSummary,
  NotificationItem,
  PendingReviewCommentItem,
  PluginSettingsValues,
  PostedReply,
  PrBranchInfo,
  PrChangedFile,
  PrCommentAdviceState,
  PrDetailData,
  PrSummaryCard,
  RepoCollaboratorEntry,
  RepoReviewerPreset
} from './types'

const STORAGE_KEYS = {
  VIEWER: 'prReviews.viewerLogin',
  REPOS: 'prReviews.monitoredRepos',
  PRS: 'prReviews.prs',
  OPEN_PR_BRANCHES: 'prReviews.openPrBranches.v1',
  PRESETS: 'prReviews.presets',
  REPO_MEMBERS: 'prReviews.repoMembers.v1',
  PENDING_STACKS: 'prReviews.pendingStacks.v1',
  NOTIFICATIONS: 'prReviews.notifications',
  ANALYSES: 'prReviews.analyses',
  COMMENT_ADVICE: 'prReviews.commentAdvice.v1',
  NOTION_CACHE: 'prReviews.notionCache',
  AVATAR_CACHE: 'prReviews.avatarCache',
  VIEWED_PRS: 'prReviews.viewedPrKeys',
  TRACKER: 'prReviews.tracker',
  RATE_LIMIT: 'prReviews.rateLimitRemaining',
  LAST_SYNCED_AT: 'prReviews.lastSyncedAt'
} as const

const DETAIL_PATCH_BUDGET_BYTES = 400_000
const MAX_CACHED_DETAILS = 25
const MAX_STORED_ANALYSES = 80
// orca.storage.set は、1 つのキーの値が 262,144 バイトを超えると失敗する
const MAX_STORED_VALUE_BYTES = 240_000
const MAX_ADVICE_TARGETS_PER_ROUND = 10
const MAX_NOTION_CACHE_ENTRIES = 120
const MAX_CLOSED_VIEWED_PR_ENTRIES = 180
const MIN_GITHUB_GRAPHQL_BUDGET = 200

let injectedTestRunner: CommandRunner | null = null
let injectedAvatarFetcher: AvatarFetcher | null = null
let injectedImageTransport: ImageTransport | null = null
let injectedImageHostResolver: ((hostname: string) => Promise<string[]>) | null = null
let disableBackgroundTimersForTest = false

// gh auth token の結果を使い回す時間。画像 1 枚ごとに gh を起動しないための短いキャッシュ
const GH_TOKEN_CACHE_TTL_MS = 10 * 60 * 1000

export function __setWorkerTestConfig(options: {
  runner?: CommandRunner | null
  avatarFetcher?: AvatarFetcher | null
  imageTransport?: ImageTransport | null
  imageHostResolver?: ((hostname: string) => Promise<string[]>) | null
  disableTimers?: boolean
}): void {
  injectedTestRunner = options.runner ?? null
  injectedAvatarFetcher = options.avatarFetcher ?? null
  injectedImageTransport = options.imageTransport ?? null
  injectedImageHostResolver = options.imageHostResolver ?? null
  disableBackgroundTimersForTest = options.disableTimers ?? false
}

let activeTeardown: (() => Promise<void>) | null = null

export async function deactivate(): Promise<void> {
  const teardown = activeTeardown
  activeTeardown = null
  await teardown?.()
}

export default function activate(orca: OrcaWorkerApi): void {
  void activeTeardown?.()

  const runner: CommandRunner = (spec) => (injectedTestRunner ?? defaultCommandRunner)(spec)
  const gh = new GitHubClient(runner)
  const ai = new AiOrchestrator(runner)

  const abortController = new AbortController()
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let initialTimer: ReturnType<typeof setTimeout> | null = null
  let currentPollIntervalSec = 180
  // GitHub へのコメントとレビューの投稿を、PR のキーと clientRequestId の組ごとに保持する。
  // 画面がタイムアウトしたあとに再送されたときに、2 回投稿せず、1 回目の結果を返すため。
  // 再送までの時間は決まっていないので、期限では消さない
  const githubPosts = new Map<string, Promise<unknown>>()

  type PersistedStacksStore = {
    stacksByPr: Record<string, PendingReviewCommentItem[]>
    reviewDraftsByPr: Record<string, string>
  }

  let isSyncing = false
  let syncError: string | null = null
  let syncInFlight: Promise<DashboardSnapshot> | null = null

  let storageMutex: Promise<void> = Promise.resolve()
  function withStorageLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = storageMutex.then(fn, fn)
    storageMutex = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  let cachedDiscoveredRepos: string[] = []
  const pathToRepoCache = new Map<string, string | null>()
  const knownAvatarUrls = new Map<string, string>()

  const detailCache = new Map<string, PrDetailData>()
  const detailInFlight = new Map<string, Promise<PrDetailData>>()
  const activeJobs: Record<string, AiJobState> = {}
  const aiQueue: { prKey: string; refreshNotion: boolean }[] = []
  let isProcessingAiQueue = false

  type StoredCommentAdvice = Omit<PrCommentAdviceState, 'pendingIds'> & { updatedAt: number }
  type AdviceRequest = {
    // 対象の ID、または同期で検知した新着コメントの ID（toDetectedId の形）
    ids: Set<string>
    // この時刻（epoch ms）よりあとに付いたコメントも対象にする。利用者がボタンで依頼したときは Infinity。
    // 一覧で取得するのは最新のレビュー 5 件とコメント 3 件だけなので、Orca の終了中などにそれより多く付くと、
    // 新着の ID だけでは漏れるため
    since: number
  }
  const adviceQueue = new Map<string, AdviceRequest>()
  let runningAdvice: { prKey: string; ids: Set<string> } | null = null
  let adviceDrain: Promise<void> | null = null

  function putDetailCache(prKey: string, detail: PrDetailData): void {
    detailCache.delete(prKey)
    detailCache.set(prKey, detail)
    while (detailCache.size > MAX_CACHED_DETAILS) {
      const oldest = detailCache.keys().next().value
      if (!oldest) break
      detailCache.delete(oldest)
    }
  }

  function rememberAvatarUrls(map: Map<string, string>): void {
    for (const [k, v] of map.entries()) {
      knownAvatarUrls.set(k.toLowerCase(), v)
    }
  }

  async function fetchDetailDeduped(prKey: string, forceRefresh = false): Promise<PrDetailData> {
    if (!forceRefresh) {
      const cached = detailCache.get(prKey)
      if (cached) return cached
    }
    const existing = detailInFlight.get(prKey)
    if (existing) return await existing

    const fetchLatest = async (): Promise<PrDetailData> => {
      const fetched = await gh.fetchPullRequestDetail(prKey)
      rememberAvatarUrls(fetched.avatarUrls)
      void warmAvatarCache(fetched.avatarUrls)
      if (detailInFlight.get(prKey) !== promise) {
        // 取得中に discardDetail で破棄された。古い詳細で画面を戻さないように、あとから取得した詳細があれば、それを返す
        return detailCache.get(prKey) ?? fetched.detail
      }
      putDetailCache(prKey, fetched.detail)
      return fetched.detail
    }
    const promise = fetchLatest()

    detailInFlight.set(prKey, promise)
    try {
      return await promise
    } finally {
      if (detailInFlight.get(prKey) === promise) detailInFlight.delete(prKey)
    }
  }

  // コメントの分析は、返信の送信と並行して詳細を取得する。
  // 送信前に始まった取得の結果を使うと、返信が反映されていない詳細を表示してしまうため、取得中のものも破棄する
  function discardDetail(prKey: string): void {
    detailCache.delete(prKey)
    detailInFlight.delete(prKey)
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
          : 300,
      uiFontScale:
        raw.uiFontScale === 'large' || raw.uiFontScale === 'xlarge'
          ? raw.uiFontScale
          : 'standard'
    }
  }

  async function readStoredJson<T>(key: string, fallback: T): Promise<T> {
    const val = await orca.storage.get(key)
    return val !== null && val !== undefined ? (val as unknown as T) : fallback
  }

  /** Orca に登録されているローカルの clone とワークツリーのうち、GitHub のリポジトリのものを返す。 */
  async function listLocalClones(): Promise<{ path: string; repo: string }[]> {
    const paths: string[] = []
    if (orca.host.has('project.list')) {
      try {
        const { projects } = await orca.host.call('project.list')
        for (const p of projects) {
          if (p.kind === 'git' && (!p.hostId || p.hostId === 'local') && p.path) paths.push(p.path)
        }
      } catch {
        // 取得できなければ、ワークツリーから見つかったものだけを返す
      }
    }
    if (orca.host.has('workspace.list')) {
      try {
        const { workspaces } = await orca.host.call('workspace.list')
        for (const ws of workspaces) {
          if (ws.kind === 'worktree' && (!ws.hostId || ws.hostId === 'local') && ws.path) {
            paths.push(ws.path)
          }
        }
      } catch {
        // Worktree 取得失敗時も継続する
      }
    }

    const clones: { path: string; repo: string }[] = []
    for (const fsPath of paths) {
      let repo = pathToRepoCache.get(fsPath)
      if (repo === undefined) {
        repo = await gh.resolveRepoFromLocalPath(fsPath)
        pathToRepoCache.set(fsPath, repo)
      }
      if (repo) clones.push({ path: fsPath, repo })
    }
    return clones
  }

  async function discoverRepositories(settings: PluginSettingsValues): Promise<string[]> {
    const repoSet = new Map<string, string>()
    for (const r of parseRepositorySettingList(settings.repositories)) {
      repoSet.set(r.toLowerCase(), r)
    }

    if (settings.autoDiscoverOrcaProjects) {
      for (const { repo } of await listLocalClones()) {
        if (!repoSet.has(repo.toLowerCase())) repoSet.set(repo.toLowerCase(), repo)
      }
    }

    cachedDiscoveredRepos = Array.from(repoSet.values())
    return cachedDiscoveredRepos
  }

  async function warmAvatarCache(targets: Map<string, string>): Promise<void> {
    if (targets.size === 0) return
    const existing = await readStoredJson<Record<string, AvatarCacheEntry>>(
      STORAGE_KEYS.AVATAR_CACHE,
      {}
    )
    const resolved = await resolveAvatarDataUris({
      targets,
      existing,
      fetcher:
        injectedAvatarFetcher ?? (disableBackgroundTimersForTest ? async () => null : undefined)
    })

    if (resolved.changed) {
      await withStorageLock(async () => {
        // 上限超過で破棄されたエントリが復活しないよう、トリム済みのキャッシュをそのまま保存する
        await orca.storage.set(STORAGE_KEYS.AVATAR_CACHE, resolved.cache)
      })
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
    const advisingPrKeys = new Set(adviceQueue.keys())
    if (runningAdvice) advisingPrKeys.add(runningAdvice.prKey)
    const bar = computeStatusBarState({
      prs,
      notifications,
      activeJobsCount: runningJobsCount + advisingPrKeys.size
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

  async function buildSnapshot(): Promise<DashboardSnapshot> {
    const settings = await readSettings()
    const [
      viewerLogin,
      storedRepos,
      rawPrs,
      openPrBranches,
      presets,
      notifications,
      analyses,
      viewedPrKeys,
      rateLimitRemaining,
      lastSyncedAt
    ] = await Promise.all([
      readStoredJson<string | null>(STORAGE_KEYS.VIEWER, null),
      readStoredJson<string[]>(STORAGE_KEYS.REPOS, []),
      readStoredJson<PrSummaryCard[]>(STORAGE_KEYS.PRS, []),
      readStoredJson<PrBranchInfo[]>(STORAGE_KEYS.OPEN_PR_BRANCHES, []),
      readStoredJson<RepoReviewerPreset[]>(STORAGE_KEYS.PRESETS, []),
      readStoredJson<NotificationItem[]>(STORAGE_KEYS.NOTIFICATIONS, []),
      readStoredJson<Record<string, AiPrAnalysisResult>>(STORAGE_KEYS.ANALYSES, {}),
      readStoredJson<Record<string, number>>(STORAGE_KEYS.VIEWED_PRS, {}),
      readStoredJson<number | null>(STORAGE_KEYS.RATE_LIMIT, null),
      readStoredJson<number | null>(STORAGE_KEYS.LAST_SYNCED_AT, null)
    ])

    const monitoredRepos = storedRepos.length > 0 ? storedRepos : cachedDiscoveredRepos
    const prs = decoratePrCardsWithState(
      rawPrs,
      notifications,
      analyses,
      activeJobs,
      viewedPrKeys
    )
    const unreadTotal = notifications.filter((n) => !n.read).length

    await updateStatusBarFromState(prs, notifications)

    return {
      viewerLogin,
      monitoredRepos,
      prs,
      openPrBranches,
      presets,
      notifications,
      unreadTotal,
      activeJobs: Object.values(activeJobs),
      rateLimitRemaining,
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

  // openPrBranches はスタックの順番の表示にだけ使うので、取得や保存に失敗しても、ログに残して同期を続ける
  function logOpenPrBranchesError(err: unknown): null {
    orca.log(
      `スタックド PR の情報の更新エラー: ${safeShortText(err instanceof Error ? err.message : String(err))}`
    )
    return null
  }

  async function syncFromGitHub(options?: {
    forceFresh?: boolean
    isAutomaticPoll?: boolean
  }): Promise<DashboardSnapshot> {
    if (syncInFlight) {
      if (!options?.forceFresh) return await syncInFlight
      await syncInFlight.catch(() => {})
    }

    syncInFlight = (async () => {
      if (options?.isAutomaticPoll) {
        const lastRemaining = await readStoredJson<number | null>(STORAGE_KEYS.RATE_LIMIT, null)
        const lastSync = await readStoredJson<number | null>(STORAGE_KEYS.LAST_SYNCED_AT, null)
        if (
          lastRemaining !== null &&
          lastRemaining < MIN_GITHUB_GRAPHQL_BUDGET &&
          lastSync !== null &&
          Date.now() - lastSync < 15 * 60 * 1000
        ) {
          orca.log(
            `GitHub GraphQL レート残枠保護のため自動同期を一時スキップ (remaining=${lastRemaining})`
          )
          return await buildSnapshot()
        }
      }

      isSyncing = true
      syncError = null
      try {
        const settings = await readSettings()
        const repos = await discoverRepositories(settings)
        const allowAutoActions = repos.length > 0
        const fetchStartedAt = Date.now()
        const listRequest = gh.fetchPullRequests(repos)
        // 監視対象が 0 件のとき、fetchPullRequests はリポジトリを絞らずに検索するので、見つかった PR のリポジトリを使う
        const branchRepos =
          repos.length > 0
            ? repos
            : [...new Set((await listRequest).prs.map((pr) => pr.repo))]
        const branchesRequest = gh.fetchOpenPrBranches(branchRepos).catch(logOpenPrBranchesError)
        const {
          viewerLogin,
          prs: fetchedPrs,
          avatarUrls,
          rateLimitRemaining,
          threadCommentsError
        } = await listRequest
        if (threadCommentsError) {
          orca.log(`未解決のスレッドのコメントの取得エラー: ${safeShortText(threadCommentsError)}`)
        }
        const openPrs = await branchesRequest
        const openPrBranches = openPrs && pickStackedPrs(openPrs, fetchedPrs)

        rememberAvatarUrls(avatarUrls)
        void warmAvatarCache(avatarUrls)

        for (const pr of fetchedPrs) {
          const cached = detailCache.get(pr.key)?.summary
          if (
            cached &&
            // 一覧の取得中に返信などで取得し直した詳細は、一覧より新しいので残す
            pr.updatedAt >= cached.updatedAt &&
            (cached.headRefOid !== pr.headRefOid || cached.updatedAt !== pr.updatedAt)
          ) {
            discardDetail(pr.key)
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

        // storage のロック中に GitHub の応答を待たないよう、ロックを取る前に取得する
        const commentPreviews = await gh
          .fetchCommentPreviews(preDiff.newNotifications.flatMap((n) => n.targetIds ?? []))
          .catch((err) => {
            orca.log(
              `新着コメントの取得エラー: ${safeShortText(err instanceof Error ? err.message : String(err))}`
            )
            return new Map<string, FetchedCommentPreview>()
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
            existingAnalyses: latestAnalyses,
            fetchStartedAt
          })
          diff.newNotifications = attachCommentPreviews(diff.newNotifications, commentPreviews)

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
            orca.storage.set(STORAGE_KEYS.REPOS, repos),
            orca.storage.set(STORAGE_KEYS.PRS, fetchedPrs),
            openPrBranches &&
              orca.storage
                .set(STORAGE_KEYS.OPEN_PR_BRANCHES, openPrBranches)
                .catch(logOpenPrBranchesError),
            orca.storage.set(STORAGE_KEYS.TRACKER, diff.nextTracker),
            orca.storage.set(STORAGE_KEYS.NOTIFICATIONS, mergedNotifications),
            orca.storage.set(STORAGE_KEYS.RATE_LIMIT, rateLimitRemaining),
            orca.storage.set(STORAGE_KEYS.LAST_SYNCED_AT, Date.now())
          ])

          return diff
        })

        for (const notif of committedDiff.newNotifications.slice(0, 5)) {
          await notifyDesktop(
            settings,
            `PR #${notif.prNumber} (${notif.repo})`,
            `${notif.preview ? `${notif.summary}「${notif.preview.text}」` : notif.summary}\n${notif.prTitle}`
          )
        }

        for (const pr of committedDiff.prsNeedingAiCheck) {
          enqueueAiCheck(pr.key, false)
        }
        for (const { prKey, commentIds, since } of committedDiff.newCommentsOnMyPrs) {
          enqueueCommentAdvice(prKey, commentIds.map(toDetectedId), since)
        }

        isSyncing = false
        const snapshot = await buildSnapshot()
        orca.panels.post('dashboard.updated', { snapshot })
        return snapshot
      } catch (err) {
        isSyncing = false
        syncError = safeShortText(err instanceof Error ? err.message : String(err), 420)
        orca.log(`GitHub 同期失敗: ${syncError}`)
        const snapshot = await buildSnapshot()
        orca.panels.post('dashboard.updated', { snapshot })
        return snapshot
      } finally {
        syncInFlight = null
      }
    })()

    return await syncInFlight
  }

  async function markPrAsViewedAndRead(prKey: string): Promise<void> {
    await withStorageLock(async () => {
      const [viewed, existingNotifs, openPrs] = await Promise.all([
        readStoredJson<Record<string, number>>(STORAGE_KEYS.VIEWED_PRS, {}),
        readStoredJson<NotificationItem[]>(STORAGE_KEYS.NOTIFICATIONS, []),
        readStoredJson<PrSummaryCard[]>(STORAGE_KEYS.PRS, [])
      ])

      // 現在 Open 中の閲覧済み PR は無期限保持し、クローズ済み PR のみ古い順に整理する
      const openKeys = new Set(openPrs.map((p) => p.key))
      const updatedViewed: Record<string, number> = { ...viewed, [prKey]: Date.now() }
      const nextViewed: Record<string, number> = {}
      const closedViewed: [string, number][] = []

      for (const [k, ts] of Object.entries(updatedViewed)) {
        if (openKeys.has(k) || k === prKey) {
          nextViewed[k] = ts
        } else {
          closedViewed.push([k, ts])
        }
      }
      closedViewed.sort((a, b) => b[1] - a[1])
      for (const [k, ts] of closedViewed.slice(0, MAX_CLOSED_VIEWED_PR_ENTRIES)) {
        nextViewed[k] = ts
      }

      const nextNotifs = existingNotifs.map((n) =>
        n.prKey === prKey && !n.read ? { ...n, read: true } : n
      )

      await Promise.all([
        orca.storage.set(STORAGE_KEYS.VIEWED_PRS, nextViewed),
        orca.storage.set(STORAGE_KEYS.NOTIFICATIONS, nextNotifs)
      ])
    })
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
    const snapshot = await buildSnapshot()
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
          const detail = await fetchDetailDeduped(next.prKey, true)
          detailForFailure = detail

          const notionCacheSnapshot = await readStoredJson<Record<string, NotionTicketSummary>>(
            STORAGE_KEYS.NOTION_CACHE,
            {}
          )

          const { result, updatedNotionCache } = await ai.analyzePullRequest({
            detail,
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
            result.overallVerdict.verdict === 'not_approvable'

          const actorLabel =
            settings.analystCli === 'codex' ? 'Opus×Codex×Gemini' : 'Opus×Gemini'

          await withStorageLock(async () => {
            const [latestAnalyses, latestNotion, latestNotifications] = await Promise.all([
              readStoredJson<Record<string, AiPrAnalysisResult>>(STORAGE_KEYS.ANALYSES, {}),
              readStoredJson<Record<string, NotionTicketSummary>>(STORAGE_KEYS.NOTION_CACHE, {}),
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
          const snapshot = await buildSnapshot()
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

  async function readCommentAdvice(prKey: string): Promise<PrCommentAdviceState> {
    const stored = await readStoredJson<Record<string, StoredCommentAdvice>>(
      STORAGE_KEYS.COMMENT_ADVICE,
      {}
    )
    return {
      advices: stored[prKey]?.advices ?? {},
      failures: stored[prKey]?.failures ?? {},
      replyTargets: stored[prKey]?.replyTargets ?? {},
      pendingIds: [
        ...(adviceQueue.get(prKey)?.ids ?? []),
        ...(runningAdvice?.prKey === prKey ? runningAdvice.ids : [])
      ]
    }
  }

  /** 分析の結果・失敗・返信先を、保存済みの内容に追加する。解決した失敗（resolvedIds）は消す。 */
  async function saveCommentAdvice(
    prKey: string,
    update: {
      advices?: Record<string, CommentAdvice>
      failures?: Record<string, string>
      replyTargets?: Record<string, string>
      resolvedIds?: string[]
    }
  ): Promise<void> {
    await withStorageLock(async () => {
      const stored = await readStoredJson<Record<string, StoredCommentAdvice>>(
        STORAGE_KEYS.COMMENT_ADVICE,
        {}
      )
      const failures = { ...stored[prKey]?.failures, ...update.failures }
      for (const id of update.resolvedIds ?? []) delete failures[id]
      // 分析し直した結果も含めて、新しい順に並べる
      const advices = { ...update.advices, ...stored[prKey]?.advices, ...update.advices }
      const entry: StoredCommentAdvice = {
        advices: takeStorable(Object.entries(advices)),
        failures,
        replyTargets: { ...stored[prKey]?.replyTargets, ...update.replyTargets },
        updatedAt: Date.now()
      }
      await orca.storage.set(
        STORAGE_KEYS.COMMENT_ADVICE,
        pruneRecordByTimestamp(
          { ...stored, [prKey]: entry },
          (v) => v.updatedAt,
          MAX_STORED_ANALYSES
        )
      )
    })
  }

  /** コメントの分析の状態が変わったことを、パネルとステータスバーに反映する。 */
  async function publishCommentAdvice(prKey: string): Promise<void> {
    orca.panels.post('advice.updated', { prKey })
    try {
      await buildSnapshot()
    } catch (err) {
      logAdviceError('コメントの分析の状態の表示エラー', prKey, err)
    }
  }

  function logAdviceError(label: string, prKey: string, err: unknown): string {
    const msg = safeShortText(err instanceof Error ? err.message : String(err), 380)
    orca.log(`${label} (${prKey}): ${msg}`)
    return msg
  }

  function enqueueCommentAdvice(prKey: string, ids: string[], since = Infinity): void {
    const queued = adviceQueue.get(prKey)
    adviceQueue.set(prKey, {
      ids: new Set([...(queued?.ids ?? []), ...ids]),
      since: Math.min(queued?.since ?? Infinity, since)
    })
    adviceDrain ??= drainAdviceQueue()
  }

  // 呼び出し元は待たないので、例外を投げると worker が終了する。保存や表示の更新に失敗しても、残りの依頼を続ける
  async function drainAdviceQueue(): Promise<void> {
    try {
      while (adviceQueue.size > 0 && !abortController.signal.aborted) {
        const [prKey, request] = [...adviceQueue][0]
        adviceQueue.delete(prKey)
        const current = { prKey, ...request }
        runningAdvice = current
        try {
          await analyzeRequestedComments(current)
        } catch (err) {
          if (abortController.signal.aborted) return
          const msg = logAdviceError('コメントの分析エラー', prKey, err)
          await saveCommentAdvice(prKey, {
            failures: Object.fromEntries([...current.ids].map((id) => [id, msg]))
          }).catch((saveErr) => logAdviceError('コメントの分析の失敗の保存エラー', prKey, saveErr))
        } finally {
          runningAdvice = null
        }
        await publishCommentAdvice(prKey)
      }
    } finally {
      adviceDrain = null
    }
  }

  async function analyzeRequestedComments(
    current: AdviceRequest & { prKey: string }
  ): Promise<void> {
    const { prKey, ids, since } = current
    const { signal } = abortController
    const detail = await fetchDetailDeduped(prKey, true)
    const saved = await readCommentAdvice(prKey)
    const targets = listAdviceTargets(detail, saved).filter(
      (t) =>
        !t.isReplied &&
        (t.refIds.some((id) => ids.has(id)) ||
          (t.autoDetectableAt !== null && t.autoDetectableAt > since)) &&
        saved.advices[t.id]?.lastCommentId !== t.lastCommentId
    )
    const batch = targets.slice(0, MAX_ADVICE_TARGETS_PER_ROUND)
    const rest = targets.slice(MAX_ADVICE_TARGETS_PER_ROUND)
    current.ids = new Set(batch.map((t) => t.id))
    if (rest.length > 0) {
      enqueueCommentAdvice(
        prKey,
        rest.map((t) => t.id)
      )
    }
    await publishCommentAdvice(prKey)
    if (batch.length === 0) return

    const [settings, cachedNotionByUrl, clones] = await Promise.all([
      readSettings(),
      readStoredJson<Record<string, NotionTicketSummary>>(STORAGE_KEYS.NOTION_CACHE, {}),
      listLocalClones()
    ])
    const notionTickets = await ai.loadNotionTickets({
      urls: detail.summary.notionUrls,
      cachedNotionByUrl,
      settings,
      signal
    })
    // このあとの分析に失敗しても、取得したチケットを使い回せるように、先に保存する
    await withStorageLock(async () => {
      const latest = await readStoredJson<Record<string, NotionTicketSummary>>(
        STORAGE_KEYS.NOTION_CACHE,
        {}
      )
      await orca.storage.set(
        STORAGE_KEYS.NOTION_CACHE,
        pruneRecordByTimestamp(
          { ...latest, ...Object.fromEntries(notionTickets.map((t) => [t.url, t])) },
          (v) => v.fetchedAt,
          MAX_NOTION_CACHE_ENTRIES
        )
      )
    })

    const results = await analyzeComments({
      ai,
      runner,
      detail,
      targets: batch,
      notionTickets,
      settings,
      clonePath:
        clones.find((c) => c.repo.toLowerCase() === detail.summary.repo.toLowerCase())?.path ??
        null,
      signal
    })
    await saveCommentAdvice(prKey, {
      advices: results,
      resolvedIds: batch.flatMap((t) => t.refIds)
    })
  }

  /** GitHub への投稿が済んだあとに、詳細と一覧を取得し直す。 */
  async function refreshAfterPosting(
    prKey: string
  ): Promise<Pick<PostedReply, 'detail' | 'snapshot' | 'refreshWarning'>> {
    discardDetail(prKey)
    try {
      const [detail, snapshot] = await Promise.all([
        fetchDetailDeduped(prKey, true),
        syncFromGitHub({ forceFresh: true })
      ])
      return { detail: boundDetailPatchesForIpc(detail, DETAIL_PATCH_BUDGET_BYTES), snapshot }
    } catch (err) {
      const refreshWarning = safeShortText(err instanceof Error ? err.message : String(err), 200)
      return { detail: null, snapshot: null, refreshWarning }
    }
  }

  /** post を実行する。同じ key で投稿済みか投稿中のときは、実行せずにその結果を返す。失敗した key は、もう一度投稿できる。 */
  async function postOnce<T>(
    key: string,
    post: () => Promise<T>
  ): Promise<{ result: T; alreadyPosted: boolean }> {
    const previous = githubPosts.get(key) as Promise<T> | undefined
    const posting = previous ?? post()
    githubPosts.set(key, posting)
    try {
      return { result: await posting, alreadyPosted: previous !== undefined }
    } catch (err) {
      githubPosts.delete(key)
      throw err
    }
  }

  /** 返信を投稿し、最新の状態を返す。同じ clientRequestId では 1 回だけ post を実行する。 */
  async function postReplyOnce(
    { prKey, clientRequestId }: { prKey: string; clientRequestId: string },
    post: () => Promise<Pick<PostedReply, 'resolveError'>>
  ): Promise<PostedReply> {
    const { result, alreadyPosted } = await postOnce(`${prKey}::${clientRequestId}`, post)
    const refreshed = await refreshAfterPosting(prKey)
    // ほかのパネルに残っている、返信のボタンを更新する
    orca.panels.post('advice.updated', { prKey })
    return {
      ...refreshed,
      ...result,
      alreadyPosted,
      advice: await readCommentAdvice(prKey).catch(() => null)
    }
  }

  function schedulePollingTimer(intervalSeconds: number): void {
    if (pollTimer) clearInterval(pollTimer)
    currentPollIntervalSec = intervalSeconds
    if (disableBackgroundTimersForTest) return
    pollTimer = setInterval(() => {
      void syncFromGitHub({ isAutomaticPoll: true })
    }, intervalSeconds * 1000)
    pollTimer.unref?.()
  }

  orca.panels.handle('dashboard.getState', async () => {
    const snapshot = await buildSnapshot()
    return { snapshot }
  })

  orca.panels.handle('avatars.get', async ({ logins }) => {
    const uniqueLogins = Array.from(
      new Set((logins ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean))
    ).slice(0, 30)

    const existing = await readStoredJson<Record<string, AvatarCacheEntry>>(
      STORAGE_KEYS.AVATAR_CACHE,
      {}
    )

    const targets = new Map<string, string>()
    for (const login of uniqueLogins) {
      if (login.includes('/')) continue
      const url = knownAvatarUrls.get(login) || `https://github.com/${encodeURIComponent(login)}.png?size=36`
      targets.set(login, url)
    }

    const resolved = await resolveAvatarDataUris({
      targets,
      existing,
      fetcher:
        injectedAvatarFetcher ?? (disableBackgroundTimersForTest ? async () => null : undefined)
    })

    if (resolved.changed) {
      await withStorageLock(async () => {
        await orca.storage.set(STORAGE_KEYS.AVATAR_CACHE, resolved.cache)
      })
    }

    const avatars: Record<string, string> = {}
    for (const login of uniqueLogins) {
      if (resolved.dataUris[login]) {
        avatars[login] = resolved.dataUris[login]
      }
    }
    return { avatars }
  })

  let cachedImageToken: { value: string | null; fetchedAt: number } | null = null
  async function readGitHubTokenForImages(): Promise<string | null> {
    if (cachedImageToken && Date.now() - cachedImageToken.fetchedAt < GH_TOKEN_CACHE_TTL_MS) {
      return cachedImageToken.value
    }
    let value: string | null = null
    try {
      const res = await runner({ command: 'gh', args: ['auth', 'token'], timeoutMs: 10_000 })
      const token = res.exitCode === 0 ? res.stdout.trim() : ''
      // HTTP ヘッダーへそのまま入れる値なので、改行などを含む想定外の出力は使わない
      value = /^[A-Za-z0-9_.-]{20,255}$/.test(token) ? token : null
    } catch {
      value = null
    }
    cachedImageToken = { value, fetchedAt: Date.now() }
    return value
  }

  const imageResolver = createImageResolver({
    getGitHubToken: readGitHubTokenForImages,
    // テスト中に実ネットワークへ出ないよう、transport を注入していないテスト実行では必ず失敗させる
    transport:
      injectedImageTransport ??
      (disableBackgroundTimersForTest
        ? async () => {
            throw new Error('network disabled in tests')
          }
        : undefined),
    resolveHostAddresses: injectedImageHostResolver ?? undefined
  })

  // コメント本文の画像を data URI で返す。トークンと取得結果の本体はこの RPC の応答以外へ出さない。
  orca.panels.handle('media.getImageDataUri', async ({ url }) => {
    const result = await imageResolver.resolve(typeof url === 'string' ? url : '')
    return result.dataUri ? { dataUri: result.dataUri } : { dataUri: null, reason: result.reason }
  })

  orca.panels.handle('pr.refresh', async () => {
    const snapshot = await syncFromGitHub({ forceFresh: true })
    return { snapshot }
  })

  orca.panels.handle('pr.selectInViews', async (selection) => {
    orca.panels.post('ui.prSelected', selection)
    return { ok: true }
  })

  orca.panels.handle('repo.getReviewerDirectory', async ({ repo, forceRefresh }) => {
    const cleanRepo = (repo || '').trim()
    const repoKey = cleanRepo.toLowerCase()
    type StoredMembersMap = Record<
      string,
      { users: RepoCollaboratorEntry[]; fetchedAt: number }
    >

    const [storedMap, storedPrs, presets] = await Promise.all([
      readStoredJson<StoredMembersMap>(STORAGE_KEYS.REPO_MEMBERS, {}),
      readStoredJson<PrSummaryCard[]>(STORAGE_KEYS.PRS, []),
      readStoredJson<RepoReviewerPreset[]>(STORAGE_KEYS.PRESETS, [])
    ])

    const buildFallbackDirectory = (): RepoCollaboratorEntry[] => {
      const seen = new Set<string>()
      const list: RepoCollaboratorEntry[] = []
      const pushLogin = (login: string) => {
        const clean = login.trim().replace(/^@/, '')
        if (!clean || clean.includes('/') || seen.has(clean.toLowerCase())) return
        seen.add(clean.toLowerCase())
        list.push({
          login: clean,
          name: null,
          avatarUrl: knownAvatarUrls.get(clean.toLowerCase()) || ''
        })
      }

      for (const pr of storedPrs) {
        if (cleanRepo !== '*' && pr.repo.toLowerCase() !== repoKey) continue
        pushLogin(pr.authorLogin)
        for (const a of pr.assignees) pushLogin(a)
        for (const rs of pr.reviewerStatuses) {
          if (!rs.isTeam && !rs.isBot) pushLogin(rs.login)
        }
      }
      for (const p of presets) {
        if (cleanRepo !== '*' && p.repo !== '*' && p.repo.toLowerCase() !== repoKey) continue
        for (const r of p.reviewers) pushLogin(r)
      }
      if (cleanRepo === '*') {
        for (const entry of Object.values(storedMap)) {
          for (const u of entry.users) {
            if (!seen.has(u.login.toLowerCase())) {
              seen.add(u.login.toLowerCase())
              list.push(u)
            }
          }
        }
      }
      return list.sort((a, b) => a.login.localeCompare(b.login))
    }

    if (!cleanRepo || cleanRepo === '*' || !cleanRepo.includes('/')) {
      return {
        repo: cleanRepo || '*',
        users: buildFallbackDirectory(),
        fetchedAt: Date.now(),
        source: 'participantsFallback'
      }
    }

    const cached = storedMap[repoKey]
    const TTL_MS = 15 * 60 * 1000
    if (!forceRefresh && cached && cached.users.length > 0 && Date.now() - cached.fetchedAt < TTL_MS) {
      return {
        repo: cleanRepo,
        users: cached.users,
        fetchedAt: cached.fetchedAt,
        source: 'assignableUsers'
      }
    }

    try {
      const fetched = await gh.fetchRepoAssignableUsers(cleanRepo)
      if (fetched.users.length > 0) {
        rememberAvatarUrls(fetched.avatarUrls)
        void warmAvatarCache(fetched.avatarUrls)
        const now = Date.now()
        await withStorageLock(async () => {
          const latest = await readStoredJson<StoredMembersMap>(STORAGE_KEYS.REPO_MEMBERS, {})
          latest[repoKey] = { users: fetched.users, fetchedAt: now }
          await orca.storage.set(STORAGE_KEYS.REPO_MEMBERS, latest)
        })
        return {
          repo: cleanRepo,
          users: fetched.users,
          fetchedAt: now,
          source: 'assignableUsers'
        }
      }
    } catch {
      if (cached && cached.users.length > 0) {
        return {
          repo: cleanRepo,
          users: cached.users,
          fetchedAt: cached.fetchedAt,
          source: 'assignableUsers'
        }
      }
    }

    return {
      repo: cleanRepo,
      users: buildFallbackDirectory(),
      fetchedAt: Date.now(),
      source: 'participantsFallback'
    }
  })

  orca.panels.handle('pr.getDetail', async ({ prKey, forceRefresh, markViewed }) => {
    const detail = await fetchDetailDeduped(prKey, Boolean(forceRefresh))

    if (markViewed !== false) {
      await markPrAsViewedAndRead(prKey)
    }

    const [analyses, snapshot] = await Promise.all([
      readStoredJson<Record<string, AiPrAnalysisResult>>(STORAGE_KEYS.ANALYSES, {}),
      buildSnapshot()
    ])

    if (markViewed !== false) {
      orca.panels.post('dashboard.updated', { snapshot })
    }

    return {
      detail: boundDetailPatchesForIpc(detail, DETAIL_PATCH_BUDGET_BYTES),
      analysis: analyses[prKey] ?? null,
      job: activeJobs[prKey] ?? null,
      // パネルは、この応答を受け取るまでに届いた advice.updated を無視する。
      // 応答に古い状態が入らないように、ほかの待ち時間のあとに読む
      advice: await readCommentAdvice(prKey),
      snapshot
    }
  })

  orca.panels.handle('pr.getCommentAdvice', async ({ prKey }) => {
    // 返信のあとに詳細を取得し直せなかったときは、ここで取得する。
    // 古い詳細のままだと、ほかのパネルに、返信済みのコメントへ返信するボタンが残るため
    const detail = await fetchDetailDeduped(prKey).catch(() => null)
    return {
      detail: detail && boundDetailPatchesForIpc(detail, DETAIL_PATCH_BUDGET_BYTES),
      advice: await readCommentAdvice(prKey)
    }
  })

  orca.panels.handle('pr.getFilePatch', async ({ prKey, filename }) => {
    const detail = await fetchDetailDeduped(prKey, false)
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
    discardDetail(prKey)
    const snapshot = await syncFromGitHub({ forceFresh: true })
    return { snapshot }
  })

  orca.panels.handle('pr.applyReviewerPreset', async (input) => {
    const { prKey, presetId, reviewers, markReady } = input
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
        throw new Error(
          `プリセット (${found.repo}) と PR のリポジトリ (${targetPr.repo}) が一致しない`
        )
      }
      targetReviewers = found.reviewers
    }

    // 依頼するのは、まだ PR に関わっていないメンバーだけにする。
    // レビューを提出した人は reviewRequests から外れるため、承認済みだけを除外すると、
    // コメント済み・変更要求済みの人にもう一度レビュー依頼が飛んでしまう。
    // PR カードのボタンの判定（resolveDefaultReviewerPresetAction）と同じ範囲を除外する。
    const exclude = [
      viewerLogin,
      targetPr?.authorLogin ?? '',
      ...(targetPr?.requestedReviewers ?? []),
      ...(targetPr?.reviewerStatuses ?? []).map((rs) => rs.login)
    ].filter(Boolean)

    let isOpened = false
    let appliedReviewers: string[]
    try {
      if (markReady) {
        await gh.markReadyForReview(prKey)
        isOpened = true
      }
      appliedReviewers = await gh.requestReviewers(prKey, targetReviewers, exclude)
    } catch (err) {
      if (!markReady) throw err
      // レビュアーのセットに失敗した場合と、gh pr ready がタイムアウトした場合は、Draft の解除が GitHub に反映されていることがある。
      // 一覧に Draft のまま残らないよう、同期してから例外を投げる
      discardDetail(prKey)
      await syncFromGitHub({ forceFresh: true })
      if (!isOpened) throw err
      throw new Error(
        `PR はオープンしたが、レビュアーをセットできなかった: ${err instanceof Error ? err.message : String(err)}`
      )
    }

    discardDetail(prKey)
    const snapshot = await syncFromGitHub({ forceFresh: true })
    let freshDetail: PrDetailData | null = null
    try {
      const full = await fetchDetailDeduped(prKey, true)
      freshDetail = boundDetailPatchesForIpc(full, DETAIL_PATCH_BUDGET_BYTES)
    } catch {
      freshDetail = null
    }

    return { appliedReviewers, snapshot, detail: freshDetail }
  })

  orca.panels.handle('pr.updateReviewRequests', async ({ prKey, add, remove }) => {
    const [viewerLogin, storedPrs] = await Promise.all([
      readStoredJson<string>(STORAGE_KEYS.VIEWER, ''),
      readStoredJson<PrSummaryCard[]>(STORAGE_KEYS.PRS, [])
    ])
    const targetPr = detailCache.get(prKey)?.summary ?? storedPrs.find((p) => p.key === prKey)
    const excludeAdd = [targetPr?.authorLogin ?? ''].filter(Boolean)
    // 自分が作成者の場合は自分自身へのレビュー依頼も除外する
    if (
      viewerLogin &&
      targetPr?.authorLogin &&
      viewerLogin.toLowerCase() === targetPr.authorLogin.toLowerCase()
    ) {
      excludeAdd.push(viewerLogin)
    }

    const { added, removed } = await gh.updateReviewRequests(prKey, add, remove, excludeAdd)
    discardDetail(prKey)
    const snapshot = await syncFromGitHub({ forceFresh: true })
    let freshDetail: PrDetailData | null = null
    try {
      const full = await fetchDetailDeduped(prKey, true)
      freshDetail = boundDetailPatchesForIpc(full, DETAIL_PATCH_BUDGET_BYTES)
    } catch {
      freshDetail = null
    }
    return { added, removed, snapshot, detail: freshDetail }
  })

  orca.panels.handle('stack.getAll', async () => {
    const stored = await readStoredJson<PersistedStacksStore>(STORAGE_KEYS.PENDING_STACKS, {
      stacksByPr: {},
      reviewDraftsByPr: {}
    })
    return {
      stacksByPr: stored.stacksByPr && typeof stored.stacksByPr === 'object' ? stored.stacksByPr : {},
      reviewDraftsByPr:
        stored.reviewDraftsByPr && typeof stored.reviewDraftsByPr === 'object'
          ? stored.reviewDraftsByPr
          : {}
    }
  })

  orca.panels.handle('stack.setForPr', async ({ prKey, items, reviewDraft }) => {
    let nextItems: PendingReviewCommentItem[] = []
    let nextDraft = ''
    await withStorageLock(async () => {
      const current = await readStoredJson<PersistedStacksStore>(STORAGE_KEYS.PENDING_STACKS, {
        stacksByPr: {},
        reviewDraftsByPr: {}
      })
      const stacksByPr = { ...(current.stacksByPr ?? {}) }
      const reviewDraftsByPr = { ...(current.reviewDraftsByPr ?? {}) }

      if (items !== undefined) {
        if (items.length > 0) stacksByPr[prKey] = items
        else delete stacksByPr[prKey]
      }
      if (reviewDraft !== undefined) {
        if (reviewDraft) reviewDraftsByPr[prKey] = reviewDraft
        else delete reviewDraftsByPr[prKey]
      }

      nextItems = stacksByPr[prKey] ?? []
      nextDraft = reviewDraftsByPr[prKey] ?? ''
      await orca.storage.set(STORAGE_KEYS.PENDING_STACKS, { stacksByPr, reviewDraftsByPr })
    })

    orca.panels.post('stack.updated', {
      prKey,
      items: nextItems,
      reviewDraft: nextDraft
    })
    return { ok: true }
  })

  orca.panels.handle(
    'pr.submitReview',
    async ({
      prKey,
      clientRequestId,
      event,
      body,
      expectedHeadOid,
      inlineComments,
      generalStackBodies
    }) => {
      const postKey = `${prKey}::${clientRequestId}`
      // 投稿したあとに対象の行が変わっていると、再送のときの検証で中断してしまうので、検証も 1 回だけにする
      const { result: blocked, alreadyPosted } = await postOnce(postKey, async () => {
        // インライン指摘を含む場合は最新の headRefOid と差分に対して行位置を検証する
        const hasInlineInput = Boolean(inlineComments && inlineComments.length > 0)
        const currentDetail = await fetchDetailDeduped(prKey, hasInlineInput)
        const actualHeadOid = currentDetail.summary.headRefOid

        const validInlineThreads: {
          path: string
          line: number
          side: 'LEFT' | 'RIGHT'
          body: string
        }[] = []
        const fallbackBodySections: string[] = []

        for (const extra of generalStackBodies ?? []) {
          if (extra.trim()) {
            fallbackBodySections.push(formatJapanesePrComment(extra))
          }
        }

        // コミットが前進している場合、対象行のコード内容が変化していれば誤行投稿を防ぐため中断して最新差分を返す
        const headChangedFromExpected = Boolean(
          expectedHeadOid && actualHeadOid && expectedHeadOid !== actualHeadOid
        )

        for (const item of inlineComments ?? []) {
          const formatted = formatJapanesePrComment(item.body)
          if (!formatted) continue
          const fileObj = currentDetail.files.find((f) => f.filename === item.path)
          const itemHeadMismatch =
            headChangedFromExpected ||
            Boolean(item.headOid && actualHeadOid && item.headOid !== actualHeadOid)

          let matchedDiffRow: ReturnType<typeof parseUnifiedPatchLines>[number] | undefined
          if (fileObj && fileObj.patchChunks.length > 0 && item.line > 0) {
            const parsedRows = parseUnifiedPatchLines(fileObj.patchChunks.join('\n'))
            matchedDiffRow = parsedRows.find((r) =>
              item.side === 'LEFT' ? r.oldLine === item.line : r.newLine === item.line
            )
          }

          if (itemHeadMismatch) {
            const normPreview = (item.codePreview || '').trim().replace(/\s+/g, ' ')
            const normActual = (matchedDiffRow?.content || '').trim().replace(/\s+/g, ' ')
            const stillSameLineCode = Boolean(
              matchedDiffRow && normPreview && normActual && normActual.includes(normPreview)
            )
            if (!stillSameLineCode) {
              return {
                currentDetail,
                headMoved: {
                  currentHeadOid: actualHeadOid,
                  reason: `新しいコミット (${actualHeadOid.slice(0, 7)}) がプッシュされ ${item.path}:L${item.line} の行内容が移動・変更されたため、誤行への投稿を防止しました。最新の差分で行位置を確認して再送信してください。`
                }
              }
            }
          }

          if (matchedDiffRow) {
            validInlineThreads.push({
              path: item.path,
              line: item.line,
              side: item.side,
              body: formatted
            })
          } else {
            const locHeader = item.path
              ? `**\`${item.path}${item.line > 0 ? `:L${item.line}` : ''}\`**`
              : '**確認事項**'
            fallbackBodySections.push(`${locHeader}\n\n${formatted}`)
          }
        }

        const mainBody = body.trim() ? formatJapanesePrComment(body) : ''
        const combinedBody = [mainBody, ...fallbackBodySections].filter(Boolean).join('\n\n---\n\n')

        // 検証した currentDetail と同一の actualHeadOid にピン留めして送信する
        await gh.submitReview(prKey, event, combinedBody, {
          pullRequestGraphqlId: currentDetail.summary.graphqlId,
          commitOid: actualHeadOid,
          inlineThreads: validInlineThreads
        })
        return null
      })

      if (blocked) {
        // 投稿していないので、もう一度送信できるようにする
        githubPosts.delete(postKey)
        return {
          submitted: false,
          headMoved: blocked.headMoved,
          detail: boundDetailPatchesForIpc(blocked.currentDetail, DETAIL_PATCH_BUDGET_BYTES),
          snapshot: await buildSnapshot().catch(() => null)
        }
      }
      return { submitted: true, alreadyPosted, ...(await refreshAfterPosting(prKey)) }
    }
  )

  orca.panels.handle('pr.setThreadResolved', async ({ prKey, threadId, resolved }) => {
    await gh.setThreadResolved(threadId, resolved)
    discardDetail(prKey)
    const [detail, snapshot] = await Promise.all([
      fetchDetailDeduped(prKey, true),
      syncFromGitHub({ forceFresh: true })
    ])
    return {
      detail: boundDetailPatchesForIpc(detail, DETAIL_PATCH_BUDGET_BYTES),
      snapshot
    }
  })

  orca.panels.handle('pr.postComment', async (input) => {
    const { prKey, body, replyToId } = input
    return await postReplyOnce(input, async () => {
      const postedId = await gh.postGeneralComment(prKey, formatJapanesePrComment(body))
      if (replyToId && postedId) {
        await saveCommentAdvice(prKey, { replyTargets: { [postedId]: replyToId } }).catch((err) =>
          logAdviceError('返信した相手の保存エラー', prKey, err)
        )
      }
      return {}
    })
  })

  orca.panels.handle('pr.replyToThread', async (input) => {
    const { threadId, body, resolveThread } = input
    return await postReplyOnce(input, () =>
      gh.replyToReviewThread(threadId, formatJapanesePrComment(body), resolveThread)
    )
  })

  orca.panels.handle('pr.runAiCheck', async ({ prKey, refreshNotion }) => {
    const job = enqueueAiCheck(prKey, Boolean(refreshNotion))
    const snapshot = await buildSnapshot()
    orca.panels.post('dashboard.updated', { snapshot })
    return { job }
  })

  orca.panels.handle('pr.analyzeComment', async ({ prKey, targetId }) => {
    enqueueCommentAdvice(prKey, [targetId])
    await publishCommentAdvice(prKey)
    return { ok: true as const }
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

    const snapshot = await buildSnapshot()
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
    const snapshot = await buildSnapshot()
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
    const snapshot = await buildSnapshot()
    orca.panels.post('dashboard.updated', { snapshot })
    return { snapshot }
  })

  orca.commands.register('prReviews.refresh', async () => {
    const snap = await syncFromGitHub({ forceFresh: true })
    return `PR 同期完了: ${snap.prs.length} 件（未読 ${snap.unreadTotal} 件）`
  })

  orca.commands.register('prReviews.runAiPending', async () => {
    const snap = await buildSnapshot()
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

  orca.events.on('workspace.created', () => {
    void (async () => {
      const s = await readSettings()
      await discoverRepositories(s)
    })()
  })
  orca.events.on('workspace.removed', () => {
    pathToRepoCache.clear()
  })

  const settingsSub = orca.settings.onDidChange(({ key }) => {
    void (async () => {
      const s = await readSettings()
      if (s.pollIntervalSeconds !== currentPollIntervalSec) {
        schedulePollingTimer(s.pollIntervalSeconds)
      }
      if (key === 'repositories' || key === 'autoDiscoverOrcaProjects') {
        pathToRepoCache.clear()
        void syncFromGitHub({ forceFresh: true })
      }
    })()
  })

  if (!disableBackgroundTimersForTest) {
    initialTimer = setTimeout(() => {
      void (async () => {
        const s = await readSettings()
        schedulePollingTimer(s.pollIntervalSeconds)
        await syncFromGitHub({ isAutomaticPoll: true })
      })()
    }, 1_800)
    initialTimer.unref?.()
  }

  activeTeardown = async () => {
    abortController.abort()
    settingsSub.dispose()
    if (initialTimer) clearTimeout(initialTimer)
    if (pollTimer) clearInterval(pollTimer)
    // 中断した分析が、PR のコードの一時コピーを削除し終わるまで待つ
    await adviceDrain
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
  const newestFirst = Object.entries(record).sort((a, b) => getTime(b[1]) - getTime(a[1]))
  return takeStorable(newestFirst.slice(0, maxEntries))
}

/** 新しい順に並べた entries を、orca.storage.set で保存できるサイズに収まるところまで残す。先頭は必ず残す。 */
function takeStorable<T>(newestFirst: [string, T][]): Record<string, T> {
  const kept: [string, T][] = []
  let usedBytes = 0
  for (const entry of newestFirst) {
    usedBytes += utf8ByteLength(JSON.stringify(entry))
    if (kept.length > 0 && usedBytes > MAX_STORED_VALUE_BYTES) break
    kept.push(entry)
  }
  return Object.fromEntries(kept)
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
