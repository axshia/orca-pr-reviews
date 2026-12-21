import { resolveChangedFileByAiPath } from './file-tree'
import { formatJapanesePrComment } from './japanese-format'
import type { AiFinding, AiInlineNoteAnchor, PrChangedFile } from './types'

export type ParsedDiffRow = {
  hunkIndex: number
  kind: 'add' | 'del' | 'ctx'
  oldLine: number | null
  newLine: number | null
  content: string
  rawLine: string
}

export type ParsedDiffDisplayItem =
  | {
      itemKind: 'hunk'
      hunkIndex: number
      header: string
    }
  | ({
      itemKind: 'row'
    } & ParsedDiffRow)

export type DiffSnippetRow = ParsedDiffRow & {
  isFocus: boolean
}

export type DiffSnippetWindow = {
  filename: string
  startLine: number
  endLine: number
  side: 'new' | 'old'
  source: 'exact' | 'estimated'
  rows: DiffSnippetRow[]
}

const STOP_TOKENS = new Set([
  'true',
  'false',
  'null',
  'nil',
  'self',
  'this',
  'return',
  'const',
  'function',
  'class',
  'module',
  'end',
  'def',
  'spec',
  'test',
  'describe',
  'context',
  'application',
  'models',
  'controllers',
  'concerns',
  'config',
  'terraform'
])

/**
 * Unified Diff 文字列をハンクヘッダー込みの表示アイテム配列にパースする。
 * ハンク内部では --- / +++ をファイルヘッダーと誤認せず先頭1文字 (+/-/' ') のみで厳密に分類する。
 */
export function parseUnifiedPatchDisplayItems(patchText: string): ParsedDiffDisplayItem[] {
  const cleaned = patchText.replace(/\r\n/g, '\n').replace(/\n$/, '')
  if (!cleaned.trim()) return []
  const lines = cleaned.split('\n')
  const items: ParsedDiffDisplayItem[] = []
  let hunkIndex = -1
  let oldLine = 1
  let newLine = 1

  for (const rawLine of lines) {
    const hunkMatch = rawLine.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/)
    if (hunkMatch) {
      hunkIndex += 1
      oldLine = Number(hunkMatch[1])
      newLine = Number(hunkMatch[2])
      items.push({
        itemKind: 'hunk',
        hunkIndex,
        header: rawLine
      })
      continue
    }
    if (hunkIndex < 0) continue
    if (rawLine.startsWith('\\ No newline')) continue

    const lead = rawLine[0]
    if (lead === '+') {
      items.push({
        itemKind: 'row',
        hunkIndex,
        kind: 'add',
        oldLine: null,
        newLine,
        content: rawLine.slice(1),
        rawLine
      })
      newLine += 1
    } else if (lead === '-') {
      items.push({
        itemKind: 'row',
        hunkIndex,
        kind: 'del',
        oldLine,
        newLine: null,
        content: rawLine.slice(1),
        rawLine
      })
      oldLine += 1
    } else {
      const content = lead === ' ' ? rawLine.slice(1) : rawLine
      items.push({
        itemKind: 'row',
        hunkIndex,
        kind: 'ctx',
        oldLine,
        newLine,
        content,
        rawLine: lead === ' ' ? rawLine : ` ${rawLine}`
      })
      oldLine += 1
      newLine += 1
    }
  }

  return items
}

/**
 * Unified Diff 文字列をハンク単位・行番号付きの行配列にパースする。
 */
export function parseUnifiedPatchLines(patchText: string): ParsedDiffRow[] {
  return parseUnifiedPatchDisplayItems(patchText).filter(
    (item): item is { itemKind: 'row' } & ParsedDiffRow => item.itemKind === 'row'
  )
}

function normalizeWs(s: string): string {
  return s.replace(/^[+-]\s?/, '').trim().replace(/\s+/g, ' ')
}

