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

function truncateSingleLineForOrca(line: string, maxBytes: number): string {
  if (!line || utf8ByteLength(line) <= maxBytes) return line
  // 改行を含めると Unified Diff の行数がずれるため、必ず同一行内で省略記号を付ける
  const suffix = ' …(行長上限のため省略)'
  const budget = Math.max(64, maxBytes - utf8ByteLength(suffix))
  let low = 0
  let high = line.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (utf8ByteLength(line.slice(0, mid)) <= budget) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  if (low > 0 && low < line.length) {
    const code = line.charCodeAt(low - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      low -= 1
    }
  }
  return line.slice(0, low) + suffix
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
      utf8ByteLength(line) > maxBytes - 128
        ? truncateSingleLineForOrca(line, maxBytes - 128)
        : line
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
  // 箇条書き・番号付きリスト・引用・見出し・テーブル行・4空白インデントコード・HTMLタグ行は構造維持のため分割しない
  return (
    /^\s*(?:[-*+]\s+|\d+\.\s+|>\s*|#{1,6}\s+)/.test(line) ||
    /^\s*\|.*\|\s*$/.test(line) ||
    /^(?: {4}|\t)\S/.test(line) ||
    /^\s*<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^>]*)?>/.test(line)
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
    const currIsQuote = /^\s*>/.test(curr.text)
    const nextIsQuote = Boolean(next && /^\s*>/.test(next.text))
    // 引用ブロック直後に通常文が続く場合は lazy continuation にならないよう空行を補う
    if (
      (curr.isProseEndedWithPeriod || (currIsQuote && !nextIsQuote)) &&
      next &&
      next.text.trim() !== ''
    ) {
      finalLines.push('')
    }
  }

  return finalLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function splitJapaneseSentences(text: string): string[] {
  if (!text.trim()) return []
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .flatMap((line) => (line.trim() ? splitJapaneseProseLine(line.trim()) : []))
}

function splitJapaneseProseLine(line: string): string[] {
  const parts: string[] = []
  let buf = ''
  let inInlineCode = false
  let inBold = false
  let inHtmlTag = false
  let parenDepth = 0

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]

    // URL 内の「。」では分割しないよう URL トークンを一括消費する
    if (
      !inInlineCode &&
      (line.startsWith('https://', i) || line.startsWith('http://', i))
    ) {
      let end = i
      while (end < line.length && !/[\s)>\]"']/.test(line[end])) {
        end++
      }
      buf += line.slice(i, end)
      i = end - 1
      continue
    }

    buf += ch

    if (ch === '`') {
      inInlineCode = !inInlineCode
      continue
    }
    if (inInlineCode) continue

    if (ch === '*' && line[i + 1] === '*') {
      if (!inBold && line.indexOf('**', i + 2) !== -1) {
        inBold = true
        buf += '*'
        i++
        continue
      }
      if (inBold) {
        inBold = false
        buf += '*'
        i++
        continue
      }
    }
    if (inBold) continue

    if (ch === '<' && /^<\/?[A-Za-z]/.test(line.slice(i)) && line.indexOf('>', i + 1) !== -1) {
      inHtmlTag = true
      continue
    }
    if (inHtmlTag) {
      if (ch === '>') inHtmlTag = false
      continue
    }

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
