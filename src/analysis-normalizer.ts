import { resolveChangedFileByAiPath } from './file-tree'
import { safeShortText, splitJapaneseSentences } from './japanese-format'
import { parseUnifiedPatchLines, resolveQuoteAnchor } from './snippet-anchor'
import type {
  AiFinding,
  AiInlineNote,
  AiOverallVerdictKind,
  AiPerspectiveBasis,
  AiPerspectiveCheck,
  AiPerspectiveKey,
  AiPerspectiveStatus,
  AiPlainSummary,
  AiPrAnalysisResult,
  AiReviewPerspectives,
  NotionTicketSummary,
  PrChangedFile
} from './types'

export const PERSPECTIVE_ORDER: {
  key: AiPerspectiveKey
  label: string
  shortLabel: string
}[] = [
  { key: 'placement', label: '実装場所の妥当性', shortLabel: '実装場所' },
  { key: 'security', label: 'セキュリティリスク（DB・ブラウザ等）', shortLabel: 'セキュリティ' },
  { key: 'performance', label: 'パフォーマンス', shortLabel: 'パフォーマンス' },
  { key: 'conventions', label: '既存アーキテクチャ・書き方への準拠', shortLabel: '既存の書き方準拠' },
  { key: 'spec', label: '仕様との整合性', shortLabel: '仕様との整合' }
]

export type ApprovalDisplay = {
  tone: 'success' | 'warning' | 'danger' | 'accent'
  label: string
  subLabel: string
}

export type AnalysisViewModel = {
  format: 'v2' | 'legacy'
  plain: AiPlainSummary
  clampProse: boolean
  perspectives: AiReviewPerspectives | null
  specNote: string
  inlineNotes: AiInlineNote[]
  otherFindingCount: number
  approval: ApprovalDisplay
}

export function inferNotionDocKind(ticket: NotionTicketSummary): 'spec' | 'guideline' | 'other' {
  if (ticket.docKind === 'spec' || ticket.docKind === 'guideline' || ticket.docKind === 'other') {
    return ticket.docKind
  }
  if (/ガイドライン|guideline|規約|ルール|標準/i.test(ticket.title)) {
    return 'guideline'
  }
  return 'spec'
}

const STATUS_SEVERITY_RANK: Record<AiPerspectiveStatus, number> = {
  pass: 0,
  na: 0,
  unverified: 1,
  warn: 2,
  fail: 3
}

function normalizeStatus(raw: unknown): AiPerspectiveStatus {
  if (
    raw === 'pass' ||
    raw === 'warn' ||
    raw === 'fail' ||
    raw === 'unverified' ||
    raw === 'na'
  ) {
    return raw
  }
  return 'unverified'
}

function normalizeBasis(raw: unknown): AiPerspectiveBasis {
  if (
    raw === 'diff' ||
    raw === 'diff_partial' ||
    raw === 'pr_body' ||
    raw === 'spec_doc' ||
    raw === 'none'
  ) {
    return raw
  }
  return 'diff'
}

function worseStatus(a: AiPerspectiveStatus, b: AiPerspectiveStatus): AiPerspectiveStatus {
  return STATUS_SEVERITY_RANK[b] > STATUS_SEVERITY_RANK[a] ? b : a
}

// 観点ごとに画面へ表示する、確認済み・未確認それぞれの項目数の上限
export const MAX_CHECKED_ITEMS = 3
export const MAX_NOT_CHECKED_ITEMS = 2

export function normalizePerspectiveItems(value: unknown): string[] {
  return (Array.isArray(value) ? value : [])
    .map((s: unknown) => String(s || '').trim())
    .filter(Boolean)
}

/**
 * アナリストが挙げた確認項目を、書き直した文言に置き換える。
 *
 * checked が増えると、アナリストが確認していない項目が pass の根拠として扱われる。
 * notChecked が減ると、未確認の項目があるのに「問題なし」と表示される。
 * そのため、件数が一致しない場合はアナリストの項目をそのまま返す。
 */
function pickRewordedItems(original: unknown, reworded: unknown, maxItems: number): string[] {
  const base = normalizePerspectiveItems(original).slice(0, maxItems)
  const next = normalizePerspectiveItems(reworded)
  return (next.length === base.length ? next : base).map((s) => safeShortText(s, 48))
}

