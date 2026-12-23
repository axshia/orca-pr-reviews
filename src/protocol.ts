import type {
  AiJobState,
  AiPrAnalysisResult,
  DashboardSnapshot,
  PendingReviewCommentItem,
  PostedReply,
  PrCommentAdviceState,
  PrDetailData,
  RepoCollaboratorEntry,
  RepoReviewerPreset
} from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    'dashboard.getState': {
      output: { snapshot: DashboardSnapshot }
    }
    'avatars.get': {
      input: { logins: string[] }
      output: { avatars: Record<string, string> }
    }
    'media.getImageDataUri': {
      input: { url: string }
      output: {
        dataUri: string | null
        reason?: 'invalid_url' | 'too_large' | 'unsupported_type' | 'fetch_failed'
      }
    }
    'repo.getReviewerDirectory': {
      input: { repo: string; forceRefresh?: boolean }
      output: {
        repo: string
        users: RepoCollaboratorEntry[]
        fetchedAt: number
        source: 'assignableUsers' | 'participantsFallback'
      }
    }
    'pr.refresh': {
      output: { snapshot: DashboardSnapshot }
    }
    'pr.getDetail': {
      input: { prKey: string; forceRefresh?: boolean; markViewed?: boolean }
      output: {
        detail: PrDetailData
        analysis: AiPrAnalysisResult | null
        job: AiJobState | null
        advice: PrCommentAdviceState
        snapshot: DashboardSnapshot
      }
    }
    'pr.getFilePatch': {
      input: { prKey: string; filename: string }
      output: {
        patchChunks: string[]
        patchMissingReason?: 'binary_or_large' | 'empty'
      }
    }
    'pr.selectInViews': {
      input: {
        prKey: string
        reveal?: { file: string; side?: 'LEFT' | 'RIGHT'; line?: number }
        notificationId?: string
        // 送信元のビュー。送信元にも ui.prSelected が届くので、受け取った側で自分の送信を無視するために使う
        sourceViewId?: string
      }
      output: { ok: true }
    }
    'pr.assignSelf': {
      input: { prKey: string }
      output: { snapshot: DashboardSnapshot }
    }
    'pr.applyReviewerPreset': {
      // markReady が true のときは、Draft を解除してからレビュアーをセットする。
      // このとき presetId と reviewers を省略すると、Draft の解除だけを行う
      input: { prKey: string; presetId?: string; reviewers?: string[]; markReady?: boolean }
      output: {
        appliedReviewers: string[]
        snapshot: DashboardSnapshot
        detail: PrDetailData | null
      }
    }
    'pr.updateReviewRequests': {
      input: { prKey: string; add: string[]; remove: string[] }
      output: {
        added: string[]
        removed: string[]
        snapshot: DashboardSnapshot
        detail: PrDetailData | null
      }
    }
    'pr.submitReview': {
      input: {
        prKey: string
        clientRequestId: string
        event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'
        body: string
        expectedHeadOid?: string
        inlineComments?: {
          path: string
          line: number
          side: 'LEFT' | 'RIGHT'
          body: string
          headOid?: string
          codePreview?: string
        }[]
        generalStackBodies?: string[]
      }
      output: {
        submitted: boolean
        // 同じ clientRequestId の前回の送信で、すでに投稿していた場合は true
        alreadyPosted?: boolean
        headMoved?: { currentHeadOid: string; reason: string }
        refreshWarning?: string
        detail: PrDetailData | null
        snapshot: DashboardSnapshot | null
      }
    }
    'stack.getAll': {
      output: {
        stacksByPr: Record<string, PendingReviewCommentItem[]>
        reviewDraftsByPr: Record<string, string>
      }
    }
    'stack.setForPr': {
      input: {
        prKey: string
        items?: PendingReviewCommentItem[]
        reviewDraft?: string
      }
      output: { ok: true }
    }
    'pr.postComment': {
      // replyToId は、分析の枠から返信するときの、相手のコメントの ID
      input: { prKey: string; clientRequestId: string; body: string; replyToId?: string }
      output: PostedReply
    }
    'pr.replyToThread': {
      input: {
        prKey: string
        clientRequestId: string
        threadId: string
        body: string
        resolveThread?: boolean
      }
      output: PostedReply
    }
    'pr.setThreadResolved': {
      input: {
        prKey: string
        threadId: string
        resolved: boolean
      }
      output: { detail: PrDetailData; snapshot: DashboardSnapshot }
    }
    'pr.runAiCheck': {
      input: { prKey: string; refreshNotion?: boolean }
      output: { job: AiJobState }
    }
    'pr.analyzeComment': {
      // targetId は、スレッドの ID または全体コメント・レビューの ID
      input: { prKey: string; targetId: string }
      output: { ok: true }
    }
    'pr.getCommentAdvice': {
      input: { prKey: string }
      // detail は、GitHub から取得できなければ null
      output: { advice: PrCommentAdviceState; detail: PrDetailData | null }
    }
    'presets.save': {
      input: { preset: { id?: string; repo: string; label: string; reviewers: string[] } }
      output: { presets: RepoReviewerPreset[]; snapshot: DashboardSnapshot }
    }
    'presets.delete': {
      input: { presetId: string }
      output: { presets: RepoReviewerPreset[]; snapshot: DashboardSnapshot }
    }
    'notifications.markRead': {
      input: { prKey?: string; notificationId?: string; all?: boolean }
      output: { snapshot: DashboardSnapshot }
    }
  }

  interface PluginPanelEvents {
    'dashboard.updated': { snapshot: DashboardSnapshot }
    'ui.prSelected': {
      prKey: string
      reveal?: { file: string; side?: 'LEFT' | 'RIGHT'; line?: number }
      notificationId?: string
      sourceViewId?: string
    }
    'ai.jobUpdated': {
      job: AiJobState
      analysis: AiPrAnalysisResult | null
      snapshot: DashboardSnapshot
    }
    // 分析の結果と詳細は、イベントの上限（256 KiB）を超えることがある。
    // 超えたイベントは届かないので、内容は含めず、パネルが pr.getCommentAdvice で取得する
    'advice.updated': { prKey: string }
    'stack.updated': {
      prKey: string
      items: PendingReviewCommentItem[]
      reviewDraft: string
    }
  }
}