function buildWindowFromHunkSlice(
  filename: string,
  hunkRows: ParsedDiffRow[],
  focusStartIdx: number,
  focusEndIdx: number,
  source: 'exact' | 'estimated',
  contextPad = 2,
  maxRows = 10
): DiffSnippetWindow | null {
  if (hunkRows.length === 0) return null
  let winStart = Math.max(0, focusStartIdx - contextPad)
  let winEnd = Math.min(hunkRows.length - 1, focusEndIdx + contextPad)

  if (winEnd - winStart + 1 > maxRows) {
    winEnd = winStart + maxRows - 1
    if (focusStartIdx > winEnd) {
      winStart = focusStartIdx
      winEnd = Math.min(hunkRows.length - 1, winStart + maxRows - 1)
    }
  }

  const slice = hunkRows.slice(winStart, winEnd + 1)
  if (slice.length === 0) return null

  const rows: DiffSnippetRow[] = slice.map((r, idx) => {
    const absIdx = winStart + idx
    return {
      ...r,
      isFocus: absIdx >= focusStartIdx && absIdx <= focusEndIdx
    }
  })

  const newLines = rows.map((r) => r.newLine).filter((n): n is number => n !== null)
  const oldLines = rows.map((r) => r.oldLine).filter((n): n is number => n !== null)
  const useNew = newLines.length > 0
  const nums = useNew ? newLines : oldLines
  const startLine = nums.length > 0 ? Math.min(...nums) : 1
  const endLine = nums.length > 0 ? Math.max(...nums) : startLine

  return {
    filename,
    startLine,
    endLine,
    side: useNew ? 'new' : 'old',
    source,
    rows
  }
}

/**
 * AI が返したコード引用 (codeQuote) をファイルの diff パッチと厳密照合して周辺コード窓を返す。
 */
export function findSnippetByQuote(
  file: PrChangedFile,
  codeQuote: string | null | undefined
): DiffSnippetWindow | null {
  const rawQuote = (codeQuote || '').trim()
  if (!rawQuote || file.patchChunks.length === 0) return null

  const quoteLines = rawQuote
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(normalizeWs)
    .filter((l) => l.length >= 3)
  if (quoteLines.length === 0) return null

  const parsed = parseUnifiedPatchLines(file.patchChunks.join('\n'))
  if (parsed.length === 0) return null

  const byHunk = groupByHunk(parsed)
  const firstNeedle = quoteLines[0]

  for (const hunkRows of byHunk) {
    for (let i = 0; i < hunkRows.length; i++) {
      const candidate = normalizeWs(hunkRows[i].content)
      if (!candidate) continue
      if (candidate === firstNeedle || (firstNeedle.length >= 10 && candidate.includes(firstNeedle))) {
        let endIdx = i
        for (let q = 1; q < quoteLines.length && i + q < hunkRows.length; q++) {
          const nextCand = normalizeWs(hunkRows[i + q].content)
          if (nextCand === quoteLines[q] || nextCand.includes(quoteLines[q])) {
            endIdx = i + q
          } else {
            break
          }
        }
        return buildWindowFromHunkSlice(file.filename, hunkRows, i, endIdx, 'exact', 3, 11)
      }
    }
  }

  return null
}

type SearchToken = {
  text: string
  lower: string
  kind: 'quote' | 'code' | 'ident'
  baseWeight: number
}