/**
 * AI の 5 観点評価に対して決定論的な誠実性ゲートを適用し、差分外や仕様未添付なのに緑チェック (pass) になる虚偽判定を防ぐ。
 */
export function enforcePerspectiveHonesty(params: {
  analystPerspectives: Record<string, any> | null | undefined
  driverPerspectives: Record<string, any> | null | undefined
  notionTickets: NotionTicketSummary[]
  findings: AiFinding[]
  hasPrBody: boolean
  hasTruncatedDiff: boolean
}): AiReviewPerspectives {
  const hasSpecDoc = params.notionTickets.some(
    (t) => t.status === 'fetched' && inferNotionDocKind(t) === 'spec'
  )

  const out = {} as AiReviewPerspectives

  for (const { key } of PERSPECTIVE_ORDER) {
    const aRaw = params.analystPerspectives?.[key] ?? {}
    const dRaw = params.driverPerspectives?.[key] ?? {}

    const analystStatus = normalizeStatus(aRaw.status)
    const driverStatus = dRaw.status ? normalizeStatus(dRaw.status) : analystStatus

    // ドライバーは diff を見ていないため、アナリストの判定をより良い評価（unverified -> pass 等）に変えてはならない
    let status = worseStatus(analystStatus, driverStatus)
    let basis = normalizeBasis(aRaw.basis)
    let source: 'ai' | 'gate' = 'ai'

    const checked = pickRewordedItems(aRaw.checked, dRaw.checked, MAX_CHECKED_ITEMS)
    const notChecked = pickRewordedItems(
      aRaw.notChecked,
      dRaw.notChecked,
      MAX_NOT_CHECKED_ITEMS
    )

    let summary = safeShortText(String(dRaw.summary || ''), 80)

    // Gate 1: 根拠 (checked) が空のまま pass は不可
    if (status === 'pass' && checked.length === 0) {
      status = 'unverified'
      source = 'gate'
    }

    // Gate 2: 差分切り詰めがある場合は basis を diff_partial に格下げ
    if (params.hasTruncatedDiff && basis === 'diff') {
      basis = 'diff_partial'
    }

    // Gate 3: 仕様書 (docKind === 'spec') がない場合は spec を pass / na にしない
    if (key === 'spec' && !hasSpecDoc) {
      basis = params.hasPrBody ? 'pr_body' : 'none'
      if (status === 'pass' || status === 'na') {
        status = 'unverified'
        source = 'gate'
        summary = '仕様書が添付されていないため、PR 本文と差分の整合のみ確認しました。'
      }
    }

    // Gate 4: basis が none なのに pass は不可
    if (key !== 'spec' && status === 'pass' && basis === 'none') {
      status = 'unverified'
      source = 'gate'
    }

    // Gate 5: 同じ観点に紐づく warning / critical 指摘があれば最低 warn / fail に引き上げる
    const matchingFindings = params.findings.filter((f) => f.perspective === key)
    if (matchingFindings.some((f) => f.severity === 'critical') && status !== 'fail') {
      status = 'fail'
      source = 'gate'
    } else if (
      matchingFindings.some((f) => f.severity === 'warning') &&
      STATUS_SEVERITY_RANK[status] < STATUS_SEVERITY_RANK.warn
    ) {
      status = 'warn'
      source = 'gate'
    }

    if (!summary) {
      summary =
        status === 'pass'
          ? '差分の範囲で問題は見つかりませんでした。'
          : status === 'na'
            ? 'この PR には該当する変更がありません。'
            : '差分の外にある呼び出し元や仕様の確認が必要です。'
    }

    out[key] = {
      status,
      basis,
      summary,
      checked,
      notChecked,
      source
    }
  }

  return out
}

