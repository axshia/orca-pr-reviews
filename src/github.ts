import {
  extractNotionUrls,
  parseGitHubRepoFromRemote,
  parseReviewerList,
  type CommandRunner,
  type SpawnResult
} from './exec'
import { chunkTextByLines, safeShortText, truncateForOrca } from './japanese-format'
import {
  buildCommentExcerpt,
  extractReleaseRequestFromComments,
  formatCodeLocation,
  hasCommentByOthers
} from './panel-helpers'
import type {
  CiRollupState,
  FetchedCommentPreview,
  PrBranchInfo,
  PrChangedFile,
  PrDetailData,
  PrIssueComment,
  PrReviewRecord,
  PrReviewThread,
  PrSummaryCard,
  ReviewDecision,
  ReviewerStatusEntry
} from './types'

// 自分が作成した PR でだけ、リリース申請の判定に使う全体コメントの本文を取る。
// 本文は大きくなりうるので、判定に使わない他の検索（assigned / requested / reviewed）には追加しない。
const AUTHORED_PR_CARD_FRAGMENT = `
fragment AuthoredPrCard on PullRequest {
  ...PrCard
  releaseCheckComments: comments(last: 40) {
    nodes {
      author { login }
      body
      createdAt
    }
  }
}
`

/**
 * PR 一覧のクエリを組み立てる。
 * withReleaseComments が false のときは、リリース申請の判定用コメントを取らない軽いクエリにする。
 */
function buildPrListQuery(withReleaseComments: boolean): string {
  const authoredFragment = withReleaseComments ? 'AuthoredPrCard' : 'PrCard'
  return `
query PrList($authored: String!, $assigned: String!, $requested: String!, $reviewed: String!, $n: Int = 35) {
  rateLimit { remaining resetAt }
  viewer { login avatarUrl(size: 64) }
  authored: search(query: $authored, type: ISSUE, first: $n) { nodes { ...${authoredFragment} } }
  assigned: search(query: $assigned, type: ISSUE, first: $n) { nodes { ...PrCard } }
  requested: search(query: $requested, type: ISSUE, first: $n) { nodes { ...PrCard } }
  reviewed: search(query: $reviewed, type: ISSUE, first: $n) { nodes { ...PrCard } }
}
${PR_CARD_FRAGMENT}${withReleaseComments ? AUTHORED_PR_CARD_FRAGMENT : ''}`
}

/**
 * gh の応答が runner の上限サイズを超えたことを表すエラー。
 * 呼び出し側が「取る量を減らしてやり直す」と判断できるように、他の失敗と型で区別する。
 */
export class GraphqlResponseTooLargeError extends Error {
  constructor() {
    super('gh api graphql の応答が上限サイズを超過した')
    this.name = 'GraphqlResponseTooLargeError'
  }
}

const PR_CARD_FRAGMENT = `
fragment PrCard on PullRequest {
  id
  number
  title
  body
  url
  state
  isDraft
  createdAt
  updatedAt
  headRefName
  baseRefName
  headRefOid
  additions
  deletions
  changedFiles
  mergeable
  reviewDecision
  repository { nameWithOwner }
  author { login avatarUrl(size: 64) }
  assignees(first: 15) { nodes { login avatarUrl(size: 64) } }
  reviewRequests(first: 20) {
    nodes {
      requestedReviewer {
        __typename
        ... on User { login avatarUrl(size: 64) }
        ... on Team { slug }
        ... on Bot { login avatarUrl(size: 64) }
      }
    }
  }
  latestReviews(first: 20) {
    nodes {
      author { __typename login avatarUrl(size: 64) }
      state
      submittedAt
    }
  }
  reviews(last: 5) {
    totalCount
    nodes {
      id
      state
      body
      author { login avatarUrl(size: 64) }
    }
  }
  comments(last: 3) {
    totalCount
    nodes {
      id
      author { login avatarUrl(size: 64) }
    }
  }
  reviewThreads(first: 100) {
    totalCount
    nodes {
      id
      isResolved
    }
  }
  commits(last: 1) {
    nodes {
      commit {
        oid
        statusCheckRollup { state }
      }
    }
  }
}
`

// レートリミットの消費は、実際の件数ではなく取得件数の上限で決まる。
// 一覧のクエリ（4 つの検索で最大 140 件の PR）でスレッドのコメントも取得すると、1 回の同期で約 140 ポイント増える。
// 未解決のスレッドだけを ID で指定すれば、100 件まで 1 ポイントで取得できるため、クエリを分ける。
//
// コメントの id は取得しない。collectActivityTokens が新着のコメントとして扱い、通知と AI チェックの判定が変わるため。
const THREAD_COMMENTS_QUERY = `
query ThreadComments($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequestReviewThread {
      id
      comments(last: 50) {
        nodes {
          body
          author { login }
        }
      }
    }
  }
}
`

const COMMENT_PREVIEWS_QUERY = `
query CommentPreviews($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on IssueComment {
      id
      body
      createdAt
      author { login }
    }
    ... on PullRequestReview {
      id
      body
      createdAt
      author { login }
      comments(first: 1) {
        totalCount
        nodes { body path line originalLine }
      }
    }
  }
}
`