function extractSearchTokens(text: string, filename: string): SearchToken[] {
  const fileBase = (filename.split('/').pop() || '')
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/i, '')
  const map = new Map<string, SearchToken>()

  const add = (raw: string, kind: SearchToken['kind'], baseWeight: number) => {
    const clean = raw.trim().replace(/^[:.#@]+|[,.;:]+$/g, '')
    if (clean.length < 3) return
    const lower = clean.toLowerCase()
    if (STOP_TOKENS.has(lower) || lower === fileBase) return
    const prev = map.get(lower)
    if (!prev || prev.baseWeight < baseWeight) {
      map.set(lower, { text: clean, lower, kind, baseWeight })
    }
  }

  // 1. バッククォート内のコード片 `...`
  for (const m of text.matchAll(/`([^`\n]{2,120})`/g)) {
    const span = m[1].trim()
    add(span, 'code', 2.8)
    for (const part of span.split(/[^A-Za-z0-9_?!]+/)) {
      if (part.length >= 4) add(part, 'code', 1.8)
    }
  }

  // 2. カギ括弧「...」内の引用フレーズ（コメント文言の指摘などに有効）
  for (const m of text.matchAll(/「([^」\n]{3,80})」/g)) {
    const phrase = m[1].trim()
    add(phrase, 'quote', 3.4)
    for (const sub of phrase.split(/[・、/]/)) {
      if (sub.trim().length >= 4) add(sub.trim(), 'quote', 2.4)
    }
  }

  // 3. 本文中の ASCII 識別子・シンボル（schema.rb 内のカラム名、メソッド名、設定キーなど）
  for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z0-9_]+|[.#][A-Za-z0-9_?!]+)?[?!]?/g)) {
    const ident = m[0]
    if (ident.length >= 4) {
      add(ident, 'ident', 1.4)
      if (ident.includes('::') || ident.includes('.') || ident.includes('#')) {
        const tail = ident.split(/::|[.#]/).pop()
        if (tail && tail.length >= 4) add(tail, 'ident', 1.2)
      }
    }
  }

  return Array.from(map.values())
}

function isCommentOnlyCodeLine(content: string): boolean {
  const t = content.trim()
  return t.startsWith('#') || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')
}

function groupByHunk(rows: ParsedDiffRow[]): ParsedDiffRow[][] {
  const groups: ParsedDiffRow[][] = []
  let currentHunk = -1
  let bucket: ParsedDiffRow[] = []
  for (const r of rows) {
    if (r.hunkIndex !== currentHunk) {
      if (bucket.length > 0) groups.push(bucket)
      bucket = [r]
      currentHunk = r.hunkIndex
    } else {
      bucket.push(r)
    }
  }
  if (bucket.length > 0) groups.push(bucket)
  return groups
}

/**
 * 既存保存済みの AI 解析データ（行番号アンカーなし）から、指摘文中のトークン希少度重み付けで最も関連度の高い diff 周辺コードを抽出する。
 * 確信度ゲートを満たさない場合は誤表示を避けるため null を返す。
 */
export function findHeuristicSnippetForText(
  allFiles: PrChangedFile[],
  targetFile: PrChangedFile,
  searchText: string
): DiffSnippetWindow | null {
  if (targetFile.patchChunks.length === 0) return null
  const parsedTarget = parseUnifiedPatchLines(targetFile.patchChunks.join('\n'))
  if (parsedTarget.length === 0) return null

  const tokens = extractSearchTokens(searchText, targetFile.filename)
  if (tokens.length === 0) return null

  // PR 全体のパッチ行における各トークンの出現頻度を数え、希少な識別子ほど重みを高くする
  const allPatchLinesLower: string[] = []
  for (const f of allFiles) {
    if (f.patchChunks.length === 0) continue
    for (const line of f.patchChunks.join('\n').split('\n')) {
      allPatchLinesLower.push(line.toLowerCase())
    }
  }
  const totalLines = Math.max(1, allPatchLinesLower.length)

  const tokenWeights = new Map<string, number>()
  for (const tok of tokens) {
    let df = 0
    for (const l of allPatchLinesLower) {
      if (l.includes(tok.lower)) df += 1
    }
    if (df === 0) continue
    const idf = Math.log(1 + totalLines / (1 + df))
    tokenWeights.set(tok.lower, tok.baseWeight * Math.max(0.6, idf))
  }

  if (tokenWeights.size === 0) return null

  const mentionsCommentOrDirective = /コメント|YARD|rubocop|disable|記述/i.test(searchText)
  const hunks = groupByHunk(parsedTarget)

  let bestHunk: ParsedDiffRow[] | null = null
  let bestWinStart = 0
  let bestWinEnd = 0
  let bestScore = 0
  let bestMatchedTokens = new Set<string>()
  let bestHasStrongToken = false

  const WINDOW_SPAN = 9

  for (const hunk of hunks) {
    const lineScores: number[] = []
    const lineTokens: Set<string>[] = []
    const lineStrong: boolean[] = []

    for (const row of hunk) {
      const lower = row.content.toLowerCase()
      let score = 0
      let strong = false
      const matched = new Set<string>()

      for (const tok of tokens) {
        const w = tokenWeights.get(tok.lower)
        if (!w) continue
        if (lower.includes(tok.lower)) {
          score += w
          matched.add(tok.lower)
          if (tok.kind === 'quote' || (tok.kind === 'code' && tok.lower.length >= 6)) {
            strong = true
          }
        }
      }

      if (score > 0) {
        const kindMult = row.kind === 'add' ? 1.0 : 0.65
        const commentMult =
          isCommentOnlyCodeLine(row.content) && !mentionsCommentOrDirective ? 0.15 : 1.0
        score = score * kindMult * commentMult
      }

      lineScores.push(score)
      lineTokens.push(matched)
      lineStrong.push(strong)
    }

    const span = Math.min(WINDOW_SPAN, hunk.length)
    for (let start = 0; start <= hunk.length - span; start++) {
      const end = start + span - 1
      let sum = 0
      let hasStrong = false
      const unionTokens = new Set<string>()

      for (let k = start; k <= end; k++) {
        sum += lineScores[k]
        if (lineStrong[k]) hasStrong = true
        for (const t of lineTokens[k]) unionTokens.add(t)
      }

      if (sum > bestScore) {
        // 窓の両端のスコア 0 行をトリムしてマッチ行本体にフォーカスを当てる
        let firstHit = start
        while (firstHit < end && lineScores[firstHit] <= 0) firstHit++
        let lastHit = end
        while (lastHit > firstHit && lineScores[lastHit] <= 0) lastHit--

        bestScore = sum
        bestHunk = hunk
        bestWinStart = firstHit
        bestWinEnd = lastHit
        bestMatchedTokens = unionTokens
        bestHasStrongToken = hasStrong
      }
    }
  }

  // 確信度ゲート: 引用/コード一致が1つ以上、または異なる識別子が2種類以上ヒットした場合のみ表示する
  if (!bestHunk || (!bestHasStrongToken && bestMatchedTokens.size < 2)) {
    return null
  }

  return buildWindowFromHunkSlice(
    targetFile.filename,
    bestHunk,
    bestWinStart,
    bestWinEnd,
    'estimated',
    2,
    10
  )
}

/**
 * 指摘事項に対応する diff スニペットを解決する（厳密引用一致 -> トークン推定の順）。
 */
export function resolveFindingSnippet(
  files: PrChangedFile[],
  finding: Pick<AiFinding, 'file' | 'title' | 'detail' | 'problem' | 'action' | 'codeQuote'>
): { matchedFile: PrChangedFile | null; snippet: DiffSnippetWindow | null } {
  const matchedFile = resolveChangedFileByAiPath(files, finding.file)
  if (!matchedFile) {
    return { matchedFile: null, snippet: null }
  }

  if (finding.codeQuote) {
    const exact = findSnippetByQuote(matchedFile, finding.codeQuote)
    if (exact) {
      return { matchedFile, snippet: exact }
    }
  }

  // title と先頭1文（問題本体）に出てくるトークンを優先し、末尾の補足比較先（他クラス名等）に引きずられないようにする
  const digest = extractFindingDigest(finding)
  const primaryText = [finding.title, digest.problem].filter(Boolean).join('\n')
  const primaryEstimated = primaryText
    ? findHeuristicSnippetForText(files, matchedFile, primaryText)
    : null
  if (primaryEstimated) {
    return { matchedFile, snippet: primaryEstimated }
  }

  const combinedText = [
    finding.title,
    finding.problem || '',
    finding.detail,
    finding.action || ''
  ]
    .filter(Boolean)
    .join('\n')

  const estimated = findHeuristicSnippetForText(files, matchedFile, combinedText)
  return { matchedFile, snippet: estimated }
}

/**
 * ファイル変更解説用に、最初の主要な変更ハンク（先頭最大 8 行）をプレビュー抽出する。
 */
export function extractPrimaryFileSnippet(
  allFiles: PrChangedFile[],
  file: PrChangedFile,
  hintText: string,
  codeQuote?: string
): DiffSnippetWindow | null {
  if (file.patchChunks.length === 0) return null
  if (codeQuote) {
    const exact = findSnippetByQuote(file, codeQuote)
    if (exact) return exact
  }
  const heuristic = findHeuristicSnippetForText(allFiles, file, hintText)
  if (heuristic) return heuristic

  const parsed = parseUnifiedPatchLines(file.patchChunks.join('\n'))
  const hunks = groupByHunk(parsed)
  if (hunks.length === 0) return null
  const firstHunk = hunks[0]
  const firstChangeIdx = Math.max(
    0,
    firstHunk.findIndex((r) => r.kind === 'add' || r.kind === 'del')
  )
  const focusEnd = Math.min(firstHunk.length - 1, firstChangeIdx + 3)
  return buildWindowFromHunkSlice(file.filename, firstHunk, firstChangeIdx, focusEnd, 'exact', 1, 8)
}

export type FindingDigest = {
  problem: string
  action: string
  extraDetail: string
}

/**
 * 指摘の散文 detail を「問題（1文）」＋「対応（1文）」＋「詳細補足（折りたたみ用）」に分解する。
 * 新スキーマで problem / action が既にある場合はそれを優先する。
 */
export function extractFindingDigest(
  finding: Pick<AiFinding, 'detail' | 'problem' | 'action'>
): FindingDigest {
  const detail = (finding.detail || '').trim()

  if (finding.problem?.trim()) {
    const problem = finding.problem.trim()
    const action = (finding.action || '').trim()
    const extraDetail =
      detail && detail !== problem && detail !== `${problem}${action}` ? detail : ''
    return { problem, action, extraDetail }
  }

  if (!detail) {
    return { problem: '', action: '', extraDetail: '' }
  }

  // 日本語の句点「。」で文分割（括弧内の句点では分割しない簡易分割）
  const rawSentences = detail
    .split(/(?<=。)\s*/)
    .map((s) => s.trim())
    .filter(Boolean)

  if (rawSentences.length <= 1) {
    return { problem: detail, action: '', extraDetail: '' }
  }

  const problem = rawSentences[0]
  const lastSentence = rawSentences[rawSentences.length - 1]
  const looksLikeAction =
    /(?:べき|推奨|必要|望ましい|検討|確認|安全|安心|よい|おすすめ|限定|揃える|追加)/.test(
      lastSentence
    )

  if (looksLikeAction) {
    const middle = rawSentences.slice(1, -1).join(' ')
    return {
      problem,
      action: lastSentence,
      extraDetail: middle
    }
  }

  return {
    problem,
    action: '',
    extraDetail: rawSentences.slice(1).join(' ')
  }
}

const TRIVIAL_QUOTE_LINES = new Set([
  'end',
  'else',
  'private',
  'protected',
  'public',
  'do',
  'begin',
  'ensure',
  'rescue',
  '}',
  '{',
  ')',
  '];',
  '});'
])

/**
 * 1〜2行の原文コード引用 (codeQuote) をファイルの diff パッチと照合し、重複判定つきで行番号アンカーを返す。
 */
export function resolveQuoteAnchor(
  file: PrChangedFile,
  codeQuote: string | null | undefined
): AiInlineNoteAnchor | null {
  const raw = (codeQuote || '').trim()
  if (!raw || file.patchChunks.length === 0) return null

  const qLines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(normalizeWs)
    .filter(Boolean)
    .slice(0, 2)
  if (qLines.length === 0) return null
  if (qLines[0].length < 6 || TRIVIAL_QUOTE_LINES.has(qLines[0].toLowerCase())) {
    return null
  }

  const rows = parseUnifiedPatchLines(file.patchChunks.join('\n'))
  if (rows.length === 0) return null

  let candidates: { startIdx: number; endIdx: number; row: ParsedDiffRow }[] = []
  for (let i = 0; i < rows.length; i++) {
    const cand = normalizeWs(rows[i].content)
    if (!cand) continue
    if (cand === qLines[0]) {
      if (qLines.length >= 2) {
        const nextRow = rows[i + 1]
        if (
          !nextRow ||
          nextRow.hunkIndex !== rows[i].hunkIndex ||
          !normalizeWs(nextRow.content).includes(qLines[1])
        ) {
          continue
        }
        candidates.push({ startIdx: i, endIdx: i + 1, row: rows[i] })
      } else {
        candidates.push({ startIdx: i, endIdx: i, row: rows[i] })
      }
    }
  }

  if (candidates.length === 0 && qLines[0].length >= 18) {
    for (let i = 0; i < rows.length; i++) {
      const cand = normalizeWs(rows[i].content)
      if (cand.includes(qLines[0])) {
        candidates.push({ startIdx: i, endIdx: i, row: rows[i] })
      }
    }
  }

  if (candidates.length === 0) {
    return { side: 'new', line: 0, endLine: 0, status: 'unresolved' }
  }

  // 追加行 > コンテキスト行 > 削除行 の優先度で絞り込む
  const addHits = candidates.filter((c) => c.row.kind === 'add')
  const ctxHits = candidates.filter((c) => c.row.kind === 'ctx')
  const narrowed = addHits.length > 0 ? addHits : ctxHits.length > 0 ? ctxHits : candidates
  const chosen = narrowed[0]
  const endRow = rows[chosen.endIdx] ?? chosen.row
  const side: 'new' | 'old' = chosen.row.kind === 'del' ? 'old' : 'new'
  const line = (side === 'new' ? chosen.row.newLine : chosen.row.oldLine) ?? 1
  const endLine = (side === 'new' ? endRow.newLine : endRow.oldLine) ?? line

  return {
    side,
    line,
    endLine,
    status: narrowed.length === 1 ? 'exact' : 'ambiguous'
  }
}

function normalizePlainProblemToPolite(raw: string): string {
  const s = raw.trim().replace(/。+$/, '')
  if (!s) return ''
  if (/(?:です|ます|せん|でした|しょう|ください)$/.test(s)) return `${s}。`

  return (
    s
      .replace(/矛盾する$/, '矛盾する懸念があります')
      .replace(/可能性がある$/, '可能性があります')
      .replace(/おそれがある$/, 'おそれがあります')
      .replace(/懸念が高い$/, '懸念がありそうです')
      .replace(/リスクがある$/, 'リスクがあります')
      .replace(/不整合になる$/, '不整合になる懸念があります')
      .replace(/不正になる$/, '不正になる懸念があります')
      .replace(/失敗する$/, '失敗する懸念があります')
      .replace(/発生する$/, '発生する可能性があります')
      .replace(/欠落している$/, '欠落しているようです')
      .replace(/残っている$/, '残っているようです')
      .replace(/含まれている$/, '含まれているようです')
      .replace(/いない$/, 'いないようです')
      .replace(/ない$/, 'ないようです')
      .replace(/である$/, 'となっています')
      .replace(/ある$/, 'あります')
      .replace(/いる$/, 'います')
      .replace(/なる$/, 'なります')
      .replace(/れる$/, 'れます')
      .replace(/する$/, 'します') + '。'
  )
}

function normalizePlainActionToPolite(raw: string): string {
  const s = raw.trim().replace(/。+$/, '')
  if (!s) return ''
  if (/(?:です|ます|でしょうか|ください)$/.test(s)) return `${s}。`

  // 自分向け作業メモ調（「本番デプロイ後にマージする」等）や常体表現を丁寧な確認依頼文へ整える
  let converted = s
    .replace(/を確認して$/, '')
    .replace(/再ダンプした(.+)をコミットし直すべき$/, '再ダンプした$1をご確認いただけますでしょうか')
    .replace(/(?:修正|解消|追加|変更|統一|削除)すべき$/, (m) => `${m.slice(0, -2)}をご検討いただけますでしょうか`)
    .replace(/検討したい$/, 'ご検討いただけますでしょうか')
    .replace(/(?:推奨する|推奨される|望ましい)$/, 'ご検討いただけますでしょうか')
    .replace(/(?:検討が必要|確認が必要|必要がある|要確認(?:である)?)$/, 'ご確認いただけますでしょうか')
    .replace(/(?:おくとよい|おくと安全(?:である)?|おくと安心(?:である)?)$/, 'おくと安心かと思います')
    .replace(/する$/, 'する方針で問題ないかご確認いただけますでしょうか')

  // 「を確認してご検討」「確認してご確認」のような重複表現を自然な表現へ整える
  converted = converted
    .replace(/を確認して(ご?(?:確認|検討))/g, 'を$1')
    .replace(/確認して(ご?確認)/g, '$1')

  if (!/(?:です|ます|でしょうか|ください)$/.test(converted)) {
    converted = `${converted}かご確認いただけますでしょうか`
  }
  return `${converted}。`
}

/**
 * 「見るべき指摘」に対するデフォルトの日本語レビューコメント下書きを生成する（常体混入を防ぎ、句点ごとに1行空行を挿入）。
 */
export function buildDefaultFindingReplyDraft(
  finding: Pick<AiFinding, 'title' | 'detail' | 'problem' | 'action' | 'suggestedComment'>
): string {
  if (finding.suggestedComment?.trim()) {
    return formatJapanesePrComment(finding.suggestedComment.trim())
  }
  const digest = extractFindingDigest(finding)
  const parts: string[] = []

  if (digest.problem) {
    const politeProb = normalizePlainProblemToPolite(digest.problem)
    if (/(?:です|ます|せん|でした|しょう|ください)。$/.test(politeProb)) {
      parts.push(politeProb)
    }
  }

  if (digest.action) {
    const politeAct = normalizePlainActionToPolite(digest.action)
    if (politeAct) {
      parts.push(politeAct)
    }
  }

  if (parts.length === 0) {
    const cleanTitle = (finding.title || 'こちらの箇所').trim().replace(/。+$/, '')
    parts.push(`${cleanTitle}の点について、意図通りの挙動となっているか念のためご確認いただけますでしょうか。`)
  } else if (parts.length === 1 && !/(?:でしょうか|ください)。$/.test(parts[0])) {
    parts.push('意図通りの挙動となっているか、念のためご確認いただけますでしょうか。')
  }

  return formatJapanesePrComment(parts.join('\n\n'))
}

/**
 * バッククォート付け忘れの英語コード識別子（ファイル名、クラス・メソッド呼び出しチェーン、シンボル、snake_case 等）を単語境界を壊さず自動でバッククォート囲みに補完する。
 */
export function autoBacktickBareCodeIdentifiers(text: string): string {
  if (!text) return ''
  const parts = text.split(/(`[^`\n]+`|https?:\/\/[^\s)]+)/g)
  const codeTokenRe =
    /(?<![A-Za-z0-9_./:#`])(?:[A-Za-z0-9_./-]+\.(?:rb|ts|tsx|js|jsx|yml|yaml|tf|tfvars|sql|json|erb|rake|gemspec)|:?[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z0-9_]+)+(?:[.#][A-Za-z0-9_?!]+)?|[A-Za-z_][A-Za-z0-9_]*(?:[.#][A-Za-z0-9_?!]+)+(?:\(:?[A-Za-z0-9_]*\))?|[a-z_]+:\s*(?::[a-z0-9_?!]+|nullify|true|false)|:?[a-z][a-z0-9_]*_[a-z0-9_]+[?!]?)(?![A-Za-z0-9_./:#?!`])/g

  return parts
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg
      return seg.replace(codeTokenRe, (m) => `\`${m}\``)
    })
    .join('')
}
