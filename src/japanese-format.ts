// Orca components パネルは 1 テキスト 16,384 文字・ラベル 1,024 文字を超えると描画拒否または破棄されるため余裕を持って制限する
export const ORCA_SAFE_TEXT_BYTES = 12_000
export const ORCA_SAFE_LABEL_CHARS = 200
export const ORCA_SAFE_ERROR_CHARS = 480

const encoder = new TextEncoder()

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength
}

export function safeShortText(text: string, maxChars = ORCA_SAFE_ERROR_CHARS): string {
  if (!text) return ''
  const normalized = text.trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, Math.max(16, maxChars - 12))}…(省略)`
}

export function truncateForOrca(text: string, maxBytes = ORCA_SAFE_TEXT_BYTES): string {
  if (!text || utf8ByteLength(text) <= maxBytes) return text
  const suffix = '\n…(表示上限のため省略)'
  const budget = Math.max(64, maxBytes - utf8ByteLength(suffix))
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (utf8ByteLength(text.slice(0, mid)) <= budget) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  // サロゲートペアの途中で切断しないよう調整する
  if (low > 0 && low < text.length) {
    const code = text.charCodeAt(low - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      low -= 1
    }
  }
  return text.slice(0, low) + suffix
}

export function chunkTextByLines(text: string, maxBytes = ORCA_SAFE_TEXT_BYTES): string[] {
  if (!text) return []
  if (utf8ByteLength(text) <= maxBytes) return [text]

  const lines = text.split('\n')
  const chunks: string[] = []
  let currentLines: string[] = []
  let currentBytes = 0

  for (const line of lines) {
    const safeLine =
      utf8ByteLength(line) > maxBytes - 128 ? truncateForOrca(line, maxBytes - 128) : line
    const lineBytes = utf8ByteLength(safeLine) + 1
    if (currentLines.length > 0 && currentBytes + lineBytes > maxBytes) {
      chunks.push(currentLines.join('\n'))
      currentLines = [safeLine]
      currentBytes = lineBytes
    } else {
      currentLines.push(safeLine)
      currentBytes += lineBytes
    }
  }

  if (currentLines.length > 0) {
    chunks.push(currentLines.join('\n'))
  }
  return chunks
}

function isNonProseMarkdownLine(line: string): boolean {
  // 箇条書き（記号の後に空白必須）・番号付きリスト・引用・見出し・Markdown テーブル行は構造維持のため分割しない
  return (
    /^\s*(?:[-*+]\s+|\d+\.\s+|>\s*|#{1,6}\s+)/.test(line) ||
    /^\s*\|.*\|\s*$/.test(line)
  )
}

/**
 * コードブロック・箇条書き・テーブル構造を壊さず、日本語散文の句点「。」ごとに 1 行の空行を挿入する。
 */
export function formatJapanesePrComment(input: string): string {
  const trimmed = input.trim()
  if (!trimmed) return ''

  const lines = trimmed.replace(/\r\n/g, '\n').split('\n')
  const out: { text: string; isProseEndedWithPeriod: boolean }[] = []
  let fenceMarker: '```' | '~~~' | null = null

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^\s*(```|~~~)/)
    if (fenceMatch) {
      const marker = fenceMatch[1] as '```' | '~~~'
      if (fenceMarker === null) {
        fenceMarker = marker
      } else if (fenceMarker === marker) {
        fenceMarker = null
      }
      out.push({ text: rawLine, isProseEndedWithPeriod: false })
      continue
    }

    if (fenceMarker !== null || rawLine.trim() === '' || isNonProseMarkdownLine(rawLine)) {
      out.push({ text: rawLine, isProseEndedWithPeriod: false })
      continue
    }

    const sentences = splitJapaneseProseLine(rawLine)
    for (let i = 0; i < sentences.length; i++) {
      const s = sentences[i]
      out.push({
        text: s,
        isProseEndedWithPeriod: s.endsWith('。')
      })
    }
  }

  const finalLines: string[] = []
  for (let i = 0; i < out.length; i++) {
    const curr = out[i]
    finalLines.push(curr.text)
    const next = out[i + 1]
    if (curr.isProseEndedWithPeriod && next && next.text.trim() !== '') {
      finalLines.push('')
    }
  }

  return finalLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function splitJapaneseProseLine(line: string): string[] {
  const parts: string[] = []
  let buf = ''
  let inInlineCode = false
  let parenDepth = 0

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    buf += ch

    if (ch === '`') {
      inInlineCode = !inInlineCode
      continue
    }
    if (inInlineCode) continue

    if (ch === '(' || ch === '（' || ch === '「' || ch === '『' || ch === '【') {
      if (hasMatchingCloser(line, i + 1)) {
        parenDepth++
      }
      continue
    }
    if (ch === ')' || ch === '）' || ch === '」' || ch === '』' || ch === '】') {
      parenDepth = Math.max(0, parenDepth - 1)
      continue
    }

    if (ch === '。' && parenDepth === 0) {
      const rest = line.slice(i + 1)
      if (rest.trim().length > 0) {
        parts.push(buf.trim())
        buf = ''
        while (i + 1 < line.length && (line[i + 1] === ' ' || line[i + 1] === '　')) {
          i++
        }
      }
    }
  }

  if (buf.trim().length > 0) {
    parts.push(buf.trim())
  }
  return parts.length > 0 ? parts : [line]
}

function hasMatchingCloser(text: string, fromIndex: number): boolean {
  for (let i = fromIndex; i < text.length; i++) {
    const c = text[i]
    if (c === ')' || c === '）' || c === '」' || c === '』' || c === '】') return true
  }
  return false
}