const PR_DETAIL_QUERY = `
query PrDetail($owner: String!, $name: String!, $number: Int!) {
  viewer { login avatarUrl(size: 64) }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      number
      title
      body
      url
      state
      isDraft
      createdAt
      updatedAt
      headRefName
      baseRefName
      headRefOid
      additions
      deletions
      changedFiles
      mergeable
      reviewDecision
      repository { nameWithOwner }
      author { login avatarUrl(size: 64) }
      assignees(first: 20) { nodes { login avatarUrl(size: 64) } }
      reviewRequests(first: 20) {
        nodes {
          requestedReviewer {
            __typename
            ... on User { login avatarUrl(size: 64) }
            ... on Team { slug }
            ... on Bot { login avatarUrl(size: 64) }
          }
        }
      }
      latestReviews(first: 20) {
        nodes {
          author { __typename login avatarUrl(size: 64) }
          state
          submittedAt
        }
      }
      reviews(last: 100) {
        totalCount
        nodes {
          id
          databaseId
          author { __typename login avatarUrl(size: 64) }
          state
          body
          submittedAt
          url
        }
      }
      comments(last: 100) {
        totalCount
        nodes {
          id
          databaseId
          author { __typename login avatarUrl(size: 64) }
          body
          createdAt
          url
        }
      }
      reviewThreads(last: 100) {
        totalCount
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          diffSide
          startLine
          viewerCanReply
          viewerCanResolve
          viewerCanUnresolve
          comments(last: 50) {
            nodes {
              id
              databaseId
              body
              path
              line
              originalLine
              diffHunk
              createdAt
              url
              author { login avatarUrl(size: 64) }
              replyTo { databaseId }
              pullRequestReview { id }
            }
          }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup { state }
          }
        }
      }
    }
  }
}
`

const REPLY_THREAD_MUTATION = `
mutation ReplyThread($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id databaseId url }
  }
}
`

const RESOLVE_THREAD_MUTATION = `
mutation ResolveThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}
`

const UNRESOLVE_THREAD_MUTATION = `
mutation UnresolveThread($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}
`

const REPO_ASSIGNABLE_USERS_QUERY = `
query RepoAssignableUsers($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    assignableUsers(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        login
        name
        avatarUrl(size: 64)
      }
    }
  }
}
`

const ADD_PR_BATCH_REVIEW_MUTATION = `
mutation AddPrBatchReview(
  $pullRequestId: ID!
  $commitOID: GitObjectID
  $event: PullRequestReviewEvent!
  $body: String
  $threads: [DraftPullRequestReviewThread!]
) {
  addPullRequestReview(
    input: {
      pullRequestId: $pullRequestId
      commitOID: $commitOID
      event: $event
      body: $body
      threads: $threads
    }
  ) {
    pullRequestReview {
      id
      state
      url
    }
  }
}
`

export function makePrKey(repo: string, number: number): string {
  return `${repo}#${number}`
}

