import type {
  AiJobState,
  AiPrAnalysisResult,
  DashboardSnapshot,
  PrDetailData,
  PrSummaryCard,
  RepoReviewerPreset
} from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    'dashboard.getState': {
      output: { snapshot: DashboardSnapshot }
    }
    'pr.refresh': {
      output: { snapshot: DashboardSnapshot }
    }
    'pr.getDetail': {
      input: { prKey: string; forceRefresh?: boolean }
      output: {
        detail: PrDetailData
        analysis: AiPrAnalysisResult | null
        job: AiJobState | null
      }
    }
    'pr.getFilePatch': {
      input: { prKey: string; filename: string }
      output: {
        patchChunks: string[]
        patchMissingReason?: 'binary_or_large' | 'empty'
      }
    }
    'pr.assignSelf': {
      input: { prKey: string }
      output: { snapshot: DashboardSnapshot }
    }
    'pr.applyReviewerPreset': {
      input: { prKey: string; presetId?: string; reviewers?: string[] }
      output: { appliedReviewers: string[]; snapshot: DashboardSnapshot; detail: PrDetailData | null }
    }
    'pr.create': {
      input: {
        workspacePath: string
        repo: string
        headBranch: string
        baseBranch: string
        title: string
        body: string
        isDraft: boolean
        presetId?: string
        pushFirst: boolean
      }
      output: { createdPr: PrSummaryCard | null; url: string; snapshot: DashboardSnapshot }
    }
    'pr.submitReview': {
      input: {
        prKey: string
        event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'
        body: string
      }
      output: { detail: PrDetailData; snapshot: DashboardSnapshot }
    }
    'pr.postComment': {
      input: { prKey: string; body: string }
      output: { detail: PrDetailData; snapshot: DashboardSnapshot }
    }
    'pr.replyToThread': {
      input: {
        prKey: string
        threadId: string
        body: string
        resolveThread?: boolean
      }
      output: { detail: PrDetailData; snapshot: DashboardSnapshot }
    }
    'pr.runAiCheck': {
      input: { prKey: string; refreshNotion?: boolean }
      output: { job: AiJobState }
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
    'ai.jobUpdated': {
      job: AiJobState
      analysis: AiPrAnalysisResult | null
      snapshot: DashboardSnapshot
    }
  }
}