export function perspectiveStatusPresentation(check: AiPerspectiveCheck): {
  badgeText: string
  tone: 'success' | 'warning' | 'danger' | 'neutral'
  icon: string
} {
  switch (check.status) {
    case 'pass':
      if (check.basis === 'diff_partial') {
        return {
          badgeText: '一部差分のみ確認',
          tone: 'neutral',
          icon: '△'
        }
      }
      return {
        badgeText:
          check.notChecked.length > 0
            ? `問題なし (+未確認${check.notChecked.length})`
            : '差分の範囲で問題なし',
        tone: check.notChecked.length > 0 ? 'neutral' : 'success',
        icon: '✓'
      }
    case 'warn':
      return { badgeText: '要確認', tone: 'warning', icon: '▲' }
    case 'fail':
      return { badgeText: '問題あり', tone: 'danger', icon: '✕' }
    case 'na':
      return { badgeText: '対象なし', tone: 'neutral', icon: '−' }
    default:
      return { badgeText: '未確認（要確認）', tone: 'neutral', icon: '?' }
  }
}

export function deriveApprovalDisplay(
  verdict: AiOverallVerdictKind,
  perspectives: AiReviewPerspectives | null,
  findings: AiFinding[]
): ApprovalDisplay {
  const mustLook = findings.filter(
    (f) => f.severity === 'critical' || f.severity === 'warning'
  ).length

  if (verdict === 'critical_defect' || verdict === 'not_approvable') {
    return {
      tone: 'danger',
      label: verdict === 'critical_defect' ? '承認不可（重大な懸念あり）' : '現状では承認不可',
      subLabel: `見るべき指摘 ${mustLook} 件`
    }
  }

  if (verdict === 'needs_changes') {
    return {
      tone: 'warning',
      label: '修正または確認が必要',
      subLabel: `見るべき指摘 ${mustLook} 件`
    }
  }

  // 旧形式データ（5観点チェック未実施）は緑色にせず注意色（accent / warning）で表示する
  if (!perspectives) {
    return {
      tone: mustLook > 0 ? 'warning' : 'accent',
      label: mustLook > 0 ? '確認のうえ承認可能' : '承認可能（観点別チェック未実施）',
      subLabel:
        mustLook > 0
          ? `見るべき指摘 ${mustLook} 件（AI再チェックで5観点を評価）`
          : 'ブロッカーなし（AI再チェックで5観点を評価）'
    }
  }

  const list = Object.values(perspectives)
  if (list.some((x) => x.status === 'fail')) {
    return {
      tone: 'warning',
      label: '要確認（問題ありの観点あり）',
      subLabel: `見るべき指摘 ${mustLook} 件`
    }
  }

  const unverified = list.filter((x) => x.status === 'unverified').length
  const warn = list.filter((x) => x.status === 'warn').length
  const hasPartialOrUnchecked = list.some(
    (x) => x.basis === 'diff_partial' || x.notChecked.length > 0
  )

  if (unverified === 0 && warn === 0 && mustLook === 0 && !hasPartialOrUnchecked) {
    return {
      tone: 'success',
      label: '承認可能',
      subLabel: '5観点とも差分の範囲で問題なし'
    }
  }

  return {
    tone: warn > 0 ? 'warning' : 'accent',
    label: '考慮点を確認のうえ承認可能',
    subLabel: [
      mustLook > 0 ? `見るべき指摘 ${mustLook} 件` : '',
      unverified > 0 ? `差分外の確認 ${unverified} 観点` : '',
      unverified === 0 && hasPartialOrUnchecked ? '一部未確認事項あり' : ''
    ]
      .filter(Boolean)
      .join(' · ')
  }
}

export function cleanHumanPrTitle(rawTitle: string): string {
  return (rawTitle || '')
    .replace(/^\s*\[[A-Z][A-Z0-9_-]*\]\s*/g, '')
    .replace(/^(?:feat|fix|chore|refactor|docs|test|perf|ci|build)(?:\([^)]*\))?!?:\s*/i, '')
    .trim()
}