export function splitPrKey(prKey: string): {
  repo: string
  owner: string
  name: string
  number: number
} {
  const match = prKey.match(/^([^/#\s]+)\/([^/#\s]+)#(\d+)$/)
  if (!match) {
    throw new Error(`不正な PR キー形式: ${safeShortText(prKey, 80)}`)
  }
  return {
    repo: `${match[1]}/${match[2]}`,
    owner: match[1],
    name: match[2],
    number: Number(match[3])
  }
}

type RawPrNode = Record<string, any>

/** GitHub への書き込みに失敗した理由を返す。gh がタイムアウトした場合は、stderr が空で、書き込みが反映されていることもある。 */
function describeGhWriteFailure(res: SpawnResult): string {
  return res.timedOut
    ? 'gh がタイムアウトしたため、GitHub に反映されたか確認できなかった'
    : safeShortText(res.stderr || res.stdout)
}

export class GitHubClient {
  private readonly runner: CommandRunner
  private readonly ghBin: string
  private readonly gitBin: string
  // 最後に取得できた、未解決のスレッドのコメント。取得に失敗した同期での判定に使う。キーはスレッドの ID
  private lastThreadComments = new Map<string, RawPrNode>()

  constructor(runner: CommandRunner, options?: { ghBin?: string; gitBin?: string }) {
    this.runner = runner
    this.ghBin = options?.ghBin || 'gh'
    this.gitBin = options?.gitBin || 'git'
  }

  async resolveRepoFromLocalPath(localPath: string): Promise<string | null> {
    try {
      const res = await this.runner({
        command: this.gitBin,
        args: ['-C', localPath, 'remote', 'get-url', 'origin'],
        timeoutMs: 5_000
      })
      if (res.exitCode !== 0) return null
      return parseGitHubRepoFromRemote(res.stdout)
    } catch {
      return null
    }
  }

  private async graphql<T = any>(
    query: string,
    variables: Record<string, unknown>,
    timeoutMs = 45_000
  ): Promise<T> {
    const payload = JSON.stringify({ query, variables })
    const res = await this.runner({
      command: this.ghBin,
      args: ['api', 'graphql', '--input', '-'],
      stdin: payload,
      timeoutMs
    })

    const isMutation = /^\s*mutation\b/i.test(query)
    if (res.timedOut) {
      throw new Error(isMutation ? describeGhWriteFailure(res) : 'gh api graphql がタイムアウトした')
    }
    if (res.truncated) {
      throw new GraphqlResponseTooLargeError()
    }

    // Fine-grained PAT で一部 Team レビュアー等が FORBIDDEN になると gh は exitCode 1 を返すが、
    // 読み取り query で stdout に data が含まれている場合はデータを利用して同期を継続する。
    // 一方、書き込み mutation では errors がある場合に失敗を握りつぶさないよう必ず例外化する。
    const trimmedOut = res.stdout.trim()
    if (trimmedOut.startsWith('{')) {
      let parsed: { data?: T; errors?: { message: string }[] } | null = null
      try {
        parsed = JSON.parse(trimmedOut)
      } catch {
        parsed = null
      }
      if (isMutation && parsed?.errors && parsed.errors.length > 0) {
        throw new Error(
          `GitHub GraphQL 更新エラー: ${safeShortText(parsed.errors.map((e) => e.message).join('; '))}`
        )
      }
      if (parsed?.data) {
        return parsed.data
      }
      if (parsed?.errors && parsed.errors.length > 0) {
        throw new Error(
          `GitHub GraphQL エラー: ${safeShortText(parsed.errors.map((e) => e.message).join('; '))}`
        )
      }
    }

    if (res.exitCode !== 0) {
      throw new Error(`gh api graphql 失敗: ${safeShortText(res.stderr || res.stdout)}`)
    }
    throw new Error('GitHub GraphQL からデータが返されなかった')
  }

  async fetchPullRequests(repos: string[]): Promise<{
    viewerLogin: string
    prs: PrSummaryCard[]
    avatarUrls: Map<string, string>
    rateLimitRemaining: number | null
    // コメントを取得できなかった未解決のスレッドがある場合の、件数と理由
    threadCommentsError: string | null
  }> {
    const repoChunks: string[][] = []
    if (repos.length === 0) {
      repoChunks.push([])
    } else {
      for (let i = 0; i < repos.length; i += 20) {
        repoChunks.push(repos.slice(i, i + 20))
      }
    }

    let viewerLogin = ''
    let rateLimitRemaining: number | null = null
    const avatarUrls = new Map<string, string>()
    const recordAvatar = (login?: string | null, url?: string | null) => {
      if (login && url && typeof url === 'string') {
        avatarUrls.set(login.toLowerCase(), url)
      }
    }

    const byKey = new Map<
      string,
      {
        node: RawPrNode
        roles: {
          isAuthor: boolean
          isAssigned: boolean
          isReviewRequested: boolean
          isReviewedByMe: boolean
        }
      }
    >()

    for (const chunk of repoChunks) {
      const repoFilter = chunk.map((r) => `repo:${r}`).join(' ')
      const base = ['is:pr', 'is:open', 'archived:false', 'sort:updated-desc', repoFilter]
        .filter(Boolean)
        .join(' ')

      type PrListData = {
        rateLimit?: { remaining?: number }
        viewer: { login: string; avatarUrl?: string }
        authored: { nodes: RawPrNode[] }
        assigned: { nodes: RawPrNode[] }
        requested: { nodes: RawPrNode[] }
        reviewed: { nodes: RawPrNode[] }
      }
      const listVariables = {
        authored: `${base} author:@me`,
        assigned: `${base} assignee:@me`,
        requested: `${base} review-requested:@me`,
        reviewed: `${base} reviewed-by:@me -author:@me`,
        n: 35
      }

      let data: PrListData
      try {
        data = await this.graphql<PrListData>(buildPrListQuery(true), listVariables)
      } catch (err) {
        // リリース申請の判定用コメントは本文を含むため、長いコメントが多いと応答が上限サイズを超えうる。
        // その場合に同期全体を失敗させないよう、コメントを取らないクエリでやり直す。
        // このときリリース申請は検出できず、該当の PR は「自分の PR」に残る。
        if (!(err instanceof GraphqlResponseTooLargeError)) throw err
        data = await this.graphql<PrListData>(buildPrListQuery(false), listVariables)
      }

      viewerLogin = data.viewer?.login || viewerLogin
      recordAvatar(data.viewer?.login, data.viewer?.avatarUrl)
      if (typeof data.rateLimit?.remaining === 'number') {
        rateLimitRemaining = data.rateLimit.remaining
      }

      const mergeNodes = (
        nodes: RawPrNode[] | undefined,
        roleKey: 'isAuthor' | 'isAssigned' | 'isReviewRequested' | 'isReviewedByMe'
      ) => {
        for (const node of nodes ?? []) {
          if (!node || typeof node.number !== 'number' || !node.repository?.nameWithOwner) continue
          collectAvatarsFromPrNode(node, recordAvatar)
          const key = makePrKey(node.repository.nameWithOwner, node.number)
          const existing = byKey.get(key)
          if (existing) {
            existing.roles[roleKey] = true
          } else {
            byKey.set(key, {
              node,
              roles: {
                isAuthor: roleKey === 'isAuthor',
                isAssigned: roleKey === 'isAssigned',
                isReviewRequested: roleKey === 'isReviewRequested',
                isReviewedByMe: roleKey === 'isReviewedByMe'
              }
            })
          }
        }
      }

      mergeNodes(data.authored?.nodes, 'isAuthor')
      mergeNodes(data.assigned?.nodes, 'isAssigned')
      mergeNodes(data.requested?.nodes, 'isReviewRequested')
      mergeNodes(data.reviewed?.nodes, 'isReviewedByMe')
    }

    const threadCommentsError = await this.attachUnresolvedThreadComments(
      [...byKey.values()].map((entry) => entry.node)
    )

    const prs: PrSummaryCard[] = []
    for (const [, entry] of byKey) {
      prs.push(normalizePrSummaryCard(entry.node, viewerLogin, entry.roles))
    }

    prs.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    return { viewerLogin, prs, avatarUrls, rateLimitRemaining, threadCommentsError }
  }

  /**
   * 未解決のスレッドのコメントを取得し、各スレッドの comments に設定する。
   *
   * 取得できなかったスレッドには、前回取得したコメントを設定する。前回のコメントもなければ、comments を設定しない。
   * 取得に失敗しても PR 一覧の同期は続けられるので、例外にせず、取得できなかった件数と理由を返す。
   */
  private async attachUnresolvedThreadComments(prNodes: RawPrNode[]): Promise<string | null> {
    const threadsById = new Map<string, RawPrNode>()
    for (const prNode of prNodes) {
      for (const thread of prNode.reviewThreads?.nodes ?? []) {
        if (thread?.id && !thread.isResolved) threadsById.set(thread.id, thread)
      }
    }

    const ids = [...threadsById.keys()]
    const idChunks: string[][] = []
    // nodes(ids:) に指定できる ID は 100 件まで
    for (let i = 0; i < ids.length; i += 100) {
      idChunks.push(ids.slice(i, i + 100))
    }
    const fetched = new Map<string, RawPrNode>()
    let reason = 'GitHub の応答に含まれていない'
    await Promise.all(
      idChunks.map(async (chunk) => {
        try {
          // 応答がないと一覧の更新も遅れる。取得できなくても同期は続けられるため、他のクエリより早く打ち切る
          const data = await this.graphql<{ nodes?: (RawPrNode | null)[] }>(
            THREAD_COMMENTS_QUERY,
            { ids: chunk },
            15_000
          )
          for (const node of data.nodes ?? []) {
            // GraphQL の部分エラーでは、スレッドやコメントの一部が null になる。
            // 欠けたコメントが他の人のものかを判定できないため、取得できなかったものとして扱う
            if (node?.comments?.nodes?.every(Boolean)) fetched.set(node.id, node.comments)
          }
        } catch (err) {
          reason = err instanceof Error ? err.message : String(err)
        }
      })
    )

    const nextThreadComments = new Map<string, RawPrNode>()
    for (const [id, thread] of threadsById) {
      const comments = fetched.get(id) ?? this.lastThreadComments.get(id)
      if (!comments) continue
      thread.comments = comments
      nextThreadComments.set(id, comments)
    }
    this.lastThreadComments = nextThreadComments

    const missingCount = ids.length - fetched.size
    return missingCount > 0 ? `${missingCount} 件のスレッド: ${reason}` : null
  }

  /**
   * 新着のコメントとレビューの冒頭を、ID ごとに返す。
   * 本文のないレビュー（コードへのコメントだけを送信したもの）は、最初のコードへのコメントの冒頭を返す。
   * 削除されたコメントは、結果に含まれない。
   */
  async fetchCommentPreviews(ids: string[]): Promise<Map<string, FetchedCommentPreview>> {
    const previews = new Map<string, FetchedCommentPreview>()
    if (ids.length === 0) return previews
    // nodes(ids:) に指定できる ID は 100 件まで。超えた分の通知には、冒頭を表示しない
    const data = await this.graphql<{ nodes?: RawPrNode[] }>(
      COMMENT_PREVIEWS_QUERY,
      { ids: ids.slice(0, 100) },
      15_000
    )
    for (const node of data.nodes ?? []) {
      if (!node?.id) continue
      const reviewBody = String(node.body || '').trim()
      const codeComment = reviewBody ? null : node.comments?.nodes?.[0]
      previews.set(String(node.id), {
        text: buildCommentExcerpt(reviewBody || String(codeComment?.body || '')),
        location: codeComment?.path
          ? formatCodeLocation(codeComment.path, codeComment.line ?? codeComment.originalLine)
          : null,
        authorLogin: String(node.author?.login || 'ghost'),
        createdAt: String(node.createdAt || ''),
        commentCount: node.comments
          ? Math.max(1, Number(node.comments.totalCount || 0) + (reviewBody ? 1 : 0))
          : 1
      })
    }
    return previews
  }

  /**
   * リポジトリの Open PR のブランチ名を取得する。
   *
   * fetchPullRequests は、自分が作成者・アサイン先・レビュー依頼先であるか、自分がレビュー済みの PR だけを返す。
   * スタックの一部にしか関係していないと親の PR が欠け、2 番目の PR を 1 番目と判定してしまうので、別に取得する。
   *
   * Open PR が 100 件を超えるリポジトリでは、更新の新しい 100 件だけを返す。
   */
  async fetchOpenPrBranches(repos: string[]): Promise<PrBranchInfo[]> {
    const branches: PrBranchInfo[] = []
    for (let i = 0; i < repos.length; i += 20) {
      const chunk = repos.slice(i, i + 20)
      const variables: Record<string, string> = {}
      chunk.forEach((repo, idx) => {
        const [owner, name] = repo.split('/')
        variables[`owner${idx}`] = owner
        variables[`name${idx}`] = name
      })
      const query = `
query OpenPrBranches(${chunk.map((_, idx) => `$owner${idx}: String!, $name${idx}: String!`).join(', ')}) {
  ${chunk
    .map(
      (_, idx) => `repo${idx}: repository(owner: $owner${idx}, name: $name${idx}) {
    pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { number headRefName baseRefName repository { nameWithOwner } }
    }
  }`
    )
    .join('\n  ')}
}
`
      const data = await this.graphql<
        Record<string, { pullRequests?: { nodes?: RawPrNode[] } } | null>
      >(query, variables)
      for (const idx of chunk.keys()) {
        for (const node of data[`repo${idx}`]?.pullRequests?.nodes ?? []) {
          const repo = node?.repository?.nameWithOwner
          if (!repo || typeof node.number !== 'number') continue
          branches.push({
            key: makePrKey(repo, node.number),
            repo,
            number: node.number,
            headRefName: String(node.headRefName || ''),
            baseRefName: String(node.baseRefName || '')
          })
        }
      }
    }
    return branches
  }

  async fetchPullRequestDetail(prKey: string): Promise<{
    detail: PrDetailData
    avatarUrls: Map<string, string>
  }> {
    const { owner, name, repo, number } = splitPrKey(prKey)

    const [graphqlData, filesRes] = await Promise.all([
      this.graphql<{
        viewer: { login: string; avatarUrl?: string }
        repository: { pullRequest: RawPrNode | null } | null
      }>(PR_DETAIL_QUERY, { owner, name, number }),
      this.runner({
        command: this.ghBin,
        args: ['api', '--paginate', '--slurp', `repos/${repo}/pulls/${number}/files?per_page=100`],
        timeoutMs: 45_000
      })
    ])

    const prNode = graphqlData.repository?.pullRequest
    if (!prNode) {
      throw new Error(`PR が見つからない: ${prKey}`)
    }

    if (filesRes.timedOut || filesRes.truncated || filesRes.exitCode !== 0) {
      throw new Error(
        `PR ファイル差分の取得に失敗 (${prKey}): ${safeShortText(
          filesRes.timedOut
            ? 'タイムアウト'
            : filesRes.truncated
              ? '応答サイズ上限超過'
              : filesRes.stderr || filesRes.stdout
        )}`
      )
    }

    let rawFiles: any[] = []
    const filesStdout = filesRes.stdout.trim()
    if (filesStdout) {
      let parsedFiles: unknown
      try {
        parsedFiles = JSON.parse(filesStdout)
      } catch (err) {
        throw new Error(
          `PR ファイル差分 JSON の解析に失敗 (${prKey}): ${safeShortText(
            err instanceof Error ? err.message : String(err)
          )}`
        )
      }
      if (Array.isArray(parsedFiles)) {
        rawFiles = Array.isArray(parsedFiles[0]) ? parsedFiles.flat() : parsedFiles
      }
    }

    const avatarUrls = new Map<string, string>()
    const recordAvatar = (login?: string | null, url?: string | null) => {
      if (login && url && typeof url === 'string') {
        avatarUrls.set(login.toLowerCase(), url)
      }
    }
    recordAvatar(graphqlData.viewer?.login, graphqlData.viewer?.avatarUrl)
    collectAvatarsFromPrNode(prNode, recordAvatar)

    const viewerLogin = graphqlData.viewer?.login || ''
    const viewerLower = viewerLogin.toLowerCase()
    const authorLogin = prNode.author?.login || ''
    const isAuthor = Boolean(viewerLower && authorLogin.toLowerCase() === viewerLower)
    const assignees: string[] = (prNode.assignees?.nodes ?? [])
      .map((a: any) => a?.login)
      .filter(Boolean)
    const requestedReviewers = extractRequestedReviewers(prNode.reviewRequests?.nodes ?? [])
    const latestReviews: { authorLogin: string; state: string }[] = (
      prNode.latestReviews?.nodes ?? []
    ).map((r: any) => ({ authorLogin: r?.author?.login || '', state: r?.state || '' }))

    const summary = normalizePrSummaryCard(prNode, viewerLogin, {
      isAuthor,
      isAssigned: Boolean(viewerLower && assignees.some((l) => l.toLowerCase() === viewerLower)),
      isReviewRequested: Boolean(
        viewerLower && requestedReviewers.some((r) => r.login.toLowerCase() === viewerLower)
      ),
      isReviewedByMe: Boolean(
        !isAuthor &&
          viewerLower &&
          latestReviews.some((r) => r.authorLogin.toLowerCase() === viewerLower)
      )
    })

    const reviews: PrReviewRecord[] = (prNode.reviews?.nodes ?? [])
      .filter((r: any) => Boolean(r) && String(r.state || '').toUpperCase() !== 'PENDING')
      .map((r: any) => {
        recordAvatar(r.author?.login, r.author?.avatarUrl)
        return {
          id: String(r.id || ''),
          databaseId: typeof r.databaseId === 'number' ? r.databaseId : null,
          authorLogin: r.author?.login || 'ghost',
          authorIsBot: r.author?.__typename === 'Bot',
          state: String(r.state || 'COMMENTED'),
          body: truncateForOrca(String(r.body || ''), 6_000),
          submittedAt: r.submittedAt ?? null,
          url: String(r.url || summary.url)
        }
      })

    const issueComments: PrIssueComment[] = (prNode.comments?.nodes ?? [])
      .filter(Boolean)
      .map((c: any) => {
        recordAvatar(c.author?.login, c.author?.avatarUrl)
        return {
          id: String(c.id || ''),
          databaseId: typeof c.databaseId === 'number' ? c.databaseId : null,
          authorLogin: c.author?.login || 'ghost',
          authorIsBot: c.author?.__typename === 'Bot',
          body: truncateForOrca(String(c.body || ''), 6_000),
          createdAt: String(c.createdAt || ''),
          url: String(c.url || summary.url)
        }
      })

    const reviewThreads: PrReviewThread[] = (prNode.reviewThreads?.nodes ?? [])
      .filter(Boolean)
      .map((t: any) => ({
        id: String(t.id || ''),
        isResolved: Boolean(t.isResolved),
        isOutdated: Boolean(t.isOutdated),
        path: String(t.path || ''),
        line: typeof t.line === 'number' ? t.line : null,
        originalLine: typeof t.originalLine === 'number' ? t.originalLine : null,
        diffSide:
          t.diffSide === 'LEFT' || t.diffSide === 'RIGHT' ? t.diffSide : null,
        startLine: typeof t.startLine === 'number' ? t.startLine : null,
        viewerCanReply: typeof t.viewerCanReply === 'boolean' ? t.viewerCanReply : true,
        viewerCanResolve: typeof t.viewerCanResolve === 'boolean' ? t.viewerCanResolve : !t.isResolved,
        viewerCanUnresolve: typeof t.viewerCanUnresolve === 'boolean' ? t.viewerCanUnresolve : Boolean(t.isResolved),
        comments: (t.comments?.nodes ?? []).filter(Boolean).map((c: any) => {
          recordAvatar(c.author?.login, c.author?.avatarUrl)
          return {
            id: String(c.id || ''),
            databaseId: typeof c.databaseId === 'number' ? c.databaseId : null,
            authorLogin: c.author?.login || 'ghost',
            body: truncateForOrca(String(c.body || ''), 6_000),
            path: String(c.path || t.path || ''),
            line: typeof c.line === 'number' ? c.line : null,
            originalLine: typeof c.originalLine === 'number' ? c.originalLine : null,
            diffHunk: truncateForOrca(String(c.diffHunk || ''), 4_000),
            createdAt: String(c.createdAt || ''),
            url: String(c.url || summary.url),
            replyToDatabaseId:
              typeof c.replyTo?.databaseId === 'number' ? c.replyTo.databaseId : null,
            reviewId: c.pullRequestReview?.id ? String(c.pullRequestReview.id) : null
          }
        })
      }))

    const files: PrChangedFile[] = rawFiles.map((f: any) => {
      const patch = typeof f.patch === 'string' ? f.patch : ''
      const patchChunks = patch ? chunkTextByLines(patch, 11_000) : []
      const missingReason: 'empty' | 'binary_or_large' =
        Number(f.changes || 0) === 0 ? 'empty' : 'binary_or_large'
      return {
        filename: String(f.filename || ''),
        ...(typeof f.previous_filename === 'string'
          ? { previousFilename: f.previous_filename }
          : {}),
        status: String(f.status || 'modified'),
        additions: Number(f.additions || 0),
        deletions: Number(f.deletions || 0),
        changes: Number(f.changes || 0),
        patchChunks,
        ...(!patch ? { patchMissingReason: missingReason } : {})
      }
    })

    return {
      detail: {
        summary,
        body: truncateForOrca(String(prNode.body || '')),
        reviews,
        issueComments,
        reviewThreads,
        files,
        fetchedAt: Date.now()
      },
      avatarUrls
    }
  }

  async assignSelf(prKey: string): Promise<void> {
    const { repo, number } = splitPrKey(prKey)
    const res = await this.runner({
      command: this.ghBin,
      args: ['pr', 'edit', String(number), '-R', repo, '--add-assignee', '@me'],
      timeoutMs: 25_000
    })
    if (res.exitCode !== 0) {
      throw new Error(`自動アサイン失敗 (${prKey}): ${safeShortText(res.stderr || res.stdout)}`)
    }
  }

  /** Draft を解除する。すでに Open の PR に実行しても、gh は成功を返す。 */
  async markReadyForReview(prKey: string): Promise<void> {
    const { repo, number } = splitPrKey(prKey)
    const res = await this.runner({
      command: this.ghBin,
      args: ['pr', 'ready', String(number), '-R', repo],
      timeoutMs: 25_000
    })
    if (res.exitCode !== 0) {
      throw new Error(`PR のオープン失敗 (${prKey}): ${describeGhWriteFailure(res)}`)
    }
  }

  async requestReviewers(
    prKey: string,
    reviewers: string[],
    excludeLogins: string[] = []
  ): Promise<string[]> {
    const { repo, number } = splitPrKey(prKey)
    const excluded = new Set(excludeLogins.filter(Boolean).map((l) => l.toLowerCase()))
    const targets = parseReviewerList(reviewers).filter((r) => !excluded.has(r.toLowerCase()))
    if (targets.length === 0) {
      return []
    }

    const res = await this.runner({
      command: this.ghBin,
      args: ['pr', 'edit', String(number), '-R', repo, '--add-reviewer', targets.join(',')],
      timeoutMs: 30_000
    })
    if (res.exitCode !== 0) {
      throw new Error(`レビュアー設定失敗 (${prKey}): ${describeGhWriteFailure(res)}`)
    }
    return targets
  }

  async fetchRepoAssignableUsers(repo: string): Promise<{
    users: { login: string; name: string | null; avatarUrl: string }[]
    avatarUrls: Map<string, string>
  }> {
    const [owner, name] = repo.split('/')
    if (!owner || !name) {
      return { users: [], avatarUrls: new Map() }
    }

    const users: { login: string; name: string | null; avatarUrl: string }[] = []
    const avatarUrls = new Map<string, string>()
    const seen = new Set<string>()
    let after: string | null = null

    for (let page = 0; page < 5; page++) {
      const data: any = await this.graphql(REPO_ASSIGNABLE_USERS_QUERY, {
        owner,
        name,
        after
      })
      const conn = data?.repository?.assignableUsers
      if (!conn) break

      for (const node of conn.nodes ?? []) {
        const login = typeof node?.login === 'string' ? node.login.trim() : ''
        if (!login || seen.has(login.toLowerCase())) continue
        seen.add(login.toLowerCase())
        const avatarUrl = typeof node?.avatarUrl === 'string' ? node.avatarUrl : ''
        if (avatarUrl) {
          avatarUrls.set(login.toLowerCase(), avatarUrl)
        }
        users.push({
          login,
          name: typeof node?.name === 'string' && node.name.trim() ? node.name.trim() : null,
          avatarUrl
        })
      }

      if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) {
        break
      }
      after = String(conn.pageInfo.endCursor)
    }

    return { users, avatarUrls }
  }

  async updateReviewRequests(
    prKey: string,
    addLogins: string[],
    removeLogins: string[],
    excludeAddLogins: string[] = []
  ): Promise<{ added: string[]; removed: string[] }> {
    const { repo, number } = splitPrKey(prKey)
    const excluded = new Set(excludeAddLogins.filter(Boolean).map((l) => l.toLowerCase()))
    const added = parseReviewerList(addLogins).filter((r) => !excluded.has(r.toLowerCase()))
    const removed = parseReviewerList(removeLogins)
    if (added.length === 0 && removed.length === 0) {
      return { added: [], removed: [] }
    }

    const args = ['pr', 'edit', String(number), '-R', repo]
    if (added.length > 0) {
      args.push('--add-reviewer', added.join(','))
    }
    if (removed.length > 0) {
      args.push('--remove-reviewer', removed.join(','))
    }

    const res = await this.runner({
      command: this.ghBin,
      args,
      timeoutMs: 30_000
    })
    if (res.exitCode !== 0) {
      throw new Error(`レビュアー更新失敗 (${prKey}): ${safeShortText(res.stderr || res.stdout)}`)
    }
    return { added, removed }
  }

  async submitReview(
    prKey: string,
    event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
    body: string,
    options?: {
      pullRequestGraphqlId?: string
      commitOid?: string
      inlineThreads?: {
        path: string
        line: number
        side: 'LEFT' | 'RIGHT'
        body: string
      }[]
    }
  ): Promise<void> {
    const trimmedBody = body.trim()
    const inlineThreads = (options?.inlineThreads ?? []).filter(
      (t) => t.path && t.line > 0 && t.body.trim()
    )

    if (event !== 'APPROVE' && !trimmedBody && inlineThreads.length === 0) {
      throw new Error('Request Changes または Comment には総評本文またはスタックコメントが必要')
    }

    if (inlineThreads.length > 0) {
      if (!options?.pullRequestGraphqlId) {
        throw new Error('インラインコメント一括送信に必要な PullRequest GraphQL ID が取得できていない')
      }
      await this.graphql(ADD_PR_BATCH_REVIEW_MUTATION, {
        pullRequestId: options.pullRequestGraphqlId,
        ...(options.commitOid ? { commitOID: options.commitOid } : {}),
        event,
        ...(trimmedBody ? { body: trimmedBody } : {}),
        threads: inlineThreads.map((t) => ({
          path: t.path,
          line: t.line,
          side: t.side,
          body: t.body.trim()
        }))
      })
      return
    }

    const { repo, number } = splitPrKey(prKey)
    const flag =
      event === 'APPROVE'
        ? '--approve'
        : event === 'REQUEST_CHANGES'
          ? '--request-changes'
          : '--comment'

    const args = ['pr', 'review', String(number), '-R', repo, flag]
    if (trimmedBody) {
      args.push('--body-file', '-')
    }

    const res = await this.runner({
      command: this.ghBin,
      args,
      stdin: trimmedBody ? trimmedBody : undefined,
      timeoutMs: 30_000
    })

    if (res.exitCode !== 0) {
      throw new Error(`レビュー送信失敗 (${prKey}): ${safeShortText(res.stderr || res.stdout)}`)
    }
  }

  async setThreadResolved(threadId: string, resolved: boolean): Promise<void> {
    await this.graphql(resolved ? RESOLVE_THREAD_MUTATION : UNRESOLVE_THREAD_MUTATION, {
      threadId
    })
  }

  /** 投稿したコメントの databaseId を返す。gh の出力から読み取れないときは null を返す。 */
  async postGeneralComment(prKey: string, body: string): Promise<string | null> {
    const trimmed = body.trim()
    if (!trimmed) {
      throw new Error('空のコメントは投稿できない')
    }
    const { repo, number } = splitPrKey(prKey)
    const res = await this.runner({
      command: this.ghBin,
      args: ['pr', 'comment', String(number), '-R', repo, '--body-file', '-'],
      stdin: trimmed,
      timeoutMs: 30_000
    })
    if (res.exitCode !== 0) {
      throw new Error(`コメント投稿失敗 (${prKey}): ${describeGhWriteFailure(res)}`)
    }
    return res.stdout.match(/#issuecomment-(\d+)/)?.[1] ?? null
  }

  async replyToReviewThread(
    threadId: string,
    body: string,
    resolveThread = false
  ): Promise<{ resolveError?: string }> {
    const trimmed = body.trim()
    if (!trimmed) {
      throw new Error('空の返信は投稿できない')
    }
    await this.graphql(REPLY_THREAD_MUTATION, { threadId, body: trimmed })
    if (resolveThread) {
      try {
        await this.graphql(RESOLVE_THREAD_MUTATION, { threadId })
      } catch (err) {
        return {
          resolveError: safeShortText(err instanceof Error ? err.message : String(err), 240)
        }
      }
    }
    return {}
  }
}

function collectAvatarsFromPrNode(
  node: RawPrNode,
  record: (login?: string | null, url?: string | null) => void
): void {
  record(node.author?.login, node.author?.avatarUrl)
  for (const a of node.assignees?.nodes ?? []) {
    record(a?.login, a?.avatarUrl)
  }
  for (const item of node.reviewRequests?.nodes ?? []) {
    const rr = item?.requestedReviewer
    if (rr?.login) record(rr.login, rr.avatarUrl)
  }
  for (const r of node.latestReviews?.nodes ?? []) {
    record(r?.author?.login, r?.author?.avatarUrl)
  }
}

function extractRequestedReviewers(
  nodes: any[]
): { login: string; isTeam: boolean; isBot: boolean }[] {
  const out: { login: string; isTeam: boolean; isBot: boolean }[] = []
  for (const item of nodes) {
    const rr = item?.requestedReviewer
    if (!rr) continue
    if (rr.__typename === 'Team' && rr.slug) {
      out.push({ login: String(rr.slug), isTeam: true, isBot: false })
    } else if (rr.login) {
      out.push({
        login: String(rr.login),
        isTeam: false,
        isBot: rr.__typename === 'Bot'
      })
    }
  }
  return out
}

function collectActivityTokens(node: RawPrNode): { id: string; authorLogin: string }[] {
  const tokens: { id: string; authorLogin: string }[] = []
  for (const c of node.comments?.nodes ?? []) {
    if (c?.id) {
      tokens.push({ id: `ic:${c.id}`, authorLogin: String(c.author?.login || '') })
    }
  }
  for (const r of node.reviews?.nodes ?? []) {
    const state = String(r?.state || '').toUpperCase()
    if (r?.id && state !== 'PENDING' && (state === 'COMMENTED' || String(r?.body || '').trim())) {
      tokens.push({ id: `rv:${r.id}`, authorLogin: String(r.author?.login || '') })
    }
  }
  for (const t of node.reviewThreads?.nodes ?? []) {
    for (const tc of t?.comments?.nodes ?? []) {
      if (tc?.id) {
        tokens.push({ id: `tc:${tc.id}`, authorLogin: String(tc.author?.login || '') })
      }
    }
  }
  return tokens
}

function normalizePrSummaryCard(
  node: RawPrNode,
  viewerLogin: string,
  roles: PrSummaryCard['roles']
): PrSummaryCard {
  const viewerLower = viewerLogin.toLowerCase()
  const repo = String(node.repository?.nameWithOwner || '')
  const number = Number(node.number)
  const key = makePrKey(repo, number)
  const authorLogin = String(node.author?.login || 'ghost')
  const assignees: string[] = (node.assignees?.nodes ?? [])
    .map((a: any) => a?.login)
    .filter(Boolean)

  const requestedEntries = extractRequestedReviewers(node.reviewRequests?.nodes ?? [])
  const requestedReviewers = requestedEntries.map((r) => r.login)

  const statusMap = new Map<string, ReviewerStatusEntry>()
  for (const rev of node.latestReviews?.nodes ?? []) {
    const login = rev?.author?.login
    if (!login) continue
    const rawState = String(rev.state || '').toUpperCase()
    if (rawState === 'PENDING') continue
    const normalizedState: ReviewerStatusEntry['state'] =
      rawState === 'APPROVED' ||
      rawState === 'CHANGES_REQUESTED' ||
      rawState === 'COMMENTED' ||
      rawState === 'DISMISSED'
        ? rawState
        : 'COMMENTED'
    statusMap.set(login.toLowerCase(), {
      login,
      state: normalizedState,
      submittedAt: rev.submittedAt ?? null,
      ...(rev?.author?.__typename === 'Bot' ? { isBot: true } : {})
    })
  }

  for (const req of requestedEntries) {
    statusMap.set(req.login.toLowerCase(), {
      login: req.login,
      state: 'PENDING',
      submittedAt: null,
      isTeam: req.isTeam,
      ...(req.isBot ? { isBot: true } : {})
    })
  }

  const myReviewState = viewerLower ? (statusMap.get(viewerLower)?.state ?? null) : null

  const threadNodes: any[] = node.reviewThreads?.nodes ?? []
  const totalThreadCount = Number(node.reviewThreads?.totalCount ?? threadNodes.length)
  const unresolvedThreadCount = threadNodes.filter((t) => {
    if (!t || t.isResolved) return false
    // コメントを取得できなかったスレッドは、他の人のコメントを見落とさないように数える
    if (!t.comments?.nodes) return true
    const comments = t.comments.nodes.filter(Boolean).map((c: any) => ({
      authorLogin: String(c.author?.login || 'ghost'),
      body: String(c.body || '')
    }))
    return hasCommentByOthers(comments, viewerLogin)
  }).length

  const lastCommit = (node.commits?.nodes ?? [])[0]?.commit
  const rawRollup = lastCommit?.statusCheckRollup?.state
  const ciState: CiRollupState =
    rawRollup === 'SUCCESS' ||
    rawRollup === 'FAILURE' ||
    rawRollup === 'ERROR' ||
    rawRollup === 'PENDING' ||
    rawRollup === 'EXPECTED'
      ? rawRollup
      : null

  const rawDecision = node.reviewDecision
  const reviewDecision: ReviewDecision =
    rawDecision === 'APPROVED' ||
    rawDecision === 'CHANGES_REQUESTED' ||
    rawDecision === 'REVIEW_REQUIRED'
      ? rawDecision
      : null

  const isAuthor =
    roles.isAuthor || Boolean(viewerLower && authorLogin.toLowerCase() === viewerLower)
  const isAssigned =
    roles.isAssigned ||
    Boolean(viewerLower && assignees.some((a) => a.toLowerCase() === viewerLower))
  const isReviewRequested =
    roles.isReviewRequested ||
    Boolean(viewerLower && requestedReviewers.some((r) => r.toLowerCase() === viewerLower))
  const activityTokens = collectActivityTokens(node)

  // リリース申請は自分の PR でだけ判定する。
  // 一覧では releaseCheckComments、詳細では comments に本文付きのコメントが入るので、ある方を使う。
  const releaseRequest = isAuthor
    ? extractReleaseRequestFromComments(
        node.releaseCheckComments?.nodes ?? node.comments?.nodes ?? [],
        authorLogin
      )
    : null

  return {
    key,
    graphqlId: String(node.id || ''),
    repo,
    number,
    title: String(node.title || ''),
    url: String(node.url || ''),
    state: String(node.state || 'OPEN'),
    isDraft: Boolean(node.isDraft),
    createdAt: String(node.createdAt || ''),
    updatedAt: String(node.updatedAt || ''),
    headRefName: String(node.headRefName || ''),
    baseRefName: String(node.baseRefName || ''),
    headRefOid: String(node.headRefOid || lastCommit?.oid || ''),
    additions: Number(node.additions || 0),
    deletions: Number(node.deletions || 0),
    changedFiles: Number(node.changedFiles || 0),
    mergeable: typeof node.mergeable === 'string' ? node.mergeable : null,
    reviewDecision,
    ciState,
    authorLogin,
    assignees,
    requestedReviewers,
    reviewerStatuses: Array.from(statusMap.values()),
    myReviewState,
    commentCount: Number(node.comments?.totalCount || 0),
    totalThreadCount,
    unresolvedThreadCount,
    ...(activityTokens.length > 0 ? { latestActivityTokens: activityTokens } : {}),
    notionUrls: extractNotionUrls(String(node.body || '')),
    ...(releaseRequest ? { releaseRequest } : {}),
    roles: {
      isAuthor,
      isAssigned,
      isReviewRequested,
      isReviewedByMe: !isAuthor && roles.isReviewedByMe
    },
    unread: {
      neverViewed: true,
      unreadEventCount: 0,
      isUnread: true,
      hasNewApproval: false,
      hasNewChangesRequested: false,
      hasNewComment: false,
      hasNewReviewRequest: false,
      hasAiAlert: false
    },
    aiStatus: 'idle',
    aiVerdict: null,
    aiVerdictHeadline: null,
    aiAnalyzedHeadOid: null
  }
}