function revalidateInlineNote(note: AiInlineNote, files: PrChangedFile[]): AiInlineNote {
  const file = resolveChangedFileByAiPath(files, note.file)
  if (!file) {
    return {
      ...note,
      anchor: { ...note.anchor, status: 'unresolved' }
    }
  }
  if (file.patchChunks.length === 0) {
    return { ...note, file: file.filename }
  }

  // 保存済みアンカーの行が現在の diff 上で引用文字列と一致するか再確認する
  const rows = parseUnifiedPatchLines(file.patchChunks.join('\n'))
  const firstQuoteLine = (note.codeQuote || '')
    .split('\n')[0]
    ?.replace(/^[+-]\s?/, '')
    .trim()
    .replace(/\s+/g, ' ')
  if (firstQuoteLine && note.anchor.status !== 'unresolved') {
    const matchedRow = rows.find((r) => {
      const no = note.anchor.side === 'old' ? r.oldLine : r.newLine
      return (
        no === note.anchor.line &&
        r.content.trim().replace(/\s+/g, ' ').includes(firstQuoteLine)
      )
    })
    if (matchedRow) {
      return { ...note, file: file.filename }
    }
  }

  const reanchored = resolveQuoteAnchor(file, note.codeQuote)
  return {
    ...note,
    file: file.filename,
    anchor: reanchored ?? { side: 'new', line: 0, endLine: 0, status: 'unresolved' }
  }
}

/**
 * v0.5 新形式 (formatVersion: 2) と保存済み旧形式の双方を単一の描画モデルへ正規化する。
 */
export function toAnalysisViewModel(
  analysis: AiPrAnalysisResult,
  pr: { title: string },
  files: PrChangedFile[]
): AnalysisViewModel {
  const findings = analysis.overallVerdict.findings
  const hasSpec = analysis.notionTickets.some(
    (t) => t.status === 'fetched' && inferNotionDocKind(t) === 'spec'
  )
  const specNote = hasSpec
    ? 'Notion 仕様書と照合済み'
    : 'Notion 仕様書は未添付（PR 本文ベースで確認）'

  if (
    analysis.formatVersion === 2 &&
    analysis.summary.plain &&
    analysis.overallVerdict.reviewPerspectives
  ) {
    const perspectives = analysis.overallVerdict.reviewPerspectives
    return {
      format: 'v2',
      plain: analysis.summary.plain,
      clampProse: false,
      perspectives,
      specNote,
      inlineNotes: (analysis.inlineNotes ?? []).map((n) => revalidateInlineNote(n, files)),
      otherFindingCount: findings.filter(
        (f) =>
          (f.severity === 'critical' || f.severity === 'warning') &&
          (!f.perspective || f.perspective === 'other')
      ).length,
      approval: deriveApprovalDisplay(analysis.overallVerdict.verdict, perspectives, findings)
    }
  }

  // 旧形式データ: 人間が書いた PR タイトルを最上部の「何をした PR か」に活用し、冗長文を切り詰める
  const cleanedTitle = cleanHumanPrTitle(pr.title)
  const firstOverview = splitJapaneseSentences(analysis.summary.overview)[0] || ''
  const what = cleanedTitle || firstOverview || analysis.summary.overview

  const legacyNotes: AiInlineNote[] = analysis.summary.fileExplanations
    .filter((fe) => fe.codeQuote && (fe.technicalDetail.trim() || fe.changeSummary.trim()))
    .map((fe, idx) => {
      const file = resolveChangedFileByAiPath(files, fe.path)
      if (!file) return null
      const anchor = resolveQuoteAnchor(file, fe.codeQuote)
      if (!anchor || anchor.status === 'unresolved') return null
      return {
        id: `legacy-note-${idx}`,
        file: file.filename,
        codeQuote: fe.codeQuote!,
        title: safeShortText(fe.changeSummary, 44),
        explanation: safeShortText(fe.technicalDetail || fe.changeSummary, 150),
        howIndex: -1,
        anchor
      }
    })
    .filter((n): n is AiInlineNote => n !== null)

  return {
    format: 'legacy',
    plain: {
      what,
      why: splitJapaneseSentences(analysis.summary.intentAndBackground)
        .slice(0, 2)
        .map((s) => safeShortText(s, 110)),
      how: analysis.summary.walkthrough
        .slice(0, 3)
        .map((s) => safeShortText(splitJapaneseSentences(s)[0] || s, 105)),
      impact: []
    },
    clampProse: true,
    perspectives: null,
    specNote,
    inlineNotes: legacyNotes,
    otherFindingCount: 0,
    approval: deriveApprovalDisplay(analysis.overallVerdict.verdict, null, findings)
  }
}
